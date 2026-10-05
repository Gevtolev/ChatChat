import React from 'react';
import { RecoilRoot } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { TUser } from 'librechat-data-provider';
import { useGetFiles, useGetFileConfig } from '../queries';
import store from '~/store';

const mockGetFiles = jest.fn().mockResolvedValue([]);
const mockFileConfig = jest.fn().mockResolvedValue({});
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: { getFiles: () => mockGetFiles(), getFileConfig: () => mockFileConfig() },
}));

function setup(role: string) {
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <RecoilRoot
      initializeState={({ set }) => {
        set(store.user, { id: '1', role } as TUser);
        set(store.queriesEnabled, true);
      }}
    >
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        {children}
      </QueryClientProvider>
    </RecoilRoot>
  );
  return renderHook(() => ({ files: useGetFiles(), config: useGetFileConfig() }), { wrapper });
}

it('does not fetch guest files or upload configuration from unguarded consumers', async () => {
  jest.clearAllMocks();
  const { result } = setup('GUEST');
  await waitFor(() => expect(result.current.files.fetchStatus).toBe('idle'));
  expect(mockGetFiles).not.toHaveBeenCalled();
  expect(mockFileConfig).not.toHaveBeenCalled();
});

it('keeps file queries available for registered accounts', async () => {
  jest.clearAllMocks();
  const { result } = setup('USER');
  await waitFor(() => expect(result.current.files.isSuccess).toBe(true));
  expect(mockGetFiles).toHaveBeenCalledTimes(1);
  expect(mockFileConfig).toHaveBeenCalledTimes(1);
});
