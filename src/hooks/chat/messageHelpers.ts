import type { ChatMessage, SubAgentRun, SubAgentStatus } from '../../types';

export const trimPersistedToolCalls = (message: ChatMessage): ChatMessage => {
  const needsFileStrip = (file?: ChatMessage['file']): ChatMessage['file'] | undefined => {
    if (!file) return file;
    if (!file.url || !file.url.startsWith('blob:')) return file;
    // blob: URLs die on every refresh/update — never persist them. The base64
    // payload rides along so hydration can rebuild a data: URL after reload.
    const { url: _deadUrl, ...rest } = file;
    return rest;
  };

  const files = needsFileStrip(message.file);
  let additionalFiles = message.additionalFiles;
  if (additionalFiles) {
    const stripped = additionalFiles.map(needsFileStrip as (f: ChatMessage['file']) => ChatMessage['file']);
    if (stripped.some((f, i) => f !== additionalFiles![i])) additionalFiles = stripped;
  }

  if (
    files === message.file &&
    additionalFiles === message.additionalFiles &&
    (!message.toolCalls || message.toolCalls.length === 0) &&
    (!message.subAgents || message.subAgents.length === 0)
  ) {
    return message;
  }
  return {
    ...message,
    file: files,
    additionalFiles,
    toolCalls: message.toolCalls?.map((tc) => {
      const { id, name, status, step, args, output, startedAt, endedAt } = tc;
      // Cap individual tool output string at 32k to avoid storage limits while preserving full widget stats
      const trimmedOutput = typeof output === 'string' && output.length > 32768
        ? output.slice(0, 32768)
        : output;
      return { id, name, status, step, args, output: trimmedOutput, startedAt, endedAt };
    }),
    subAgents: message.subAgents,
  };
};

/**
 * Closed the turn, so nothing can still be running. A row left as 'executing'
 * means its completion event was lost somewhere in the stream — persisting it
 * that way would resurrect a spinner on the next load, after the answer is
 * already there. Completed/error rows are already truthful and pass through.
 */
export const finalizeToolCalls = (toolCalls?: ChatMessage['toolCalls']): ChatMessage['toolCalls'] => {
  if (!toolCalls || toolCalls.length === 0) return toolCalls;
  return toolCalls.some((tc) => tc.status === 'executing')
    ? toolCalls.map((tc) =>
        tc.status === 'executing'
          ? { ...tc, status: 'error' as const, output: tc.output || 'Completion status was not received.' }
          : tc
      )
    : toolCalls;
};

/**
 * Inserts or replaces one tool call, returning a NEW array.
 *
 * In-place mutation is the reason the UI used to keep spinning: the rendered
 * tool list is memoized, so flipping a status inside the existing array never
 * re-rendered the row and it stayed on its loader for the rest of the turn.
 * A new array on every update is what makes the completion visible.
 */
export const upsertToolCallItem = (
  toolCalls: ChatMessage['toolCalls'],
  item: NonNullable<ChatMessage['toolCalls']>[number]
): ChatMessage['toolCalls'] => {
  const prior = toolCalls ?? [];
  const idx = item.id ? prior.findIndex((t) => t.id && t.id === item.id) : -1;
  if (idx < 0) return [...prior, item];
  const next = prior.slice();
  next[idx] = item;
  return next;
};

export const sanitizeToolCallsOnAbort = (toolCalls?: ChatMessage['toolCalls']): ChatMessage['toolCalls'] => {
  if (!toolCalls || toolCalls.length === 0) return toolCalls;
  return toolCalls.map((tc) =>
    tc.status === 'executing'
      ? { ...tc, status: 'error' as const, output: tc.output || 'Execution aborted' }
      : tc
  );
};

export const upsertSubAgentRun = (
  subAgents: ChatMessage['subAgents'],
  item: SubAgentRun,
  now = Date.now()
): SubAgentRun[] => {
  const prior = subAgents ?? [];
  const idx = prior.findIndex((a) => a.batchId === item.batchId && a.id === item.id);
  const existing = idx >= 0 ? prior[idx] : undefined;
  const isSettled = item.status !== 'running';
  const merged: SubAgentRun = {
    ...existing,
    ...item,
    activity: isSettled ? undefined : item.activity ?? existing?.activity,
    report: item.report !== undefined ? item.report : existing?.report,
    error: item.error !== undefined ? item.error : existing?.error,
    startedAt: existing?.startedAt ?? item.startedAt ?? now,
    endedAt: isSettled ? (existing?.endedAt ?? item.endedAt ?? now) : undefined,
  };
  if (idx < 0) return [...prior, merged];
  const next = prior.slice();
  next[idx] = merged;
  return next;
};

export const finalizeSubAgentRuns = (
  subAgents?: ChatMessage['subAgents'],
  fallbackStatus: Extract<SubAgentStatus, 'failed' | 'cancelled'> = 'cancelled',
  now = Date.now()
): ChatMessage['subAgents'] => {
  if (!subAgents || subAgents.length === 0) return subAgents;
  return subAgents.some((a) => a.status === 'running')
    ? subAgents.map((a) =>
        a.status === 'running'
          ? {
              ...a,
              status: fallbackStatus,
              activity: undefined,
              error:
                a.error ||
                (fallbackStatus === 'cancelled'
                  ? 'Stopped before completing.'
                  : 'Turn ended before this sub-agent finished.'),
              endedAt: a.endedAt ?? now,
            }
          : a
      )
    : subAgents;
};
