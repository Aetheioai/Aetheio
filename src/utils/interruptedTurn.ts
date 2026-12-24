import type { ChatMessage } from '../types';
import { Sender } from '../types';

/** The runner beats every ~2.5s; anything older is considered abandoned. */
export const STREAM_CHECKPOINT_STALE_MS = 10_000;

export function isStalledCheckpoint(message: ChatMessage, now = Date.now()): boolean {
  if (message.sender !== Sender.AI) return false;
  if (!message.isLoading) return false;
  const beat = message.streamCheckpointAt ?? message.timestamp ?? 0;
  return now - beat > STREAM_CHECKPOINT_STALE_MS;
}

/**
 * Close a stalled checkpoint: keep every trace it captured, stop the spinner,
 * and mark it interrupted so the bubble can say so.
 *
 * Tool rows still marked 'executing' are settled as errors — the completion
 * event died with the tab, so leaving them running would resurrect a spinner
 * that nothing will ever clear.
 */
export function settleInterruptedMessage(message: ChatMessage, now = Date.now()): ChatMessage {
  return {
    ...message,
    isLoading: false,
    // Never the amber "unable to complete" card: there may be real content
    // here, and the interruption is already stated in the muted footer.
    isError: false,
    interrupted: true,
    // A row still marked 'executing' lost its completion event with the tab.
    // Left alone it would spin forever; marked completed it would be a lie.
    toolCalls: message.toolCalls?.map((tool) =>
      tool.status === 'executing'
        ? {
            ...tool,
            status: 'error' as const,
            output: tool.output || 'Interrupted — the page closed before this call finished.',
          }
        : tool
    ),
    subAgents: message.subAgents?.map((agent) =>
      agent.status === 'running'
        ? {
            ...agent,
            status: 'cancelled' as const,
            activity: undefined,
            error: agent.error || 'Interrupted before completing.',
            endedAt: agent.endedAt ?? now,
          }
        : agent
    ),
    thinkingEndTime: message.thinkingEndTime ?? now,
    // Keep the write stamp monotonic: the settled row must win over any
    // checkpoint that was still in flight when the page went away.
    streamCheckpointAt: now,
  };
}

/**
 * Settle every stalled checkpoint in a loaded timeline.
 *
 * `isGenerating` is this tab's own answer: if a turn is live here, its
 * checkpoints are heartbeat-fresh and must be left alone. When it is false and
 * the row is still flagged in-flight, no stream in this tab owns it — the page
 * was reloaded (or the tab was closed and reopened) while the model was
 * working, and the row is the remains of that turn.
 */
export function repairInterruptedMessages(
  messages: ChatMessage[],
  options: { isGenerating: boolean; now?: number }
): { messages: ChatMessage[]; repaired: ChatMessage[] } {
  if (messages.length === 0) return { messages, repaired: [] };
  const now = options.now ?? Date.now();
  const repaired: ChatMessage[] = [];

  const next = messages.map((message) => {
    const stalled = options.isGenerating
      ? isStalledCheckpoint(message, now)
      : message.sender === Sender.AI && Boolean(message.isLoading);
    if (!stalled) {
      // A turn that already closed can still carry a sub-agent row whose
      // completion event died in the stream. Left running it keeps a live
      // timer and a spinner that nothing will ever clear.
      const orphaned = settleOrphanedSubAgents(message, now);
      if (orphaned !== message) repaired.push(orphaned);
      return orphaned;
    }
    const settled = settleInterruptedMessage(message, now);
    repaired.push(settled);
    return settled;
  });

  return { messages: repaired.length > 0 ? next : messages, repaired };
}

/**
 * Close sub-agent rows on a finished message. Only safe once the turn is over:
 * a live turn still owns its running rows.
 */
function settleOrphanedSubAgents(message: ChatMessage, now: number): ChatMessage {
  if (message.isLoading) return message;
  if (!message.subAgents?.some((agent) => agent.status === 'running')) return message;
  return {
    ...message,
    subAgents: message.subAgents.map((agent) =>
      agent.status === 'running'
        ? {
            ...agent,
            status: 'cancelled' as const,
            activity: undefined,
            error: agent.error || 'Turn ended before this sub-agent finished.',
            endedAt: agent.endedAt ?? now,
          }
        : agent
    ),
  };
}
