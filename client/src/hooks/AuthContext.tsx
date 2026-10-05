import {
  useRef,
  useMemo,
  useState,
  useEffect,
  useContext,
  useCallback,
  createContext,
} from 'react';
import { debounce } from 'lodash';
import { useRecoilState, useSetRecoilState } from 'recoil';
import { useNavigate } from 'react-router-dom';
import {
  apiBaseUrl,
  ErrorTypes,
  SystemRoles,
  setTokenHeader,
  isSystemRoleName,
  buildLoginRedirectUrl,
} from 'librechat-data-provider';
import type * as t from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { AxiosError } from 'axios';
import {
  useGetRole,
  useGetUserQuery,
  useLoginUserMutation,
  useLogoutUserMutation,
  useRefreshTokenMutation,
  useAnonymousLoginMutation,
  useGetStartupConfig,
} from '~/data-provider';
import { TAuthConfig, TUserContext, TAuthContext, TResError } from '~/common';
import { SESSION_KEY, isSafeRedirect, getPostLoginRedirect } from '~/utils';
import useTimeout from './useTimeout';
import store from '~/store';

const AuthContext = (import.meta.hot?.data?.__AuthContext ??
  createContext<TAuthContext | undefined>(undefined)) as React.Context<TAuthContext | undefined>;
if (import.meta.hot) {
  import.meta.hot.data.__AuthContext = AuthContext;
}

const AuthContextProvider = ({
  authConfig,
  children,
}: {
  authConfig?: TAuthConfig;
  children: ReactNode;
}) => {
  const isExternalRedirectRef = useRef(false);
  const hasFiredInitialSilentRefreshRef = useRef(false);
  const [user, setUser] = useRecoilState(store.user);
  const logoutRedirectRef = useRef<string | undefined>(undefined);
  const [token, setToken] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const setQueriesEnabled = useSetRecoilState<boolean>(store.queriesEnabled);

  const isGuest = user?.role === SystemRoles.GUEST;
  const userRoleName = user?.role ?? '';
  const isCustomRole = isAuthenticated && !!user?.role && !isSystemRoleName(user.role);

  const { data: userRole = null } = useGetRole(isGuest ? SystemRoles.GUEST : SystemRoles.USER, {
    enabled: !!(isAuthenticated && (user?.role ?? '')),
  });
  const { data: adminRole = null } = useGetRole(SystemRoles.ADMIN, {
    enabled: !!(isAuthenticated && user?.role === SystemRoles.ADMIN),
  });
  const { data: customRole = null } = useGetRole(isCustomRole ? userRoleName : '_', {
    enabled: isCustomRole,
  });

  const navigate = useNavigate();
  const { data: startupConfig, isLoading: isStartupConfigLoading } = useGetStartupConfig();
  const setUserContext = useMemo(
    () =>
      debounce((userContext: TUserContext) => {
        const { token, isAuthenticated, user, redirect } = userContext;
        setUser(user);
        setToken(token);
        setTokenHeader(token);
        setIsAuthenticated(isAuthenticated);
        if (isAuthenticated) {
          setQueriesEnabled(true);
        }

        const searchParams = new URLSearchParams(window.location.search);
        const guestLoginPage =
          user?.role === SystemRoles.GUEST &&
          /(?:^|\/)login(?:\/|$)/.test(window.location.pathname);
        const postLoginRedirect = guestLoginPage ? null : getPostLoginRedirect(searchParams);

        const logoutRedirect = logoutRedirectRef.current;
        logoutRedirectRef.current = undefined;

        const finalRedirect =
          logoutRedirect ??
          postLoginRedirect ??
          (redirect && isSafeRedirect(redirect) ? redirect : null);

        if (finalRedirect == null) {
          return;
        }

        navigate(finalRedirect, { replace: true });
      }, 50),
    [navigate, setUser, setQueriesEnabled],
  );
  const doSetError = useTimeout({ callback: (error) => setError(error as string | undefined) });

  const loginUser = useLoginUserMutation({
    onSuccess: (data: t.TLoginResponse) => {
      const { user, token, twoFAPending, tempToken } = data;
      if (twoFAPending) {
        navigate(`/login/2fa?tempToken=${tempToken}`, { replace: true });
        return;
      }
      setError(undefined);
      const guestConversation = isGuest ? sessionStorage.getItem(SESSION_KEY) : null;
      setUserContext({
        token,
        isAuthenticated: true,
        user,
        redirect:
          guestConversation && isSafeRedirect(guestConversation) ? guestConversation : '/c/new',
      });
    },
    onError: (error: TResError | unknown) => {
      const resError = error as TResError;
      const code = resError.response?.data?.code;
      doSetError(code === ErrorTypes.AUTH_CROSS_ORIGIN ? code : resError.message);
      // Preserve a valid redirect_to across login failures so the deep link survives retries.
      // Cannot use buildLoginRedirectUrl() here — it reads the current pathname (already /login)
      // and would return plain /login, dropping the redirect_to destination.
      const redirectTo = new URLSearchParams(window.location.search).get('redirect_to');
      const loginPath =
        redirectTo && isSafeRedirect(redirectTo)
          ? `/login?redirect_to=${encodeURIComponent(redirectTo)}`
          : '/login';
      navigate(loginPath, { replace: true });
    },
  });
  const logoutUser = useLogoutUserMutation({
    onSuccess: (data) => {
      if (data.redirect) {
        /** data.redirect is the IdP's end_session_endpoint URL — an absolute URL generated
         * server-side from trusted IdP metadata (not user input), so isSafeRedirect is bypassed.
         * setUserContext is debounced (50ms) and won't fire before page unload, so clear the
         * axios Authorization header synchronously to prevent in-flight requests. */
        isExternalRedirectRef.current = true;
        setTokenHeader(undefined);
        window.location.replace(data.redirect);
        return;
      }
      setUserContext({
        token: undefined,
        isAuthenticated: false,
        user: undefined,
        redirect: '/login',
      });
    },
    onError: (error) => {
      doSetError((error as Error).message);
      setUserContext({
        token: undefined,
        isAuthenticated: false,
        user: undefined,
        redirect: '/login',
      });
    },
  });
  const refreshToken = useRefreshTokenMutation();
  const anonymousLogin = useAnonymousLoginMutation();

  const logout = useCallback(
    (redirect?: string) => {
      if (redirect) {
        logoutRedirectRef.current = redirect;
      }
      logoutUser.mutate(undefined);
    },
    [logoutUser],
  );

  const userQuery = useGetUserQuery({ enabled: !!(token ?? '') });

  const login = (data: t.TLoginUser) => {
    loginUser.mutate(data);
  };

  const silentRefresh = useCallback(() => {
    if (authConfig?.test === true) {
      console.log('Test mode. Skipping silent refresh.');
      return;
    }
    if (isExternalRedirectRef.current) {
      return;
    }
    const baseUrl = apiBaseUrl();
    const rawPath = window.location.pathname;
    const currentPath =
      baseUrl && (rawPath === baseUrl || rawPath.startsWith(baseUrl + '/'))
        ? rawPath.slice(baseUrl.length) || '/'
        : rawPath;
    const isChatEntry =
      currentPath === '/' || currentPath === '/c' || currentPath.startsWith('/c/');
    const redirectToLogin = () => navigate(buildLoginRedirectUrl());
    const restoreSession = (
      data: Pick<t.TLoginResponse, 'user' | 'token'> | undefined,
    ): boolean => {
      const { user, token = '' } = data ?? {};
      if (!token) {
        return false;
      }
      if (user?.role === SystemRoles.GUEST && !isChatEntry) {
        setUserContext({ user, token, isAuthenticated: true });
        return true;
      }
      const storedRedirect = sessionStorage.getItem(SESSION_KEY);
      sessionStorage.removeItem(SESSION_KEY);
      const currentUrl = `${currentPath}${window.location.search}`;
      const fallbackRedirect = isSafeRedirect(currentUrl) ? currentUrl : '/c/new';
      const redirect =
        storedRedirect && isSafeRedirect(storedRedirect) ? storedRedirect : fallbackRedirect;
      setUserContext({ user, token, isAuthenticated: true, redirect });
      return true;
    };
    const establishGuest = async () => {
      if (startupConfig?.anonymousAccessEnabled !== true || !isChatEntry) {
        redirectToLogin();
        return;
      }
      const bootstrap = async () => {
        try {
          const restored = await refreshToken.mutateAsync(undefined);
          if (isExternalRedirectRef.current || restoreSession(restored)) {
            return;
          }
        } catch (refreshError) {
          if ((refreshError as AxiosError)?.response?.status !== 401) {
            redirectToLogin();
            return;
          }
        }
        if (isExternalRedirectRef.current) {
          return;
        }
        const data = await anonymousLogin.mutateAsync(undefined);
        restoreSession(data);
      };
      try {
        if (navigator.locks) {
          await navigator.locks.request('guest-session-bootstrap', bootstrap);
        } else {
          await bootstrap();
        }
      } catch (bootstrapError) {
        doSetError((bootstrapError as Error).message);
        redirectToLogin();
      }
    };
    refreshToken.mutate(undefined, {
      onSuccess: (data: t.TRefreshTokenResponse | undefined) => {
        if (isExternalRedirectRef.current || restoreSession(data)) {
          return;
        }
        void establishGuest();
      },
      onError: (refreshError) => {
        if (isExternalRedirectRef.current) {
          return;
        }
        if ((refreshError as AxiosError)?.response?.status === 401) {
          void establishGuest();
          return;
        }
        redirectToLogin();
      },
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- deps are stable at mount; adding refreshToken causes infinite re-fire
  }, [startupConfig?.anonymousAccessEnabled]);

  useEffect(() => {
    if (isExternalRedirectRef.current) {
      return;
    }
    if (userQuery.data) {
      setUser(userQuery.data);
    } else if (userQuery.isError) {
      doSetError((userQuery.error as Error).message);
      navigate(buildLoginRedirectUrl(), { replace: true });
    }
    if (error != null && error && isAuthenticated) {
      doSetError(undefined);
    }
    if (token == null || !token || !isAuthenticated) {
      /**
       * Fire the initial silent-refresh attempt exactly once. Without this
       * guard, waiting on `isStartupConfigLoading` below creates a feedback
       * loop: `silentRefresh` -> `useRefreshTokenMutation`'s `onMutate` calls
       * `queryClient.removeQueries()` -> wipes the startup-config cache too
       * -> `isStartupConfigLoading` flips back to true -> this effect
       * re-fires as it loads again -> once loaded, fires `silentRefresh`
       * again -> repeat forever.
       */
      if (hasFiredInitialSilentRefreshRef.current) {
        return;
      }
      /** Wait for the public guest-access setting before the initial refresh. */
      if (isStartupConfigLoading) {
        return;
      }
      hasFiredInitialSilentRefreshRef.current = true;
      silentRefresh();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- doSetError is a new reference every render (useTimeout doesn't memoize it); adding it would re-run this effect on every render
  }, [
    token,
    isAuthenticated,
    userQuery.data,
    userQuery.isError,
    userQuery.error,
    error,
    setUser,
    navigate,
    silentRefresh,
    isStartupConfigLoading,
    setUserContext,
  ]);

  useEffect(() => {
    const handleTokenUpdate = (event: CustomEvent<string>) => {
      console.log('tokenUpdated event received event');
      setUserContext({
        token: event.detail,
        isAuthenticated: true,
        user: user,
      });
    };

    window.addEventListener('tokenUpdated', handleTokenUpdate as EventListener);

    return () => {
      window.removeEventListener('tokenUpdated', handleTokenUpdate as EventListener);
    };
  }, [setUserContext, user]);

  const memoedValue = useMemo(
    () => ({
      user,
      token,
      error,
      login,
      logout,
      setError,
      roles: {
        [SystemRoles.USER]: userRole,
        [SystemRoles.ADMIN]: adminRole,
        ...(isGuest ? { [SystemRoles.GUEST]: userRole } : {}),
        ...(isCustomRole && customRole ? { [userRoleName]: customRole } : {}),
      },
      isAuthenticated,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- login is a new reference every render and logout is stable only via logoutUser; including them would defeat this memo
    [
      user,
      error,
      isAuthenticated,
      token,
      userRole,
      adminRole,
      isGuest,
      isCustomRole,
      userRoleName,
      customRole,
    ],
  );

  return <AuthContext.Provider value={memoedValue}>{children}</AuthContext.Provider>;
};

const useAuthContext = () => {
  const context = useContext(AuthContext);

  if (context === undefined) {
    throw new Error('useAuthContext should be used inside AuthProvider');
  }

  return context;
};

export { AuthContextProvider, useAuthContext, AuthContext };
