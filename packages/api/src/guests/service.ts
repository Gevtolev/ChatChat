import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import { SystemRoles } from 'librechat-data-provider';
import { logger, runAsSystem } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { AppConfig, BalanceConfig, CreateUserRequest, IUser } from '@librechat/data-schemas';
import type { GetAppConfigOptions } from '~/app/service';
import type { ServerRequest } from '~/types/http';
import { isEnabled } from '~/utils/common';
import type { GuestSweepDeps } from './sweep';

const SAFE_USER_FIELDS =
  '_id name username email emailVerified avatar role provider plugins twoFactorEnabled termsAccepted ' +
  'personalization favorites skillStates createdAt updatedAt tenantId guestExpiresAt';

export type GuestRecord = Pick<IUser, '_id' | 'email' | 'provider'> &
  Partial<
    Pick<
      IUser,
      | 'id'
      | 'name'
      | 'username'
      | 'avatar'
      | 'role'
      | 'emailVerified'
      | 'plugins'
      | 'twoFactorEnabled'
      | 'termsAccepted'
      | 'personalization'
      | 'favorites'
      | 'skillStates'
      | 'createdAt'
      | 'updatedAt'
      | 'tenantId'
      | 'expiresAt'
    >
  > & {
    guestExpiresAt?: Date;
    guestClaimedBy?: Types.ObjectId;
    guestCleanupStartedAt?: Date;
  };

export interface GuestSession {
  _id: Types.ObjectId;
  user: Types.ObjectId;
  expiration: Date;
}

export interface GuestDbMethods {
  createUser: (
    data: CreateUserRequest,
    balanceConfig?: BalanceConfig,
    disableTTL?: boolean,
    returnUser?: boolean,
  ) => Promise<Types.ObjectId | Partial<IUser>>;
  getUserById: (
    userId: string,
    fieldsToSelect?: string | string[] | null,
  ) => Promise<GuestRecord | null>;
  getGuestUser: (userId: string | Types.ObjectId) => Promise<GuestRecord | null>;
  findSession: (
    params: { userId: string; refreshToken?: string; sessionId?: string },
    options?: { lean?: boolean },
  ) => Promise<GuestSession | null>;
  deleteGuestData: (userId: string | Types.ObjectId) => Promise<boolean>;
  migrateGuestData: (
    guestId: string | Types.ObjectId,
    targetId: string | Types.ObjectId,
    onClaimed?: () => Promise<void>,
  ) => Promise<boolean>;
  sweepExpiredGuests: GuestSweepDeps['sweepExpiredGuests'];
  recoverClaimedGuests: GuestSweepDeps['recoverClaimedGuests'];
}

export interface GuestAuthServices {
  setAuthTokens: (
    userId: string,
    res: Response,
    session?: GuestSession | null,
    req?: ServerRequest | null,
  ) => Promise<string>;
  getAppConfig: (options?: GetAppConfigOptions) => Promise<AppConfig>;
  checkSessionAccess?: (req: ServerRequest, res: Response, user: GuestPublicUser) => Promise<void>;
  prepareGuestMigration?: (guestId: string, tenantId?: string) => Promise<void>;
}

export type GuestDeps = GuestDbMethods & GuestAuthServices & GuestSweepDeps;

export type GuestPublicUser = Omit<
  GuestRecord,
  'guestClaimedBy' | 'guestCleanupStartedAt' | 'expiresAt'
> & {
  id: string;
};

export interface GuestSessionResult {
  token: string;
  user: GuestPublicUser;
}

export const guestOAuthSessionProof = Symbol('guestOAuthSessionProof');

export type GuestOAuthRequest = ServerRequest & {
  [guestOAuthSessionProof]?: { userId: string; sessionId: string; refreshToken: string };
};

export class GuestSessionError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
  ) {
    super(code);
    this.name = 'GuestSessionError';
  }
}

export function buildGuestDeps(db: GuestDbMethods, services: GuestAuthServices): GuestDeps {
  return {
    createUser: db.createUser,
    getUserById: db.getUserById,
    getGuestUser: db.getGuestUser,
    findSession: db.findSession,
    deleteGuestData: db.deleteGuestData,
    migrateGuestData: db.migrateGuestData,
    sweepExpiredGuests: db.sweepExpiredGuests,
    recoverClaimedGuests: db.recoverClaimedGuests,
    setAuthTokens: services.setAuthTokens,
    getAppConfig: services.getAppConfig,
    checkSessionAccess: services.checkSessionAccess,
    prepareGuestMigration: services.prepareGuestMigration,
    runAsSystem,
    logger,
  };
}

function invalidSession(): GuestSessionError {
  return new GuestSessionError('INVALID_GUEST_SESSION', 401);
}

function getRefreshCookie(req: ServerRequest): string | undefined {
  for (const cookie of (req.headers.cookie ?? '').split(';')) {
    const separator = cookie.indexOf('=');
    if (separator < 0 || cookie.slice(0, separator).trim() !== 'refreshToken') continue;
    try {
      return decodeURIComponent(cookie.slice(separator + 1).trim());
    } catch {
      throw invalidSession();
    }
  }
}

function authenticatedRefreshUserId(req: ServerRequest): string | undefined {
  const refreshToken = getRefreshCookie(req);
  if (refreshToken == null) return;
  const secret = process.env.JWT_REFRESH_SECRET;
  if (!secret) throw new Error('JWT_REFRESH_SECRET is required');
  try {
    const payload = jwt.verify(refreshToken, secret, { algorithms: ['HS256'] });
    if (
      typeof payload === 'string' ||
      typeof payload.id !== 'string' ||
      !Types.ObjectId.isValid(payload.id)
    ) {
      throw invalidSession();
    }
    return payload.id;
  } catch {
    throw invalidSession();
  }
}

async function resolveRefreshSession(
  req: ServerRequest,
  deps: GuestDeps,
): Promise<{ userId: string; session: GuestSession } | undefined> {
  const userId = authenticatedRefreshUserId(req);
  if (!userId) return;
  const refreshToken = getRefreshCookie(req)!;
  const session = await deps.findSession({ userId, refreshToken }, { lean: false });
  if (
    !session ||
    session.user.toString() !== userId ||
    session.expiration.getTime() <= Date.now()
  ) {
    throw invalidSession();
  }
  return { userId, session };
}

async function resolveUser(userId: string, deps: GuestDeps): Promise<GuestRecord> {
  const user = await deps.getUserById(userId, SAFE_USER_FIELDS);
  if (!user) throw invalidSession();
  if (user.provider !== 'anonymous' && user.role !== SystemRoles.GUEST) return user;
  const guest = await deps.getGuestUser(userId);
  if (!guest || !guest.guestExpiresAt || guest.guestExpiresAt.getTime() <= Date.now()) {
    throw invalidSession();
  }
  return guest;
}

function publicUser(user: GuestRecord): GuestPublicUser {
  return {
    _id: user._id,
    id: user._id.toString(),
    name: user.name ?? '',
    username: user.username ?? '',
    email: user.email,
    emailVerified: user.emailVerified,
    avatar: user.avatar ?? '',
    provider: user.provider,
    role: user.role ?? SystemRoles.USER,
    plugins: user.plugins,
    twoFactorEnabled: user.twoFactorEnabled,
    termsAccepted: user.termsAccepted,
    personalization: user.personalization,
    favorites: user.favorites,
    skillStates: user.skillStates,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    tenantId: user.tenantId,
    guestExpiresAt: user.guestExpiresAt,
  };
}

export async function createGuestSession(
  req: ServerRequest,
  res: Response,
  deps: GuestDeps,
): Promise<GuestSessionResult> {
  if (!isEnabled(process.env.ALLOW_ANONYMOUS_ACCESS ?? 'true')) {
    throw new GuestSessionError('ANONYMOUS_ACCESS_DISABLED', 403);
  }

  if (req.user) {
    const user = await resolveUser(req.user._id.toString(), deps);
    const bearer = req.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
    if (!bearer) throw invalidSession();
    const safeUser = publicUser(user);
    await deps.checkSessionAccess?.(req, res, safeUser);
    return { token: bearer, user: safeUser };
  }

  const existing = await resolveRefreshSession(req, deps);
  if (existing) {
    const user = await resolveUser(existing.userId, deps);
    const safeUser = publicUser(user);
    await deps.checkSessionAccess?.(req, res, safeUser);
    const token = await deps.setAuthTokens(existing.userId, res, existing.session, req);
    return { token, user: safeUser };
  }

  const data: CreateUserRequest & { guestExpiresAt: Date } = {
    name: 'Guest',
    email: `anon-${randomUUID()}@chatchat.anonymous`,
    provider: 'anonymous',
    role: SystemRoles.GUEST,
    guestExpiresAt: new Date(Date.now() + 604800000),
  };
  const created = await deps.createUser(data, undefined, true, true);
  if (created instanceof Types.ObjectId || !created._id) {
    throw new Error('createUser did not return the guest identity');
  }
  const userId = created._id.toString();
  try {
    const user = await resolveUser(userId, deps);
    const safeUser = publicUser(user);
    await deps.checkSessionAccess?.(req, res, safeUser);
    const token = await deps.setAuthTokens(userId, res, null, req);
    return { token, user: safeUser };
  } catch (error) {
    if (!res.headersSent) {
      res.clearCookie('refreshToken');
      res.clearCookie('token_provider');
    }
    try {
      await deps.deleteGuestData(userId);
    } catch (cleanupError) {
      deps.logger.error(
        '[createGuestSession] Failed to remove an unissued guest:',
        cleanupError instanceof Error ? cleanupError : new Error(String(cleanupError)),
      );
    }
    throw error;
  }
}

export async function migrateGuestSession(
  req: ServerRequest,
  targetId: string,
  deps: GuestDeps,
): Promise<boolean> {
  let userId: string | undefined;
  try {
    userId = authenticatedRefreshUserId(req);
  } catch (error) {
    if (error instanceof GuestSessionError) return false;
    throw error;
  }
  if (!userId || userId === targetId) return false;
  const refreshToken = getRefreshCookie(req)!;
  let session = await deps.findSession({ userId, refreshToken }, { lean: false });
  const proof = (req as GuestOAuthRequest)[guestOAuthSessionProof];
  if (!session && proof?.userId === userId && proof.refreshToken === refreshToken) {
    session = await deps.findSession({ userId, sessionId: proof.sessionId }, { lean: false });
  }
  const guest = await deps.getUserById(
    userId,
    `${SAFE_USER_FIELDS} guestClaimedBy guestCleanupStartedAt`,
  );
  if (guest?.provider !== 'anonymous' || guest.role !== SystemRoles.GUEST) return false;
  const liveSession =
    session?.user.toString() === userId && session.expiration.getTime() > Date.now();
  const resumingClaim =
    guest.guestClaimedBy?.toString() === targetId && !guest.guestCleanupStartedAt;
  if (!liveSession && !resumingClaim) return false;
  const prepare = deps.prepareGuestMigration;
  const sourceId = userId;
  return deps.migrateGuestData(
    sourceId,
    targetId,
    prepare ? () => prepare(sourceId, guest.tenantId) : undefined,
  );
}
