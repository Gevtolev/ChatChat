import React from 'react';
import { RecoilRoot } from 'recoil';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TStartupConfig, TUser, TEntitlements } from 'librechat-data-provider';
import { useGetStartupConfig } from '../queries';
import store from '~/store';

const mockStartupConfig = jest.fn();
const mockEntitlements = jest.fn();
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    getStartupConfig: () => mockStartupConfig(),
    getEntitlements: () => mockEntitlements(),
  },
}));

const startup = {
  modelSpecs: {
    list: [
      {
        name: 'premium',
        default: true,
        preset: { endpoint: 'agents', agent_id: 'ephemeral__premium', model: 'premium' },
      },
      {
        name: 'cheap',
        preset: { endpoint: 'agents', agent_id: 'ephemeral__cheap', model: 'cheap' },
      },
    ],
  },
} as TStartupConfig;

function setup(role = 'GUEST', entitlements?: TEntitlements, config = startup) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mockStartupConfig.mockResolvedValue(config);
  mockEntitlements.mockImplementation(() =>
    entitlements ? Promise.resolve(entitlements) : new Promise(() => {}),
  );
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <RecoilRoot
      initializeState={({ set }) => {
        set(store.user, { id: '1', role } as TUser);
        set(store.queriesEnabled, true);
      }}
    >
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </RecoilRoot>
  );
  return renderHook(() => useGetStartupConfig(), { wrapper });
}

it('hides all guest models until entitlements establish the allowed list', async () => {
  const { result } = setup();
  await waitFor(() => expect(mockStartupConfig).toHaveBeenCalled());
  expect(result.current.data).toBeUndefined();
  expect(result.current.isLoading).toBe(true);
});

it('removes guest premium models and defaults to a remaining accessible model', async () => {
  const { result } = setup('GUEST', { lockedModelSpecs: ['premium'] } as TEntitlements);
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  expect(result.current.data?.modelSpecs?.list.map(({ name }) => name)).toEqual(['cheap']);
  expect(result.current.data?.modelSpecs?.list[0].default).toBe(true);
});

it('preserves registered account models and their existing default', async () => {
  const { result } = setup('USER');
  await waitFor(() => expect(result.current.data).toBeDefined());
  expect(result.current.data?.modelSpecs?.list.map(({ name }) => name)).toEqual([
    'premium',
    'cheap',
  ]);
  expect(result.current.data?.modelSpecs?.list[0].default).toBe(true);
});

it('excludes guest model specs that require advanced tools', async () => {
  const withTools = {
    ...startup,
    modelSpecs: {
      ...startup.modelSpecs,
      list: [
        { name: 'cheap-tools', preset: { endpoint: 'openAI', model: 'cheap' }, webSearch: true },
        ...startup.modelSpecs!.list,
      ],
    },
  } as TStartupConfig;
  const { result } = setup('GUEST', { lockedModelSpecs: ['premium'] } as TEntitlements, withTools);
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  expect(result.current.data?.modelSpecs?.list.map(({ name }) => name)).toEqual(['cheap']);
});

it.each([
  { name: 'cheap-memory', memory: true, preset: { endpoint: 'openAI', model: 'cheap' } },
  {
    name: 'cheap-preset-tools',
    preset: { endpoint: 'openAI', model: 'cheap', tools: ['web_search'] },
  },
])('excludes guest advanced model spec $name', async (advanced) => {
  const config = {
    ...startup,
    modelSpecs: { ...startup.modelSpecs, list: [advanced, ...startup.modelSpecs!.list] },
  } as TStartupConfig;
  const { result } = setup('GUEST', { lockedModelSpecs: ['premium'] } as TEntitlements, config);
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  expect(result.current.data?.modelSpecs?.list.map(({ name }) => name)).toEqual(['cheap']);
});
