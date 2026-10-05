/* eslint-disable i18next/no-literal-string */
import React from 'react';
import { RecoilRoot } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { render, waitFor } from '@testing-library/react';
import ChatRoute from '../ChatRoute';

const mockNewConversation = jest.fn();
const mockProjectQuery = jest.fn();
const mockStartup = {
  modelSpecs: {
    list: [{ name: 'cheap', default: true, preset: { endpoint: 'openAI', model: 'cheap' } }],
  },
};
jest.mock('~/hooks', () => ({
  useAuthContext: () => ({
    isAuthenticated: true,
    user: { role: 'GUEST' },
    roles: { USER: { permissions: {} }, GUEST: { permissions: {} } },
  }),
  useAssistantListMap: () => ({}),
  useIdChangeEffect: () => undefined,
  useAppStartup: () => undefined,
  useNewConvo: () => ({ newConversation: mockNewConversation }),
  useLocalize: () => (key: string) => key,
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartup }),
  useGetConvoIdQuery: () => ({}),
  useGetEndpointsQuery: () => ({ data: { openAI: {} } }),
  useProjectQuery: (_id: string, options: object) => {
    mockProjectQuery(options);
    return {};
  },
}));
jest.mock('librechat-data-provider/react-query', () => ({
  useGetModelsQuery: () => ({ data: { openAI: ['cheap'] } }),
}));
jest.mock('~/Providers', () => ({
  ToolCallsMapProvider: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('~/components/Chat/ChatView', () => ({
  __esModule: true,
  default: () => <div>chat</div>,
}));
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));

it('starts basic guest chat without applying premium URL settings or querying a project', async () => {
  render(
    <RecoilRoot>
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/c/new?model=premium&projectId=012345678901234567890123']}>
          <Routes>
            <Route path="/c/:conversationId" element={<ChatRoute />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </RecoilRoot>,
  );
  await waitFor(() => expect(mockNewConversation).toHaveBeenCalled());
  expect(mockNewConversation).toHaveBeenLastCalledWith(
    expect.objectContaining({ preset: expect.objectContaining({ model: 'cheap' }) }),
  );
  expect(mockProjectQuery).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
});
