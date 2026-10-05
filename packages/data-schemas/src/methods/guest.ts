import { setTimeout as delay } from 'timers/promises';
import { SystemRoles } from 'librechat-data-provider';
import logger from '~/config/winston';
import type { FilterQuery, Model, Types } from 'mongoose';
import type { IUser, IConversation, IMessage } from '~/types';

const CLEANUP_LEASE_MS = 5 * 60 * 1000;

const guestIdentity = {
  provider: 'anonymous',
  role: SystemRoles.GUEST,
};

const auxiliaryCollections = [
  ['Subscription', 'user_id'],
  ['Quota', 'user_id'],
  ['Balance', 'user'],
  ['Session', 'user'],
  ['Preset', 'user'],
  ['ConversationTag', 'user'],
  ['MemoryEntry', 'userId'],
  ['Token', 'userId'],
  ['Key', 'userId'],
  ['PluginAuth', 'userId'],
  ['File', 'user'],
  ['ChatProject', 'user'],
  ['SharedLink', 'user'],
  ['ToolCall', 'user'],
] as const;

const historyCollections = [
  ['Conversation', 'user'],
  ['Message', 'user'],
  ['Transaction', 'user'],
] as const;

export function createGuestMethods(mongoose: typeof import('mongoose')) {
  const getUserModel = () => mongoose.models.User as Model<IUser>;
  let cleanupCursor: Types.ObjectId | undefined;
  let recoveryCursor: Types.ObjectId | undefined;

  const validId = (userId: string | Types.ObjectId) => mongoose.isObjectIdOrHexString(userId);

  const tenantFilter = (guest: IUser) => ({ tenantId: guest.tenantId ?? null });

  async function deleteOwnedRecords(
    guest: IUser,
    collections: ReadonlyArray<readonly [string, string]>,
  ): Promise<void> {
    await Promise.all(
      collections.map(([name, field]) => {
        const model = mongoose.models[name];
        const scope = model.schema.path('tenantId') ? tenantFilter(guest) : {};
        return model.deleteMany({ [field]: guest._id.toString(), ...scope });
      }),
    );
  }

  async function getGuestUser(userId: string | Types.ObjectId): Promise<IUser | null> {
    if (!validId(userId)) {
      return null;
    }
    return getUserModel()
      .findOne({
        _id: userId,
        ...guestIdentity,
        guestExpiresAt: { $gt: new Date() },
        guestClaimedBy: null,
        guestCleanupStartedAt: null,
      })
      .lean<IUser>();
  }

  /** Admits a request before a lifecycle claim can close the guest's write boundary. */
  async function acquireGuestRequest(
    userId: string | Types.ObjectId,
    requestId: string,
  ): Promise<boolean> {
    if (!validId(userId) || requestId.length === 0) {
      return false;
    }
    const result = await getUserModel().updateOne(
      {
        _id: userId,
        ...guestIdentity,
        guestExpiresAt: { $gt: new Date() },
        guestClaimedBy: null,
        guestCleanupStartedAt: null,
      },
      { $addToSet: { guestActiveRequests: requestId } },
    );
    return result.matchedCount === 1;
  }

  /** Exact request ids make repeated release safe while a lifecycle claim is pending. */
  async function releaseGuestRequest(
    userId: string | Types.ObjectId,
    requestId: string,
  ): Promise<boolean> {
    if (!validId(userId) || requestId.length === 0) {
      return false;
    }
    const result = await getUserModel().updateOne(
      { _id: userId, ...guestIdentity, guestActiveRequests: requestId },
      { $pull: { guestActiveRequests: requestId } },
    );
    return result.modifiedCount === 1;
  }

  /** Never expires request locks: a crashed or delayed writer leaves the source protected. */
  async function waitForGuestRequests(
    userId: string | Types.ObjectId,
    timeoutMs = 10_000,
  ): Promise<void> {
    if (!validId(userId)) {
      throw new Error('Invalid guest id');
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new Error('Invalid guest request wait timeout');
    }
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const guest = await getUserModel()
        .findOne({ _id: userId, ...guestIdentity })
        .select('guestActiveRequests')
        .lean<Pick<IUser, 'guestActiveRequests'>>();
      if (!guest || (guest.guestActiveRequests?.length ?? 0) === 0) {
        return;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error('Guest requests did not finish before the wait deadline');
      }
      await delay(Math.min(25, remaining));
    }
  }

  /** Claims once, then retries only for the original target without merging guest quota. */
  async function migrateGuestData(
    guestId: string | Types.ObjectId,
    targetId: string | Types.ObjectId,
    onClaimed?: () => Promise<void>,
  ): Promise<boolean> {
    if (!validId(guestId) || !validId(targetId) || guestId.toString() === targetId.toString()) {
      return false;
    }

    const User = getUserModel();
    const guest = await User.findOne({ _id: guestId, ...guestIdentity }).lean<IUser>();
    if (!guest) {
      return false;
    }
    const target = await User.findOne({
      _id: targetId,
      provider: { $ne: 'anonymous' },
      role: { $ne: SystemRoles.GUEST },
      ...tenantFilter(guest),
    }).lean<IUser>();
    if (!target) {
      return false;
    }

    const claimed = await User.findOneAndUpdate(
      {
        _id: guest._id,
        ...guestIdentity,
        ...tenantFilter(guest),
        guestCleanupStartedAt: null,
        $or: [
          { guestClaimedBy: null, guestExpiresAt: { $gt: new Date() } },
          { guestClaimedBy: target._id },
        ],
      },
      { $set: { guestClaimedBy: target._id }, $unset: { expiresAt: '' } },
      { new: true },
    ).lean<IUser>();
    if (!claimed) {
      return false;
    }

    await onClaimed?.();

    await Promise.all(
      historyCollections.map(async ([name, field]) => {
        const filter = { [field]: guest._id.toString(), ...tenantFilter(guest) };
        if (name === 'Transaction') {
          await mongoose.models[name].updateMany(filter, {
            $set: { [field]: target._id.toString() },
          });
          return;
        }
        const model = mongoose.models[name] as Model<IConversation | IMessage>;
        const cursor = model.find(filter).select('+_meiliIndex').cursor();
        try {
          for await (const record of cursor) {
            record.user = target._id.toString();
            await record.save({ timestamps: false });
          }
        } finally {
          await cursor.close();
        }
      }),
    );
    await deleteOwnedRecords(claimed, auxiliaryCollections);
    const result = await User.deleteOne({
      _id: guest._id,
      ...guestIdentity,
      ...tenantFilter(guest),
      guestClaimedBy: target._id,
      guestCleanupStartedAt: null,
    });
    return result.deletedCount === 1;
  }

  /** Keeps the cleanup marker after failure, so migration can never reclaim partial data. */
  async function cleanClaimedGuest(
    guest: IUser,
    onClaimed?: (guest: IUser) => Promise<void>,
  ): Promise<boolean> {
    const User = getUserModel();
    const lock = {
      _id: guest._id,
      ...guestIdentity,
      ...tenantFilter(guest),
      guestClaimedBy: null,
      guestCleanupStartedAt: guest.guestCleanupStartedAt,
    };
    try {
      await onClaimed?.(guest);
      await deleteOwnedRecords(guest, historyCollections);
      await deleteOwnedRecords(guest, auxiliaryCollections);
      const result = await User.deleteOne(lock);
      return result.deletedCount === 1;
    } catch (error) {
      await User.updateOne(lock, { $set: { guestCleanupStartedAt: new Date(0) } });
      throw error;
    }
  }

  const availableCleanupLock = (now: Date): FilterQuery<IUser> => ({
    $or: [
      { guestCleanupStartedAt: null },
      { guestCleanupStartedAt: { $lte: new Date(now.getTime() - CLEANUP_LEASE_MS) } },
    ],
  });

  /** Deletes only unclaimed guest identities, including sessions issued before an error. */
  async function deleteGuestData(guestId: string | Types.ObjectId): Promise<boolean> {
    if (!validId(guestId)) {
      return false;
    }
    const now = new Date();
    const guest = await getUserModel()
      .findOneAndUpdate(
        {
          _id: guestId,
          ...guestIdentity,
          guestClaimedBy: null,
          ...availableCleanupLock(now),
        },
        {
          $set: { guestCleanupStartedAt: now, guestExpiresAt: now },
          $unset: { expiresAt: '' },
        },
        { new: true },
      )
      .lean<IUser>();
    return guest ? cleanClaimedGuest(guest) : false;
  }

  /** Processes a bounded batch; expired, claimed guests remain available for migration retry. */
  async function sweepExpiredGuests(
    limit = 100,
    onClaimed?: (guest: IUser) => Promise<void>,
  ): Promise<number> {
    if (!Number.isFinite(limit) || limit < 1) {
      return 0;
    }
    const User = getUserModel();
    const now = new Date();
    const filter: FilterQuery<IUser> = {
      ...guestIdentity,
      guestExpiresAt: { $lte: now },
      guestClaimedBy: null,
      ...availableCleanupLock(now),
    };
    const candidates = await User.find({
      ...filter,
      ...(cleanupCursor ? { _id: { $gt: cleanupCursor } } : {}),
    })
      .sort({ _id: 1 })
      .limit(Math.floor(limit))
      .lean<IUser[]>();
    if (!candidates.length) {
      cleanupCursor = undefined;
      return 0;
    }

    let deleted = 0;
    for (const candidate of candidates) {
      cleanupCursor = candidate._id;
      try {
        const guest = await User.findOneAndUpdate(
          { ...filter, _id: candidate._id, ...tenantFilter(candidate) },
          { $set: { guestCleanupStartedAt: new Date() }, $unset: { expiresAt: '' } },
          { new: true },
        ).lean<IUser>();
        if (guest && (await cleanClaimedGuest(guest, onClaimed))) {
          deleted++;
        }
      } catch (error) {
        logger.error('[sweepExpiredGuests] Failed source cleanup', {
          guestId: candidate._id.toString(),
          error,
        });
      }
    }
    return deleted;
  }

  /** Finishes expired claims for their original target even after the guest session expires. */
  async function recoverClaimedGuests(
    limit = 100,
    onClaimed?: (guest: IUser) => Promise<void>,
  ): Promise<number> {
    if (!Number.isFinite(limit) || limit < 1) {
      return 0;
    }
    const candidates = await getUserModel()
      .find({
        ...guestIdentity,
        guestExpiresAt: { $lte: new Date() },
        guestClaimedBy: { $exists: true, $ne: null },
        guestCleanupStartedAt: null,
        ...(recoveryCursor ? { _id: { $gt: recoveryCursor } } : {}),
      })
      .sort({ _id: 1 })
      .limit(Math.floor(limit))
      .lean<IUser[]>();
    if (!candidates.length) {
      recoveryCursor = undefined;
      return 0;
    }

    let recovered = 0;
    for (const guest of candidates) {
      recoveryCursor = guest._id;
      try {
        if (
          guest.guestClaimedBy &&
          (await migrateGuestData(
            guest._id,
            guest.guestClaimedBy,
            onClaimed ? () => onClaimed(guest) : undefined,
          ))
        ) {
          recovered++;
        }
      } catch (error) {
        logger.error('[recoverClaimedGuests] Failed source recovery', {
          guestId: guest._id.toString(),
          error,
        });
      }
    }
    return recovered;
  }

  return {
    getGuestUser,
    migrateGuestData,
    deleteGuestData,
    sweepExpiredGuests,
    recoverClaimedGuests,
    acquireGuestRequest,
    releaseGuestRequest,
    waitForGuestRequests,
  };
}

export type GuestMethods = ReturnType<typeof createGuestMethods>;
