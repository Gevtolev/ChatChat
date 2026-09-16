import {
  hasRecordedPrimaryUsage,
  hasRecordedProviderUsage,
  recordFallbackTokenUsage,
  resolveRunUsageContext,
} from './usage';

describe('Agent run usage ownership', () => {
  const txMetadata = {
    user: 'user-1',
    conversationId: 'convo-1',
    messageId: 'msg-1',
    model: 'gpt-4',
    balance: { enabled: true },
    transactions: { enabled: true },
  };
  const estimate = { promptTokens: 40, completionTokens: 7 };

  it('labels stopped runs as aborts', () => {
    expect(resolveRunUsageContext(true)).toBe('abort');
    expect(resolveRunUsageContext(false)).toBe('message');
  });

  it('recognizes provider usage even when output is zero', () => {
    expect(hasRecordedProviderUsage({ input_tokens: 10, output_tokens: 0 })).toBe(true);
    expect(hasRecordedProviderUsage({ input_tokens: 0, output_tokens: 0 })).toBe(false);
  });

  it('finds primary usage without treating internal calls as the response', () => {
    expect(
      hasRecordedPrimaryUsage([
        { input_tokens: 9, output_tokens: 3, usage_type: 'subagent' },
        { input_tokens: 5, output_tokens: 0 },
      ]),
    ).toBe(true);
    expect(
      hasRecordedPrimaryUsage([
        { input_tokens: 9, output_tokens: 3, usage_type: 'summarization' },
        { input_tokens: 9, output_tokens: 3, usage_type: 'sequential' },
      ]),
    ).toBe(false);
  });

  it('does not estimate again after provider usage was billed', async () => {
    const spendTokens = jest.fn().mockResolvedValue(undefined);

    await recordFallbackTokenUsage(
      { spendTokens },
      {
        ...estimate,
        usage: { input_tokens: 0, output_tokens: 0 },
        collectedUsage: [{ input_tokens: 5, output_tokens: 0 }],
        txMetadata,
      },
    );

    expect(spendTokens).not.toHaveBeenCalled();
  });

  it('uses the fork transaction metadata when estimating an unreported stopped run', async () => {
    const spendTokens = jest.fn().mockResolvedValue(undefined);

    await recordFallbackTokenUsage({ spendTokens }, { ...estimate, aborted: true, txMetadata });

    expect(spendTokens).toHaveBeenCalledWith({ ...txMetadata, context: 'abort' }, estimate);
  });
});
