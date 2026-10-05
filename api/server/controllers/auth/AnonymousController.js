const { createGuestSession, buildGuestDeps, GuestSessionError } = require('@librechat/api');
const { setAuthTokens } = require('~/server/services/AuthService');
const { getAppConfig } = require('~/server/services/Config');
const checkBan = require('~/server/middleware/checkBan');
const db = require('~/models');

async function checkSessionAccess(req, res, user) {
  req.user = user;
  let allowed = false;
  let accessError;
  await checkBan(req, res, (error) => {
    if (error) accessError = error;
    else allowed = true;
  });
  if (accessError) throw accessError;
  if (!allowed) throw new GuestSessionError('SESSION_ACCESS_DENIED', 403);
}

async function anonymousController(req, res, next) {
  try {
    const session = await createGuestSession(
      req,
      res,
      buildGuestDeps(db, { setAuthTokens, getAppConfig, checkSessionAccess }),
    );
    res.status(200).json(session);
  } catch (error) {
    if (res.headersSent) return;
    if (error.status) {
      res.status(error.status).json({ message: error.message, code: error.code });
      return;
    }
    next(error);
  }
}

module.exports = { anonymousController };
