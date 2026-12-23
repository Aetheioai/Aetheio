/**
 * Unified provider lookup across builtins and user-added custom providers.
 * Ordering: builtins in canonical BYOK_PROVIDER_IDS order, then customs by creation time.
 */

import { useMemo } from 'react';
import {
  BYOK_PROVIDERS,
  BYOK_PROVIDER_IDS,
  buildCustomProviderDef,
  isByokProviderId,
  isCustomProviderId,
  type AnyProviderId,
  type ByokProviderDef,
} from '../config/byokProviders';
import { useByokStore } from '../store/useByokStore';

export function useAllProviderIds(): AnyProviderId[] {
  // Selects only the stable `customProviders` slice so we don't re-render on every store write.
  const customs = useByokStore((s) => s.customProviders);
  return useMemo(
    () => [...BYOK_PROVIDER_IDS, ...[...customs].sort((a, b) => a.createdAt - b.createdAt).map((c) => c.id)],
    [customs],
  );
}

export function getProviderDef(id: AnyProviderId | string): ByokProviderDef | null {
  if (isByokProviderId(id)) return BYOK_PROVIDERS[id];
  if (!isCustomProviderId(id)) return null;
  const rec = useByokStore.getState().customProviders.find((c) => c.id === id);
  return rec ? buildCustomProviderDef(rec) : null;
}

export function getProviderDefOrFallback(id: AnyProviderId | string): ByokProviderDef {
  return getProviderDef(id) ?? BYOK_PROVIDERS.openrouter;
}

export function getProviderLabel(id: AnyProviderId | string): string {
  return getProviderDef(id)?.label ?? String(id);
}
