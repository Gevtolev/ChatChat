// file deepcode ignore HardcodedNonCryptoSecret: No hardcoded secrets
import { useEffect } from 'react';
import { useSetRecoilState } from 'recoil';
import { ViolationTypes, ErrorTypes, SystemRoles, alternateName } from 'librechat-data-provider';
import type { LocalizeFunction } from '~/common';
import { formatJSON, extractJson, isJson } from '~/utils/json';
import { useLocalize, useAuthContext } from '~/hooks';
import CodeBlock from './CodeBlock';
import store from '~/store';

const localizedErrorPrefix = 'com_error';

type TConcurrent = {
  limit: number;
};

type TMessageLimit = {
  max: number;
  windowInMinutes: number;
};

type TTokenBalance = {
  type: ViolationTypes | ErrorTypes;
  balance: number;
  tokenCost: number;
  promptTokens: number;
  prev_count: number;
  violation_count: number;
  date: Date;
  generations?: unknown[];
};

type TExpiredKey = {
  expiredAt: string;
  endpoint: string;
};

type TUpgradeRequiredModel = {
  current_plan: string;
  required_tier: string;
};

type TFeatureNotAvailable = {
  feature: string;
};

type TUpgradeRequiredQuota = {
  used: number;
  limit: number;
};

type TInsufficientCredits = {
  remaining: number;
  required: number;
};

type TGenericError = {
  info: string;
};

const errorMessages = {
  [ErrorTypes.MODERATION]: 'com_error_moderation',
  [ErrorTypes.NO_USER_KEY]: 'com_error_no_user_key',
  [ErrorTypes.INVALID_USER_KEY]: 'com_error_invalid_user_key',
  [ErrorTypes.NO_BASE_URL]: 'com_error_no_base_url',
  [ErrorTypes.INVALID_BASE_URL]: 'com_error_invalid_base_url',
  [ErrorTypes.INVALID_ACTION]: `com_error_${ErrorTypes.INVALID_ACTION}`,
  [ErrorTypes.INVALID_REQUEST]: `com_error_${ErrorTypes.INVALID_REQUEST}`,
  [ErrorTypes.REFUSAL]: 'com_error_refusal',
  [ErrorTypes.MISSING_MODEL]: (json: TGenericError, localize: LocalizeFunction) => {
    const { info: endpoint } = json;
    const provider = (alternateName[endpoint ?? ''] as string | undefined) ?? endpoint ?? 'unknown';
    return localize('com_error_missing_model', { 0: provider });
  },
  [ErrorTypes.MODELS_NOT_LOADED]: 'com_error_models_not_loaded',
  [ErrorTypes.ENDPOINT_MODELS_NOT_LOADED]: (json: TGenericError, localize: LocalizeFunction) => {
    const { info: endpoint } = json;
    const provider = (alternateName[endpoint ?? ''] as string | undefined) ?? endpoint ?? 'unknown';
    return localize('com_error_endpoint_models_not_loaded', { 0: provider });
  },
  [ErrorTypes.NO_SYSTEM_MESSAGES]: `com_error_${ErrorTypes.NO_SYSTEM_MESSAGES}`,
  [ErrorTypes.EXPIRED_USER_KEY]: (json: TExpiredKey, localize: LocalizeFunction) => {
    const { expiredAt, endpoint } = json;
    return localize('com_error_expired_user_key', { 0: endpoint, 1: expiredAt });
  },
  [ErrorTypes.INPUT_LENGTH]: (json: TGenericError, localize: LocalizeFunction) => {
    const { info } = json;
    return localize('com_error_input_length', { 0: info });
  },
  [ErrorTypes.INVALID_AGENT_PROVIDER]: (json: TGenericError, localize: LocalizeFunction) => {
    const { info } = json;
    const provider = (alternateName[info] as string | undefined) ?? info;
    return localize('com_error_invalid_agent_provider', { 0: provider });
  },
  [ErrorTypes.GOOGLE_ERROR]: (json: TGenericError) => {
    const { info } = json;
    return info;
  },
  [ErrorTypes.GOOGLE_TOOL_CONFLICT]: 'com_error_google_tool_conflict',
  [ErrorTypes.STREAM_EXPIRED]: 'com_error_stream_expired',
  [ViolationTypes.BAN]:
    'Your account has been temporarily banned due to violations of our service.',
  [ViolationTypes.ILLEGAL_MODEL_REQUEST]: (json: TGenericError, localize: LocalizeFunction) => {
    const { info } = json;
    const [endpoint, model = 'unknown'] = info?.split('|') ?? [];
    const provider = (alternateName[endpoint ?? ''] as string | undefined) ?? endpoint ?? 'unknown';
    return localize('com_error_illegal_model_request', { 0: model, 1: provider });
  },
  invalid_api_key:
    'Invalid API key. Please check your API key and try again. You can do this by clicking on the model logo in the left corner of the textbox and selecting "Set Token" for the current selected endpoint. Thank you for your understanding.',
  insufficient_quota:
    'We apologize for any inconvenience caused. The default API key has reached its limit. To continue using this service, please set up your own API key. You can do this by clicking on the model logo in the left corner of the textbox and selecting "Set Token" for the current selected endpoint. Thank you for your understanding.',
  concurrent: (json: TConcurrent) => {
    const { limit } = json;
    const plural = limit > 1 ? 's' : '';
    return `Only ${limit} message${plural} at a time. Please allow any other responses to complete before sending another message, or wait one minute.`;
  },
  message_limit: (json: TMessageLimit) => {
    const { max, windowInMinutes } = json;
    const plural = max > 1 ? 's' : '';
    return `You hit the message limit. You have a cap of ${max} message${plural} per ${
      windowInMinutes > 1 ? `${windowInMinutes} minutes` : 'minute'
    }.`;
  },
  upgrade_required_model: (json: TUpgradeRequiredModel, localize: LocalizeFunction) => {
    const { required_tier } = json;
    return localize('com_error_upgrade_required_model', { 0: required_tier });
  },
  feature_not_available: (json: TFeatureNotAvailable, localize: LocalizeFunction) => {
    const { feature } = json;
    return localize('com_error_feature_not_available', { 0: feature });
  },
  /** The free tier's message cap. Only free is counted in messages, so this is
   *  always the upgrade moment rather than a periodic reset. */
  upgrade_required_quota: (json: TUpgradeRequiredQuota, localize: LocalizeFunction) => {
    const { limit } = json;
    return localize('com_error_upgrade_required_quota', { 0: String(limit) });
  },
  /** Emitted when an upstream model provider rejects *our* credentials or
   *  billing. Deliberately says nothing about the user's own balance: the
   *  provider's own wording for this ("Balance is insufficient") used to be
   *  appended verbatim, which told a user with 42 million credits that their
   *  allowance had run out, in our own product's vocabulary for it. */
  provider_unavailable: (_json: unknown, localize: LocalizeFunction) =>
    localize('com_error_provider_unavailable'),
  insufficient_credits: (json: TInsufficientCredits, localize: LocalizeFunction) => {
    const { remaining, required } = json;
    /** A user at zero has nothing to compare against, and naming the price of
     *  the message they cannot send reads as a taunt. Only somebody with credits
     *  left is helped by the two numbers, because for them the shorter message
     *  they were about to give up on would in fact go through. */
    if (remaining > 0 && required > 0) {
      return localize('com_error_insufficient_credits_partial', {
        0: remaining.toLocaleString(),
        1: required.toLocaleString(),
      });
    }
    return localize('com_error_insufficient_credits');
  },
  token_balance: (json: TTokenBalance) => {
    const { balance, tokenCost, promptTokens, generations } = json;
    const message = `Insufficient Funds! Balance: ${balance}. Prompt tokens: ${promptTokens}. Cost: ${tokenCost}.`;
    return (
      <>
        {message}
        {generations && (
          <>
            <br />
            <br />
          </>
        )}
        {generations && (
          <CodeBlock
            lang="Generations"
            error={true}
            codeChildren={formatJSON(JSON.stringify(generations))}
          />
        )}
      </>
    );
  },
};

const Error = ({ text }: { text: string }) => {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const setGuestUpgradeModalOpen = useSetRecoilState(store.guestUpgradeModalOpen);
  const jsonString = extractJson(text);
  const json = isJson(jsonString) ? JSON.parse(jsonString) : null;
  const isGuestQuota =
    user?.role === SystemRoles.GUEST && (json?.code || json?.type) === 'upgrade_required_quota';
  useEffect(() => {
    if (isGuestQuota) {
      setGuestUpgradeModalOpen(true);
    }
  }, [isGuestQuota, setGuestUpgradeModalOpen]);
  const errorMessage = text.length > 512 && !jsonString ? text.slice(0, 512) + '...' : text;
  const defaultResponse = `Something went wrong. Here's the specific error message we encountered: ${errorMessage}`;

  if (!isJson(jsonString)) {
    return defaultResponse;
  }

  if (isGuestQuota) {
    return localize('com_error_guest_quota');
  }
  const errorKey = json.code || json.type;
  const keyExists = errorKey && errorMessages[errorKey];

  if (keyExists && typeof errorMessages[errorKey] === 'function') {
    return errorMessages[errorKey](json, localize, user?.role);
  } else if (keyExists && keyExists.startsWith(localizedErrorPrefix)) {
    return localize(errorMessages[errorKey]);
  } else if (keyExists) {
    return errorMessages[errorKey];
  } else {
    return defaultResponse;
  }
};

export default Error;
