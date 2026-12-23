export enum Sender {
  USER = 'user',
  AI = 'assistant',
  SYSTEM = 'system'
}

export interface AgentFile {
  name: string;
  type: string;
  dataUrl: string;
  size: number;
  /** Workspace-backed source; lets chat cards download big files without inlining bytes. */
  workspace?: { sessionId: string; path: string };
}

/** A passage of an earlier answer the user quoted into their prompt. */
export interface MessageQuote {
  text: string;
  author?: string;
}

interface LiveSessionImage {
  thumbUrl: string;
  title: string;
  credit?: string;
  pageUrl?: string;
}

/**
 * One thing that happened in a Live session, kept in the order it appeared on
 * screen so reopening the chat reads like the conversation that was spoken.
 */
export type LiveSessionItem =
  | {
      kind: 'turn';
      at: number;
      user: string;
      assistant: string;
      interrupted?: boolean;
    }
  | {
      kind: 'images';
      at: number;
      query: string;
      sourceLabel: string;
      images: LiveSessionImage[];
    }
  | {
      kind: 'delegation';
      at: number;
      title?: string;
      modelName: string;
      mode: 'normal' | 'agent';
      /** `running` means the session ended before the delegate finished. */
      status: 'running' | 'done' | 'error' | 'cancelled';
      text: string;
      files: AgentFile[];
      error?: string;
    };

interface LiveSessionRecord {
  startedAt: number;
  endedAt?: number;
  items: LiveSessionItem[];
}

export interface ChatMessage {
  id: string;
  sender: Sender;
  text: string;
  thought?: string;
  thinkingStartTime?: number;
  thinkingEndTime?: number;
  model?: string;
  timestamp: number;
  isLoading?: boolean;
  isError?: boolean;
  /**
   * The turn ended before the reply was finished, but enough text arrived to
   * keep. The body stays visible and the bubble says so, instead of passing a
   * truncated answer off as a complete one.
   */
  interrupted?: boolean;
  /**
   * Heartbeat written with every streaming checkpoint (see useChatTurnRunner).
   * A message still marked `isLoading` whose heartbeat has stopped is a turn
   * whose tab went away mid-stream; it is settled into `interrupted` on load.
   */
  streamCheckpointAt?: number;
  /** True when the reply was served from a response cache (client replay or worker cache) at $0. */
  isCached?: boolean;
  file?: {
    name: string;
    type: string;
    url?: string;
    base64?: string;
    width?: number;
    height?: number;
    duration?: number;
    /** Extracted plain-text contents (txt/csv/md/code/docx) sent to the model. */
    textContent?: string;
  };
  additionalFiles?: Array<{
    name: string;
    type: string;
    url?: string;
    base64?: string;
    width?: number;
    height?: number;
    duration?: number;
    textContent?: string;
  }>;
  agentFiles?: AgentFile[];
  sources?: Array<{ title: string; url: string }>;
  enabledTools?: string[];
  toolCalls?: ToolCallItem[];
  /** Parallel sub-agent runs launched during this turn, rendered outside the thinking trail. */
  subAgents?: SubAgentRun[];
  /**
   * Prose the model wrote before a tool round, e.g. "I'll build the page next".
   * It is process commentary, not the reply: the visible answer is `text`, and
   * these notes only appear inside the corresponding round's expanded trail.
   */
  roundNotes?: RoundNote[];
  /**
   * In-flight narration staged inside the thinking trail while the model is
   * working between tool rounds, preventing short transitional notes from
   * leaking into the chat bubble and then vanishing when the next tool starts.
   * Transient — always cleared once the turn settles.
   */
  liveNote?: string;
  quote?: MessageQuote;
  /** Every passage the user quoted for this prompt, in the order they picked them. */
  quotes?: MessageQuote[];
  /**
   * Stable instruction suffix (language/format reminder) sent with this user
   * message. Persisted so every later request replays the exact same bytes;
   * appending it only to the outgoing request would change the prefix on the
   * next turn and defeat provider prompt caching.
   */
  promptSuffix?: string;
  /** Project this user message belongs to, set when sent from a project chat. */
  projectId?: string;
  /** Set on the single message that carries a finished (or running) Live session. */
  liveSession?: LiveSessionRecord;
}

export interface ToolCallItem {
  id?: string;
  name: string;
  args?: any;
  output?: string;
  status?: 'executing' | 'completed' | 'error';
  step?: number;
  /** Wall-clock when the call started; the trail shows the duration. */
  startedAt?: number;
  endedAt?: number;
}

export type SubAgentKind = 'explorer' | 'general';
export type SubAgentStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface SubAgentRun {
  batchId: string;
  id: string;
  kind: SubAgentKind;
  label: string;
  task: string;
  status: SubAgentStatus;
  activity?: string;
  report?: string;
  error?: string;
  steps: number;
  toolCalls: number;
  batchTotal: number;
  startedAt?: number;
  endedAt?: number;
}

/** Between-round commentary, keyed to the round its tools belong to. */
export interface RoundNote {
  step: number;
  text: string;
  /**
   * Reasoning the model streamed just before this round's first call. Filed
   * per round so the trail can put each thought next to the tools it led to
   * instead of stacking one long block at the top of the turn.
   */
  thought?: string;
  /** Wall-clock when the round opened, so the trail can order and time it. */
  at?: number;
}

export interface ChatSession {
  id: string;
  userId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  lastMessageAt?: string;
  promptSummary?: string;
  isPinned?: boolean;
  hasAetheioModel?: boolean;
  /** Project this chat belongs to. Project chats use their own system prompt. */
  projectId?: string;
  /** Whether web search is switched on for THIS chat (off by default in new chats). */
  webSearchOn?: boolean;
  /** Whether Agent mode is switched on for THIS chat (workspace tools + harness brief). */
  agentMode?: boolean;
  /**
   * Per-chat Agent context window override (tokens, 50k–1M). Unset = use the
   * global Context setting (auto-detected or manual). Only applied while
   * Agent mode is on for this chat.
   */
  agentContextTokens?: number;
  /** BYOK provider this chat last ran with; restored when the chat is reopened. */
  byokProvider?: string;
  /** BYOK model id this chat last ran with, for `byokProvider`. */
  byokModel?: string;
}

/** Metadata for one file or image attached to a project. Bytes live in IndexedDB. */
export interface ProjectFile {
  id: string;
  name: string;
  type: string;
  size: number;
  createdAt: number;
}

/**
 * A user-defined workspace. The objective and custom instructions are part of
 * every project chat's system prompt; file bytes are only read on demand by the
 * read_project_file tool.
 */
export interface Project {
  id: string;
  userId: string;
  name: string;
  objective: string;
  instructions: string;
  files: ProjectFile[];
  createdAt: number;
  updatedAt: number;
}

export type NavView = 'chat' | 'settings';


export interface UserProfile {
  id: string;
  name: string;
  email?: string;
  admin?: boolean;
  language?: string;
  banned?: boolean;
  bannedReason?: string;
  sessionCount?: number;
  firstSeenAt?: number;
  /** The user's Talking Style setting (Settings → General): standing tone/format instructions. */
  customInstructions?: string;
  /**
   * Opt-in flag for AI-suggested follow-up chips under the last reply.
   */
  followUpSuggestionsEnabled?: boolean;
}

/** Where an auto-reported bug/error originated from. */
export type BugReportSource = 'window' | 'unhandledrejection' | 'console' | 'react' | 'logger' | 'manual';

export type BugReportSeverity = 'error' | 'warning' | 'info';

export type BugReportStatus = 'open' | 'resolved';

/**
 * What kind of report this is. 'auto' covers machine-captured errors/crashes;
 * the rest are filed manually by users from Settings → Report a problem.
 */
export type BugReportCategory = 'auto' | 'bug' | 'improvement' | 'feature';

/** A single captured console output line attached to a bug report. */
export interface ConsoleLogEntry {
  level: 'log' | 'info' | 'warn' | 'error' | 'debug';
  text: string;
  timestamp: number;
}

/**
 * An error/bug automatically reported from a user's device (or submitted
 * manually). Stored in the `bugReports` Firestore collection. Users may only
 * create docs for themselves and bump their own `count`; admins read/update/delete.
 */
export interface BugReport {
  id: string;
  message: string;
  stack?: string;
  /** React component stack when reported from an ErrorBoundary. */
  componentStack?: string;
  source: BugReportSource;
  severity: BugReportSeverity;
  status: BugReportStatus;
  category?: BugReportCategory;
  userId?: string;
  userEmail?: string;
  userName?: string;
  url: string;
  userAgent: string;
  appVersion?: string;
  platform?: string;
  /** Snapshot of the most recent console output captured before the error. */
  consoleLogs: ConsoleLogEntry[];
  /** How many times this exact error fired (dedup increments). */
  count: number;
  createdAt: number;
  updatedAt: number;
  lastSeenAt?: number;
  resolvedAt?: number;
  resolvedBy?: string;
}

