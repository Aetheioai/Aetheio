/**
 * The reasoning & tool-activity trail for one assistant turn.
 *
 * Flat, borderless, and typographic: bespoke animated SVG icons per tool type,
 * zero decorative dots/rails/boxes, zero noisy token counters, and seamless
 * in-place rendering of mid-turn notes so the trail never thrashes open/closed.
 */
import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, ChevronRight, Copy } from 'lucide-react';
import type { RoundNote, ToolCallItem } from '../../types';
import { cn } from '../../lib/utils';
import { formatElapsedSeconds } from '../../utils/timer';
import { hasToolMarkup, stripToolCallsFromText } from '../../utils/stripToolCalls';
import { copyText } from '../../utils/clipboard';
import {
    describeToolCall,
    getEffectiveToolStatus,
    isToolActivityLive,
    isToolBatchRunning,
    isToolCallExpandable,
} from '../Chat/ToolCallBadge';
import {
    ThinkingMotionIcon,
    ToolMotionIcon,
} from '../ui/ToolMotionIcons';
import { ThinkingIndicator } from '../ui/ThinkingIndicator';
import { MemoizedMarkdown } from './MemoizedMarkdown';
import { useContextUsageStore, contextUsagePercent } from '../../store/useContextUsageStore';

/** Inline `**bold**` / `` `code` `` inside reasoning, where it is lightweight. */
function renderInlineMarkdown(text: string): React.ReactNode[] {
    const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
    return parts.map((part, idx) => {
        if (part.startsWith('**') && part.endsWith('**')) {
            return (
                <strong key={idx} className="font-medium text-[var(--color-text-primary)]">
                    {part.slice(2, -2)}
                </strong>
            );
        }
        if (part.startsWith('`') && part.endsWith('`')) {
            return (
                <code
                    key={idx}
                    className="rounded bg-[var(--color-bg-hover)]/75 px-1 py-0.5 font-mono text-[11.5px] text-[var(--color-text-primary)]"
                >
                    {part.slice(1, -1)}
                </code>
            );
        }
        return <React.Fragment key={idx}>{part}</React.Fragment>;
    });
}

/** One paragraph of reasoning, rendered cleanly without frames or markers. */
const ThoughtText: React.FC<{ text: string }> = ({ text }) => (
    <p className="whitespace-pre-wrap break-words text-[13px] leading-[1.65] text-[var(--color-text-secondary)]">
        {renderInlineMarkdown(text)}
    </p>
);

/**
 * Narration written between tool rounds (either committed or live-staged).
 * Rendered with the real markdown pipeline so links and inline workspace
 * directives work identically to the reply body.
 */
const NarrationText: React.FC<{ text: string; workspaceSessionId?: string }> = ({
    text,
    workspaceSessionId,
}) => (
    <div className="markdown-body max-w-full break-words text-[13px] leading-[1.65] text-[var(--color-text-secondary)]">
        <MemoizedMarkdown content={text} workspaceSessionId={workspaceSessionId} />
    </div>
);

function cleanModelProse(text: string): string {
    const trimmed = (text || '').replace(/^Thinking\.{0,4}$/i, '').trim();
    if (!trimmed || !hasToolMarkup(trimmed)) return trimmed;
    return stripToolCallsFromText(trimmed);
}

function toolDurationLabel(tool: ToolCallItem): string | null {
    return tool.startedAt && tool.endedAt && tool.endedAt > tool.startedAt
        ? formatElapsedSeconds((tool.endedAt - tool.startedAt) / 1000)
        : null;
}

function formatToolInput(tool: ToolCallItem): { text: string; isDiff: boolean } {
    const args = tool.args;
    if (!args) return { text: '', isDiff: false };
    if (typeof args === 'string') {
        return { text: args, isDiff: args.includes('*** Begin Patch') || args.includes('\n@@ ') };
    }
    const name = (tool.name || '').toLowerCase();
    if (typeof args === 'object' && !Array.isArray(args)) {
        const record = args as Record<string, unknown>;
        if ((name === 'run_command' || name === 'run_shell') && typeof record.command === 'string') {
            const parts: string[] = [];
            if (typeof record.cwd === 'string' && record.cwd.trim()) {
                parts.push(`# cwd: ${record.cwd.trim()}`);
            }
            if (record.background === true) {
                parts.push('# background: true');
            }
            parts.push(record.command);
            return { text: parts.join('\n'), isDiff: false };
        }
        if (name === 'apply_patch' && typeof record.patch === 'string') {
            return { text: record.patch, isDiff: true };
        }
        if (name === 'edit_file' || name === 'edit') {
            const oldText = typeof record.old_text === 'string'
                ? record.old_text
                : typeof record.oldText === 'string'
                  ? record.oldText
                  : null;
            const newText = typeof record.new_text === 'string'
                ? record.new_text
                : typeof record.newText === 'string'
                  ? record.newText
                  : null;
            if (oldText !== null && newText !== null) {
                const lines: string[] = [];
                if (typeof record.path === 'string') lines.push(`*** ${record.path}`);
                for (const line of oldText.split('\n')) lines.push(`-${line}`);
                for (const line of newText.split('\n')) lines.push(`+${line}`);
                return { text: lines.join('\n'), isDiff: true };
            }
        }
        if (name === 'run_python' && typeof record.code === 'string') {
            return { text: record.code, isDiff: false };
        }
    }
    try {
        const json = JSON.stringify(args, null, 2);
        return { text: json === '{}' || json === '[]' ? '' : json, isDiff: false };
    } catch {
        return { text: String(args), isDiff: false };
    }
}

function looksLikeDiff(text: string): boolean {
    return text.includes('\n@@ ') || text.startsWith('@@ ') || text.includes('*** Begin Patch') || text.startsWith('*** ');
}

function renderDiffLines(text: string): React.ReactNode {
    return text.split('\n').map((line, index) => {
        const lineClass =
            line.startsWith('+') && !line.startsWith('+++')
                ? 'block bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 px-1 -mx-1 rounded-[2px]'
                : line.startsWith('-') && !line.startsWith('---')
                  ? 'block bg-red-500/10 text-red-700 dark:text-red-300 px-1 -mx-1 rounded-[2px]'
                  : line.startsWith('@@') || line.startsWith('*** ')
                    ? 'block text-[var(--color-brand-primary)]/90 font-medium'
                    : 'block';
        return (
            <span key={index} className={lineClass}>
                {line || ' '}
            </span>
        );
    });
}

function renderToolOutput(text: string, isError: boolean): React.ReactNode {
    if (!isError && looksLikeDiff(text)) {
        return renderDiffLines(text);
    }
    const stderrMatch = /(?:^|\n)\[stderr\](?:[ \t]*\n|[ \t]+)/i.exec(text);
    if (!stderrMatch) {
        return text;
    }
    const stdoutPart = text.slice(0, stderrMatch.index).trimEnd();
    const stderrPart = text.slice(stderrMatch.index + stderrMatch[0].length);
    return (
        <span className="flex flex-col gap-2">
            {stdoutPart && <span className="whitespace-pre-wrap break-words">{stdoutPart}</span>}
            <span className="flex flex-col gap-1 border-t border-amber-500/20 pt-2">
                <span className="inline-flex w-fit items-center rounded bg-amber-500/12 px-1.5 py-0.5 font-sans text-[10px] font-medium tracking-wide text-amber-700 dark:text-amber-400">
                    stderr
                </span>
                <span className="whitespace-pre-wrap break-words text-amber-800/90 dark:text-amber-300/90">
                    {stderrPart || ' '}
                </span>
            </span>
        </span>
    );
}

/**
 * One tool step: flat, borderless interactive row with a bespoke animated SVG
 * icon for the tool category. Expands smoothly to show Input / Output.
 */
const ToolTrailRow: React.FC<{
    tool: ToolCallItem;
    isStreaming: boolean;
}> = React.memo(({ tool, isStreaming }) => {
    const [isOpen, setIsOpen] = useState(false);
    const [copied, setCopied] = useState(false);

    const meta = describeToolCall(tool);
    const status = getEffectiveToolStatus(tool, isStreaming);
    const isExecuting = status === 'executing';
    const isError = status === 'error';
    const [execSeconds, setExecSeconds] = useState<number>(0);

    useEffect(() => {
        if (!isExecuting) {
            setExecSeconds(0);
            return;
        }
        const startAt = tool.startedAt && tool.startedAt > 0 ? tool.startedAt : Date.now();
        const tick = () => setExecSeconds(Math.max(1, Math.round((Date.now() - startAt) / 1000)));
        tick();
        const id = window.setInterval(tick, 500);
        return () => window.clearInterval(id);
    }, [isExecuting, tool.startedAt]);

    const expandable = isToolCallExpandable(tool);
    const detailsId = `trail-tool-${tool.id || tool.name.replace(/\W/g, '-')}`;
    const formattedInput = useMemo(() => formatToolInput(tool), [tool]);

    const handleCopy = async (event: React.MouseEvent) => {
        event.stopPropagation();
        const content = tool.output || formattedInput.text;
        if (!content) return;
        if (!(await copyText(content))) return;
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
    };

    const statusLabel = isError
        ? 'Failed'
        : isExecuting
          ? execSeconds > 0
              ? formatElapsedSeconds(execSeconds)
              : ''
          : '';
    const detailText = meta.detail;
    const duration = statusLabel ? null : toolDurationLabel(tool);
    const argsText = formattedInput.text;

    return (
        <div className="group/tool">
            <div
                role={expandable ? 'button' : undefined}
                tabIndex={expandable ? 0 : -1}
                aria-expanded={expandable ? isOpen : undefined}
                aria-controls={expandable ? detailsId : undefined}
                onClick={() => expandable && setIsOpen((open) => !open)}
                onKeyDown={(event) => {
                    if (expandable && (event.key === 'Enter' || event.key === ' ')) {
                        event.preventDefault();
                        setIsOpen((open) => !open);
                    }
                }}
                className={cn(
                    '-mx-1.5 inline-flex w-fit max-w-full items-center gap-2 rounded-md px-1.5 py-0.5 text-left transition-colors duration-150 motion-reduce:transition-none',
                    expandable
                        ? 'cursor-pointer focus-visible:outline-none'
                        : 'cursor-default'
                )}
            >
                <span
                    className={cn(
                        'flex h-4 w-4 shrink-0 items-center justify-center',
                        isError
                            ? 'text-red-500'
                            : isExecuting
                              ? 'text-[var(--color-brand-primary)]'
                              : 'text-[var(--color-text-tertiary)] transition-colors group-hover/tool:text-[var(--color-text-secondary)]'
                    )}
                >
                    <ToolMotionIcon
                        kind={isError ? 'error' : meta.iconKind}
                        size={15}
                        live={isExecuting}
                    />
                </span>

                <span
                    className={cn(
                        'shrink-0 text-[13px] font-medium leading-[1.35]',
                        isError
                            ? 'text-red-600 dark:text-red-400'
                            : isExecuting
                              ? 'thinking-shimmer-text'
                              : 'text-[var(--color-text-primary)]'
                    )}
                >
                    {meta.label}
                </span>

                {detailText && (
                    <span
                        className={cn(
                            'min-w-0 truncate text-[12px] leading-[1.4]',
                            'text-[var(--color-text-tertiary)]'
                        )}
                    >
                        {detailText}
                    </span>
                )}

                <span className="flex shrink-0 items-center gap-1.5 pl-1">
                    {statusLabel ? (
                        <span
                            className={cn(
                                'text-[11px] font-medium leading-none tabular-nums',
                                isError ? 'text-red-500' : 'text-[var(--color-text-tertiary)]'
                            )}
                        >
                            {statusLabel}
                        </span>
                    ) : duration ? (
                        <span className="text-[11px] leading-none tabular-nums text-[var(--color-text-tertiary)]">
                            {duration}
                        </span>
                    ) : null}
                    {expandable && (
                        <span
                            className={cn(
                                'text-[var(--color-text-tertiary)] opacity-45 transition-[opacity,transform] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover/tool:opacity-100 motion-reduce:transition-none',
                                isOpen && 'rotate-90 opacity-100'
                            )}
                        >
                            <ChevronRight size={12} />
                        </span>
                    )}
                </span>
            </div>

            {expandable && (
                <div
                    id={detailsId}
                    inert={!isOpen}
                    aria-hidden={!isOpen}
                    className={cn(
                        'grid transition-[grid-template-rows] duration-[200ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
                        isOpen ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
                    )}
                >
                    <div className="min-h-0 overflow-hidden">
                        <div className="relative mb-1.5 mt-1 ml-[22px] rounded-lg bg-[var(--color-bg-secondary)]/55 px-3 py-2.5 font-mono text-[11px] leading-[1.55]">
                            <button
                                type="button"
                                onClick={handleCopy}
                                title="Copy output"
                                aria-label="Copy tool output"
                                className="absolute right-2 top-2 flex items-center gap-1 rounded-md px-1.5 py-0.5 font-sans text-[10.5px] font-medium text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
                            >
                                {copied ? <Check size={11} /> : <Copy size={11} />}
                                {copied ? 'Copied' : 'Copy'}
                            </button>

                            {argsText && (
                                <div>
                                    <div className="mb-1 font-sans text-[10.5px] font-medium text-[var(--color-text-tertiary)]">
                                        Input
                                    </div>
                                    <pre className="custom-scrollbar max-h-40 overflow-y-auto whitespace-pre-wrap break-words pr-14 text-[var(--color-text-secondary)]">
                                        {formattedInput.isDiff ? renderDiffLines(argsText) : argsText}
                                    </pre>
                                </div>
                            )}

                            {(Boolean(tool.output && tool.output.trim()) || isError) && (
                                <div
                                    className={cn(
                                        argsText && 'mt-2.5 border-t border-[var(--color-border-subtle)]/70 pt-2.5'
                                    )}
                                >
                                    <div className="mb-1 flex items-center justify-between font-sans text-[10.5px] font-medium text-[var(--color-text-tertiary)]">
                                        <span>{isError ? 'Error' : 'Output'}</span>
                                    </div>
                                    <pre
                                        className={cn(
                                            'custom-scrollbar max-h-56 overflow-y-auto whitespace-pre-wrap break-words pr-14',
                                            isError ? 'text-red-600 dark:text-red-400' : 'text-[var(--color-text-secondary)]'
                                        )}
                                    >
                                        {tool.output ? renderToolOutput(tool.output, isError) : 'Failed'}
                                    </pre>
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
});
ToolTrailRow.displayName = 'ToolTrailRow';

/**
 * Fold state remembered per message for the lifetime of the page so switching
 * chats and coming back preserves what the reader opened or closed.
 */
const trailFoldState = new Map<string, boolean>();
const TRAIL_FOLD_STATE_MAX = 200;

function rememberTrailFold(messageId: string | undefined, open: boolean): void {
    if (!messageId) return;
    if (trailFoldState.size >= TRAIL_FOLD_STATE_MAX && !trailFoldState.has(messageId)) {
        const oldest = trailFoldState.keys().next().value;
        if (oldest !== undefined) trailFoldState.delete(oldest);
    }
    trailFoldState.set(messageId, open);
}

export type TrailSignal = {
    live: boolean;
    answering: boolean;
    toolCount: number;
    interrupted: boolean;
    runningTools?: boolean;
};

/** Whether a change in the turn should move the fold, and where. `null` = leave it. */
export function nextTrailOpen(
    prev: TrailSignal,
    next: TrailSignal,
    readerToggled: boolean
): boolean | null {
    if (readerToggled) return null;
    if (next.interrupted) return null;
    if (!next.live) return prev.live ? false : null;
    // Never fold while any tool is actively executing.
    if (next.runningTools) return null;
    // Fold cleanly once when the promoted answer starts streaming.
    if (next.answering && !prev.answering) return false;
    return null;
}

type TrailBlock =
    | { id: string; type: 'thought'; text: string }
    | { id: string; type: 'preamble'; text: string }
    | { id: string; type: 'tool'; tool: ToolCallItem };

function summarizeCompletedActivity(tools: readonly ToolCallItem[], durationLabel: string): string {
    let reads = 0;
    let writes = 0;
    let edits = 0;
    let trees = 0;
    let searches = 0;
    let commands = 0;
    let previews = 0;

    for (const tool of tools) {
        const name = (tool.name || '').toLowerCase();
        if (name === 'read' || name === 'read_file' || name === 'read_project_file') reads++;
        else if (name === 'write' || name === 'write_file') writes++;
        else if (name === 'edit' || name === 'edit_file' || name === 'patch' || name === 'apply_patch' || name === 'manage_file') edits++;
        else if (name === 'workspace_tree' || name === 'tree' || name === 'list_files' || name === 'list' || name === 'list_dir') trees++;
        else if (name === 'search' || name === 'glob' || name === 'grep' || name === 'web_search' || name === 'search_chats') searches++;
        else if (name === 'run_shell' || name === 'run_python' || name === 'run_file' || name === 'run_command' || name === 'manage_process') commands++;
        else if (name === 'preview_file' || name === 'preview_app') previews++;
    }

    const parts: string[] = [];
    const readCount = reads + trees;
    if (readCount > 0) {
        parts.push(reads > 0 ? `Read ${reads} ${reads === 1 ? 'file' : 'files'}` : 'Listed folder');
    }
    if (searches > 0) parts.push(`searched ${searches === 1 ? 'once' : `${searches} times`}`);
    if (edits > 0) parts.push(`edited ${edits} ${edits === 1 ? 'file' : 'files'}`);
    if (writes > 0) parts.push(`wrote ${writes} ${writes === 1 ? 'file' : 'files'}`);
    if (commands > 0) parts.push(`ran ${commands} ${commands === 1 ? 'command' : 'commands'}`);
    if (previews > 0 && parts.length === 0) parts.push('previewed output');

    if (parts.length === 0) return `Worked for ${durationLabel}`;
    const joined = parts.length === 1
        ? parts[0]
        : `${parts.slice(0, -1).join(', ')} & ${parts[parts.length - 1]}`;
    const capitalized = joined.charAt(0).toUpperCase() + joined.slice(1);
    return `${capitalized} · ${durationLabel}`;
}

export const ThoughtProcess: React.FC<{
    messageId?: string;
    thought: string;
    startTime?: number;
    endTime?: number;
    isLoading?: boolean;
    hasResponseText?: boolean;
    toolCalls?: ToolCallItem[];
    roundNotes?: RoundNote[];
    /** Short in-flight prose staged inside the trail until confirmed as reply or committed to a tool round. */
    liveNote?: string;
    workspaceSessionId?: string;
    interrupted?: boolean;
}> = React.memo(({
    messageId,
    thought,
    startTime,
    endTime,
    isLoading,
    hasResponseText,
    toolCalls = [],
    roundNotes = [],
    liveNote,
    workspaceSessionId,
    interrupted,
}) => {
    const streaming = Boolean(isLoading);
    const trailTools = useMemo(
        () => toolCalls.filter((tc) => (tc.name || '').toLowerCase() !== 'delegate_task'),
        [toolCalls]
    );
    const anyRunning = isToolBatchRunning(trailTools, streaming);

    const [trailOpen, setTrailOpen] = useState<boolean>(() => {
        const remembered = messageId ? trailFoldState.get(messageId) : undefined;
        return remembered ?? false;
    });
    const [metricsOpen, setMetricsOpen] = useState(false);
    const contextUsage = useContextUsageStore((state) =>
        workspaceSessionId ? state.sessions[workspaceSessionId] : undefined
    );
    const readerToggledRef = useRef(false);
    const signalRef = useRef<TrailSignal>({
        live: streaming,
        answering: Boolean(hasResponseText),
        toolCount: trailTools.length,
        interrupted: interrupted === true,
        runningTools: anyRunning,
    });
    useEffect(() => {
        const next: TrailSignal = {
            live: streaming,
            answering: Boolean(hasResponseText),
            toolCount: trailTools.length,
            interrupted: interrupted === true,
            runningTools: anyRunning,
        };
        const open = nextTrailOpen(signalRef.current, next, readerToggledRef.current);
        signalRef.current = next;
        if (open === null) return;
        setTrailOpen(open);
        rememberTrailFold(messageId, open);
    }, [streaming, hasResponseText, trailTools.length, anyRunning, messageId, interrupted]);

    const toggleTrail = () => {
        readerToggledRef.current = true;
        setTrailOpen((prev) => {
            const next = !prev;
            rememberTrailFold(messageId, next);
            return next;
        });
    };

    const [elapsed, setElapsed] = useState<number>(0);
    const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

    const cleanThoughtText = useMemo(() => cleanModelProse(thought || ''), [thought]);
    const cleanLiveNote = useMemo(() => cleanModelProse(liveNote || ''), [liveNote]);

    const headerLive = anyRunning || isToolActivityLive(streaming, Boolean(hasResponseText));

    useEffect(() => {
        if (!headerLive) {
            if (timerRef.current) clearInterval(timerRef.current);
            return;
        }
        const sTime = startTime && startTime > 0 ? startTime : Date.now();
        const update = () => {
            const sec = Math.max(1, Math.round((Date.now() - sTime) / 1000));
            setElapsed(sec);
        };
        update();
        timerRef.current = setInterval(update, 500);
        return () => {
            if (timerRef.current) clearInterval(timerRef.current);
        };
    }, [headerLive, startTime]);

    const { thoughtByStep, closingThought, hasRoundThoughts } = useMemo(() => {
        const byStep = new Map<number, string>();
        let rest = cleanThoughtText;
        for (const note of roundNotes) {
            const segment = cleanModelProse(note.thought || '');
            if (!segment) continue;
            const at = rest.indexOf(segment);
            if (at < 0) continue;
            byStep.set(note.step, segment);
            rest = rest.slice(at + segment.length);
        }
        return {
            thoughtByStep: byStep,
            closingThought: byStep.size > 0 ? rest.trim() : '',
            hasRoundThoughts: byStep.size > 0,
        };
    }, [cleanThoughtText, roundNotes]);

    const blocks = useMemo<TrailBlock[]>(() => {
        const list: TrailBlock[] = [];
        if (cleanThoughtText && !hasRoundThoughts) {
            list.push({ id: 'thought', type: 'thought', text: cleanThoughtText });
        }

        const roundByStep = new Map<number, { step: number; note?: string; thought?: string; items: ToolCallItem[] }>();
        const rounds: Array<{ step: number; note?: string; thought?: string; items: ToolCallItem[] }> = [];
        for (const tool of trailTools) {
            const step = typeof tool.step === 'number' ? tool.step : 1;
            let round = roundByStep.get(step);
            if (!round) {
                round = { step, items: [] };
                roundByStep.set(step, round);
                rounds.push(round);
            }
            round.items.push(tool);
        }

        const noteByStep = new Map(roundNotes.map((note) => [note.step, note] as const));
        const usedNoteSteps = new Set<number>();

        for (const round of rounds) {
            usedNoteSteps.add(round.step);
            round.note = cleanModelProse(noteByStep.get(round.step)?.text || '') || undefined;
            round.thought = thoughtByStep.get(round.step);
            if (round.thought) {
                list.push({ id: `round-${round.step}-thought`, type: 'thought', text: round.thought });
            }
            if (round.note) {
                list.push({ id: `round-${round.step}-note`, type: 'preamble', text: round.note });
            }
            round.items.forEach((tool, index) => {
                list.push({
                    id: tool.id || `round-${round.step}-tool-${index}`,
                    type: 'tool',
                    tool,
                });
            });
        }

        // Preserve any roundNote committed on `tool_pending` just before its
        // first `tool_execution_start` event arrives so it never blinks out.
        for (const note of roundNotes) {
            if (usedNoteSteps.has(note.step)) continue;
            const pendingThought = thoughtByStep.get(note.step);
            const pendingText = cleanModelProse(note.text || '');
            if (pendingThought) {
                list.push({ id: `round-${note.step}-thought`, type: 'thought', text: pendingThought });
            }
            if (pendingText) {
                list.push({ id: `round-${note.step}-note`, type: 'preamble', text: pendingText });
            }
        }

        if (closingThought) {
            list.push({ id: 'closing-thought', type: 'thought', text: closingThought });
        }

        if (cleanLiveNote) {
            list.push({ id: 'live-note', type: 'preamble', text: cleanLiveNote });
        }
        return list;
    }, [cleanThoughtText, hasRoundThoughts, trailTools, roundNotes, thoughtByStep, closingThought, cleanLiveNote]);

    const trailScrollRef = useRef<HTMLDivElement>(null);
    const trailStuckRef = useRef(true);
    const onTrailScroll = () => {
        const el = trailScrollRef.current;
        if (!el) return;
        trailStuckRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 28;
    };
    const trailContentLength = useMemo(
        () =>
            cleanThoughtText.length +
            cleanLiveNote.length +
            roundNotes.reduce((total, note) => total + (note.text?.length ?? 0), 0) +
            toolCalls.length,
        [cleanThoughtText, cleanLiveNote, roundNotes, toolCalls.length]
    );
    useEffect(() => {
        const el = trailScrollRef.current;
        if (!el || !streaming || !trailOpen || !trailStuckRef.current) return;
        el.scrollTop = el.scrollHeight;
    }, [streaming, trailOpen, trailContentLength, anyRunning]);

    const contentId = useId();

    if (!cleanThoughtText && !cleanLiveNote && trailTools.length === 0 && roundNotes.length === 0) {
        return null;
    }

    const durationSec =
        !isLoading && endTime && startTime && endTime > startTime
            ? Math.max(1, Math.round((endTime - startTime) / 1000))
            : elapsed || 1;

    const stepCount = trailTools.length;
    const durationLabel = formatElapsedSeconds(durationSec);
    const headerLabel = headerLive
        ? 'Thinking'
        : stepCount > 0
          ? summarizeCompletedActivity(trailTools, durationLabel)
          : `Thought for ${durationLabel}`;

    const metricsSummary = useMemo(() => {
        if (streaming) return null;
        const timedTools = trailTools
            .map((tool) => {
                const ms =
                    tool.startedAt && tool.endedAt && tool.endedAt > tool.startedAt
                        ? tool.endedAt - tool.startedAt
                        : 0;
                return { tool, ms };
            })
            .filter((entry) => entry.ms > 0)
            .sort((a, b) => b.ms - a.ms)
            .slice(0, 3);
        const failedCount = trailTools.filter((t) => t.status === 'error').length;
        const usagePct = contextUsagePercent(contextUsage);
        const usedTokens = contextUsage && contextUsage.usedTokens > 0 ? contextUsage.usedTokens : null;
        const windowTokens = contextUsage && contextUsage.windowTokens > 0 ? contextUsage.windowTokens : null;
        const compacted = Boolean(
            contextUsage?.compactedAt &&
                startTime &&
                contextUsage.compactedAt >= startTime - 5000 &&
                (!endTime || contextUsage.compactedAt <= endTime + 15000)
        );
        const hasAny = timedTools.length > 0 || usedTokens !== null || compacted || failedCount > 0;
        if (!hasAny) return null;
        const formatTokens = (n: number) =>
            n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n);
        const parts: string[] = [];
        if (usedTokens !== null && windowTokens !== null) {
            parts.push(`${formatTokens(usedTokens)} / ${formatTokens(windowTokens)} tokens`);
        } else if (usedTokens !== null) {
            parts.push(`${formatTokens(usedTokens)} tokens`);
        }
        if (usagePct !== null) {
            parts.push(`${usagePct}% context`);
        }
        if (stepCount > 0) {
            parts.push(`${stepCount} ${stepCount === 1 ? 'step' : 'steps'}`);
        }
        if (failedCount > 0) {
            parts.push(`${failedCount} failed`);
        }
        if (compacted) {
            parts.push('compacted');
        }
        return {
            label: parts.join(' · '),
            timedTools,
            compacted,
            usedTokens,
            windowTokens,
            usagePct,
            failedCount,
        };
    }, [streaming, trailTools, stepCount, contextUsage, startTime, endTime]);

    return (
        <div className="my-1.5 w-full max-w-full select-none">
            <button
                type="button"
                onClick={toggleTrail}
                aria-expanded={trailOpen}
                aria-controls={contentId}
                aria-label={`${trailOpen ? 'Hide' : 'Show'} thinking and tool steps`}
                className="group/activity -mx-2.5 inline-flex w-fit max-w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1 text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-primary)]"
            >
                <div className="flex min-w-0 items-center gap-2">
                    <span
                        aria-hidden={!headerLive}
                        className={cn(
                            'flex h-4 shrink-0 items-center justify-center overflow-hidden transition-[width,opacity,transform,margin] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
                            headerLive
                                ? 'w-4 scale-100 opacity-100 text-[var(--color-brand-primary)]'
                                : '-mr-2 w-0 scale-75 opacity-0'
                        )}
                    >
                        <ThinkingMotionIcon size={15} live={headerLive} />
                    </span>

                    <span
                        className={cn(
                            'truncate text-[13px] font-medium tracking-[-0.01em] tabular-nums',
                            headerLive
                                ? 'thinking-shimmer-text'
                                : 'text-[var(--color-text-secondary)] transition-colors group-hover/activity:text-[var(--color-text-primary)]'
                        )}
                    >
                        {headerLabel}
                    </span>
                </div>

                <div className="flex shrink-0 items-center gap-1.5 text-[var(--color-text-tertiary)]">
                    {headerLive && (
                        <span className="text-[11.5px] tabular-nums">
                            {formatElapsedSeconds(durationSec)}
                        </span>
                    )}
                    <span
                        className={cn(
                            'flex items-center justify-center transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none group-hover/activity:text-[var(--color-text-primary)]',
                            trailOpen && 'rotate-90'
                        )}
                    >
                        <ChevronRight size={13} />
                    </span>
                </div>
            </button>

            <div
                id={contentId}
                role="region"
                aria-label="AI thinking and tool execution trace"
                inert={!trailOpen}
                aria-hidden={!trailOpen}
                className={cn(
                    'grid transition-[grid-template-rows] duration-[240ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none',
                    trailOpen ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
                )}
            >
                <div className="overflow-hidden">
                    <div className="pb-1.5 pt-1">
                        <div
                            ref={trailScrollRef}
                            onScroll={onTrailScroll}
                            className="custom-scrollbar ml-[7px] max-h-[min(22rem,42dvh)] select-text overflow-y-auto overscroll-contain border-l border-[var(--color-border-subtle)]/65 pl-3.5 pr-2"
                        >
                            <div className="space-y-1.5 py-0.5">
                                {blocks.map((block) => {
                                    if (block.type === 'tool') {
                                        return (
                                            <div key={block.id} className="anim-list-item">
                                                <ToolTrailRow tool={block.tool} isStreaming={streaming} />
                                            </div>
                                        );
                                    }

                                    return (
                                        <div key={block.id} className="anim-list-item">
                                            {block.type === 'thought' ? (
                                                <ThoughtText text={block.text} />
                                            ) : (
                                                <NarrationText
                                                    text={block.text}
                                                    workspaceSessionId={workspaceSessionId}
                                                />
                                            )}
                                        </div>
                                    );
                                })}
                                {streaming && !anyRunning && !hasResponseText && (
                                    <div className="anim-list-item pt-0.5">
                                        <ThinkingIndicator
                                            startTime={startTime}
                                            sessionId={workspaceSessionId}
                                        />
                                    </div>
                                )}
                                {metricsSummary && (
                                    <div className="mt-1.5 border-t border-[var(--color-border-subtle)]/55 pt-1.5">
                                        <button
                                            type="button"
                                            onClick={() => setMetricsOpen((open) => !open)}
                                            aria-expanded={metricsOpen}
                                            className="inline-flex w-fit max-w-full cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 text-[11px] tabular-nums text-[var(--color-text-tertiary)] transition-colors hover:text-[var(--color-text-secondary)] focus-visible:outline-none"
                                        >
                                            <ChevronRight
                                                size={11}
                                                className={cn(
                                                    'shrink-0 transition-transform duration-150 motion-reduce:transition-none',
                                                    metricsOpen && 'rotate-90'
                                                )}
                                            />
                                            <span className="truncate">{metricsSummary.label}</span>
                                        </button>
                                        {metricsOpen && (
                                            <div className="mt-1 space-y-1.5 pl-4 text-[11px] text-[var(--color-text-tertiary)] tabular-nums">
                                                {metricsSummary.timedTools.length > 0 && (
                                                    <div className="space-y-0.5">
                                                        <div className="text-[10.5px] font-medium text-[var(--color-text-secondary)]">
                                                            Slowest steps
                                                        </div>
                                                        {metricsSummary.timedTools.map(({ tool, ms }, idx) => {
                                                            const meta = describeToolCall(tool);
                                                            return (
                                                                <div
                                                                    key={tool.id || `${tool.name}-${idx}`}
                                                                    className="flex items-center justify-between gap-4 max-w-[360px]"
                                                                >
                                                                    <span className="truncate">
                                                                        {meta.label}
                                                                        {meta.detail ? ` — ${meta.detail}` : ''}
                                                                    </span>
                                                                    <span className="shrink-0">
                                                                        {formatElapsedSeconds(ms / 1000)}
                                                                    </span>
                                                                </div>
                                                            );
                                                        })}
                                                    </div>
                                                )}
                                                {metricsSummary.compacted && (
                                                    <div className="text-[10.5px] text-[var(--color-text-secondary)]">
                                                        Context compacted during this turn
                                                    </div>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
});
ThoughtProcess.displayName = 'ThoughtProcess';
