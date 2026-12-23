/**
 * Distinguishes "internet is down" from "provider host is unreachable/blocked".
 */

const PROBE_URL = 'https://www.google.com/favicon.ico';
const PROBE_TIMEOUT_MS = 6000;

let lastProbeAt = 0;
let lastProbeResult: boolean | null = null;

export async function isGeneralInternetReachable(): Promise<boolean> {
  const now = Date.now();
  // Reuse a recent result: chat failures retry 3×, and firing a probe per
  // failure would triple the requests for no extra signal.
  if (lastProbeResult !== null && now - lastProbeAt < 30_000) {
    return lastProbeResult;
  }
  try {
    const res = await fetch(PROBE_URL, {
      method: 'HEAD',
      mode: 'no-cors',
      cache: 'no-store',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    // no-cors means an opaque response, but reaching the point of a response
    // at all is the signal — a blocked/reset connection throws instead.
    lastProbeResult = res.type === 'opaque' || res.ok;
  } catch {
    lastProbeResult = false;
  }
  lastProbeAt = Date.now();
  return lastProbeResult;
}

