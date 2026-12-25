import { create } from 'zustand';

type SessionFileChangeKind = 'created' | 'modified' | 'deleted' | 'renamed';

interface DiffLine {
  type: 'context' | 'add' | 'del' | 'hunk';
  oldLine?: number;
  newLine?: number;
  text: string;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const LINE_SPLIT_RE = /\r?\n/;

const MAX_RETAINED_SESSIONS = 20;
const MAX_CHANGES_PER_SESSION = 100;
const MAX_TOTAL_DIFF_BYTES = 10 * 1024 * 1024;

function isWindowsPlatform(): boolean {
  if (typeof process !== 'undefined' && process.platform === 'win32') return true;
  if (typeof navigator !== 'undefined' && /win/i.test(navigator.platform || navigator.userAgent)) {
    return true;
  }
  return false;
}

function diffMapKey(normPath: string): string {
  return isWindowsPlatform() ? normPath.toLowerCase() : normPath;
}

function estimateChangeBytes(change: SessionFileChange): number {
  return (change.beforeText?.length ?? 0) + (change.afterText?.length ?? 0) + (change.diffText?.length ?? 0);
}

function pruneSessionDiffMap(
  bySession: Record<string, Record<string, SessionFileChange>>,
  activeSessionId: string
): Record<string, Record<string, SessionFileChange>> {
  const next: Record<string, Record<string, SessionFileChange>> = { ...bySession };

  // 1. Cap entries per active session (evict oldest updatedAt).
  const activeMap = next[activeSessionId];
  if (activeMap) {
    const entries = Object.entries(activeMap);
    if (entries.length > MAX_CHANGES_PER_SESSION) {
      entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
      next[activeSessionId] = Object.fromEntries(entries.slice(0, MAX_CHANGES_PER_SESSION));
    }
  }

  // 2. Cap total retained sessions (evict oldest sessions other than activeSessionId).
  const sessionEntries = Object.entries(next).map(([sid, map]) => {
    let latest = 0;
    let bytes = 0;
    for (const c of Object.values(map)) {
      if (c.updatedAt > latest) latest = c.updatedAt;
      bytes += estimateChangeBytes(c);
    }
    return { sid, latest, bytes };
  });

  if (sessionEntries.length > MAX_RETAINED_SESSIONS) {
    const evictable = sessionEntries
      .filter((s) => s.sid !== activeSessionId)
      .sort((a, b) => a.latest - b.latest);
    let count = sessionEntries.length;
    for (const victim of evictable) {
      if (count <= MAX_RETAINED_SESSIONS) break;
      delete next[victim.sid];
      count--;
    }
  }

  // 3. Cap total retained bytes across all sessions.
  let totalBytes = 0;
  for (const map of Object.values(next)) {
    for (const c of Object.values(map)) totalBytes += estimateChangeBytes(c);
  }
  if (totalBytes > MAX_TOTAL_DIFF_BYTES) {
    const evictable = Object.entries(next)
      .filter(([sid]) => sid !== activeSessionId)
      .map(([sid, map]) => {
        let latest = 0;
        let bytes = 0;
        for (const c of Object.values(map)) {
          if (c.updatedAt > latest) latest = c.updatedAt;
          bytes += estimateChangeBytes(c);
        }
        return { sid, latest, bytes };
      })
      .sort((a, b) => a.latest - b.latest);
    for (const victim of evictable) {
      if (totalBytes <= MAX_TOTAL_DIFF_BYTES) break;
      delete next[victim.sid];
      totalBytes -= victim.bytes;
    }
  }

  return next;
}

export interface SessionFileChange {
  path: string;
  previousPath?: string;
  kind: SessionFileChangeKind;
  beforeText: string;
  afterText: string;
  additions: number;
  deletions: number;
  diffText: string;
  updatedAt: number;
}

export function normalizeSessionDiffPath(rawPath: string, root?: string | null): string {
  const forward = rawPath.replace(/\\/g, '/').trim();
  if (root) {
    const cleanRoot = root.replace(/\\/g, '/').trim().replace(/\/+$/, '');
    if (cleanRoot) {
      const lowerPath = forward.toLowerCase();
      const lowerRoot = cleanRoot.toLowerCase();
      if (lowerPath === lowerRoot) return '';
      if (lowerPath.startsWith(`${lowerRoot}/`)) {
        return forward.slice(cleanRoot.length + 1).replace(/^\/+/, '');
      }
    }
  }
  return forward.replace(/^(?:\.\/)+/, '');
}

function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = normalizeLf(text);
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

interface RawOp {
  type: 'equal' | 'del' | 'add';
  oldLine?: number;
  newLine?: number;
  text: string;
}

/**
 * Computes a line-level diff with trimmed common prefix/suffix and an LCS DP
 * table capped for very large files so the renderer stays responsive.
 */
function computeLineOps(beforeLines: string[], afterLines: string[]): RawOp[] {
  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const ops: RawOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ type: 'equal', oldLine: i + 1, newLine: i + 1, text: beforeLines[i] });
  }

  const aMid = beforeLines.slice(prefix, beforeLines.length - suffix);
  const bMid = afterLines.slice(prefix, afterLines.length - suffix);

  if (aMid.length === 0 && bMid.length === 0) {
    // unchanged
  } else if (aMid.length * bMid.length > 250_000) {
    // Bounded fallback for massive diffs so the UI never stalls.
    for (let i = 0; i < aMid.length; i += 1) {
      ops.push({ type: 'del', oldLine: prefix + i + 1, text: aMid[i] });
    }
    for (let j = 0; j < bMid.length; j += 1) {
      ops.push({ type: 'add', newLine: prefix + j + 1, text: bMid[j] });
    }
  } else {
    const m = aMid.length;
    const n = bMid.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (aMid[i] === bMid[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * stride + j];
          const right = dp[i * stride + (j + 1)];
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        ops.push({ type: 'equal', oldLine: prefix + i + 1, newLine: prefix + j + 1, text: aMid[i] });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        ops.push({ type: 'del', oldLine: prefix + i + 1, text: aMid[i] });
        i += 1;
      } else {
        ops.push({ type: 'add', newLine: prefix + j + 1, text: bMid[j] });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ type: 'del', oldLine: prefix + i + 1, text: aMid[i] });
      i += 1;
    }
    while (j < n) {
      ops.push({ type: 'add', newLine: prefix + j + 1, text: bMid[j] });
      j += 1;
    }
  }

  for (let k = 0; k < suffix; k += 1) {
    const oldIdx = beforeLines.length - suffix + k;
    const newIdx = afterLines.length - suffix + k;
    ops.push({ type: 'equal', oldLine: oldIdx + 1, newLine: newIdx + 1, text: beforeLines[oldIdx] });
  }

  return ops;
}

export function computeUnifiedDiff(
  beforeText: string,
  afterText: string,
  displayPath: string,
  contextLines = 3
): { diffText: string; lines: DiffLine[]; additions: number; deletions: number } {
  const beforeLines = splitLines(beforeText);
  const afterLines = splitLines(afterText);
  const ops = computeLineOps(beforeLines, afterLines);

  let additions = 0;
  let deletions = 0;
  const changedIndices: number[] = [];
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i].type === 'add') {
      additions += 1;
      changedIndices.push(i);
    } else if (ops[i].type === 'del') {
      deletions += 1;
      changedIndices.push(i);
    }
  }

  if (changedIndices.length === 0) {
    return { diffText: '', lines: [], additions: 0, deletions: 0 };
  }

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const lines: DiffLine[] = [];
  const textOut: string[] = [`--- a/${displayPath}`, `+++ b/${displayPath}`];

  for (const range of ranges) {
    let firstOld: number | undefined;
    let firstNew: number | undefined;
    let oldCount = 0;
    let newCount = 0;
    for (let idx = range.start; idx <= range.end; idx += 1) {
      const op = ops[idx];
      if (firstOld === undefined && op.oldLine !== undefined) firstOld = op.oldLine;
      if (firstNew === undefined && op.newLine !== undefined) firstNew = op.newLine;
      if (op.type !== 'add') oldCount += 1;
      if (op.type !== 'del') newCount += 1;
    }
    const header = `@@ -${firstOld ?? 1},${oldCount} +${firstNew ?? 1},${newCount} @@`;
    lines.push({ type: 'hunk', text: header });
    textOut.push(header);
    for (let idx = range.start; idx <= range.end; idx += 1) {
      const op = ops[idx];
      if (op.type === 'equal') {
        lines.push({ type: 'context', oldLine: op.oldLine, newLine: op.newLine, text: op.text });
        textOut.push(` ${op.text}`);
      } else if (op.type === 'del') {
        lines.push({ type: 'del', oldLine: op.oldLine, text: op.text });
        textOut.push(`-${op.text}`);
      } else {
        lines.push({ type: 'add', newLine: op.newLine, text: op.text });
        textOut.push(`+${op.text}`);
      }
    }
  }

  return { diffText: textOut.join('\n'), lines, additions, deletions };
}

export function parseUnifiedDiffLines(diffText: string): DiffLine[] {
  if (!diffText.trim()) return [];
  const lines: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;

  for (const raw of diffText.split(LINE_SPLIT_RE)) {
    if (raw.startsWith('diff --git ') || raw.startsWith('index ') || raw.startsWith('--- ') || raw.startsWith('+++ ')) {
      continue;
    }
    const hunkMatch = HUNK_HEADER_RE.exec(raw);
    if (hunkMatch) {
      oldLine = Number(hunkMatch[1]);
      newLine = Number(hunkMatch[2]);
      lines.push({ type: 'hunk', text: raw });
      continue;
    }
    if (raw.startsWith('+')) {
      lines.push({ type: 'add', newLine, text: raw.slice(1) });
      newLine += 1;
    } else if (raw.startsWith('-')) {
      lines.push({ type: 'del', oldLine, text: raw.slice(1) });
      oldLine += 1;
    } else if (raw.startsWith(' ')) {
      lines.push({ type: 'context', oldLine, newLine, text: raw.slice(1) });
      oldLine += 1;
      newLine += 1;
    }
  }
  return lines;
}

interface SessionDiffState {
  bySession: Record<string, Record<string, SessionFileChange>>;
  recordChange: (
    sessionId: string,
    change: {
      path: string;
      previousPath?: string;
      kind: SessionFileChangeKind;
      beforeText: string;
      afterText: string;
    }
  ) => SessionFileChange;
  clearSession: (sessionId: string) => void;
  clearAll: () => void;
  getChanges: (sessionId: string) => SessionFileChange[];
  dropChange: (sessionId: string, path: string) => void;
}

export const useSessionDiffStore = create<SessionDiffState>((set, get) => ({
  bySession: {},

  recordChange(sessionId, change) {
    const id = sessionId.trim();
    const normPath = normalizeSessionDiffPath(change.path);
    const key = diffMapKey(normPath);
    const existing = get().bySession[id]?.[key];
    // Preserve the original baseline before the first edit in this session so
    // cumulative diffs show the full net change across multiple agent steps.
    const baselineBefore = existing ? existing.beforeText : change.beforeText;
    const effectiveKind: SessionFileChangeKind =
      existing?.kind === 'created' && change.kind === 'modified'
        ? 'created'
        : change.kind;

    const computed = computeUnifiedDiff(baselineBefore, change.afterText, normPath);
    const entry: SessionFileChange = {
      path: normPath,
      previousPath: change.previousPath
        ? normalizeSessionDiffPath(change.previousPath)
        : existing?.previousPath,
      kind: effectiveKind,
      beforeText: baselineBefore,
      afterText: change.afterText,
      additions: computed.additions,
      deletions: computed.deletions,
      diffText: computed.diffText,
      updatedAt: Date.now(),
    };

    set((state) => ({
      bySession: pruneSessionDiffMap(
        {
          ...state.bySession,
          [id]: {
            ...(state.bySession[id] ?? {}),
            [key]: entry,
          },
        },
        id
      ),
    }));
    return entry;
  },

  clearSession(sessionId) {
    const id = sessionId.trim();
    set((state) => {
      if (!(id in state.bySession)) return state;
      const next = { ...state.bySession };
      delete next[id];
      return { bySession: next };
    });
  },

  clearAll() {
    set((state) => (Object.keys(state.bySession).length === 0 ? state : { bySession: {} }));
  },

  getChanges(sessionId) {
    const map = get().bySession[sessionId.trim()];
    if (!map) return [];
    return Object.values(map).sort((a, b) => b.updatedAt - a.updatedAt);
  },

  dropChange(sessionId, path) {
    const id = sessionId.trim();
    const key = diffMapKey(normalizeSessionDiffPath(path));
    set((state) => {
      const map = state.bySession[id];
      if (!map || !(key in map)) return state;
      const nextMap = { ...map };
      delete nextMap[key];
      const nextBySession = { ...state.bySession };
      if (Object.keys(nextMap).length === 0) {
        delete nextBySession[id];
      } else {
        nextBySession[id] = nextMap;
      }
      return { bySession: nextBySession };
    });
  },
}));
