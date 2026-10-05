import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import type { Response } from 'express';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types/http';
import {
  buildGuestDeps,
  createGuestSession,
  GuestSessionError,
  migrateGuestSession,
} from './service';
import type { GuestDbMethods, GuestRecord, GuestSession } from './service';

jest.mock('@librechat/data-schemas', () => ({
  logger: { error: jest.fn() },
  runAsSystem: <T>(fn: () => Promise<T>) => fn(),
}));

const GUEST_ID = '507f1f77bcf86cd799439011';
const ACCOUNT_ID = '507f1f77bcf86cd799439012';
const SESSION_ID = '507f1f77bcf86cd799439013';
const SECRET = 'guest-unit-test-refresh-secret';

function request(headers: ServerRequest['headers'] = {}): ServerRequest {
  return { headers } as ServerRequest;
}

function fixture() {
  const users = new Map<string, GuestRecord>();
  const sessions = new Map<string, GuestSession>();
  const cookies = new Map<string, string>();
  let issuedSessions = 0;
  let creates = 0;
  let migration: { source: string; target: string } | undefined;
  let issuanceFailure = false;
  let cleanupFailure = false;
  const createCalls: Array<{ disableTTL?: boolean; returnUser?: boolean; balance?: object }> = [];
  const projections: Array<string | string[] | null | undefined> = [];
  const db: GuestDbMethods = {
    createUser: async (data, balance, disableTTL, returnUser) => {
      creates++;
      createCalls.push({ disableTTL, returnUser, balance });
      const user: GuestRecord = {
        ...data,
        _id: new Types.ObjectId(GUEST_ID),
        provider: data.provider ?? 'anonymous',
      };
      users.set(GUEST_ID, user);
      return user;
    },
    getUserById: async (id, projection) => {
      projections.push(projection);
      return users.get(id) ?? null;
    },
    getGuestUser: async (id) => {
      const user = users.get(id.toString());
      if (
        user?.provider !== 'anonymous' ||
        user.role !== 'GUEST' ||
        !user.guestExpiresAt ||
        user.guestExpiresAt <= new Date() ||
        user.guestClaimedBy ||
        user.guestCleanupStartedAt
      ) {
        return null;
      }
      return user;
    },
    findSession: async ({ userId, refreshToken }) => {
      const session = refreshToken ? sessions.get(refreshToken) : undefined;
      return session?.user.toString() === userId ? session : null;
    },
    deleteGuestData: async (id) => {
      if (cleanupFailure) throw new Error('cleanup unavailable');
      users.delete(id.toString());
      for (const [token, session] of sessions) {
        if (session.user.toString() === id.toString()) sessions.delete(token);
      }
      return true;
    },
    migrateGuestData: async (source, target) => {
      migration = { source: source.toString(), target: target.toString() };
      return true;
    },
    sweepExpiredGuests: async () => 0,
    recoverClaimedGuests: async () => 0,
  };
  const res = {
    cookie: (name: string, value: string) => cookies.set(name, value),
    clearCookie: (name: string) => cookies.delete(name),
  } as unknown as Response;
  const deps = buildGuestDeps(db, {
    getAppConfig: async () => ({}) as AppConfig,
    setAuthTokens: async (id, response, existing) => {
      if (!existing) issuedSessions++;
      const refreshToken = jwt.sign({ id }, SECRET, { expiresIn: '7d' });
      sessions.set(refreshToken, {
        _id: new Types.ObjectId(SESSION_ID),
        user: new Types.ObjectId(id),
        expiration: new Date(Date.now() + 604800000),
      });
      response.cookie('refreshToken', refreshToken);
      response.cookie('token_provider', 'librechat');
      if (issuanceFailure) throw new Error('issuance failed');
      return 'issued-access-token';
    },
  });
  const addUser = (
    id: string,
    overrides: Partial<GuestRecord> & Partial<IUser> = {},
  ): GuestRecord => {
    const user: GuestRecord = {
      _id: new Types.ObjectId(id),
      name: 'Guest',
      email: 'anon@example.com',
      provider: 'anonymous',
      role: 'GUEST',
      guestExpiresAt: new Date(Date.now() + 604800000),
      ...overrides,
    };
    users.set(id, user);
    return user;
  };
  const addSession = (id: string, secret = SECRET, expiration = new Date(Date.now() + 3600000)) => {
    const token = jwt.sign({ id }, secret, { expiresIn: '1h' });
    sessions.set(token, {
      _id: new Types.ObjectId(SESSION_ID),
      user: new Types.ObjectId(id),
      expiration,
    });
    return request({ cookie: `other=1; refreshToken=${encodeURIComponent(token)}` });
  };
  return {
    db,
    deps,
    res,
    users,
    sessions,
    cookies,
    createCalls,
    projections,
    addUser,
    addSession,
    failIssuance: () => {
      issuanceFailure = true;
    },
    failCleanup: () => {
      cleanupFailure = true;
    },
    get created() {
      return creates;
    },
    get issued() {
      return issuedSessions;
    },
    get migration() {
      return migration;
    },
  };
}

describe('guest sessions', () => {
  const previousAnonymous = process.env.ALLOW_ANONYMOUS_ACCESS;
  const previousSecret = process.env.JWT_REFRESH_SECRET;

  beforeEach(() => {
    delete process.env.ALLOW_ANONYMOUS_ACCESS;
    process.env.JWT_REFRESH_SECRET = SECRET;
  });

  afterAll(() => {
    if (previousAnonymous == null) delete process.env.ALLOW_ANONYMOUS_ACCESS;
    else process.env.ALLOW_ANONYMOUS_ACCESS = previousAnonymous;
    if (previousSecret == null) delete process.env.JWT_REFRESH_SECRET;
    else process.env.JWT_REFRESH_SECRET = previousSecret;
  });

  test('creates a seven-day guest without the user TTL or starter balance', async () => {
    const f = fixture();
    const before = Date.now();
    const result = await createGuestSession(request(), f.res, f.deps);

    expect(result.token).toBe('issued-access-token');
    expect(result.user).toMatchObject({ id: GUEST_ID, provider: 'anonymous', role: 'GUEST' });
    expect(result.user.email).toMatch(/^anon-[a-f0-9-]+@chatchat\.anonymous$/);
    const stored = f.users.get(GUEST_ID)!;
    expect(stored.guestExpiresAt!.getTime()).toBeGreaterThanOrEqual(before + 604800000);
    expect(stored.guestExpiresAt!.getTime()).toBeLessThanOrEqual(Date.now() + 604800000);
    expect(stored.expiresAt).toBeUndefined();
    expect(f.createCalls).toEqual([{ balance: undefined, disableTTL: true, returnUser: true }]);
    expect(f.issued).toBe(1);
  });

  test('disabled anonymous access refuses creation', async () => {
    process.env.ALLOW_ANONYMOUS_ACCESS = 'false';
    const f = fixture();
    await expect(createGuestSession(request(), f.res, f.deps)).rejects.toMatchObject({
      status: 403,
      code: 'ANONYMOUS_ACCESS_DISABLED',
    });
    expect(f.created).toBe(0);
  });

  test('authenticated registered users retain their bearer and session', async () => {
    const f = fixture();
    const user = f.addUser(ACCOUNT_ID, { provider: 'openid', role: 'USER' });
    const req = request({ authorization: 'Bearer registered-access-token' });
    req.user = user as IUser;
    const result = await createGuestSession(req, f.res, f.deps);
    expect(result.token).toBe('registered-access-token');
    expect(result.user.id).toBe(ACCOUNT_ID);
    expect(f.created).toBe(0);
    expect(f.issued).toBe(0);
    expect(f.cookies.size).toBe(0);
  });

  test('authenticated live guests retain their bearer without resetting the trial', async () => {
    const f = fixture();
    const req = request({ authorization: 'Bearer guest-access-token' });
    req.user = f.addUser(GUEST_ID) as IUser;
    const result = await createGuestSession(req, f.res, f.deps);
    expect(result.token).toBe('guest-access-token');
    expect(result.user.id).toBe(GUEST_ID);
    expect(f.created).toBe(0);
    expect(f.issued).toBe(0);
  });

  test('a stale authenticated guest cannot bypass the lifecycle expiry check', async () => {
    const f = fixture();
    const req = request({ authorization: 'Bearer guest-access-token' });
    req.user = f.addUser(GUEST_ID, { guestExpiresAt: new Date(0) }) as IUser;
    await expect(createGuestSession(req, f.res, f.deps)).rejects.toMatchObject({ status: 401 });
    expect(f.created).toBe(0);
    expect(f.issued).toBe(0);
  });

  test('refreshing a live guest resumes the same identity without a new session', async () => {
    const f = fixture();
    f.addUser(GUEST_ID);
    const result = await createGuestSession(f.addSession(GUEST_ID), f.res, f.deps);
    expect(result.user.id).toBe(GUEST_ID);
    expect(f.created).toBe(0);
    expect(f.issued).toBe(0);
  });

  test('refreshing a registered session never replaces it with a guest', async () => {
    const f = fixture();
    f.addUser(ACCOUNT_ID, { provider: 'local', role: 'USER' });
    const result = await createGuestSession(f.addSession(ACCOUNT_ID), f.res, f.deps);
    expect(result.user).toMatchObject({ id: ACCOUNT_ID, provider: 'local', role: 'USER' });
    expect(f.created).toBe(0);
    expect(f.issued).toBe(0);
  });

  test.each(['guest-refresh', 'account-refresh', 'guest-bearer', 'account-bearer', 'new'])(
    'access denial prevents a session response or token issuance for %s',
    async (identity) => {
      const f = fixture();
      const account = identity.startsWith('account');
      const userId = account ? ACCOUNT_ID : GUEST_ID;
      const user =
        identity === 'new'
          ? undefined
          : f.addUser(userId, account ? { provider: 'local', role: 'USER' } : {});
      const req = identity.endsWith('refresh') ? f.addSession(userId) : request();
      if (identity.endsWith('bearer')) {
        req.user = user as IUser;
        req.headers.authorization = 'Bearer existing-access-token';
      }
      const services = {
        setAuthTokens: f.deps.setAuthTokens,
        getAppConfig: f.deps.getAppConfig,
        checkSessionAccess: async () => {
          throw new GuestSessionError('SESSION_ACCESS_DENIED', 403);
        },
      };
      const deps = buildGuestDeps(f.db, services);

      await expect(createGuestSession(req, f.res, deps)).rejects.toMatchObject({
        status: 403,
        code: 'SESSION_ACCESS_DENIED',
      });
      expect(f.cookies.size).toBe(0);
      expect(f.issued).toBe(0);
      expect(f.created).toBe(identity === 'new' ? 1 : 0);
      if (identity === 'new') expect(f.users.size).toBe(0);
    },
  );

  test('awaits access approval with the live safe identity before rotating refresh cookies', async () => {
    const f = fixture();
    f.addUser(ACCOUNT_ID, {
      name: 'Live Account',
      provider: 'local',
      role: 'USER',
      password: 'secret-password',
      totpSecret: 'secret-totp',
      guestClaimedBy: new Types.ObjectId(GUEST_ID),
    });
    const req = f.addSession(ACCOUNT_ID);
    let approve!: () => void;
    let entered!: () => void;
    const approval = new Promise<void>((resolve) => {
      approve = resolve;
    });
    const accessEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const services = {
      setAuthTokens: f.deps.setAuthTokens,
      getAppConfig: f.deps.getAppConfig,
      checkSessionAccess: async (accessReq: ServerRequest, accessRes: Response, user: object) => {
        expect(accessReq).toBe(req);
        expect(accessRes).toBe(f.res);
        expect(user).toMatchObject({ id: ACCOUNT_ID, name: 'Live Account', role: 'USER' });
        expect(user).not.toHaveProperty('password');
        expect(user).not.toHaveProperty('totpSecret');
        expect(user).not.toHaveProperty('guestClaimedBy');
        entered();
        await approval;
      },
    };
    const pending = createGuestSession(req, f.res, buildGuestDeps(f.db, services));
    try {
      const first = await Promise.race([
        accessEntered.then(() => 'access-check'),
        pending.then(() => 'session-issued'),
      ]);
      expect(first).toBe('access-check');
      expect(f.cookies.size).toBe(0);
      approve();
      const result = await pending;
      expect(result.user.id).toBe(ACCOUNT_ID);
      expect(f.cookies.get('refreshToken')).toBeDefined();
    } finally {
      approve();
      await pending;
    }
  });

  test.each([
    { guestExpiresAt: new Date(0) },
    { guestClaimedBy: new Types.ObjectId(ACCOUNT_ID) },
    { guestCleanupStartedAt: new Date() },
  ])('refuses an unavailable guest without resetting identity: %j', async (overrides) => {
    const f = fixture();
    f.addUser(GUEST_ID, overrides);
    await expect(createGuestSession(f.addSession(GUEST_ID), f.res, f.deps)).rejects.toMatchObject({
      status: 401,
    });
    expect(f.created).toBe(0);
    expect(f.issued).toBe(0);
  });

  test('rejects a forged refresh token even when its hash has a stored session', async () => {
    const f = fixture();
    f.addUser(GUEST_ID);
    await expect(
      createGuestSession(f.addSession(GUEST_ID, 'wrong-secret'), f.res, f.deps),
    ).rejects.toMatchObject({ status: 401 });
    expect(f.created).toBe(0);
    expect(f.issued).toBe(0);
  });

  test('rejects a session expired in the database', async () => {
    const f = fixture();
    f.addUser(GUEST_ID);
    await expect(
      createGuestSession(f.addSession(GUEST_ID, SECRET, new Date(0)), f.res, f.deps),
    ).rejects.toMatchObject({ status: 401 });
    expect(f.created).toBe(0);
  });

  test('does not create a fresh identity when an existing-session lookup fails', async () => {
    const f = fixture();
    f.addUser(GUEST_ID);
    const req = f.addSession(GUEST_ID);
    f.deps.findSession = async () => {
      throw new Error('database unavailable');
    };
    await expect(createGuestSession(req, f.res, f.deps)).rejects.toThrow('database unavailable');
    expect(f.created).toBe(0);
  });

  test('cleans up the just-created guest, session, and cookies on token issuance failure', async () => {
    const f = fixture();
    f.failIssuance();
    await expect(createGuestSession(request(), f.res, f.deps)).rejects.toThrow('issuance failed');
    expect(f.users.size).toBe(0);
    expect(f.sessions.size).toBe(0);
    expect(f.cookies.size).toBe(0);
  });

  test('preserves the issuance error when cleanup also fails', async () => {
    const f = fixture();
    f.failIssuance();
    f.failCleanup();
    await expect(createGuestSession(request(), f.res, f.deps)).rejects.toThrow('issuance failed');
    expect(f.cookies.size).toBe(0);
  });

  test('uses a safe projection and never returns credential or internal lock fields', async () => {
    const f = fixture();
    f.addUser(ACCOUNT_ID, {
      provider: 'local',
      role: 'USER',
      password: 'secret',
      totpSecret: 'totp',
      pendingTotpSecret: 'pending',
      backupCodes: [{ codeHash: 'secret', used: false }],
      federatedTokens: { refresh_token: 'federated-secret' },
      openidTokens: { refresh_token: 'openid-secret' },
    });
    const result = await createGuestSession(f.addSession(ACCOUNT_ID), f.res, f.deps);
    expect(f.projections[0]).toEqual(expect.stringContaining('_id'));
    for (const field of [
      'password',
      'totpSecret',
      'pendingTotpSecret',
      'backupCodes',
      'federatedTokens',
      'openidTokens',
      'guestClaimedBy',
      'guestCleanupStartedAt',
    ]) {
      expect(result.user).not.toHaveProperty(field);
    }
    expect(JSON.stringify(result.user)).not.toContain('secret');
  });

  test('migration uses the original authenticated guest cookie after req.user becomes the target', async () => {
    const f = fixture();
    f.addUser(GUEST_ID);
    const target = f.addUser(ACCOUNT_ID, { provider: 'local', role: 'USER' });
    const req = f.addSession(GUEST_ID);
    req.user = target as IUser;
    await expect(migrateGuestSession(req, ACCOUNT_ID, f.deps)).resolves.toBe(true);
    expect(f.migration).toEqual({ source: GUEST_ID, target: ACCOUNT_ID });
    expect(f.cookies.size).toBe(0);
  });

  test('migration permits retry of a same-target claim through the lifecycle lock', async () => {
    const f = fixture();
    f.addUser(GUEST_ID, { guestClaimedBy: new Types.ObjectId(ACCOUNT_ID) });
    await expect(migrateGuestSession(f.addSession(GUEST_ID), ACCOUNT_ID, f.deps)).resolves.toBe(
      true,
    );
    expect(f.migration).toEqual({ source: GUEST_ID, target: ACCOUNT_ID });
  });

  test('resumes a same-target migration after auxiliary cleanup deleted the original session', async () => {
    const f = fixture();
    f.addUser(GUEST_ID, {
      guestClaimedBy: new Types.ObjectId(ACCOUNT_ID),
      guestExpiresAt: new Date(0),
    });
    const req = f.addSession(GUEST_ID);
    f.sessions.clear();
    await expect(migrateGuestSession(req, ACCOUNT_ID, f.deps)).resolves.toBe(true);
    expect(f.migration).toEqual({ source: GUEST_ID, target: ACCOUNT_ID });
  });

  test.each([
    { claim: undefined, target: ACCOUNT_ID },
    { claim: new Types.ObjectId(SESSION_ID), target: ACCOUNT_ID },
  ])(
    'missing sessions never authorize a new or different-target claim: %j',
    async ({ claim, target }) => {
      const f = fixture();
      f.addUser(GUEST_ID, { guestClaimedBy: claim });
      const req = f.addSession(GUEST_ID);
      f.sessions.clear();
      await expect(migrateGuestSession(req, target, f.deps)).resolves.toBe(false);
      expect(f.migration).toBeUndefined();
    },
  );

  test('a forged cookie never resumes a claim whose stored session was removed', async () => {
    const f = fixture();
    f.addUser(GUEST_ID, { guestClaimedBy: new Types.ObjectId(ACCOUNT_ID) });
    const req = f.addSession(GUEST_ID, 'wrong-secret');
    f.sessions.clear();
    await expect(migrateGuestSession(req, ACCOUNT_ID, f.deps)).resolves.toBe(false);
    expect(f.migration).toBeUndefined();
  });

  test('expired refresh credentials cannot resume an otherwise matching claim', async () => {
    const f = fixture();
    f.addUser(GUEST_ID, { guestClaimedBy: new Types.ObjectId(ACCOUNT_ID) });
    const expired = jwt.sign({ id: GUEST_ID }, SECRET, { expiresIn: -1 });
    await expect(
      migrateGuestSession(request({ cookie: `refreshToken=${expired}` }), ACCOUNT_ID, f.deps),
    ).resolves.toBe(false);
    expect(f.migration).toBeUndefined();
  });

  test('cleanup-locked identities cannot resume through a missing-session cookie', async () => {
    const f = fixture();
    f.addUser(GUEST_ID, {
      guestClaimedBy: new Types.ObjectId(ACCOUNT_ID),
      guestCleanupStartedAt: new Date(),
    });
    const req = f.addSession(GUEST_ID);
    f.sessions.clear();
    await expect(migrateGuestSession(req, ACCOUNT_ID, f.deps)).resolves.toBe(false);
    expect(f.migration).toBeUndefined();
  });

  test('migration without a guest session is a harmless no-op', async () => {
    const f = fixture();
    f.addUser(ACCOUNT_ID, { provider: 'local', role: 'USER' });
    await expect(migrateGuestSession(request(), ACCOUNT_ID, f.deps)).resolves.toBe(false);
    await expect(migrateGuestSession(f.addSession(ACCOUNT_ID), ACCOUNT_ID, f.deps)).resolves.toBe(
      false,
    );
    expect(f.migration).toBeUndefined();
  });

  test('migration refuses forged refresh-cookie identity', async () => {
    const f = fixture();
    f.addUser(GUEST_ID);
    await expect(
      migrateGuestSession(f.addSession(GUEST_ID, 'wrong-secret'), ACCOUNT_ID, f.deps),
    ).resolves.toBe(false);
    expect(f.migration).toBeUndefined();
  });

  test('migration propagates storage failures before the login handler overwrites the cookie', async () => {
    const f = fixture();
    f.addUser(GUEST_ID);
    f.deps.migrateGuestData = async () => {
      throw new Error('migration interrupted');
    };
    await expect(migrateGuestSession(f.addSession(GUEST_ID), ACCOUNT_ID, f.deps)).rejects.toThrow(
      'migration interrupted',
    );
    expect(f.users.has(GUEST_ID)).toBe(true);
    expect(f.cookies.size).toBe(0);
  });

  test('migration prepares active guest work only inside the lifecycle claim barrier', async () => {
    const f = fixture();
    f.addUser(GUEST_ID, { tenantId: 'tenant-1' });
    const sequence: string[] = [];
    const deps = buildGuestDeps(f.db, {
      setAuthTokens: f.deps.setAuthTokens,
      getAppConfig: f.deps.getAppConfig,
      prepareGuestMigration: async (source, tenantId) => {
        expect(source).toBe(GUEST_ID);
        expect(tenantId).toBe('tenant-1');
        sequence.push('drained');
      },
    });
    deps.migrateGuestData = async (_source, _target, onClaimed) => {
      sequence.push('claimed');
      await onClaimed?.();
      sequence.push('transferred');
      return true;
    };
    await expect(migrateGuestSession(f.addSession(GUEST_ID), ACCOUNT_ID, deps)).resolves.toBe(true);
    expect(sequence).toEqual(['claimed', 'drained', 'transferred']);
  });

  test('failed active-work preparation leaves migration transfer unfinished', async () => {
    const f = fixture();
    f.addUser(GUEST_ID);
    let transferred = false;
    const deps = buildGuestDeps(f.db, {
      setAuthTokens: f.deps.setAuthTokens,
      getAppConfig: f.deps.getAppConfig,
      prepareGuestMigration: async () => {
        throw new Error('active work did not drain');
      },
    });
    deps.migrateGuestData = async (_source, _target, onClaimed) => {
      await onClaimed?.();
      transferred = true;
      return true;
    };
    await expect(migrateGuestSession(f.addSession(GUEST_ID), ACCOUNT_ID, deps)).rejects.toThrow(
      'active work did not drain',
    );
    expect(transferred).toBe(false);
  });
});
