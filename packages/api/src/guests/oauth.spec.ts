import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Passport, Strategy } from 'passport';
import { Types } from 'mongoose';
import type { AppConfig, ISession } from '@librechat/data-schemas';
import type { Request } from 'express';
import { createOAuthStateStore } from '~/oauth/state';
import { createGuestOAuthMiddleware } from './oauth';
import { buildGuestDeps, migrateGuestSession } from './service';
import type { ServerRequest } from '~/types/http';
import type { GuestOAuthDeps } from './oauth';

interface OAuthHttpResponse {
  headers: { location: string; 'set-cookie'?: string | string[] };
  body: { refreshToken?: string; migrated?: boolean };
}

interface OAuthHttpTest extends PromiseLike<OAuthHttpResponse> {
  set(name: string, value: string): OAuthHttpTest;
  query(params: { state: string }): OAuthHttpTest;
  expect(status: number): OAuthHttpTest;
}

// Keep the test's HTTP boundary typed without a global declaration for the untyped package.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const request = require('supertest') as (app: express.Express) => {
  get(path: string): OAuthHttpTest;
};

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { warn: jest.fn(), error: jest.fn() },
}));

const SECRET = 'guest-handoff-signing-secret';
const GUEST_ID = '507f1f77bcf86cd799439011';
const OTHER_GUEST_ID = '507f1f77bcf86cd799439012';
const realSchemas =
  jest.requireActual<typeof import('@librechat/data-schemas')>('@librechat/data-schemas');

function setup(
  secureCookie = false,
  passportRedirect: boolean | 'native' = false,
  migrationDeps?: Parameters<typeof migrateGuestSession>[2],
) {
  const refreshToken = (id = GUEST_ID) => jwt.sign({ id }, SECRET, { expiresIn: '7d' });
  const deps: GuestOAuthDeps = {
    findSession: async ({ userId }) => ({
      _id: new Types.ObjectId(),
      user: new Types.ObjectId(userId),
      expiration: new Date(Date.now() + 604800000),
    }),
    getGuestUser: async (id) => ({
      _id: new Types.ObjectId(id),
      email: 'anon@invalid.test',
      provider: 'anonymous',
      role: 'GUEST',
      guestExpiresAt: new Date(Date.now() + 604800000),
    }),
    getUserById: async () => null,
    getAppConfig: async () => ({ registration: { oauthStateTtlMs: 120000 } }) as AppConfig,
  };
  const app = express();
  app.use((req, _res, next) => {
    req.cookies = Object.fromEntries(
      (req.headers.cookie ?? '')
        .split(';')
        .filter(Boolean)
        .map((pair) => {
          const separator = pair.indexOf('=');
          return [pair.slice(0, separator).trim(), decodeURIComponent(pair.slice(separator + 1))];
        }),
    );
    next();
  });
  const stateStore = createOAuthStateStore({ provider: 'github', secret: SECRET, secureCookie });
  const middleware = createGuestOAuthMiddleware('github', deps, { secureCookie });
  const nativePassport = new Passport();
  const strategy = new Strategy();
  strategy.authenticate = function (req) {
    stateStore.store(req, (error, state) => {
      if (error) {
        this.error(error);
        return;
      }
      this.redirect(`https://provider.example/authorize?state=${state}`);
    });
  };
  nativePassport.use('github', strategy);
  app.use(nativePassport.initialize());
  const redirectHandler: express.RequestHandler = (req, res, next) => {
    stateStore.store(req, (error, state) => {
      if (error) return next(error);
      const location = `https://provider.example/authorize?state=${state}`;
      if (passportRedirect) {
        res.statusCode = 302;
        res.setHeader('Location', location);
        res.setHeader('Content-Length', '0');
        res.end();
      } else res.redirect(location);
    });
  };
  app.get(
    '/oauth/github',
    middleware.preserve,
    passportRedirect === 'native'
      ? nativePassport.authenticate('github', { session: false })
      : redirectHandler,
  );
  app.get(
    '/oauth/github/callback',
    (req, res, next) => {
      stateStore.verify(req, req.query.state, (error, ok) => {
        if (error) return next(error);
        if (!ok) {
          res.sendStatus(403);
          return;
        }
        req.user = { id: 'target-account' };
        next();
      });
    },
    middleware.restore,
    async (req, res, next) => {
      try {
        const migrated = migrationDeps
          ? await migrateGuestSession(req as ServerRequest, OTHER_GUEST_ID, migrationDeps)
          : undefined;
        res.json({ refreshToken: req.cookies.refreshToken, migrated });
      } catch (error) {
        next(error);
      }
    },
  );
  app.use((error: Error, _req: Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: error.message });
  });
  return { app, deps, refreshToken };
}

function cookies(response: OAuthHttpResponse) {
  return ([] as string[]).concat(response.headers['set-cookie'] ?? []);
}

function callbackCookies(response: OAuthHttpResponse) {
  return cookies(response)
    .map((header) => header.split(';')[0])
    .join('; ');
}

function state(response: OAuthHttpResponse) {
  return new URL(response.headers.location).searchParams.get('state')!;
}

describe('guest OAuth handoff', () => {
  const previousSecret = process.env.JWT_REFRESH_SECRET;
  beforeEach(() => {
    process.env.JWT_REFRESH_SECRET = SECRET;
  });
  afterAll(() => {
    if (previousSecret == null) delete process.env.JWT_REFRESH_SECRET;
    else process.env.JWT_REFRESH_SECRET = previousSecret;
  });

  test('preserves the guest refresh credential through a cross-site OAuth callback', async () => {
    const f = setup();
    const token = f.refreshToken();
    const started = await request(f.app)
      .get('/oauth/github')
      .set('Cookie', `refreshToken=${token}`)
      .expect(302);
    const completed = await request(f.app)
      .get('/oauth/github/callback')
      .query({ state: state(started) })
      .set('Cookie', callbackCookies(started))
      .expect(200);
    expect(completed.body.refreshToken).toBe(token);
    const handoff = cookies(started).find((header) => header.includes('guest_oauth_'));
    expect(handoff).toContain('HttpOnly');
    expect(handoff).toContain('SameSite=Lax');
    expect(handoff).toContain('Max-Age=120');
    expect(handoff).not.toContain('Domain=');
    expect(
      cookies(completed).some(
        (header) => header.includes('guest_oauth_') && header.includes('Expires=Thu, 01 Jan 1970'),
      ),
    ).toBe(true);
  });

  test('preserves a credential when Passport writes the Location header directly', async () => {
    const f = setup(false, true);
    const token = f.refreshToken();
    const started = await request(f.app)
      .get('/oauth/github')
      .set('Cookie', `refreshToken=${token}`)
      .expect(302);
    const completed = await request(f.app)
      .get('/oauth/github/callback')
      .query({ state: state(started) })
      .set('Cookie', callbackCookies(started))
      .expect(200);
    expect(completed.body.refreshToken).toBe(token);
  });

  test('real Passport authentication preserves the guest handoff before its provider redirect', async () => {
    const f = setup(false, 'native');
    const token = f.refreshToken();
    const started = await request(f.app)
      .get('/oauth/github')
      .set('Cookie', `refreshToken=${token}`)
      .expect(302);
    const completed = await request(f.app)
      .get('/oauth/github/callback')
      .query({ state: state(started) })
      .set('Cookie', callbackCookies(started))
      .expect(200);
    expect(completed.body.refreshToken).toBe(token);
  });

  test('secure deployments protect handoff cookies from sibling-domain injection', async () => {
    const f = setup(true);
    const started = await request(f.app)
      .get('/oauth/github')
      .set('Cookie', `refreshToken=${f.refreshToken()}`)
      .expect(302);
    const handoff = cookies(started).find((header) => header.startsWith('__Host-guest_oauth_'));
    expect(handoff).toContain('Secure');
    expect(handoff).toContain('Path=/');
    expect(handoff).not.toContain('Domain=');
  });

  test('concurrent OAuth starts bind distinct guest credentials to their own states', async () => {
    const f = setup();
    const firstToken = f.refreshToken();
    const secondToken = f.refreshToken(OTHER_GUEST_ID);
    const first = await request(f.app)
      .get('/oauth/github')
      .set('Cookie', `refreshToken=${firstToken}`)
      .expect(302);
    const second = await request(f.app)
      .get('/oauth/github')
      .set('Cookie', `refreshToken=${secondToken}`)
      .expect(302);
    const allCookies = `${callbackCookies(first)}; ${callbackCookies(second)}`;
    for (const [flow, token] of [
      [first, firstToken],
      [second, secondToken],
    ] as const) {
      const completed = await request(f.app)
        .get('/oauth/github/callback')
        .query({ state: state(flow) })
        .set('Cookie', allCookies)
        .expect(200);
      expect(completed.body.refreshToken).toBe(token);
    }
  });

  test('a state-mismatched handoff never authenticates a different source', async () => {
    const f = setup();
    const first = await request(f.app)
      .get('/oauth/github')
      .set('Cookie', `refreshToken=${f.refreshToken()}`)
      .expect(302);
    const second = await request(f.app)
      .get('/oauth/github')
      .set('Cookie', `refreshToken=${f.refreshToken(OTHER_GUEST_ID)}`)
      .expect(302);
    const handoff = cookies(first)
      .find((header) => header.includes('guest_oauth_'))!
      .split(';')[0];
    const binding = cookies(second)
      .find((header) => header.includes('oauth_state_'))!
      .split(';')[0];
    const completed = await request(f.app)
      .get('/oauth/github/callback')
      .query({ state: state(second) })
      .set('Cookie', `${binding}; ${handoff}`)
      .expect(200);
    expect(completed.body.refreshToken).toBeUndefined();
  });

  test('failed OAuth state validation leaves the handoff unconsumed', async () => {
    const f = setup();
    const started = await request(f.app)
      .get('/oauth/github')
      .set('Cookie', `refreshToken=${f.refreshToken()}`)
      .expect(302);
    const response = await request(f.app)
      .get('/oauth/github/callback')
      .query({ state: 'invalid' })
      .set('Cookie', callbackCookies(started))
      .expect(403);
    expect(cookies(response)).toHaveLength(0);
  });

  test('registered or unavailable sessions are never copied into guest handoff cookies', async () => {
    const f = setup();
    f.deps.getGuestUser = async () => null;
    const started = await request(f.app)
      .get('/oauth/github')
      .set('Cookie', `refreshToken=${f.refreshToken()}`)
      .expect(302);
    expect(cookies(started).some((header) => header.includes('guest_oauth_'))).toBe(false);
  });

  test('a claimed guest can repeat OAuth after its sessions were removed during partial migration', async () => {
    const f = setup();
    f.deps.getGuestUser = async () => null;
    f.deps.findSession = async () => null;
    f.deps.getUserById = async () => ({
      _id: new Types.ObjectId(GUEST_ID),
      email: 'anon@invalid.test',
      provider: 'anonymous',
      role: 'GUEST',
      guestExpiresAt: new Date(0),
      guestClaimedBy: new Types.ObjectId(OTHER_GUEST_ID),
    });
    const token = f.refreshToken();
    const started = await request(f.app)
      .get('/oauth/github')
      .set('Cookie', `refreshToken=${token}`)
      .expect(302);
    const completed = await request(f.app)
      .get('/oauth/github/callback')
      .query({ state: state(started) })
      .set('Cookie', callbackCookies(started))
      .expect(200);
    expect(completed.body.refreshToken).toBe(token);
  });

  test('cleanup locks prevent OAuth from reviving a claimed guest', async () => {
    const f = setup();
    f.deps.getGuestUser = async () => null;
    f.deps.findSession = async () => null;
    f.deps.getUserById = async () => ({
      _id: new Types.ObjectId(GUEST_ID),
      email: 'anon@invalid.test',
      provider: 'anonymous',
      role: 'GUEST',
      guestClaimedBy: new Types.ObjectId(OTHER_GUEST_ID),
      guestCleanupStartedAt: new Date(),
    });
    const started = await request(f.app)
      .get('/oauth/github')
      .set('Cookie', `refreshToken=${f.refreshToken()}`)
      .expect(302);
    expect(cookies(started).some((header) => header.includes('guest_oauth_'))).toBe(false);
  });

  test('forged refresh credentials cannot create a signed guest handoff', async () => {
    const f = setup();
    const forged = jwt.sign({ id: GUEST_ID }, 'forged', { expiresIn: '1h' });
    const started = await request(f.app)
      .get('/oauth/github')
      .set('Cookie', `refreshToken=${forged}`)
      .expect(302);
    expect(cookies(started).some((header) => header.includes('guest_oauth_'))).toBe(false);
  });

  test('a tampered handoff cannot inject its refresh credential after state validation', async () => {
    const f = setup();
    const started = await request(f.app)
      .get('/oauth/github')
      .set('Cookie', `refreshToken=${f.refreshToken()}`)
      .expect(302);
    const pairs = callbackCookies(started)
      .split('; ')
      .map((pair) => {
        if (!pair.includes('guest_oauth_')) return pair;
        const separator = pair.indexOf('=');
        const token = decodeURIComponent(pair.slice(separator + 1));
        const segments = token.split('.');
        segments[2] = `${segments[2][0] === 'a' ? 'b' : 'a'}${segments[2].slice(1)}`;
        return `${pair.slice(0, separator)}=${encodeURIComponent(segments.join('.'))}`;
      });
    const completed = await request(f.app)
      .get('/oauth/github/callback')
      .query({ state: state(started) })
      .set('Cookie', pairs.join('; '))
      .expect(200);
    expect(completed.body.refreshToken).toBeUndefined();
  });

  test('expired handoff credentials cannot restore a guest during a still-valid OAuth state', async () => {
    const f = setup();
    const started = await request(f.app)
      .get('/oauth/github')
      .set('Cookie', `refreshToken=${f.refreshToken()}`)
      .expect(302);
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 121000);
    try {
      const completed = await request(f.app)
        .get('/oauth/github/callback')
        .query({ state: state(started) })
        .set('Cookie', callbackCookies(started))
        .expect(200);
      expect(completed.body.refreshToken).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });
});

describe('guest OAuth handoff across real session rotation', () => {
  let mongo: MongoMemoryServer;
  let sessionMethods: ReturnType<typeof realSchemas.createMethods>;
  let Session: mongoose.Model<ISession>;
  const previousSecret = process.env.JWT_REFRESH_SECRET;

  beforeAll(async () => {
    process.env.JWT_REFRESH_SECRET = SECRET;
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    Session = mongoose.model<ISession>('Session', realSchemas.sessionSchema);
    sessionMethods = realSchemas.createMethods(mongoose);
  });

  beforeEach(async () => {
    await Session.deleteMany({});
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
    if (previousSecret == null) delete process.env.JWT_REFRESH_SECRET;
    else process.env.JWT_REFRESH_SECRET = previousSecret;
  });

  test.each(['rotate', 'rotate-no-handoff', 'delete', 'expire', 'wrong-user'])(
    'only a still-live same source session can authorize handoff after %s',
    async (change) => {
      const { session, refreshToken } = await sessionMethods.createSession(GUEST_ID);
      let transferred = false;
      const guest = {
        _id: new Types.ObjectId(GUEST_ID),
        email: 'guest@invalid.test',
        provider: 'anonymous',
        role: 'GUEST',
        guestExpiresAt: new Date(Date.now() + 604800000),
      };
      const migrationDeps = buildGuestDeps(
        {
          createUser: async () => guest,
          getUserById: async () => guest,
          getGuestUser: async () => guest,
          findSession: sessionMethods.findSession,
          migrateGuestData: async () => {
            transferred = true;
            return true;
          },
          deleteGuestData: async () => true,
          sweepExpiredGuests: async () => 0,
          recoverClaimedGuests: async () => 0,
        },
        {
          setAuthTokens: async () => 'unused',
          getAppConfig: async () => ({}) as AppConfig,
        },
      );
      const f = setup(false, 'native', migrationDeps);
      f.deps.findSession = sessionMethods.findSession;
      const started = await request(f.app)
        .get('/oauth/github')
        .set('Cookie', `refreshToken=${refreshToken}`)
        .expect(302);

      if (change.startsWith('rotate')) {
        session.expiration = new Date(session.expiration.getTime() + 10000);
        const rotatedToken = await sessionMethods.generateRefreshToken(session);
        expect(rotatedToken).not.toBe(refreshToken);
        expect(await sessionMethods.findSession({ userId: GUEST_ID, refreshToken })).toBeNull();
      } else if (change === 'delete') await Session.deleteOne({ _id: session._id });
      else if (change === 'expire') {
        await Session.updateOne({ _id: session._id }, { expiration: new Date(0) });
      } else {
        await Session.updateOne({ _id: session._id }, { user: OTHER_GUEST_ID });
      }

      const completed = await request(f.app)
        .get('/oauth/github/callback')
        .query({ state: state(started) })
        .set(
          'Cookie',
          change === 'rotate-no-handoff'
            ? `${cookies(started)
                .filter((header) => header.includes('oauth_state_'))
                .map((header) => header.split(';')[0])
                .join('; ')}; refreshToken=${refreshToken}`
            : callbackCookies(started),
        )
        .expect(200);

      expect(completed.body.migrated).toBe(change === 'rotate');
      expect(transferred).toBe(change === 'rotate');
    },
  );
});
