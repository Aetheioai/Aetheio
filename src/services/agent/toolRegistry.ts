/**
 * toolRegistry.ts — shared agent tool types and output truncation helpers.
 */
import type { SearchEngineId, WebSearchResult } from '../../config/searchProviders';
import type { AgentFile } from '../../types';

export interface AgentToolDefinition {
    type: 'function';
    function: {
        name: string;
        description: string;
        parameters: Record<string, unknown>;
    };
}

/** Read-only facts about the chat that decide which tools exist this turn. */
export interface AgentToolEnv {
    /** Skills the user switched on in the + menu (the model should lean on these). */
    pinnedSkillIds: string[];
    /** Project whose local files the read_project_file tool may access. */
    projectId?: string | null;
    /** Chat session whose private workspace tools may run this turn. */
    sessionId?: string | null;
    /** True only when Agent mode is switched on for this chat. */
    agentMode?: boolean;
}

/** A file the next model pass must actually see (image, PDF, or media). */
interface AgentModelFile {
    base64: string;
    type: string;
    name: string;
}

/** Mutable scratch space shared by every tool call of ONE user turn. */
export type AgentTurnState = Map<string, unknown>;

export interface AgentToolContext {
    /** Forwarded user Stop signal so an in-flight tool's LLM call can abort. */
    signal?: AbortSignal;
    /** Tool-call id, so the timer session binds to the visible card. */
    callId?: string;
    /** Per-turn scratch state (e.g. which skills are already loaded). */
    turn?: AgentTurnState;
    env?: AgentToolEnv;
}

export interface AgentToolResult {
    /** What the model reads. */
    output: string;
    /** Short text for the UI chip; keeps big payloads (skills, search dumps) out of UI state. */
    uiSummary?: string;
    /**
     * False when the call changed nothing for the model (e.g. a skill that was
     * already loaded). Consecutive rounds without progress end the tool loop.
     * Defaults to true.
     */
    madeProgress?: boolean;
    results?: WebSearchResult[];
    engine?: SearchEngineId | null;
    /**
     * Binary content that cannot ride inside a text tool message. The chat loop
     * attaches these to a transient user message for the next model pass only;
     * they are never persisted into chat history.
     */
    modelFiles?: AgentModelFile[];
    /**
     * Files to expose to the user as download cards. Workspace-backed entries
     * carry a path instead of inlining bytes, so chat history stays small.
     */
    attachments?: AgentFile[];
    /**
     * True when the call did not do what was asked (a renderer failed, a file
     * could not be written, a path did not exist). The chip shows Failed for
     * these instead of Done. Set it on genuine failures only — a no-op success
     * (an unchanged rewrite) is not a failure.
     */
    failed?: boolean;
}

export interface AgentTool {
    name: string;
    /** Return null when the tool should not be offered this turn (unconfigured, nothing to do...). */
    getDefinition(env: AgentToolEnv): AgentToolDefinition | null;
    execute(args: any, ctx: AgentToolContext): Promise<AgentToolResult> | AgentToolResult;
    /**
     * Whether a call consumes the per-turn tool-call budget. Cheap, local,
     * cap-protected tools (read_skill) opt out so they never starve real work.
     * Default true.
     */
    countsTowardBudget?: boolean;
    /** Identical repeated calls are normally blocked as loops; set for tools where repeating is legitimate. */
    allowRepeatCalls?: boolean;
    /** Per-tool output cap in characters; defaults to MAX_TOOL_OUTPUT_CHARS. */
    maxOutputChars?: number;
}

/**
 * Output budget per tool result. Tool output is re-sent on every remaining pass
 * of the turn, so an unbounded result is paid for again and again. Truncation
 * is a context safeguard, not a feature limit: the notice says exactly how much
 * was cut, so the model can ask for a slice instead of silently answering from
 * half a file.
 */
export const MAX_TOOL_OUTPUT_CHARS = 240_000;

export function truncateToolOutput(output: string, limit: number = MAX_TOOL_OUTPUT_CHARS): string {
    if (output.length <= limit) return output;
    if (limit < 400) {
        return output.slice(0, Math.max(0, limit)) + `\n…[output truncated: ${output.length - Math.max(0, limit)} more characters omitted]`;
    }
    const markerReserve = 96;
    const budget = Math.max(0, limit - markerReserve);
    const headChars = Math.floor(budget * 0.6);
    const tailChars = budget - headChars;
    const omitted = output.slice(headChars, output.length - tailChars);
    let omittedLines = 0;
    for (let i = 0; i < omitted.length; i++) {
        if (omitted.charCodeAt(i) === 0x0a) omittedLines += 1;
    }
    const lineNote = omittedLines > 0 ? ` / ${omittedLines.toLocaleString('en-US')} lines` : '';
    const marker = `\n…[output truncated: ${omitted.length.toLocaleString('en-US')} chars${lineNote} omitted]…\n`;
    return output.slice(0, headChars) + marker + output.slice(output.length - tailChars);
}
