// Kept dependency-free so storage services can import it without cycles.
export function isQuotaError(err: unknown): boolean {
  if (!err) return false;
  const anyErr = err as { name?: unknown; code?: unknown; message?: unknown };
  if (anyErr.name === 'QuotaExceededError' || anyErr.name === 'NS_ERROR_DOM_QUOTA_REACHED') {
    return true;
  }
  // Legacy Safari / Firefox numeric quota error codes.
  if (anyErr.code === 22 || anyErr.code === 1014) return true;
  if (typeof anyErr.message === 'string') {
    const msg = anyErr.message.toLowerCase();
    return msg.includes('quota') || msg.includes('full disk');
  }
  return false;
}

export interface StorageReclaimedDetail {
  tier: 'orphaned-files' | 'attachments' | 'sessions';
  reclaimedBytes?: number;
  attachmentsStripped?: number;
}

export const STORAGE_RECLAIMED_EVENT = 'aetheio:storage-reclaimed';

export function dispatchStorageReclaimed(detail: StorageReclaimedDetail): void {
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(STORAGE_RECLAIMED_EVENT, { detail }));
    }
  } catch {}
}
