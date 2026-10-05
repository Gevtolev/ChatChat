import { useState, useEffect } from 'react';
import { useRecoilValue } from 'recoil';
import { Link, Outlet, Navigate, useLocation } from 'react-router-dom';
import { SystemRoles } from 'librechat-data-provider';
import { useMediaQuery } from '@librechat/client';
import {
  useSearchEnabled,
  useAssistantsMap,
  useAuthContext,
  useLocalize,
  useAgentsMap,
  useFileMap,
} from '~/hooks';
import store from '~/store';
import {
  PromptGroupsProvider,
  AssistantsMapContext,
  AgentsMapContext,
  SetConvoProvider,
  FileMapContext,
} from '~/Providers';
import { useUserTermsQuery, useGetStartupConfig } from '~/data-provider';
import KeyboardShortcutsDialog from '~/components/Nav/KeyboardShortcutsDialog';
import KeyboardDeleteDialog from '~/components/Nav/KeyboardDeleteDialog';
import useKeyboardShortcuts from '~/hooks/useKeyboardShortcuts';
import { UnifiedSidebar } from '~/components/UnifiedSidebar';
import { TermsAndConditionsModal } from '~/components/ui';
import { useHealthCheck } from '~/data-provider';
import { Banner } from '~/components/Banners';
import { SESSION_KEY } from '~/utils';
import GuestUpgradeModal from '~/components/Auth/GuestUpgradeModal';

/** Isolates keyboard shortcut listeners so they only mount after auth. */
function KeyboardShortcutsProvider() {
  useKeyboardShortcuts();
  return (
    <>
      <KeyboardShortcutsDialog />
      <KeyboardDeleteDialog />
    </>
  );
}

export default function Root() {
  const [showTerms, setShowTerms] = useState(false);
  const [bannerHeight, setBannerHeight] = useState(0);
  const sidebarExpanded = useRecoilValue(store.sidebarExpanded);
  const isSmallScreen = useMediaQuery('(max-width: 768px)');

  const { user, isAuthenticated, logout } = useAuthContext();
  const isGuest = user?.role === SystemRoles.GUEST;
  const isRegistered = isAuthenticated && !isGuest;
  const canUseAgentsAndAssistants = isRegistered && !!user;
  const localize = useLocalize();
  const location = useLocation();

  useHealthCheck(isAuthenticated);

  const assistantsMap = useAssistantsMap({ isAuthenticated: canUseAgentsAndAssistants });
  const agentsMap = useAgentsMap({ isAuthenticated: canUseAgentsAndAssistants });
  const fileMap = useFileMap({ isAuthenticated: isRegistered });

  const { data: config } = useGetStartupConfig();
  const { data: termsData } = useUserTermsQuery({
    enabled: isRegistered && config?.interface?.termsOfService?.modalAcceptance === true,
  });

  useSearchEnabled(isRegistered);

  useEffect(() => {
    if (termsData) {
      setShowTerms(!termsData.termsAccepted);
    }
  }, [termsData]);

  const handleAcceptTerms = () => {
    setShowTerms(false);
  };

  const handleDeclineTerms = () => {
    setShowTerms(false);
    logout('/login?redirect=false');
  };

  if (!isAuthenticated) {
    return null;
  }
  if (isGuest && location.pathname !== '/' && !/^\/c(?:\/|$)/.test(location.pathname)) {
    return <Navigate to="/c/new" replace />;
  }

  return (
    <SetConvoProvider>
      <FileMapContext.Provider value={isGuest ? {} : fileMap}>
        <AssistantsMapContext.Provider value={assistantsMap}>
          <AgentsMapContext.Provider value={agentsMap}>
            <PromptGroupsProvider>
              <Banner onHeightChange={setBannerHeight} />
              <div className="flex" style={{ height: `calc(100dvh - ${bannerHeight}px)` }}>
                <div className="relative z-0 flex h-full w-full overflow-hidden">
                  {!isGuest && <UnifiedSidebar />}
                  {isGuest && (
                    <nav
                      className="absolute right-4 top-2 z-20"
                      aria-label={localize('com_auth_login')}
                    >
                      <Link
                        to="/login"
                        className="inline-flex h-9 items-center rounded-xl bg-text-primary px-4 text-sm font-medium text-surface-primary"
                        onClick={() =>
                          sessionStorage.setItem(
                            SESSION_KEY,
                            `${location.pathname}${location.search}`,
                          )
                        }
                      >
                        {localize('com_auth_login')}
                      </Link>
                    </nav>
                  )}
                  <div
                    className="relative flex h-full max-w-full flex-1 flex-col overflow-hidden"
                    style={{
                      transform:
                        !isGuest && isSmallScreen && sidebarExpanded
                          ? 'translateX(min(85vw, 380px))'
                          : 'none',
                      transition: 'transform 300ms cubic-bezier(0.2, 0, 0, 1)',
                    }}
                    inert={!isGuest && isSmallScreen && sidebarExpanded ? '' : undefined}
                  >
                    <Outlet />
                  </div>
                </div>
              </div>
            </PromptGroupsProvider>
          </AgentsMapContext.Provider>
          {!isGuest && config?.interface?.termsOfService?.modalAcceptance === true && (
            <TermsAndConditionsModal
              open={showTerms}
              onOpenChange={setShowTerms}
              onAccept={handleAcceptTerms}
              onDecline={handleDeclineTerms}
              title={config.interface.termsOfService.modalTitle}
              modalContent={config.interface.termsOfService.modalContent}
            />
          )}
          {isGuest && <GuestUpgradeModal />}
          {!isGuest && <KeyboardShortcutsProvider />}
        </AssistantsMapContext.Provider>
      </FileMapContext.Provider>
    </SetConvoProvider>
  );
}
