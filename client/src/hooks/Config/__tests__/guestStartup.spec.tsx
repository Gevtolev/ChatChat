import { RecoilRoot } from 'recoil';
import { renderHook } from '@testing-library/react';
import type { TUser } from 'librechat-data-provider';
import useAppStartup from '../useAppStartup';

const mockSpeechInit = jest.fn();
jest.mock('../useSpeechSettingsInit', () => ({
  __esModule: true,
  default: (enabled: boolean) => mockSpeechInit(enabled),
}));
jest.mock('~/hooks', () => ({ useHasAccess: () => false }));
jest.mock('~/data-provider', () => ({
  useMCPToolsQuery: () => ({}),
  useMCPServersQuery: () => ({}),
}));

it('does not request guest speech configuration', () => {
  renderHook(() => useAppStartup({ user: { id: 'guest', role: 'GUEST' } as TUser }), {
    wrapper: RecoilRoot,
  });
  expect(mockSpeechInit).toHaveBeenLastCalledWith(false);
});
