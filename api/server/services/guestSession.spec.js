const crypto = require('crypto');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { MongoMemoryServer } = require('mongodb-memory-server');

let mockGuest;
let mockSession;
let mockRefreshToken;
let mockDrainGate;
let mockDrainStarted = false;
let mockTransferred = false;

jest.mock('~/models', () => ({
  getUserById: async () => mockGuest,
  findSession: async ({ userId, refreshToken }) =>
    userId === mockGuest._id.toString() && refreshToken === mockRefreshToken ? mockSession : null,
  migrateGuestData: async (_guestId, _targetId, onClaimed) => {
    await onClaimed();
    mockTransferred = true;
    return true;
  },
  waitForGuestRequests: async () => {
    mockDrainStarted = true;
    await mockDrainGate;
  },
}));

jest.mock('~/server/services/AuthService', () => ({ setAuthTokens: async () => 'unused' }));
jest.mock('~/server/services/Config', () => ({ getAppConfig: async () => ({}) }));

const {
  GenerationJobManager,
  InMemoryJobStore,
  InMemoryEventTransport,
} = require('@librechat/api');
const { claimGuestSession } = require('./guestSession');
const { tenantStorage } = require('@librechat/data-schemas');

function deferred() {
  let resolve;
  const promise = new Promise((release) => {
    resolve = release;
  });
  return { promise, resolve };
}

async function waitFor(predicate) {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > 2000) throw new Error('Guest migration did not reach request drain');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('guest migration with retained real generation jobs', () => {
  let mongo;
  let Conversation;
  let store;
  const tenantId = 'guest-migration-tenant';
  const targetId = new mongoose.Types.ObjectId().toString();

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    Conversation = mongoose.model(
      'Conversation',
      new mongoose.Schema({
        conversationId: String,
        user: String,
        tenantId: String,
        isArchived: Boolean,
      }),
    );
    store = new InMemoryJobStore();
    GenerationJobManager.configure({
      jobStore: store,
      eventTransport: new InMemoryEventTransport(),
      cleanupOnComplete: false,
    });
    GenerationJobManager.initialize();
  });

  beforeEach(async () => {
    await Conversation.deleteMany({});
    mockGuest = {
      _id: new mongoose.Types.ObjectId(),
      provider: 'anonymous',
      role: 'GUEST',
      email: 'guest@invalid.test',
      guestExpiresAt: new Date(Date.now() + 604800000),
      tenantId,
    };
    mockSession = {
      _id: new mongoose.Types.ObjectId(),
      user: mockGuest._id,
      expiration: new Date(Date.now() + 3600000),
    };
    mockRefreshToken = jwt.sign({ id: mockGuest._id.toString() }, process.env.JWT_REFRESH_SECRET, {
      expiresIn: '1h',
    });
    mockDrainGate = Promise.resolve();
    mockDrainStarted = false;
    mockTransferred = false;
  });

  afterAll(async () => {
    await GenerationJobManager.destroy();
    await mongoose.disconnect();
    await mongo?.stop();
  });

  const req = () => ({ headers: { cookie: `refreshToken=${mockRefreshToken}` } });

  async function retainedJob(
    status = 'complete',
    archived = false,
    owner = mockGuest._id.toString(),
    jobTenant = tenantId,
  ) {
    const streamId = crypto.randomUUID();
    await Conversation.create({
      conversationId: streamId,
      user: mockGuest._id.toString(),
      tenantId,
      isArchived: archived,
    });
    const job = await tenantStorage.run({ tenantId: jobTenant }, () =>
      GenerationJobManager.createJob(streamId, owner, streamId),
    );
    if (status === 'complete') await GenerationJobManager.completeJob(streamId);
    else if (status === 'error')
      await GenerationJobManager.completeJob(streamId, 'Trial quota exceeded');
    return { streamId, job };
  }

  it.each([
    ['complete', false],
    ['error', true],
  ])(
    'allows the registered owner to continue a migrated %s conversation',
    async (status, archived) => {
      const { streamId } = await retainedJob(status, archived);
      expect(
        await GenerationJobManager.getActiveJobIdsForUser(mockGuest._id.toString(), tenantId),
      ).toEqual([]);
      expect(await store.hasJob(streamId)).toBe(true);

      await expect(claimGuestSession(req(), targetId)).resolves.toBe(true);
      expect(mockTransferred).toBe(true);
      await expect(
        tenantStorage.run({ tenantId }, () =>
          GenerationJobManager.createJob(streamId, targetId, streamId),
        ),
      ).resolves.toMatchObject({ metadata: { userId: targetId } });
    },
  );

  it('retains terminal state until all guest writes have drained', async () => {
    const { streamId } = await retainedJob();
    const drain = deferred();
    mockDrainGate = drain.promise;
    const claiming = claimGuestSession(req(), targetId);
    try {
      await waitFor(() => mockDrainStarted);
      expect(await store.hasJob(streamId)).toBe(true);
      expect(mockTransferred).toBe(false);
      drain.resolve();
      await claiming;
      expect(await store.hasJob(streamId)).toBe(false);
    } finally {
      drain.resolve();
      await claiming;
    }
  });

  it('does not delete another owner or tenant generation found under a source conversation ID', async () => {
    const otherOwner = await retainedJob('complete', false, targetId);
    const otherTenant = await retainedJob(
      'complete',
      true,
      mockGuest._id.toString(),
      'another-tenant',
    );

    await expect(claimGuestSession(req(), targetId)).resolves.toBe(true);

    expect((await store.getJob(otherOwner.streamId)).userId).toBe(targetId);
    expect((await store.getJob(otherTenant.streamId)).tenantId).toBe('another-tenant');
  });

  it('aborts active guest generation before draining request writes', async () => {
    const { streamId, job } = await retainedJob('running');
    const drain = deferred();
    mockDrainGate = drain.promise;
    const claiming = claimGuestSession(req(), targetId);
    try {
      await waitFor(() => mockDrainStarted);
      expect(job.abortController.signal.aborted).toBe(true);
      expect((await store.getJob(streamId)).status).toBe('aborted');
      expect(mockTransferred).toBe(false);
      drain.resolve();
      await claiming;
      expect(await store.hasJob(streamId)).toBe(false);
    } finally {
      drain.resolve();
      await claiming;
    }
  });

  it('cleans retained guest jobs on every bounded conversation page', async () => {
    const conversations = await Conversation.insertMany(
      Array.from({ length: 101 }, () => ({
        conversationId: crypto.randomUUID(),
        user: mockGuest._id.toString(),
        tenantId,
      })),
    );
    const last = conversations[100].conversationId;
    await tenantStorage.run({ tenantId }, () =>
      GenerationJobManager.createJob(last, mockGuest._id.toString(), last),
    );
    await GenerationJobManager.completeJob(last, 'Trial quota exceeded');

    await expect(claimGuestSession(req(), targetId)).resolves.toBe(true);

    expect(await store.hasJob(last)).toBe(false);
  });

  it('preserves the source if an admitted job is still running after the request drain', async () => {
    const drain = deferred();
    mockDrainGate = drain.promise;
    const claiming = claimGuestSession(req(), targetId);
    await waitFor(() => mockDrainStarted);
    const { streamId } = await retainedJob('running');
    drain.resolve();
    try {
      await expect(claiming).rejects.toThrow(
        'Guest generation is still active after request drain',
      );
      expect(mockTransferred).toBe(false);
      expect((await store.getJob(streamId)).status).toBe('running');
    } finally {
      drain.resolve();
      await GenerationJobManager.abortJob(streamId);
    }
  });
});
