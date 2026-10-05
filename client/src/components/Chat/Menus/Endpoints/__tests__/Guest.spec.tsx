import React from 'react';
import { render, screen } from '@testing-library/react';
import { ModelSelectorProvider, useModelSelectorContext } from '../ModelSelectorContext';
import type { TStartupConfig } from 'librechat-data-provider';

let mockRole = 'GUEST';
const mockListAgents = jest.fn();
jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: { role: mockRole } }),
  useAgentDefaultPermissionLevel: () => 1,
  useSelectorEffects: () => undefined,
  useKeyDialog: () => ({}),
  useEndpoints: () => ({
    mappedEndpoints: [{ value: 'openAI', label: 'raw premium endpoint' }],
    endpointRequiresUserKey: () => false,
  }),
  useLocalize: () => (key: string) => key,
}));
jest.mock('~/Providers', () => ({
  useAgentsMapContext: () => undefined,
  useAssistantsMapContext: () => undefined,
  useLiveAnnouncer: () => ({ announcePolite: jest.fn() }),
}));
jest.mock('~/data-provider', () => ({
  useGetEndpointsQuery: () => ({ data: {} }),
  useListAgentsQuery: (_params: object, options: { enabled: boolean }) => {
    mockListAgents(options);
    return { data: null };
  },
  useGetEntitlements: () => ({ data: { lockedModelSpecs: ['premium'] } }),
}));
jest.mock('../ModelSelectorChatContext', () => ({
  useModelSelectorChatContext: () => ({
    endpoint: 'agents',
    model: 'cheap',
    spec: 'cheap',
    getConversation: jest.fn(),
    newConversation: jest.fn(),
  }),
}));
jest.mock('~/hooks/Input/useSelectMention', () => ({ __esModule: true, default: () => ({}) }));

const startup = {
  modelSpecs: {
    list: [
      {
        name: 'premium',
        label: 'Premium model',
        preset: { endpoint: 'agents', agent_id: 'ephemeral__premium' },
      },
      {
        name: 'cheap',
        label: 'Cheap model',
        preset: { endpoint: 'agents', agent_id: 'ephemeral__cheap' },
      },
    ],
  },
} as TStartupConfig;

function PickerItems() {
  const { modelSpecs, mappedEndpoints } = useModelSelectorContext();
  return (
    <ul>
      {modelSpecs.map(({ name, label }) => (
        <li key={name}>{label}</li>
      ))}
      {mappedEndpoints.map(({ value, label }) => (
        <li key={value}>{label}</li>
      ))}
    </ul>
  );
}

it('shows guest accessible ephemeral models without raw endpoints or Agent browsing', () => {
  mockRole = 'GUEST';
  render(
    <ModelSelectorProvider startupConfig={startup}>
      <PickerItems />
    </ModelSelectorProvider>,
  );
  expect(screen.getByText('Cheap model')).toBeInTheDocument();
  expect(screen.queryByText('Premium model')).not.toBeInTheDocument();
  expect(screen.queryByText('raw premium endpoint')).not.toBeInTheDocument();
  expect(mockListAgents).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }));
});

it('retains premium choices and raw endpoints for a registered account', () => {
  mockRole = 'USER';
  render(
    <ModelSelectorProvider startupConfig={startup}>
      <PickerItems />
    </ModelSelectorProvider>,
  );
  expect(screen.getByText('Premium model')).toBeInTheDocument();
  expect(screen.getByText('raw premium endpoint')).toBeInTheDocument();
});
