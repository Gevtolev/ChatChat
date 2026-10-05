const crypto = require('crypto');
const express = require('express');
const request = require('supertest');

const mockSaveMessage = jest.fn();
const mockGetConvo = jest.fn();

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn(), info: jest.fn() },
}));

jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  getViolationInfo: jest.fn(),
  buildMessageFiles: jest.fn(() => []),
  sanitizeMessageForTransmit: jest.fn((message) => message),
  isSteerPreemptSupported: jest.fn(() => false),
}));

jest.mock('~/server/cleanup', () => ({
  disposeClient: jest.fn(),
  clientRegistry: null,
  requestDataMap: { set: jest.fn(), has: jest.fn(() => false), delete: jest.fn() },
}));

jest.mock('~/server/middleware', () => ({
  handleAbortError: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('~/cache', () => ({ logViolation: jest.fn() }));

jest.mock('~/models', () => ({
  saveMessage: (...args) => mockSaveMessage(...args),
  getConvo: (...args) => mockGetConvo(...args),
}));

const { logger } = require('@librechat/data-schemas');
const { createGuestRequestMiddleware, GenerationJobManager } = require('@librechat/api');
const AgentController = require('../request');

const NO_PARENT = '00000000-0000-0000-0000-000000000000';

function gate() {
  let resolve;
  const promise = new Promise((release) => {
    resolve = release;
  });
  return { promise, resolve };
}

async function waitFor(predicate, timeout = 2500) {
  const started = Date.now();
  while (!(await predicate())) {
    if (Date.now() - started > timeout) throw new Error('Guest request condition timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function fixture({
  holdSend = false,
  holdFinal = false,
  holdTitle = false,
  holdDisconnect = false,
  clientPersisted = false,
  failAfterUserSave = false,
  failInitialize = false,
} = {}) {
  const userId = `guest-${crypto.randomUUID()}`;
  const conversationId = crypto.randomUUID();
  const userMessageId = crypto.randomUUID();
  const responseMessageId = crypto.randomUUID();
  const leases = new Set();
  const messages = new Map();
  const titles = new Map();
  const conversations = new Map();
  const sendGate = gate();
  const finalGate = gate();
  const titleGate = gate();
  const disconnectGate = gate();
  const userSaveGate = gate();
  if (!holdSend) sendGate.resolve();
  if (!holdFinal) finalGate.resolve();
  if (!holdTitle) titleGate.resolve();
  if (!holdDisconnect) disconnectGate.resolve();
  if (!failAfterUserSave) userSaveGate.resolve();
  const state = {
    sendStarted: false,
    sendReturned: false,
    finalStarted: false,
    titleStarted: false,
    disconnectStarted: false,
    disconnectSaves: 0,
    userSaveStarted: false,
    httpFinished: false,
    controllerReturned: false,
    releases: 0,
  };

  mockSaveMessage.mockImplementation(async (context, message, options) => {
    expect(context.userId).toBe(userId);
    if (options.context.endsWith('partial response on disconnect')) {
      state.disconnectStarted = true;
      state.disconnectSaves++;
      await disconnectGate.promise;
    } else if (options.context.endsWith('resumable response end')) {
      state.finalStarted = true;
      await finalGate.promise;
    }
    messages.set(message.messageId, { ...message });
    return message;
  });

  const client = {
    sender: 'AI',
    savedMessageIds: new Set(clientPersisted ? [responseMessageId] : []),
    contentParts: [{ type: 'text', text: 'Partial response' }],
    sendMessage: async (_text, options) => {
      options.onStart(
        {
          messageId: userMessageId,
          parentMessageId: NO_PARENT,
          conversationId: options.conversationId,
          text: 'hello',
        },
        responseMessageId,
        false,
      );
      state.sendStarted = true;
      if (failAfterUserSave) {
        state.userSaveStarted = true;
        const userMessagePromise = userSaveGate.promise.then(() => {
          messages.set(userMessageId, { messageId: userMessageId, text: 'hello' });
          conversations.set(options.conversationId, { conversationId: options.conversationId });
        });
        options.getReqData({ userMessagePromise });
        throw new Error('Trial quota exceeded');
      }
      await sendGate.promise;
      state.sendReturned = true;
      const response = {
        messageId: responseMessageId,
        conversationId: options.conversationId,
        parentMessageId: userMessageId,
        content: [{ type: 'text', text: 'Complete response' }],
      };
      return {
        ...response,
        databasePromise: Promise.resolve().then(() => {
          const conversation = { conversationId: options.conversationId, title: 'New Chat' };
          if (clientPersisted) {
            messages.set(responseMessageId, { ...response, unfinished: false });
            conversations.set(options.conversationId, conversation);
          }
          return { conversation };
        }),
      };
    },
  };
  const addTitle = async (req) => {
    state.titleStarted = true;
    await titleGate.promise;
    titles.set(req.body.conversationId, 'Persisted title');
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { id: userId, provider: 'anonymous', role: 'GUEST' };
    req.config = {};
    res.once('finish', () => {
      state.httpFinished = true;
    });
    next();
  });
  app.use(
    createGuestRequestMiddleware({
      acquireGuestRequest: async (id, requestId) => {
        expect(id).toBe(userId);
        leases.add(requestId);
        return true;
      },
      releaseGuestRequest: async (id, requestId) => {
        expect(id).toBe(userId);
        state.releases++;
        return leases.delete(requestId);
      },
      logger,
    }),
  );
  app.post('/chat', async (req, res, next) => {
    try {
      await AgentController(
        req,
        res,
        next,
        async () => {
          if (failInitialize) throw new Error('Initialize failed');
          return { client };
        },
        holdTitle ? addTitle : undefined,
      );
      state.controllerReturned = true;
    } catch (error) {
      next(error);
    }
  });
  app.use((error, _req, res, _next) => {
    if (!res.headersSent) res.status(500).json({ error: error.message });
  });

  return {
    state,
    userId,
    leases,
    messages,
    titles,
    conversations,
    userMessageId,
    responseMessageId,
    sendGate,
    finalGate,
    titleGate,
    disconnectGate,
    userSaveGate,
    start: () =>
      request(app)
        .post('/chat')
        .send({
          text: 'hello',
          conversationId: holdTitle ? 'new' : conversationId,
          parentMessageId: NO_PARENT,
          endpointOption: { endpoint: 'openAI', modelOptions: { model: 'gpt-4o-mini' } },
        })
        .expect(200),
    finish: async () => {
      sendGate.resolve();
      finalGate.resolve();
      titleGate.resolve();
      disconnectGate.resolve();
      userSaveGate.resolve();
      await waitFor(() => leases.size === 0 && state.controllerReturned);
    },
  };
}

describe('guest admission with the real resumable AgentController and job manager', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetConvo.mockResolvedValue(null);
  });

  it.each(['generation', 'initialization'])(
    'keeps the guest lease until an asynchronous %s error becomes terminal',
    async (failure) => {
      const f = fixture({
        failAfterUserSave: failure === 'generation',
        failInitialize: failure === 'initialization',
      });
      const terminalGate = gate();
      const claimTerminal = GenerationJobManager.claimTerminalJob.bind(GenerationJobManager);
      let terminalStarted = false;
      const spy = jest
        .spyOn(GenerationJobManager, 'claimTerminalJob')
        .mockImplementation(async (...args) => {
          terminalStarted = true;
          await terminalGate.promise;
          return claimTerminal(...args);
        });
      try {
        await f.start();
        await waitFor(() => terminalStarted);
        f.userSaveGate.resolve();
        await new Promise((resolve) => setImmediate(resolve));
        expect(f.leases.size).toBe(1);
        terminalGate.resolve();
        await waitFor(() => f.leases.size === 0 && f.state.controllerReturned);
      } finally {
        terminalGate.resolve();
        await f.finish();
        spy.mockRestore();
      }
    },
  );

  it('keeps the lease after the immediate JSON response while generation is running', async () => {
    const f = fixture({ holdSend: true });
    try {
      const response = await f.start();
      await waitFor(() => f.state.sendStarted && f.state.controllerReturned);
      expect(response.body.status).toBe('started');
      expect(f.state.httpFinished).toBe(true);
      expect(f.leases.size).toBe(1);
      expect(f.state.releases).toBe(0);

      f.sendGate.resolve();
      await waitFor(() => f.leases.size === 0);
      expect(f.messages.get(f.responseMessageId)).toMatchObject({ unfinished: false });
      expect(f.state.releases).toBe(1);
      expect(await GenerationJobManager.hasJob(response.body.streamId)).toBe(false);
    } finally {
      await f.finish();
    }
  });

  it('waits for final response persistence before releasing the lease', async () => {
    const f = fixture({ holdFinal: true });
    try {
      const response = await f.start();
      await waitFor(() => f.state.finalStarted && f.state.controllerReturned);
      expect(f.state.httpFinished).toBe(true);
      expect(f.messages.has(f.responseMessageId)).toBe(false);
      expect(f.leases.size).toBe(1);
      expect(
        (await GenerationJobManager.getJob(response.body.streamId)).finalEvent,
      ).toBeUndefined();

      f.finalGate.resolve();
      await waitFor(() => f.leases.size === 0);
      expect(f.messages.get(f.responseMessageId)).toMatchObject({ unfinished: false });
      expect(f.state.releases).toBe(1);
    } finally {
      await f.finish();
    }
  });

  it('keeps the lease after terminal publication until title persistence finishes', async () => {
    const f = fixture({ holdTitle: true });
    try {
      const response = await f.start();
      await waitFor(() => f.state.titleStarted && f.state.controllerReturned);
      expect(f.messages.get(f.responseMessageId)).toMatchObject({ unfinished: false });
      expect(await GenerationJobManager.hasJob(response.body.streamId)).toBe(false);
      expect(await GenerationJobManager.getActiveJobIdsForUser(f.userId)).toEqual([]);
      expect(f.titles.size).toBe(0);
      expect(f.leases.size).toBe(1);

      f.titleGate.resolve();
      await waitFor(() => f.leases.size === 0);
      expect(f.titles.get(response.body.conversationId)).toBe('Persisted title');
      expect(f.state.releases).toBe(1);
    } finally {
      await f.finish();
    }
  });

  it('persists the final answer after an outstanding real subscriber disconnect save', async () => {
    const f = fixture({ holdSend: true, holdDisconnect: true, clientPersisted: true });
    let subscription;
    try {
      const response = await f.start();
      await waitFor(() => f.state.sendStarted && f.state.controllerReturned);
      subscription = await GenerationJobManager.subscribe(response.body.streamId, () => {});
      expect(subscription).toBeTruthy();
      subscription.unsubscribe();
      await waitFor(() => f.state.disconnectStarted);
      expect(f.leases.size).toBe(1);

      f.sendGate.resolve();
      await waitFor(() => f.state.sendReturned);
      await new Promise((resolve) => setImmediate(resolve));
      f.disconnectGate.resolve();
      await waitFor(() => f.leases.size === 0);
      expect(f.messages.get(f.responseMessageId)).toMatchObject({
        content: [{ type: 'text', text: 'Complete response' }],
        unfinished: false,
      });
      expect(f.state.disconnectSaves).toBe(1);
      expect(f.state.releases).toBe(1);
      const lateSubscription = await GenerationJobManager.subscribe(
        response.body.streamId,
        () => {},
      );
      expect(lateSubscription).toBeNull();
      lateSubscription?.unsubscribe();
      await new Promise((resolve) => setImmediate(resolve));
      expect(f.state.disconnectSaves).toBe(1);
    } finally {
      subscription?.unsubscribe();
      await f.finish();
    }
  });

  it('keeps the lease for pending user and conversation saves after a quota failure', async () => {
    const f = fixture({ failAfterUserSave: true });
    try {
      const response = await f.start();
      await waitFor(() => f.state.userSaveStarted && f.state.controllerReturned);
      await new Promise((resolve) => setImmediate(resolve));
      expect(f.state.httpFinished).toBe(true);
      expect(f.messages.has(f.userMessageId)).toBe(false);
      expect(f.conversations.size).toBe(0);
      expect(f.leases.size).toBe(1);
      expect(f.state.releases).toBe(0);

      f.userSaveGate.resolve();
      await waitFor(() => f.leases.size === 0);
      expect(f.messages.get(f.userMessageId)).toMatchObject({ text: 'hello' });
      expect(f.conversations.has(response.body.conversationId)).toBe(true);
      expect(f.state.releases).toBe(1);
    } finally {
      await f.finish();
    }
  });
});
