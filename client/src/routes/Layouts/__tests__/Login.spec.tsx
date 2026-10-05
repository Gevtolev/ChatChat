/* eslint-disable i18next/no-literal-string */
import React from 'react';
import { RecoilRoot } from 'recoil';
import { render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import LoginLayout from '../Login';

let mockUserRole = 'GUEST';
jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({ isAuthenticated: true, user: { role: mockUserRole } }),
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
const mockStartupConfig = {};
jest.mock('~/data-provider', () => ({ useGetStartupConfig: () => ({ data: mockStartupConfig }) }));
jest.mock('~/components/Auth/AuthLayout', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => children,
}));

function renderLogin() {
  const router = createMemoryRouter(
    [
      {
        path: '/login',
        element: <LoginLayout />,
        children: [{ index: true, element: <form aria-label="login form" /> }],
      },
      { path: '/c/new', element: <div>chat</div> },
    ],
    { initialEntries: ['/login'] },
  );
  render(
    <RecoilRoot>
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </RecoilRoot>,
  );
  return router;
}

it('lets an authenticated guest reach the login form', () => {
  mockUserRole = 'GUEST';
  renderLogin();
  expect(screen.getByRole('form', { name: 'login form' })).toBeInTheDocument();
});

it('keeps the existing account redirect after registration', () => {
  mockUserRole = 'USER';
  const router = renderLogin();
  expect(router.state.location.pathname).toBe('/c/new');
});
