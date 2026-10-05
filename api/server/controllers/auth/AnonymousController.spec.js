const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { Types } = require('mongoose');

const mockUsers = new Map();
const mockSessions = new Map();
const mockBanRecords = new Map();
let mockIssuedTokens = 0;
let mockBanFailure = false;
let mockBanGate;
let mockUserBanChecks = 0;

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  keyvMongo: new Map(),
}));

jest.mock('~/cache', () => ({
  getLogStores: () => ({
    opts: { ttl: 60000 },
    get: async (key) => {
      if (mockUsers.has(key)) {
        mockUserBanChecks++;
        if (mockBanFailure) throw new Error('Ban storage unavailable');
        if (mockBanGate) await mockBanGate;
      }
      return mockBanRecords.get(key);
    },
    delete: async (key) => mockBanRecords.delete(key),
  }),
}));

jest.mock('~/models', () => ({
  getUserById: async (id) => mockUsers.get(id),
  getGuestUser: async (id) => mockUsers.get(id.toString()),
  findSession: async ({ userId, refreshToken }) => {
    const session = mockSessions.get(refreshToken);
    return session?.user.toString() === userId ? session : null;
  },
  createUser: async (data) => {
    const user = { ...data, _id: new (require('mongoose').Types.ObjectId)() };
    mockUsers.set(user._id.toString(), user);
    return user;
  },
  deleteGuestData: async (id) => mockUsers.delete(id.toString()),
  findUser: async () => null,
}));

jest.mock('~/server/services/AuthService', () => ({
  setAuthTokens: async (_id, res) => {
    mockIssuedTokens++;
    res.cookie('refreshToken', 'rotated-refresh-token', { httpOnly: true });
    return 'rotated-access-token';
  },
}));

jest.mock('~/server/services/Config', () => ({ getAppConfig: async () => ({}) }));

const checkBan = require('~/server/middleware/checkBan');
const { keyvMongo } = require('@librechat/api');
const { anonymousController } = require('./AnonymousController');

function fixture(provider = 'anonymous') {
  const userId = new Types.ObjectId().toString();
  const user = {
    _id: new Types.ObjectId(userId),
    name: 'Live Identity',
    email: 'identity@example.com',
    provider,
    role: provider === 'anonymous' ? 'GUEST' : 'USER',
    guestExpiresAt: new Date(Date.now() + 604800000),
    password: 'password-secret',
    totpSecret: 'totp-secret',
  };
  mockUsers.set(userId, user);
  const refreshToken = jwt.sign({ id: userId }, process.env.JWT_REFRESH_SECRET, {
    expiresIn: '1h',
  });
  mockSessions.set(refreshToken, {
    _id: new Types.ObjectId(),
    user: user._id,
    expiration: new Date(Date.now() + 3600000),
  });
  let reqSeen;
  let downstreamError;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    reqSeen = req;
    next();
  });
  app.post('/anonymous', checkBan, anonymousController);
  app.use((error, _req, res, _next) => {
    downstreamError = error;
    res.status(500).json({ code: 'ACCESS_CHECK_FAILED' });
  });
  return {
    userId,
    app,
    start: () =>
      request(app)
        .post('/anonymous')
        .set('Cookie', `refreshToken=${encodeURIComponent(refreshToken)}`)
        .send({}),
    get reqSeen() {
      return reqSeen;
    },
    get downstreamError() {
      return downstreamError;
    },
  };
}

async function waitFor(predicate) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > 2000) throw new Error('Access check did not start');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('anonymous session HTTP access checks with the real ban middleware', () => {
  const originalAnonymous = process.env.ALLOW_ANONYMOUS_ACCESS;
  const originalRedis = process.env.USE_REDIS;

  beforeEach(() => {
    delete process.env.ALLOW_ANONYMOUS_ACCESS;
    delete process.env.USE_REDIS;
    mockUsers.clear();
    mockSessions.clear();
    mockBanRecords.clear();
    keyvMongo.clear();
    mockIssuedTokens = 0;
    mockBanFailure = false;
    mockBanGate = undefined;
    mockUserBanChecks = 0;
  });

  afterAll(() => {
    if (originalAnonymous == null) delete process.env.ALLOW_ANONYMOUS_ACCESS;
    else process.env.ALLOW_ANONYMOUS_ACCESS = originalAnonymous;
    if (originalRedis == null) delete process.env.USE_REDIS;
    else process.env.USE_REDIS = originalRedis;
  });

  it.each(['anonymous', 'local'])(
    'denies a cookie-only banned %s identity without issuing tokens',
    async (provider) => {
      const f = fixture(provider);
      mockBanRecords.set(f.userId, { expiresAt: Date.now() + 60000 });

      const response = await f.start().expect(403);

      expect(response.body.message).toMatch(/temporarily banned/);
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(mockIssuedTokens).toBe(0);
      expect(mockUsers.size).toBe(1);
      expect(f.reqSeen.user).toMatchObject({ id: f.userId, name: 'Live Identity' });
      expect(f.reqSeen.user).not.toHaveProperty('password');
      expect(f.reqSeen.user).not.toHaveProperty('totpSecret');
      expect(f.downstreamError).toBeUndefined();
    },
  );

  it.each(['anonymous', 'local'])(
    'resumes an allowed cookie-only %s identity after access approval',
    async (provider) => {
      const f = fixture(provider);
      const response = await f.start().expect(200);

      expect(response.body).toMatchObject({
        token: 'rotated-access-token',
        user: { id: f.userId, provider },
      });
      expect(response.body.user).not.toHaveProperty('password');
      expect(response.body.user).not.toHaveProperty('totpSecret');
      expect(response.headers['set-cookie'][0]).toMatch(/^refreshToken=rotated-refresh-token;/);
      expect(mockIssuedTokens).toBe(1);
      expect(mockUsers.size).toBe(1);
    },
  );

  it('fails before token issuance when the resolved identity ban lookup fails', async () => {
    const f = fixture();
    mockBanFailure = true;
    const response = await f.start().expect(500);

    expect(response.body.code).toBe('ACCESS_CHECK_FAILED');
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(mockIssuedTokens).toBe(0);
    expect(f.downstreamError.message).toBe('Ban storage unavailable');
  });

  it('awaits the resolved identity ban lookup before writing refresh cookies', async () => {
    const f = fixture();
    let release;
    mockBanGate = new Promise((resolve) => {
      release = resolve;
    });
    const pending = f.start().then((response) => response);
    try {
      await waitFor(() => mockUserBanChecks > 0);
      expect(mockIssuedTokens).toBe(0);
      release();
      const response = await pending;
      expect(response.status).toBe(200);
      expect(mockIssuedTokens).toBe(1);
    } finally {
      release();
      await pending;
    }
  });
});
