import React from 'react';
import { RecoilRoot } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import Presentation from '../Presentation';

jest.mock('~/hooks', () => ({
  useSetFilesToDelete: () => jest.fn(),
  useAuthContext: () => ({ user: { role: 'GUEST' } }),
}));
jest.mock('~/data-provider', () => ({
  useDeleteFilesMutation: () => ({ mutateAsync: jest.fn() }),
}));
jest.mock('~/hooks/Artifacts/useResetArtifactsOnConversationChange', () => ({
  __esModule: true,
  default: () => undefined,
}));
jest.mock('~/components/Chat/Input/Files/DragDropWrapper', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => (
    <div role="region" aria-label="file drop">
      {children}
    </div>
  ),
}));
jest.mock('~/components/SidePanel', () => ({
  SidePanelGroup: ({ children }: { children: React.ReactNode }) => <aside>{children}</aside>,
}));

it('renders basic guest chat without upload or side panel controls', () => {
  render(
    <RecoilRoot>
      <QueryClientProvider client={new QueryClient()}>
        <Presentation>
          <textarea aria-label="message" />
        </Presentation>
      </QueryClientProvider>
    </RecoilRoot>,
  );
  expect(screen.getByRole('textbox', { name: 'message' })).toBeInTheDocument();
  expect(screen.queryByRole('region', { name: 'file drop' })).not.toBeInTheDocument();
  expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
});
