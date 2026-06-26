jest.mock('~/models', () => ({
  getFormattedMemories: jest.fn(),
  setMemory: jest.fn(),
  deleteMemory: jest.fn(),
  getRoleByName: jest.fn().mockResolvedValue({ permissions: { MEMORIES: { USE: true } } }),
}));
const db = require('~/models');
const BaseClient = require('../BaseClient');

// minimal concrete client
class TestClient extends BaseClient {
  constructor(opts) {
    super('key', opts);
    this.options = opts;
  }
  async sendCompletion() {
    return { completion: 'hi', metadata: {} };
  }
  getBuildMessagesOptions() {
    return {};
  }
  buildMessages() {}
}

const makeClient = (overrides = {}) => {
  const req = {
    body: { isTemporary: false },
    user: { id: 'u1', role: 'USER', personalization: { memories: true } },
    config: {
      memory: {
        disabled: false,
        personalize: true,
        messageWindowSize: 5,
        agent: { enabled: true, provider: 'openAI', model: 'gemini-2.5-flash-lite' },
      },
    },
    ...(overrides.req || {}),
  };
  const c = new TestClient({ req, res: {}, ...overrides.opts });
  c.user = 'u1';
  c.conversationId = 'c1';
  c.responseMessageId = 'r1';
  return c;
};

describe('BaseClient.injectMemoryContext', () => {
  beforeEach(() => jest.clearAllMocks());

  it('prepends a system message with existing memories when enabled', async () => {
    db.getFormattedMemories.mockResolvedValue({
      withoutKeys: '1. likes concise code',
      withKeys: '',
      totalTokens: 3,
    });
    const c = makeClient();
    const payload = [{ role: 'user', content: 'hi' }];
    const result = await c.injectMemoryContext(payload);
    expect(db.getFormattedMemories).toHaveBeenCalledWith({ userId: 'u1' });
    expect(result[0].role).toBe('system');
    expect(result[0].content).toContain('likes concise code');
    expect(result.length).toBe(2);
  });

  it('does NOT inject for temporary chats', async () => {
    db.getFormattedMemories.mockResolvedValue({ withoutKeys: 'x', withKeys: '', totalTokens: 1 });
    const c = makeClient({
      req: {
        body: { isTemporary: true },
        user: { id: 'u1', role: 'USER', personalization: { memories: true } },
        config: { memory: { disabled: false } },
      },
    });
    const payload = [{ role: 'user', content: 'hi' }];
    expect(await c.injectMemoryContext(payload)).toBe(payload);
    expect(db.getFormattedMemories).not.toHaveBeenCalled();
  });

  it('does NOT inject when user opted out', async () => {
    const c = makeClient({
      req: {
        body: {},
        user: { id: 'u1', role: 'USER', personalization: { memories: false } },
        config: { memory: { disabled: false } },
      },
    });
    expect(await c.injectMemoryContext([{ role: 'user', content: 'hi' }])).toHaveLength(1);
    expect(db.getFormattedMemories).not.toHaveBeenCalled();
  });

  it('does NOT inject when memory config absent/disabled', async () => {
    const c = makeClient({ req: { body: {}, user: { id: 'u1', role: 'USER' }, config: {} } });
    expect(await c.injectMemoryContext([{ role: 'user', content: 'hi' }])).toHaveLength(1);
    expect(db.getFormattedMemories).not.toHaveBeenCalled();
  });

  it('returns payload unchanged when no memories exist', async () => {
    db.getFormattedMemories.mockResolvedValue({ withoutKeys: '', withKeys: '', totalTokens: 0 });
    const c = makeClient();
    const payload = [{ role: 'user', content: 'hi' }];
    expect((await c.injectMemoryContext(payload)).length).toBe(1);
  });
});
