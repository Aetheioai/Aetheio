/** Local-only client error reporter (persisted to localStorage). */
import { APP_BUILD_ID } from '../version';
import type { BugReport, BugReportSeverity, BugReportSource, ConsoleLogEntry } from '../types';

const MAX_CONSOLE_BUFFER = 40;
const MAX_LOG_TEXT = 600;
const MAX_MESSAGE = 4000;
const MAX_STACK = 8000;
const DEDUP_WINDOW_MS = 3 * 60 * 1000;
const MAX_REPORTS_PER_SESSION = 20;
const QUEUE_KEY = 'aetheio_bug_report_queue';
const MAX_QUEUED = 25;

interface ReportOptions {
  source: BugReportSource;
  severity?: BugReportSeverity;
  componentStack?: string;
}

let installed = false;
let reporting = false;
let sessionReportCount = 0;
const consoleBuffer: ConsoleLogEntry[] = [];
const recentFingerprints = new Map<string, { docId: string; at: number }>();
/** Cap on the dedup map so a long session with many distinct errors can't grow it without bound. */
const MAX_FINGERPRINTS = 200;
/** Errors captured before installErrorReporter() had a chance to run. */
const preInstallQueue: { input: unknown; options: ReportOptions }[] = [];
const MAX_PREINSTALL_QUEUE = 10;

const originalConsole = {
  error: console.error.bind(console),
  warn: console.warn.bind(console),
};

function safeSerialize(value: unknown, depth = 0): string {
  try {
    if (value instanceof Error) {
      return value.stack || `${value.name}: ${value.message}`;
    }
    if (typeof value === 'string') return value;
    if (value === undefined) return 'undefined';
    if (value === null) return 'null';
    if (typeof value === 'object') {
      if (depth > 2) return '[object]';
      const seen = new WeakSet();
      return JSON.stringify(value, (_k, v) => {
        if (typeof v === 'object' && v !== null) {
          if (seen.has(v)) return '[Circular]';
          seen.add(v);
        }
        if (v instanceof Error) return v.stack || v.message;
        return v;
      }).slice(0, MAX_LOG_TEXT);
    }
    return String(value);
  } catch {
    return '[unserializable]';
  }
}

function pushConsoleEntry(level: ConsoleLogEntry['level'], args: unknown[]): void {
  try {
    const text = args.map((a) => safeSerialize(a)).join(' ').slice(0, MAX_LOG_TEXT);
    consoleBuffer.push({ level, text, timestamp: Date.now() });
    if (consoleBuffer.length > MAX_CONSOLE_BUFFER) consoleBuffer.shift();
  } catch {}
}

function detectPlatform(): 'tauri' | 'web' | 'unknown' {
  try {
    if (typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)) {
      return 'tauri';
    }
    return 'web';
  } catch {
    return 'unknown';
  }
}

function extractError(input: unknown): { message: string; stack?: string } {
  if (input instanceof Error) {
    return {
      message: (input.message || input.name || 'Error').slice(0, MAX_MESSAGE),
      stack: input.stack ? input.stack.slice(0, MAX_STACK) : undefined,
    };
  }
  if (typeof input === 'string') {
    return { message: input.slice(0, MAX_MESSAGE) };
  }
  if (input && typeof input === 'object') {
    const obj = input as any;
    const msg = obj.message || obj.error || obj.reason || safeSerialize(input);
    return {
      message: String(msg).slice(0, MAX_MESSAGE),
      stack: typeof obj.stack === 'string' ? obj.stack.slice(0, MAX_STACK) : undefined,
    };
  }
  return { message: safeSerialize(input).slice(0, MAX_MESSAGE) };
}

const HEX_ADDR_RE = /\b0x[0-9a-f]+\b/gi;
const DIGITS_RE = /\d+/g;

function fingerprint(message: string, stack?: string): string {
  const normMsg = message.replace(HEX_ADDR_RE, '').replace(DIGITS_RE, '#').slice(0, 120);
  const firstFrame = stack?.split('\n')[1]?.trim().slice(0, 100) || '';
  return `${normMsg}|${firstFrame}`;
}

const IGNORE_PATTERNS: RegExp[] = [
  /ResizeObserver loop limit exceeded/i,
  /ResizeObserver loop completed with undelivered notifications/i,
  /Extension context invalidated/i,
  /Loading chunk [\w-]+ failed/i,
  /canceled|aborted/i,
  // Cloudflare Turnstile widget lifecycle noise — the widget that our own
  // cleanup already removed via turnstile.remove() can still be referenced by
  // the library internally (React remounts, size/theme changes, HMR) and
  // logged as an error. Not actionable; don't report it.
  /Cannot find Widget cf-chl-widget-[\w-]+/i,
  /consider using turnstile\.remove\(\)/i,
];

// Third-party messages that are safe to drop from the console entirely — they
// are not re-emitted or reported. Keep the console clean of library noise that
// the app already handles (e.g., Cloudflare Turnstile widget teardown).
const SUPPRESSED_PATTERNS: RegExp[] = [
  /Cannot find Widget cf-chl-widget-[\w-]+/i,
  /consider using turnstile\.remove\(\)/i,
];

function shouldIgnore(message: string): boolean {
  return IGNORE_PATTERNS.some((p) => p.test(message));
}

function readQueue(): BugReport[] {
  try {
    const raw = localStorage.getItem(QUEUE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function writeQueue(queue: BugReport[]): void {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(queue.slice(-MAX_QUEUED)));
  } catch {}
}

function enqueue(report: BugReport): void {
  try {
    const queue = readQueue();
    queue.push(report);
    writeQueue(queue);
  } catch {}
}

/**
 * Record a report in the LOCAL-ONLY queue and the dedup map. Synchronous on
 * purpose: an async enqueue raced with the dedup check so two rapid identical
 * errors could both enqueue before the first fingerprint landed.
 * Privacy: never uploaded — nothing leaves the browser.
 */
function recordLocalReport(report: BugReport): void {
  enqueue(report);
  recentFingerprints.set(fingerprint(report.message, report.stack), {
    docId: report.id,
    at: Date.now(),
  });
  if (recentFingerprints.size > MAX_FINGERPRINTS) {
    let oldestKey: string | undefined;
    let oldestAt = Infinity;
    for (const [key, entry] of recentFingerprints) {
      if (entry.at < oldestAt) {
        oldestAt = entry.at;
        oldestKey = key;
      }
    }
    if (oldestKey) recentFingerprints.delete(oldestKey);
  }
}

export function reportError(input: unknown, options: ReportOptions): void {
  // Buffer pre-install failures (boot-time crashes) and replay them once the
  // reporter is installed — otherwise the most interesting errors (the ones
  // that happen BEFORE the app is ready) were silently dropped.
  if (!installed) {
    if (preInstallQueue.length < MAX_PREINSTALL_QUEUE) {
      preInstallQueue.push({ input, options });
    }
    return;
  }
  if (reporting || shouldIgnoreMessage(input)) return;
  reporting = true;
  try {
    const { message, stack } = extractError(input);
    if (!message || shouldIgnore(message)) return;
    if (sessionReportCount >= MAX_REPORTS_PER_SESSION) return;

    const fp = fingerprint(message, stack);
    const existing = recentFingerprints.get(fp);
    const now = Date.now();

    if (existing && now - existing.at < DEDUP_WINDOW_MS) {
      existing.at = now;
      sessionReportCount++;
      // Keep the stored count accurate: the admin inbox sorts and filters by
      // `count`, and repeated failures showing "1" hides how widespread a
      // regression is. Rewrites stay local (queue is the source of truth).
      bumpQueuedReportCount(existing.docId);
      return;
    }

    sessionReportCount++;

    const base: BugReport = {
      id: `report_${now}_${Math.random().toString(36).slice(2, 8)}`,
      message,
      stack: stack || undefined,
      componentStack: options.componentStack || undefined,
      source: options.source,
      severity: options.severity || 'error',
      status: 'open',
      category: 'auto',
      url: typeof location !== 'undefined' ? location.href.slice(0, 500) : '',
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent.slice(0, 300) : '',
      appVersion: APP_BUILD_ID,
      platform: detectPlatform(),
      consoleLogs: consoleBuffer.slice(-25),
      count: 1,
      createdAt: now,
      updatedAt: now,
    };

    // Privacy: local-only — no user identity attached, no upload.
    try {
      recordLocalReport(base);
    } catch {
      try { enqueue(base); } catch {}
    }
  } catch {
  } finally {
    reporting = false;
  }
}

/** Increment `count` on the queued copy of a deduped report (best-effort). */
function bumpQueuedReportCount(docId: string): void {
  try {
    const queue = readQueue();
    const report = queue.find((r) => r.id === docId);
    if (report) {
      report.count = (report.count || 1) + 1;
      report.updatedAt = Date.now();
      writeQueue(queue);
    }
  } catch {}
}

function shouldIgnoreMessage(input: unknown): boolean {
  try {
    if (input instanceof Error && shouldIgnore(input.message)) return true;
    if (typeof input === 'string' && shouldIgnore(input)) return true;
  } catch {}
  return false;
}

export function installErrorReporter(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;

  // Replay anything captured before installation (boot-time failures).
  const preinstall = preInstallQueue.splice(0, preInstallQueue.length);
  for (const { input, options } of preinstall) {
    reportError(input, options);
  }

  console.error = (...args: unknown[]) => {
    pushConsoleEntry('error', args);
    const text = args.map((a) => safeSerialize(a)).join(' ');
    if (SUPPRESSED_PATTERNS.some((p) => p.test(text))) {
      // Known third-party noise — drop it entirely so it never clutters the
      // console or the bug queue.
      return;
    }
    originalConsole.error(...args);
    reportError(args.length === 1 ? args[0] : text, {
      source: 'console',
      severity: 'error',
    });
  };
  console.warn = (...args: unknown[]) => {
    pushConsoleEntry('warn', args);
    originalConsole.warn(...args);
  };

  window.addEventListener('error', (event) => {
    if (event?.error || event?.message) {
      reportError(event.error ?? event.message, { source: 'window', severity: 'error' });
    }
  });

  window.addEventListener('unhandledrejection', (event) => {
    reportError((event as PromiseRejectionEvent)?.reason ?? event, {
      source: 'unhandledrejection',
      severity: 'error',
    });
  });
}

export function getRecentConsoleLogs(): ConsoleLogEntry[] {
  return [...consoleBuffer];
}

