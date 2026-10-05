const {
  migrateGuestSession,
  buildGuestDeps,
  startGuestSweep,
  prepareGuestGenerationMigration,
} = require('@librechat/api');
const mongoose = require('mongoose');
const { logger, runAsSystem } = require('@librechat/data-schemas');
const { setAuthTokens } = require('~/server/services/AuthService');
const { getAppConfig } = require('~/server/services/Config');
const db = require('~/models');

async function prepareGuestMigration(guestId, tenantId) {
  return prepareGuestGenerationMigration(guestId, tenantId, {
    waitForGuestRequests: db.waitForGuestRequests,
    listGuestConversationIds: async (userId, sourceTenantId, cursor) => {
      const conversations = await mongoose.models.Conversation.find({
        user: userId,
        tenantId: sourceTenantId ?? null,
        ...(cursor && { _id: { $gt: cursor } }),
      })
        .select('_id conversationId')
        .sort({ _id: 1 })
        .limit(100)
        .lean();
      return {
        conversationIds: conversations.map((conversation) => conversation.conversationId),
        nextCursor: conversations.length === 100 ? conversations[99]._id.toString() : undefined,
      };
    },
  });
}

function claimGuestSession(req, targetId) {
  return migrateGuestSession(
    req,
    String(targetId),
    buildGuestDeps(db, { setAuthTokens, getAppConfig, prepareGuestMigration }),
  );
}

function startGuestCleanup() {
  return startGuestSweep({
    sweepExpiredGuests: db.sweepExpiredGuests,
    recoverClaimedGuests: db.recoverClaimedGuests,
    prepareGuestMigration,
    runAsSystem,
    logger,
  });
}

module.exports = { claimGuestSession, startGuestCleanup };
