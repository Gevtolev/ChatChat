import { useMemo } from 'react';
import { useRecoilValue } from 'recoil';
import { QueryKeys, SystemRoles, dataService } from 'librechat-data-provider';
import { useQuery } from '@tanstack/react-query';
import type { QueryObserverResult, UseQueryOptions } from '@tanstack/react-query';
import type t from 'librechat-data-provider';
import { useGetEntitlements } from '../Misc/queries';
import store from '~/store';

export const useGetEndpointsQuery = <TData = t.TEndpointsConfig>(
  config?: UseQueryOptions<t.TEndpointsConfig, unknown, TData>,
): QueryObserverResult<TData> => {
  const queriesEnabled = useRecoilValue<boolean>(store.queriesEnabled);
  return useQuery<t.TEndpointsConfig, unknown, TData>(
    [QueryKeys.endpoints],
    () => dataService.getAIEndpoints(),
    {
      staleTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      ...config,
      enabled: (config?.enabled ?? true) === true && queriesEnabled,
    },
  );
};

/**
 * Auth-aware query key so unauthenticated (login page) and authenticated
 * (chat page) configs are cached independently, preventing stale
 * unauthenticated config from persisting after login.
 */
export const startupConfigKey = (isAuthenticated: boolean) =>
  [QueryKeys.startupConfig, isAuthenticated] as const;

export const useGetStartupConfig = (
  config?: UseQueryOptions<t.TStartupConfig>,
): QueryObserverResult<t.TStartupConfig> => {
  const queriesEnabled = useRecoilValue<boolean>(store.queriesEnabled);
  const user = useRecoilValue<t.TUser | undefined>(store.user);
  const isGuest = user?.role === SystemRoles.GUEST;
  const entitlements = useGetEntitlements({ enabled: isGuest });
  const query = useQuery<t.TStartupConfig>(
    startupConfigKey(!!user),
    () => dataService.getStartupConfig(),
    {
      staleTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      ...config,
      enabled: (config?.enabled ?? true) === true && queriesEnabled,
    },
  );
  const data = useMemo(() => {
    if (!isGuest || !query.data) {
      return query.data;
    }
    const lockedSpecs = new Set(entitlements.data?.lockedModelSpecs ?? []);
    const list = entitlements.data
      ? (query.data.modelSpecs?.list ?? []).filter(
          (spec) =>
            !lockedSpecs.has(spec.name) &&
            !spec.webSearch &&
            !spec.fileSearch &&
            !spec.executeCode &&
            !spec.memory &&
            !spec.artifacts &&
            !spec.mcpServers?.length &&
            !spec.preset.tools?.length,
        )
      : [];
    const defaultSpec = list.find((spec) => spec.default) ?? list[0];
    return {
      ...query.data,
      modelSpecs: {
        ...query.data.modelSpecs,
        enforce: query.data.modelSpecs?.enforce ?? false,
        prioritize: true,
        list: list.map((spec) => ({ ...spec, default: spec === defaultSpec })),
      },
    };
  }, [isGuest, query.data, entitlements.data]);
  if (isGuest && !entitlements.data) {
    return {
      ...query,
      data: undefined,
      error: null,
      isError: false,
      isSuccess: false,
      isLoading: true,
      isLoadingError: false,
      isRefetchError: false,
      isRefetching: false,
      status: 'loading',
    };
  }
  return { ...query, data } as QueryObserverResult<t.TStartupConfig>;
};
