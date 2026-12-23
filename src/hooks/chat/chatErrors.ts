import { formatByokChatError, sanitizeUserErrorMessage } from '../../services/byokErrors';

const BYOK_ERROR_PREFIX_RE = /^(\w+( \w+)*) error! /;
const LEGACY_ERROR_PREFIX_RE = /^(Proxy|OpenRouter|OpenAI|Anthropic|Gemini|DeepSeek) error!\s*(status:\s*\d+,?\s*message:\s*)?/i;

/**
 * Builds the toast action for a network-classified failure: runs the neutral
 * reachability probe and refines the message. If the internet is up while the
 * provider is not, the real problem is network-level filtering of the
 * provider's domain (ISP/DPI/firewall/VPN) — the advice differs completely
 * from "check your internet", and retrying on the same network is futile.
 */
function networkToastAction(
  byok: ReturnType<typeof formatByokChatError>
): { label: string; onClick: () => void } | undefined {
  if (byok.kind !== 'network') return undefined;
  // Warm the reachability cache in the background without blocking error rendering.
  void import('../../services/providerReachability')
    .then(({ isGeneralInternetReachable }) => isGeneralInternetReachable())
    .catch(() => false);
  return {
    label: 'Connection',
    onClick: () => {
      void import('../../services/providerReachability')
        .then(({ isGeneralInternetReachable }) => isGeneralInternetReachable())
        .then((internetOk) => {
          showToastRef.current?.(
            internetOk
              ? 'Your internet is working, but this provider is unreachable from your network — likely blocked by your ISP, firewall, or VPN. Try a different network or VPN, or switch providers in Settings → Providers.'
              : 'Could not reach the internet. Check your connection or VPN and try again.',
            'warning'
          );
        })
        .catch(() => {});
    },
  };
}

/** Late-bound so the helper above can live above the hook's scope. */
export let showToastRef: { current: ((msg: string, type?: 'success' | 'error' | 'info' | 'warning') => void) | null } = { current: null };

export const formatChatError = async (
  err: unknown
): Promise<{ errorMessage: string; toastAction?: { label: string; onClick: () => void }; isDailyLimit: boolean }> => {
  const byok = formatByokChatError(err);
  if (byok.kind !== 'unknown' || BYOK_ERROR_PREFIX_RE.test(byok.raw)) {
    return {
      errorMessage: byok.message,
      isDailyLimit: byok.kind === 'quota',
      toastAction: networkToastAction(byok),
    };
  }

  const isTooLarge = err instanceof Error && err.message.includes('too large');
  if (isTooLarge) {
    return {
      errorMessage: 'File is too large for the database. Try a smaller file, or resize the image before attaching it.',
      isDailyLimit: false,
    };
  }

  const rawMsg = err instanceof Error ? err.message : (typeof err === 'string' ? err : '');
  const isProxyMessage = rawMsg.includes('error!') || rawMsg.includes('status:');
  const stripped = isProxyMessage ? rawMsg.replace(LEGACY_ERROR_PREFIX_RE, '') : rawMsg;
  const fallbackMessage = sanitizeUserErrorMessage(
    stripped,
    'An error occurred while getting response.'
  );

  return {
    errorMessage: fallbackMessage,
    isDailyLimit: false,
  };
};
