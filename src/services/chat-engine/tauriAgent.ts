import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { clearAllTurnContextCaches, clearTurnContextCache, loadFrozenNativeEnv, saveFrozenNativeEnv } from '../../hooks/chat/turnContext';
import { publishContextUsage } from '../../store/useContextUsageStore';
import { useChatStore } from '../../store/useChatStore';
import { usePermissionStore, type PermissionDecision } from '../../store/usePermissionStore';
import { useSubAgentTraceStore } from '../../store/useSubAgentTraceStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import type { AgentFile, ChatMessage } from '../../types';
import { seedCarriedContext, type CarriedContextManifest } from '../agent/carriedContext';
import { truncateToolOutput, type AgentTool, type AgentToolEnv, type AgentTurnState } from '../agent/toolRegistry';
import { chatSearchTool } from '../agent/tools/chatSearchTool';
import { readProjectFileTool } from '../agent/tools/readProjectFileTool';
import { readSkillTool } from '../agent/tools/readSkillTool';
import { imageSearchTool, webFetchTool, webSearchTool } from '../agent/tools/webTools';
import { isTauriRuntime, nativeBridge } from '../native/bridge';
import { fallbackRoutes } from '../providerRecovery';
import { activeByokRoute, resolveByokRouteMetadata, type ByokRoute } from './byokProvider';
import type { PiTurnChunk, PiTurnInput } from './runTurn';

interface RustByokRoute {
  provider: string;
  apiKey: string;
  model: string;
  openRouterTag?: string;
  chatEndpoint?: string;
  schema?: 'openai' | 'anthropic';
  customHeaders?: Record<string, string>;
  supportsReasoning?: boolean;
  supportsImages?: boolean;
  contextWindow?: number;
  fallbackRoutes: RustByokRoute[];
}

interface TurnChunkEvent {
  turnId: string;
  sessionId: string;
  chunk: PiTurnChunk;
}

interface TurnDoneEvent {
  turnId: string;
  sessionId: string;
  error?: string;
}

interface ContextUsageEvent {
  sessionId: string;
  turnId?: string;
  mode: string;
  windowTokens: number;
  compacting: boolean;
  compactedAt?: number;
}

interface PermissionRequestEvent {
  requestId: string;
  sessionId: string;
  toolName: string;
  summary: string;
  detail?: string;
  scopeKey: string;
}

interface PermissionClearedEvent {
  sessionId: string;
}

interface ToolBridgeRequestEvent {
  requestId: string;
  sessionId: string;
  toolName: string;
  args: Record<string, unknown>;
}

interface RustToolExecutionResult {
  text: string;
  images: Array<[string, string]>;
  isError: boolean;
  uiSummary: string | null;
  sources: Array<[string, string]>;
  attachments: AgentFile[];
}

const CAPABILITY_TOOLS: Record<string, AgentTool> = {
  read_skill: readSkillTool,
  read_project_file: readProjectFileTool,
  search_chats: chatSearchTool,
  web_search: webSearchTool,
  web_fetch: webFetchTool,
  image_search: imageSearchTool,
};

const LOCAL_URL_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i;

interface SessionToolEntry {
  projectId: string | null;
  pinnedSkillIds: string[];
  turnState: AgentTurnState;
}

const sessionToolEnv = new Map<string, SessionToolEntry[]>();
const activeTurnIdBySession = new Map<string, string>();
let listenersPromise: Promise<void> | null = null;

function toRustCarriedContext(manifest?: CarriedContextManifest) {
  const workspaceFiles = manifest?.workspaceFiles;
  if (!workspaceFiles || workspaceFiles.length === 0) return undefined;
  return {
    files: Object.fromEntries(
      workspaceFiles.map((file) => [
        file.path.toLowerCase(),
        { start: file.start, end: file.end, total: file.total, complete: file.complete },
      ])
    ),
  };
}

const RUST_OWNED_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'http-referer',
  'x-title',
  'content-type',
]);

function toRustByokRoute(route: ByokRoute, depth = 0): RustByokRoute {
  const meta = resolveByokRouteMetadata(route);
  const customHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(meta.def?.chatHeaders(route.apiKey) ?? {})) {
    if (!RUST_OWNED_HEADERS.has(k.toLowerCase())) {
      customHeaders[k] = v;
    }
  }

  return {
    provider: route.provider,
    apiKey: route.apiKey,
    model: route.model,
    openRouterTag: route.openRouterTag,
    chatEndpoint: meta.def?.chatEndpoint,
    schema: meta.schema,
    ...(Object.keys(customHeaders).length > 0 ? { customHeaders } : {}),
    supportsReasoning: meta.supportsReasoning,
    supportsImages: meta.supportsImages,
    contextWindow: meta.contextWindow,
    fallbackRoutes: depth === 0 ? fallbackRoutes(route).map((r) => toRustByokRoute(r, 1)) : [],
  };
}

function toRustAttachment(file?: ChatMessage['file'] | null) {
  if (!file) return undefined;
  return {
    name: file.name,
    type: file.type ?? '',
    textContent: file.textContent ?? undefined,
    base64: file.base64 ?? undefined,
  };
}

function toRustHistoryMessage(msg: ChatMessage) {
  return {
    id: msg.id,
    sender: msg.sender,
    text: msg.text ?? '',
    isLoading: Boolean(msg.isLoading),
    isError: Boolean(msg.isError),
  };
}

function toRustMessage(msg: ChatMessage) {
  return {
    ...toRustHistoryMessage(msg),
    file: toRustAttachment(msg.file),
    additionalFiles: msg.additionalFiles?.map((f) => toRustAttachment(f)!),
    promptSuffix: msg.promptSuffix ?? undefined,
    enabledTools: msg.enabledTools ?? undefined,
  };
}

function errorToolResult(text: string): RustToolExecutionResult {
  return {
    text,
    images: [],
    isError: true,
    uiSummary: null,
    sources: [],
    attachments: [],
  };
}

async function handleToolBridgeRequest(req: ToolBridgeRequestEvent): Promise<RustToolExecutionResult> {
  const { sessionId, toolName, args } = req;

  if (toolName === 'preview_file') {
    const target = String(args?.target ?? '').trim();
    if (!target) return errorToolResult('preview_file requires a target file path or localhost URL.');
    const store = useWorkspaceStore.getState();
    if (LOCAL_URL_RE.test(target)) {
      if (store.activeSessionId === sessionId) store.openPreview(target);
      return {
        text: `Opened localhost preview for "${target}".`,
        images: [],
        isError: false,
        uiSummary: `Preview ${target}`,
        sources: [],
        attachments: [],
      };
    }
    const bridge = nativeBridge();
    if (bridge?.stat) {
      let info: Awaited<ReturnType<typeof bridge.stat>>;
      try {
        info = await bridge.stat(sessionId, target);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return errorToolResult(`Cannot preview "${target}": failed to inspect file (${message}).`);
      }
      if (!info.exists) {
        return errorToolResult(`Cannot preview "${target}": file does not exist in the workspace.`);
      }
    }
    if (store.activeSessionId === sessionId) store.openPreview(target);
    return {
      text: `Opened preview for "${target}".`,
      images: [],
      isError: false,
      uiSummary: `Preview ${target}`,
      sources: [],
      attachments: [],
    };
  }

  if (toolName === 'screenshot_url') {
    const url = String(args?.url ?? '').trim();
    const bridge = nativeBridge();
    if (!url || !bridge?.captureUrl) {
      return errorToolResult('screenshot_url is unavailable in this environment.');
    }
    if (!LOCAL_URL_RE.test(url)) {
      return errorToolResult('screenshot_url only supports http(s)://localhost or 127.0.0.1 URLs.');
    }
    try {
      const width = typeof args?.width === 'number' ? args.width : undefined;
      const height = typeof args?.height === 'number' ? args.height : undefined;
      const shot = await bridge.captureUrl(url, { width, height });
      return {
        text: `Captured screenshot of ${shot.title ? `"${shot.title}" (${url})` : url} (${shot.width}x${shot.height}).`,
        images: [[shot.base64, shot.mimeType]],
        isError: false,
        uiSummary: `Screenshot ${url}`,
        sources: [],
        attachments: [],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return errorToolResult(`screenshot_url failed: ${message}`);
    }
  }

  const tool = CAPABILITY_TOOLS[toolName];
  if (!tool) {
    return errorToolResult(`Unknown bridged tool: ${toolName}`);
  }

  const stack = sessionToolEnv.get(sessionId);
  const meta = stack?.[stack.length - 1];
  const env: AgentToolEnv = {
    pinnedSkillIds: meta?.pinnedSkillIds ?? useChatStore.getState().enabledTools ?? [],
    projectId: meta?.projectId ?? null,
    sessionId,
    agentMode: true,
  };

  try {
    const result = await tool.execute(args ?? {}, {
      callId: req.requestId,
      turn: meta?.turnState ?? new Map<string, unknown>(),
      env,
    });
    const images: Array<[string, string]> = [];
    for (const file of result.modelFiles ?? []) {
      if (file.type.startsWith('image/')) {
        images.push([file.base64, file.type]);
      }
    }
    const sources: Array<[string, string]> = (result.results ?? [])
      .filter((entry) => Boolean(entry.url))
      .map((entry) => [entry.title, entry.url]);

    return {
      text: truncateToolOutput(result.output, tool.maxOutputChars),
      images,
      isError: result.failed === true,
      uiSummary: result.uiSummary ?? null,
      sources,
      attachments: result.attachments ?? [],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorToolResult(`The ${toolName} tool failed: ${message}`);
  }
}

export function syncTauriPermissionMode(sessionId: string, mode: string): void {
  if (!isTauriRuntime() || !sessionId) return;
  void invoke('agent_set_permission_mode', { sessionId, mode }).catch(() => undefined);
}

export function ensureTauriAgentListeners(): Promise<void> {
  if (!isTauriRuntime()) return Promise.resolve();
  if (listenersPromise) return listenersPromise;

  const registered: UnlistenFn[] = [];
  const track = (p: Promise<UnlistenFn>) =>
    p.then((fn) => {
      registered.push(fn);
      return fn;
    });

  listenersPromise = Promise.all([
    track(
      listen<ContextUsageEvent>('agent:context:usage', (event) => {
        const p = event.payload;
        if (p.turnId && activeTurnIdBySession.get(p.sessionId) !== p.turnId) return;
        publishContextUsage(p.sessionId, {
          mode: 'agent',
          windowTokens: p.windowTokens,
          compacting: p.compacting,
          ...(p.compactedAt != null
            ? { compactedAt: p.compactedAt, ...(!p.compacting ? { usedTokens: 0 } : {}) }
            : {}),
        });
      })
    ),
    track(
      listen<PermissionRequestEvent>('agent:permission:request', (event) => {
        const req = event.payload;
        void usePermissionStore
          .getState()
          .requestApproval({
            sessionId: req.sessionId,
            toolName: req.toolName,
            summary: req.summary,
            detail: req.detail,
            scopeKey: req.scopeKey,
          })
          .then((decision: PermissionDecision) =>
            invoke('agent_permission_respond', { requestId: req.requestId, decision }).catch((err) => {
              console.warn('[tauriAgent] agent_permission_respond failed:', err);
            })
          )
          .catch(() =>
            invoke('agent_permission_respond', { requestId: req.requestId, decision: 'deny' }).catch(
              (err) => {
                console.warn('[tauriAgent] agent_permission_respond deny fallback failed:', err);
              }
            )
          );
      })
    ),
    track(
      listen<PermissionClearedEvent>('agent:permission:cleared', (event) => {
        const sessionId = event.payload?.sessionId;
        if (sessionId) {
          usePermissionStore.getState().clearSessionRequests(sessionId);
        }
      })
    ),
    track(
      listen<ToolBridgeRequestEvent>('agent:tool:bridge:request', (event) => {
        const req = event.payload;
        void handleToolBridgeRequest(req)
          .catch((error) => errorToolResult(error instanceof Error ? error.message : String(error)))
          .then((result) =>
            invoke('agent_tool_bridge_respond', { requestId: req.requestId, result }).catch((err) => {
              console.warn('[tauriAgent] agent_tool_bridge_respond failed:', err);
            })
          );
      })
    ),
  ])
    .then(() => undefined)
    .catch((err) => {
      for (const unlisten of registered) {
        unlisten();
      }
      listenersPromise = null;
      throw err;
    });

  return listenersPromise;
}

export async function* runTauriPiTurn(input: PiTurnInput): AsyncGenerator<PiTurnChunk, void, unknown> {
  await ensureTauriAgentListeners();
  input.signal?.throwIfAborted();

  const route = input.route !== undefined ? input.route : activeByokRoute();
  if (!route) {
    throw new Error('No API key configured. Please add your API key in Settings > Providers to start chatting.');
  }

  const pinnedSkills = input.userMessage.enabledTools ?? useChatStore.getState().enabledTools ?? [];
  const turnState: AgentTurnState = new Map<string, unknown>();
  seedCarriedContext(turnState, input.carriedContext);
  const toolEnvEntry: SessionToolEntry = {
    projectId: input.projectId ?? null,
    pinnedSkillIds: [...pinnedSkills],
    turnState,
  };

  const bridge = nativeBridge();
  let frozenEnv = loadFrozenNativeEnv(input.sessionId);
  const rawEnv = bridge?.envContext
    ? await bridge.envContext(input.sessionId, { skipRepoInstructions: frozenEnv !== null }).catch(() => null)
    : null;
  if (rawEnv && !frozenEnv) {
    frozenEnv = {
      ...rawEnv,
      repoInstructions: rawEnv.repoInstructions.map((item) => ({ ...item })),
    };
    saveFrozenNativeEnv(input.sessionId, frozenEnv);
  }
  const effectiveEnv = frozenEnv ?? rawEnv;
  const gitSource = rawEnv ?? effectiveEnv;
  const nativeEnv = effectiveEnv
    ? {
        os: `${effectiveEnv.platform} ${effectiveEnv.osRelease} (${effectiveEnv.arch})`,
        shell: effectiveEnv.shellName,
        workspaceRoot: effectiveEnv.activeRoot,
        allowCommands: effectiveEnv.allowCommands,
        gitBranch: effectiveEnv.git?.branch ?? undefined,
        gitStatus: gitSource?.git?.isRepo ? (gitSource.git.hasChanges ? 'dirty' : 'clean') : undefined,
        repoInstructions: effectiveEnv.repoInstructions.map((r) => ({ path: r.path, content: r.content })),
      }
    : undefined;

  const permissionMode = usePermissionStore.getState().getEffectiveMode(input.sessionId);
  const turnId = `turn-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

  const queue: PiTurnChunk[] = [];
  let done = false;
  let invoked = false;
  let abortSent = false;
  let doneError: Error | null = null;
  let notify: (() => void) | null = null;
  const wake = () => {
    const fn = notify;
    notify = null;
    fn?.();
  };

  let unlistenChunk: UnlistenFn | null = null;
  let unlistenDone: UnlistenFn | null = null;
  let cleanedUp = false;

  const sendAbort = (force = false) => {
    if ((!force && abortSent) || !invoked) return;
    abortSent = true;
    usePermissionStore.getState().clearSessionRequests(input.sessionId);
    void invoke('agent_abort_turn', { sessionId: input.sessionId, turnId }).catch(() => undefined);
  };

  const onAbort = () => {
    sendAbort();
    wake();
  };
  input.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const chunkListener = listen<TurnChunkEvent>('agent:turn:chunk', (event) => {
      if (event.payload.turnId !== turnId) return;
      const chunk = event.payload.chunk;
      if (chunk.type === 'notice' && chunk.content && typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('aetheio-turn-notice', {
            detail: {
              sessionId: input.sessionId,
              content: chunk.content,
              timestamp: Date.now(),
            },
          })
        );
      }
      queue.push(chunk);
      wake();
    }).then((fn) => {
      if (cleanedUp) {
        fn();
        return fn;
      }
      unlistenChunk = fn;
      return fn;
    });

    const doneListener = listen<TurnDoneEvent>('agent:turn:done', (event) => {
      if (event.payload.turnId !== turnId) return;
      done = true;
      if (event.payload.error) {
        doneError = new Error(event.payload.error);
      }
      wake();
    }).then((fn) => {
      if (cleanedUp) {
        fn();
        return fn;
      }
      unlistenDone = fn;
      return fn;
    });

    await Promise.all([chunkListener, doneListener]);

    const rustInput = {
      sessionId: input.sessionId,
      userMessage: toRustMessage(input.userMessage),
      historyMessages: input.historyMessages.map(toRustHistoryMessage),
      instructions: input.instructions,
      carriedContext: toRustCarriedContext(input.carriedContext),
      projectContext: input.projectContext ?? null,
      route: toRustByokRoute(route),
      reasoningLevel: input.reasoningLevel ?? useChatStore.getState().reasoningLevel,
      retry: Boolean(input.retry),
      userName: input.userName ?? null,
      talkingStyle: input.talkingStyle ?? null,
      language: input.language ?? null,
      permissionMode,
      nativeEnv,
      pinnedSkills,
      webSearchActive: useChatStore.getState().webSearchOn,
    };

    input.signal?.throwIfAborted();
    const existingStack = sessionToolEnv.get(input.sessionId);
    if (existingStack) {
      existingStack.push(toolEnvEntry);
    } else {
      sessionToolEnv.set(input.sessionId, [toolEnvEntry]);
    }
    activeTurnIdBySession.set(input.sessionId, turnId);
    invoked = true;
    await invoke('agent_run_turn', { turnId, input: rustInput });
    // If abort fired while `agent_run_turn` was opening session storage on the
    // Rust side, the first `agent_abort_turn` may have arrived before registration.
    if (input.signal?.aborted) {
      sendAbort(true);
      input.signal.throwIfAborted();
    }

    const TAURI_IDLE_TIMEOUT_MS = 330_000;
    while (!done || queue.length > 0) {
      if (queue.length > 0) {
        yield queue.shift()!;
        continue;
      }
      if (input.signal?.aborted) {
        input.signal.throwIfAborted();
      }
      const timedOut = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          if (notify === finishWait) notify = null;
          resolve(true);
        }, TAURI_IDLE_TIMEOUT_MS);
        const finishWait = () => {
          clearTimeout(timer);
          resolve(false);
        };
        notify = finishWait;
        if (done || queue.length > 0 || input.signal?.aborted) {
          finishWait();
        }
      });
      if (timedOut) {
        throw new Error('Agent turn timed out waiting for response.');
      }
    }

    if (doneError) throw doneError;
  } finally {
    cleanedUp = true;
    if (activeTurnIdBySession.get(input.sessionId) === turnId) {
      activeTurnIdBySession.delete(input.sessionId);
    }
    input.signal?.removeEventListener('abort', onAbort);
    const stack = sessionToolEnv.get(input.sessionId);
    if (stack) {
      const idx = stack.indexOf(toolEnvEntry);
      if (idx >= 0) stack.splice(idx, 1);
      if (stack.length === 0) sessionToolEnv.delete(input.sessionId);
    }
    if (!done) {
      sendAbort();
    }
    unlistenChunk?.();
    unlistenDone?.();
  }
}

export async function steerTauriAgent(sessionId: string, text: string): Promise<boolean> {
  const id = sessionId.trim();
  const body = text.trim();
  if (!isTauriRuntime() || !id || !body) return false;
  try {
    return await invoke<boolean>('agent_steer_turn', { sessionId: id, text: body });
  } catch {
    return false;
  }
}

export async function compactTauriAgent(
  sessionId: string,
  instructions?: string
): Promise<{ compacted: boolean }> {
  const id = sessionId.trim();
  if (!id || !isTauriRuntime()) {
    return { compacted: false };
  }
  await ensureTauriAgentListeners();
  const route = activeByokRoute();
  if (!route) {
    throw new Error('No API key configured. Please add your API key in Settings > Providers to compact.');
  }
  const compacted = await invoke<boolean>('agent_compact', {
    sessionId: id,
    route: toRustByokRoute(route),
    instructions: instructions ?? null,
  });
  return { compacted };
}

export async function deleteTauriAgent(sessionId: string): Promise<void> {
  const id = sessionId.trim();
  if (!id) return;
  clearTurnContextCache(id);
  sessionToolEnv.delete(id);
  activeTurnIdBySession.delete(id);
  usePermissionStore.getState().clearSessionRequests(id);
  useSubAgentTraceStore.getState().clearSession(id);
  await invoke('agent_delete_session', { sessionId: id }).catch(() => undefined);
}

export async function deleteAllTauriAgents(sessionIds: readonly string[]): Promise<void> {
  clearAllTurnContextCaches();
  sessionToolEnv.clear();
  activeTurnIdBySession.clear();
  useSubAgentTraceStore.getState().clearAll();
  const permStore = usePermissionStore.getState();
  const toClear = new Set(sessionIds.map((id) => id.trim()).filter(Boolean));
  for (const req of permStore.pendingRequests) {
    if (req.sessionId) toClear.add(req.sessionId);
  }
  for (const id of toClear) {
    permStore.clearSessionRequests(id);
  }
  await invoke('agent_delete_all_sessions', { sessionIds: [...sessionIds] }).catch(() => undefined);
}
