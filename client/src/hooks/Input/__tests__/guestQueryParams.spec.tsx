import React from 'react';
import { RecoilRoot } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { renderHook, act } from '@testing-library/react';
import useQueryParams from '../useQueryParams';

const mockNewConversation = jest.fn();
const mockAgentQuery = jest.fn();
const mockAgentsMap = jest.fn();
jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: { role: 'GUEST' }, isAuthenticated: true }),
  useAgentsMap: (options: object) => {
    mockAgentsMap(options);
    return {};
  },
  useDefaultConvo: () => jest.fn(() => ({})),
  useSubmitMessage: () => ({ submitMessage: jest.fn() }),
}));
jest.mock('~/data-provider', () => ({
  startupConfigKey: () => ['startupConfig', true],
  useGetAgentByIdQuery: (_id: string, options: object) => {
    mockAgentQuery(options);
    return {};
  },
}));
jest.mock('~/Providers', () => ({
  useChatContext: () => ({
    conversation: { conversationId: 'new', endpoint: 'openAI', model: 'cheap' },
    newConversation: mockNewConversation,
  }),
  useChatFormContext: () => ({ setValue: jest.fn(), handleSubmit: jest.fn() }),
}));

it('ignores guest URL model and saved-agent settings without fetching Agent lists', () => {
  jest.useFakeTimers();
  const queryClient = new QueryClient();
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <RecoilRoot>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/c/new?model=premium&agent_id=saved-agent']}>
          {children}
        </MemoryRouter>
      </QueryClientProvider>
    </RecoilRoot>
  );
  renderHook(
    () => useQueryParams({ textAreaRef: { current: document.createElement('textarea') } }),
    { wrapper },
  );
  act(() => {
    jest.advanceTimersByTime(1000);
  });
  expect(mockNewConversation).not.toHaveBeenCalled();
  expect(mockAgentQuery).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
  expect(mockAgentsMap).toHaveBeenLastCalledWith({ isAuthenticated: false });
  jest.useRealTimers();
});
