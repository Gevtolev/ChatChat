import { isError } from './OutputRenderer';

describe('OutputRenderer tool-call error detection', () => {
  it.each([
    'Error: tool call failed: unavailable',
    'Error: [search] tool call failed: unavailable',
    'Error: [agent] [search] tool call failed: unavailable',
  ])('recognizes a valid tool-call error prefix: %s', (message) => {
    expect(isError(message)).toBe(true);
  });

  it('does not scan across bracket boundaries', () => {
    const ambiguous = 'Error: [agent] unexpected [search] tool call failed: unavailable';

    expect(isError(ambiguous)).toBe(false);
  });
});
