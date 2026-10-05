import React from 'react';
import { RecoilRoot } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { TUser } from 'librechat-data-provider';
import { useGetFavoritesQuery } from '../Favorites';
import { useGetToolCalls } from '../Tools/queries';
import useUserKey from '~/hooks/Input/useUserKey';
import store from '~/store';

const mockFavorites = jest.fn().mockResolvedValue([{ spec: 'saved-model' }]);
const mockToolCalls = jest.fn().mockResolvedValue({ results: [] });
const mockUserKey = jest.fn().mockResolvedValue({ expiresAt: 'never' });

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    getFavorites: () => mockFavorites(),
    getToolCalls: () => mockToolCalls(),
  },
}));
jest.mock('../../../../packages/data-provider/src/data-service', () => ({
  userKeyQuery: () => mockUserKey(),
}));
jest.mock('~/data-provider', () => ({
  useGetEndpointsQuery: () => ({ data: { 'test-provider': { apiKey: 'server-key' } } }),
}));

function setup(role: string, enabled = true) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <RecoilRoot initializeState={({ set }) => set(store.user, { id: 'user-1', role } as TUser)}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </RecoilRoot>
  );
  return renderHook(
    () => ({
      favorites: useGetFavoritesQuery({ enabled }),
      calls: useGetToolCalls({ conversationId: 'existing-chat' }, { enabled }),
      key: useUserKey('test-provider'),
    }),
    { wrapper },
  );
}

beforeEach(() => jest.clearAllMocks());

it.each([
  ['favorites', mockFavorites],
  ['tool calls', mockToolCalls],
  ['API keys', mockUserKey],
])('does not request guest %s even when consumers enable the query', async (_query, request) => {
  setup('GUEST');
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  expect(request).not.toHaveBeenCalled();
});

it('preserves registered account background queries and API key lookup', async () => {
  const { result } = setup('USER');
  await waitFor(() => expect(result.current.favorites.isSuccess).toBe(true));
  await waitFor(() => expect(result.current.calls.isSuccess).toBe(true));
  await waitFor(() => expect(result.current.key.getExpiry()).toBe('never'));
  expect(result.current.favorites.data).toEqual([{ spec: 'saved-model' }]);
  expect(mockUserKey).toHaveBeenCalledTimes(1);
});

it('preserves a registered consumer disabling its background queries', async () => {
  const { result } = setup('USER', false);
  await waitFor(() => expect(result.current.key.getExpiry()).toBe('never'));
  expect(result.current.favorites.fetchStatus).toBe('idle');
  expect(result.current.calls.fetchStatus).toBe('idle');
  expect(mockFavorites).not.toHaveBeenCalled();
  expect(mockToolCalls).not.toHaveBeenCalled();
});
