const mockSpendTokens = jest.fn().mockResolvedValue();
const mockSpendStructuredTokens = jest.fn().mockResolvedValue();
const mockRecordCollectedUsage = jest
  .fn()
  .mockResolvedValue({ input_tokens: 10, output_tokens: 5 });
const mockAbortJob = jest.fn();

jest.mock('@librechat/data-schemas', () => ({
  logger: { debug: jest.fn(), error: jest.fn(), warn: jest.fn(), info: jest.fn() },
}));

jest.mock('@librechat/api', () => ({
  countTokens: jest.fn().mockResolvedValue(3),
  isEnabled: jest.fn().mockReturnValue(false),
  sendEvent: jest.fn(),
  GenerationJobManager: { abortJob: (...args) => mockAbortJob(...args) },
  recordCollectedUsage: (...args) => mockRecordCollectedUsage(...args),
  sanitizeMessageForTransmit: jest.fn((message) => message),
}));

jest.mock('librechat-data-provider', () => ({
  ErrorTypes: { INVALID_REQUEST: 'INVALID_REQUEST' },
}));

jest.mock('~/app/clients/prompts', () => ({
  truncateText: jest.fn((text) => text),
  smartTruncateText: jest.fn((text) => text),
}));
jest.mock('~/cache/clearPendingReq', () => jest.fn().mockResolvedValue());
jest.mock('~/server/middleware/error', () => ({ sendError: jest.fn() }));
jest.mock('~/models', () => ({
  saveMessage: jest.fn().mockResolvedValue(),
  getConvo: jest.fn().mockResolvedValue({ title: 'Test Chat' }),
  spendTokens: (...args) => mockSpendTokens(...args),
  spendStructuredTokens: (...args) => mockSpendStructuredTokens(...args),
  getMultiplier: jest.fn().mockReturnValue(1),
  getCacheMultiplier: jest.fn().mockReturnValue(null),
  bulkInsertTransactions: jest.fn().mockResolvedValue(),
  updateBalance: jest.fn().mockResolvedValue(),
}));

const db = require('~/models');
const { handleAbort } = require('./abortMiddleware');

const buildResult = (collectedUsage) => ({
  success: true,
  content: [],
  text: 'partial',
  collectedUsage,
  jobData: {
    model: 'gpt-4',
    responseMessageId: 'msg-123',
    conversationId: 'convo-123',
    endpoint: 'agents',
    sender: 'AI',
    promptTokens: 25,
  },
});

const buildReq = () => ({
  body: { abortKey: 'convo-123:1', endpoint: 'agents' },
  user: { id: 'user-123', email: 'user@example.com' },
});

const buildRes = () => ({
  headersSent: false,
  setHeader: jest.fn(),
  send: jest.fn(),
});

describe('abort route billing ownership', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('leaves collected provider usage for the Agent run to bill exactly once', async () => {
    const collectedUsage = [{ input_tokens: 10, output_tokens: 5, model: 'gpt-4' }];
    mockAbortJob.mockResolvedValue(buildResult(collectedUsage));

    await handleAbort()(buildReq(), buildRes());

    expect(mockRecordCollectedUsage).not.toHaveBeenCalled();
    expect(mockSpendTokens).not.toHaveBeenCalled();
    expect(mockSpendStructuredTokens).not.toHaveBeenCalled();
    expect(collectedUsage).toHaveLength(1);
    expect(db.saveMessage).toHaveBeenCalledTimes(1);
  });

  it('does not estimate tokens when provider usage has not arrived yet', async () => {
    mockAbortJob.mockResolvedValue(buildResult([]));

    await handleAbort()(buildReq(), buildRes());

    expect(mockRecordCollectedUsage).not.toHaveBeenCalled();
    expect(mockSpendTokens).not.toHaveBeenCalled();
    expect(db.saveMessage).toHaveBeenCalledTimes(1);
  });
});
