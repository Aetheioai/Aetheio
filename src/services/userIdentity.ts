/**
 * userIdentity.ts — shared identity resolver for per-user stores (memory,
 * calendar, notes, local chat history).
 *
 * Local-only mode: all stores stay local under `guest-local`.
 */
const LOCAL_GUEST_UID = 'guest-local';

export async function resolveActiveUserId(explicitUid?: string | null): Promise<string | null> {
  if (explicitUid && explicitUid.trim()) return explicitUid.trim();
  return LOCAL_GUEST_UID;
}
