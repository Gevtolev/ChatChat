import { createHash } from 'crypto';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import { DEFAULT_OAUTH_STATE_TTL_MS, SystemRoles } from 'librechat-data-provider';
import { shouldUseSecureCookie } from '~/oauth/csrf';
import type { Request, RequestHandler, Response } from 'express';
import type { GuestDbMethods, GuestAuthServices } from './service';
import { guestOAuthSessionProof } from './service';
import type { GuestOAuthRequest } from './service';

export type GuestOAuthDeps = Pick<GuestDbMethods, 'findSession' | 'getGuestUser' | 'getUserById'> &
  Pick<GuestAuthServices, 'getAppConfig'>;

const HANDOFF_PURPOSE = 'librechat:guest-oauth-handoff';
const stateDigest = (state: string) => createHash('sha256').update(state).digest('base64url');

function readCookie(req: Request, name: string): string | undefined {
  const parsed = req.cookies as Record<string, string> | undefined;
  if (parsed?.[name]) return parsed[name];
  for (const pair of (req.headers.cookie ?? '').split(';')) {
    const separator = pair.indexOf('=');
    if (separator < 0 || pair.slice(0, separator).trim() !== name) continue;
    try {
      return decodeURIComponent(pair.slice(separator + 1).trim());
    } catch {
      return;
    }
  }
}

function verifyRefreshUserId(token: string, secret: string): string | undefined {
  try {
    const payload = jwt.verify(token, secret, { algorithms: ['HS256'] });
    if (
      typeof payload !== 'string' &&
      typeof payload.id === 'string' &&
      Types.ObjectId.isValid(payload.id)
    ) {
      return payload.id;
    }
  } catch {
    /* Invalid credentials are not preserved across the OAuth redirect. */
  }
}

export function createGuestOAuthMiddleware(
  provider: string,
  deps: GuestOAuthDeps,
  options: { secureCookie?: boolean } = {},
): { preserve: RequestHandler; restore: RequestHandler } {
  const secure = options.secureCookie ?? shouldUseSecureCookie();
  const prefix = `${secure ? '__Host-' : ''}guest_oauth_${provider}.`;
  const cookieOptions = { httpOnly: true, secure, sameSite: 'lax' as const, path: '/' };

  const preserve: RequestHandler = async (req, res, next) => {
    try {
      const token = readCookie(req, 'refreshToken');
      if (!token) {
        next();
        return;
      }
      const secret = process.env.JWT_REFRESH_SECRET;
      if (!secret) throw new Error('JWT_REFRESH_SECRET is required');
      const userId = verifyRefreshUserId(token, secret);
      if (!userId) {
        next();
        return;
      }
      const session = await deps.findSession({ userId, refreshToken: token }, { lean: true });
      const guest = await deps.getGuestUser(userId);
      const liveGuest =
        guest && session?.user.toString() === userId && session.expiration.getTime() > Date.now();
      const claimed = !liveGuest
        ? await deps.getUserById(userId, '_id provider role guestClaimedBy guestCleanupStartedAt')
        : null;
      const retryingGuest =
        claimed?.provider === 'anonymous' &&
        claimed.role === SystemRoles.GUEST &&
        claimed.guestClaimedBy &&
        !claimed.guestCleanupStartedAt;
      if (!liveGuest && !retryingGuest) {
        next();
        return;
      }
      const config = await deps.getAppConfig({ baseOnly: true });
      const maxAge = config.registration?.oauthStateTtlMs ?? DEFAULT_OAUTH_STATE_TTL_MS;
      const setHeader = res.setHeader.bind(res);
      res.setHeader = ((name: string, value: number | string | readonly string[]) => {
        if (name.toLowerCase() !== 'location' || typeof value !== 'string') {
          return setHeader(name, value);
        }
        const state = new URL(
          value,
          process.env.DOMAIN_SERVER ?? 'http://localhost',
        ).searchParams.get('state');
        if (state) {
          const digest = stateDigest(state);
          const handoff = jwt.sign(
            {
              purpose: HANDOFF_PURPOSE,
              provider,
              state: digest,
              refreshToken: token,
              ...(liveGuest && session && { sessionId: session._id.toString() }),
            },
            secret,
            {
              algorithm: 'HS256',
              expiresIn: Math.ceil(maxAge / 1000),
            },
          );
          res.cookie(`${prefix}${digest}`, handoff, { ...cookieOptions, maxAge });
        }
        return setHeader(name, value);
      }) as Response['setHeader'];
      next();
    } catch (error) {
      next(error);
    }
  };

  /** Mounted after Passport has verified state and resolved the registered identity. */
  const restore: RequestHandler = (req, res, next) => {
    if (!req.user || typeof req.query.state !== 'string') {
      next();
      return;
    }
    const digest = stateDigest(req.query.state);
    const name = `${prefix}${digest}`;
    const handoff = readCookie(req, name);
    if (!handoff) {
      next();
      return;
    }
    res.clearCookie(name, cookieOptions);
    try {
      const secret = process.env.JWT_REFRESH_SECRET;
      if (!secret) throw new Error('JWT_REFRESH_SECRET is required');
      const payload = jwt.verify(handoff, secret, { algorithms: ['HS256'] });
      if (
        typeof payload !== 'string' &&
        payload.purpose === HANDOFF_PURPOSE &&
        payload.provider === provider &&
        payload.state === digest &&
        typeof payload.refreshToken === 'string' &&
        verifyRefreshUserId(payload.refreshToken, secret)
      ) {
        const remaining = (req.headers.cookie ?? '')
          .split(';')
          .filter((pair) => pair.split('=')[0].trim() !== 'refreshToken');
        req.headers.cookie = [
          ...remaining,
          `refreshToken=${encodeURIComponent(payload.refreshToken)}`,
        ].join('; ');
        req.cookies = { ...req.cookies, refreshToken: payload.refreshToken };
        const userId = verifyRefreshUserId(payload.refreshToken, secret)!;
        if (typeof payload.sessionId === 'string' && Types.ObjectId.isValid(payload.sessionId)) {
          (req as GuestOAuthRequest)[guestOAuthSessionProof] = {
            userId,
            sessionId: payload.sessionId,
            refreshToken: payload.refreshToken,
          };
        }
      }
    } catch {
      /* The registered login can continue without an invalid guest handoff. */
    }
    next();
  };
  return { preserve, restore };
}
