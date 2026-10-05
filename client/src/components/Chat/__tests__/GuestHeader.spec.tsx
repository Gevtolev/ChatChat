/* eslint-disable i18next/no-literal-string */
import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import Header from '../Header';

jest.mock('~/hooks', () => ({
  useHasAccess: () => false,
  useAuthContext: () => ({ user: { role: 'GUEST' } }),
  useLocalize: () => (key: string) => key,
}));
jest.mock('~/data-provider', () => ({ useGetStartupConfig: () => ({ data: {} }) }));
jest.mock('../Menus/Endpoints/ModelSelector', () => ({
  __esModule: true,
  default: () => <button>model picker</button>,
}));
jest.mock('../ExportAndShareMenu', () => ({
  __esModule: true,
  default: () => <button>export</button>,
}));
jest.mock('../Menus', () => ({
  OpenSidebar: () => <button>sidebar</button>,
  PresetsMenu: () => <button>presets</button>,
}));
jest.mock('~/components/Nav/NewChat', () => ({
  __esModule: true,
  default: () => <button>new chat</button>,
}));

it('keeps guest chat actions without exporting or account-only menus', () => {
  render(
    <RecoilRoot>
      <MemoryRouter>
        <Header />
      </MemoryRouter>
    </RecoilRoot>,
  );
  expect(screen.getByRole('button', { name: 'model picker' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'new chat' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'export' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'sidebar' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'presets' })).not.toBeInTheDocument();
});
