import React from 'react';
import { RecoilRoot, useRecoilValue } from 'recoil';
import { render, screen, waitFor } from '@testing-library/react';
import Error from '../Error';
import store from '~/store';

jest.mock('../CodeBlock', () => ({ __esModule: true, default: () => null }));
let mockRole = 'GUEST';
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAuthContext: () => ({ user: { role: mockRole } }),
}));

function Probe() {
  const open = useRecoilValue(store.guestUpgradeModalOpen);
  return <output>{String(open)}</output>;
}

function renderError(text: string) {
  render(
    <RecoilRoot>
      <Error text={text} />
      <Probe />
    </RecoilRoot>,
  );
}

it('opens the guest login prompt only on quota exhaustion', async () => {
  mockRole = 'GUEST';
  renderError('{"code":"upgrade_required_quota","limit":3,"used":3}');
  await waitFor(() => expect(screen.getByText('true')).toBeInTheDocument());
  expect(screen.getByText('com_error_guest_quota')).toBeInTheDocument();
});

it('keeps the registered Free upgrade message without a guest prompt', () => {
  mockRole = 'USER';
  renderError('{"code":"upgrade_required_quota","limit":3,"used":3}');
  expect(screen.getByText('com_error_upgrade_required_quota')).toBeInTheDocument();
  expect(screen.getByText('false')).toBeInTheDocument();
});

it('does not open a login prompt for a guest provider failure', () => {
  mockRole = 'GUEST';
  renderError('{"code":"provider_unavailable"}');
  expect(screen.getByText('com_error_provider_unavailable')).toBeInTheDocument();
  expect(screen.getByText('false')).toBeInTheDocument();
});
