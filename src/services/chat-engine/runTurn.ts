/**
 * One Agent-mode turn, executed by the Rust desktop agent.
 *
 * Aetheio persists the visible chat and renders chunks; the Rust runner owns
 * the durable transcript, context projection, compaction, tool calls and the
 * sandbox. This adapter only translates agent events into the chunk protocol
 * the chat UI already understands.
 */
import type { CarriedContextManifest } from '../agent/carriedContext';
import type { ReasoningLevel } from '../../config/reasoningLevels';
import type { Language } from '../../store/useLanguageStore';
import type { AgentFile, ChatMessage, SubAgentKind } from '../../types';
import { activeByokRoute, type ByokRoute } from './byokProvider';
import { runTauriPiTurn } from './tauriAgent';
import { createTurnTrace } from './turnTrace';

export type SubAgentTraceEventPayload =
  | { kind: 'thought'; content: string }
  | { kind: 'text'; content: string }
  | { kind: 'rollback'; textLength: number; thoughtLength: number }
  | {
      kind: 'tool';
      toolId: string;
      name: string;
      args?: any;
      output: string;
      status: string;
      step: number;
    };

export interface PiTurnChunk {
  type: 'text' | 'thought' | 'tool' | 'tool_pending' | 'pass_end' | 'usage' | 'sources' | 'rollback' | 'notice' | 'sub_agent' | 'sub_agent_event';
  textLength?: number;
  thoughtLength?: number;
  content?: string;
  name?: string;
  args?: any;
  output?: string;
  id?: string;
  status?: string;
  step?: number;
  /** True when the completed assistant pass ended by invoking tool calls. */
  hasToolCalls?: boolean;
  /** Workspace files the tool produced, rendered as download cards. */
  files?: AgentFile[];
  promptTokens?: number;
  /** Prompt size of the LAST pass, i.e. the live context fill (promptTokens sums the turn). */
  contextTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  exactCost?: number;
  cached?: boolean;
  /** Fields emitted on `type: 'sub_agent'` chunks. */
  batchId?: string;
  kind?: SubAgentKind;
  label?: string;
  task?: string;
  activity?: string;
  report?: string;
  error?: string;
  steps?: number;
  toolCalls?: number;
  batchTotal?: number;
  provider?: string;
  model?: string;
  openRouterTag?: string;
  reasoning?: ReasoningLevel;
  /** Field emitted on `type: 'sub_agent_event'` chunks. */
  event?: SubAgentTraceEventPayload;
}

export interface PiTurnInput {
  sessionId: string;
  userMessage: ChatMessage;
  /** Full visible timeline up to and including the current message. */
  historyMessages: ChatMessage[];
  /** Extra context appended to the durable user turn, keeping the system prefix stable. */
  instructions: string;
  /** What those instructions already carry, so read tools can dedupe it. */
  carriedContext?: CarriedContextManifest;
  projectContext?: string | null;
  projectId?: string | null;
  signal?: AbortSignal;
  /**
   * Explicit route for this turn (Live delegation). Omitted = the chat's
   * active BYOK route.
   */
  route?: ByokRoute | null;
  /** Optional per-turn reasoning level override (used by Live sub-agents). */
  reasoningLevel?: ReasoningLevel;
  /** Retry: rebuild the model context from the timeline before the target message. */
  retry?: boolean;
  /** Chat-stable prompt tail fields rendered in the cached system prompt. */
  userName?: string | null;
  talkingStyle?: string | null;
  language?: Language | null;
}

/**
 * Runs one Agent turn and records a privacy-conscious trace of it (see
 * `turnTrace.ts`): timings, tool names/statuses, argument shapes and token
 * counts — never message text, arguments, outputs or keys. The trace is
 * in-memory only and is DROPPED with the page.
 */
export async function* runAgentTurn(input: PiTurnInput): AsyncGenerator<PiTurnChunk, void, unknown> {
  const route = input.route !== undefined ? input.route : activeByokRoute();
  const trace = createTurnTrace({
    sessionId: input.sessionId,
    provider: route?.provider ?? null,
    model: route?.model ?? null,
  });
  let recorded = false;
  const finish = (outcome: 'done' | 'error' | 'aborted', error?: unknown) => {
    if (recorded) return;
    recorded = true;
    trace.finish(outcome, error);
  };
  try {
    for await (const chunk of runTauriPiTurn(input)) {
      trace.observe(chunk);
      yield chunk;
    }
    finish(input.signal?.aborted ? 'aborted' : 'done');
  } catch (error) {
    finish(input.signal?.aborted ? 'aborted' : 'error', error);
    throw error;
  } finally {
    finish('aborted');
  }
}
