import React from 'react';
import { RecoilRoot } from 'recoil';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import GuestUpgradeModal from '../GuestUpgradeModal';
import { SESSION_KEY } from '~/utils';
import store from '~/store';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
function Location() {
  const location = useLocation();
  return <output>{location.pathname}</output>;
}

it('preserves the selected conversation when the guest chooses login', () => {
  sessionStorage.clear();
  render(
    <RecoilRoot initializeState={({ set }) => set(store.guestUpgradeModalOpen, true)}>
      <MemoryRouter initialEntries={['/c/trial-chat']}>
        <GuestUpgradeModal />
        <Location />
      </MemoryRouter>
    </RecoilRoot>,
  );
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'com_auth_login' }));
  expect(sessionStorage.getItem(SESSION_KEY)).toBe('/c/trial-chat');
  expect(screen.getByText('/login')).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});
