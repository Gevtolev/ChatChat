/* eslint-disable i18next/no-literal-string */
import React from 'react';
import { RecoilRoot } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import ChatForm from '../Input/ChatForm';
import { ChatFormProvider } from '~/Providers';
import type { ChatFormValues } from '~/common';
import store from '~/store';

let mockSubmitting = false;
const mockSubmit = jest.fn();
const mockSubmitDuringRun = jest.fn();
const mockStop = jest.fn();

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  TextareaAutosize: jest.requireActual('react').forwardRef(function Input(
    props: React.TextareaHTMLAttributes<HTMLTextAreaElement>,
    ref: React.Ref<HTMLTextAreaElement>,
  ) {
    return <textarea {...props} ref={ref} />;
  }),
}));

jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: { role: 'GUEST' } }),
  useFocusChatEffect: () => undefined,
  useLocalize: () => (key: string) => key,
  useTextarea: () => ({
    textAreaRef: { current: null },
    registerProps: { ref: jest.fn() },
    handlePaste: jest.fn(),
    handleKeyDown: jest.fn(),
    handleCompositionStart: jest.fn(),
    handleCompositionEnd: jest.fn(),
  }),
  useAutoSave: () => undefined,
  useRequiresKey: () => false,
  useHandleKeyUp: () => jest.fn(),
  useQueryParams: () => undefined,
  useSubmitMessage: () => ({ submitMessage: mockSubmit, generateConversation: jest.fn() }),
}));
jest.mock('~/data-provider', () => ({ useGetStartupConfig: () => ({ data: { interface: {} } }) }));
jest.mock('~/hooks/Chat/useSteering', () => ({
  __esModule: true,
  default: () => ({
    enabled: true,
    duringRunActive: mockSubmitting,
    submitDuringRun: mockSubmitDuringRun,
    canControlGeneration: false,
    inFlight: [],
    pendingSteers: [],
    queuedMessages: [],
  }),
}));
jest.mock('../Input/DuringRunSendButton', () => ({
  __esModule: true,
  default: () => <button>send during run</button>,
}));
jest.mock('../Input/PendingSteerChips', () => ({ __esModule: true, default: () => null }));
jest.mock('../Input/InFlightSteers', () => ({ __esModule: true, default: () => null }));
jest.mock('../Input/Files/AttachFileChat', () => ({
  __esModule: true,
  default: () => <button>upload</button>,
}));
jest.mock('../Input/Files/FileFormChat', () => ({
  __esModule: true,
  default: () => <div>files</div>,
}));
jest.mock('../Input/Mention', () => ({
  __esModule: true,
  default: () => <button>mentions</button>,
}));
jest.mock('../Input/PromptsCommand', () => ({
  __esModule: true,
  default: () => <button>prompts</button>,
}));
jest.mock('../Input/SkillsCommand', () => ({
  __esModule: true,
  default: () => <button>skills</button>,
}));
jest.mock('../Input/AudioRecorder', () => ({
  __esModule: true,
  default: () => <button>audio</button>,
}));
jest.mock('../Input/StreamAudio', () => ({ __esModule: true, default: () => null }));
jest.mock('../Input/BadgeRow', () => ({ __esModule: true, default: () => <button>tools</button> }));
jest.mock('../Input/EditBadges', () => ({
  __esModule: true,
  default: () => <button>edit tools</button>,
}));
jest.mock('../Input/PendingManualSkillsChips', () => ({ __esModule: true, default: () => null }));
jest.mock('../Input/SendButton', () => ({
  __esModule: true,
  default: jest.requireActual('react').forwardRef(function Send() {
    return <button>send</button>;
  }),
}));

jest.mock('~/Providers', () => ({
  ...jest.requireActual('~/Providers'),
  useChatContext: () => ({
    files: new Map(),
    setFiles: jest.fn(),
    conversation: { conversationId: 'new', endpoint: 'agents', spec: 'cheap' },
    isSubmitting: mockSubmitting,
    setFilesLoading: jest.fn(),
    newConversation: jest.fn(),
    handleStopGenerating: mockStop,
    stopGenerating: jest.fn(),
  }),
  useAddedChatContext: () => ({}),
  useAssistantsMapContext: () => ({}),
}));

beforeEach(() => {
  mockSubmitting = false;
  jest.clearAllMocks();
});

function Composer({ text = '' }: { text?: string }) {
  const methods = useForm<ChatFormValues>({ defaultValues: { text } });
  return (
    <ChatFormProvider {...methods}>
      <ChatForm />
    </ChatFormProvider>
  );
}

it('keeps the guest text composer without files, tools, prompts or skills', () => {
  render(
    <RecoilRoot>
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <Composer />
        </MemoryRouter>
      </QueryClientProvider>
    </RecoilRoot>,
  );
  expect(screen.getByRole('button', { name: 'send' })).toBeInTheDocument();
  for (const name of ['upload', 'mentions', 'prompts', 'skills', 'tools', 'edit tools', 'audio']) {
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
  }
});

it('blocks guest submits during generation while retaining the stop action', async () => {
  mockSubmitting = true;
  render(
    <RecoilRoot initializeState={({ set }) => set(store.showStopButtonByIndex(0), true)}>
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <Composer text="extra trial message" />
        </MemoryRouter>
      </QueryClientProvider>
    </RecoilRoot>,
  );
  expect(screen.queryByRole('button', { name: 'send during run' })).not.toBeInTheDocument();
  expect(screen.getByRole('textbox')).toBeDisabled();
  await act(async () => {
    fireEvent.submit(screen.getByRole('textbox').closest('form')!);
  });
  expect(mockSubmitDuringRun).not.toHaveBeenCalled();
  expect(mockSubmit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('stop-generation-button'));
  expect(mockStop).toHaveBeenCalledTimes(1);
});
