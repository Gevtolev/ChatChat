jest.mock('~/cache/getLogStores', () => () => ({ set: jest.fn() }));
jest.mock('~/models', () => ({ saveConvo: jest.fn() }));
const addTitle = require('./title');

it('waits for a guest title task to settle after its timeout aborts', async () => {
  jest.useFakeTimers();
  let settle;
  let finished = false;
  let signal;
  const pending = new Promise((resolve) => {
    settle = resolve;
  });
  const task = addTitle(
    { user: { id: 'guest', provider: 'anonymous', role: 'GUEST' } },
    {
      text: 'hello',
      response: { conversationId: 'convo' },
      client: {
        options: {},
        titleConvo: ({ abortController }) => {
          signal = abortController.signal;
          return pending;
        },
      },
    },
  ).then(() => {
    finished = true;
  });
  await jest.advanceTimersByTimeAsync(45001);
  expect(signal.aborted).toBe(true);
  expect(finished).toBe(false);
  settle(undefined);
  await task;
  expect(finished).toBe(true);
  jest.useRealTimers();
});
