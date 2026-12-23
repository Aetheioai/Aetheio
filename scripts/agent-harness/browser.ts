/**
 * Browser side of the harness: launch the real Aetheio app in Chrome/Edge,
 * sign in through the real login screen, and drive the actual ChatInterface.
 *
 * The coding agent never touches the DOM. This module is the only place that
 * does, and every interaction goes through the UI's own React handlers: the
 * composer textarea, the Send/Stop buttons and the New chat control.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpConnection, fetchJson, waitFor, type CdpEvent } from './cdp';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(HERE, '../..');
const VITE_BIN = path.join(PROJECT_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');

/**
 * Keep the Chrome profile out of the repo: Vite watches the project tree, and
 * the locked Cookie database makes the watcher die with EBUSY on Windows.
 */
export function defaultProfileDir(): string {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), '.cache');
  return path.join(base, 'aetheio-agent-harness', 'profile');
}

export interface PageProbe {
  url: string;
  title: string;
  hasComposer: boolean;
  hasSend: boolean;
  sendEnabled: boolean;
  hasStop: boolean;
  hasLogin: boolean;
  sendObstructed: boolean;
  email: string | null;
  agentMode: boolean | null;
  testerMode: boolean | null;
  provider: string | null;
  model: string | null;
  sessionId: string | null;
  generating: boolean;
  messageRows: number;
  lastRowText: string;
  stepsAvailable: boolean;
  dialogs: string[];
  alerts: string[];
  bodySnippet: string;
}

export interface ChatMessageSnapshot {
  id: string;
  sender: string;
  text: string;
  thought?: string;
  timestamp?: number;
  isLoading?: boolean;
  isError?: boolean;
  interrupted?: boolean;
  toolCalls?: Array<{ id?: string; name: string; args?: unknown; status?: string; output?: string }>;
  agentFiles?: Array<{ name?: string; path?: string; type?: string }>;
}

export interface ChatSnapshot {
  sessionId: string | null;
  title: string | null;
  messages: ChatMessageSnapshot[];
  domIds: string[];
  rows: Array<{ id: string; text: string }>;
  missingInDom: string[];
  lastAssistant: ChatMessageSnapshot | null;
}

export interface WorkspaceEntry {
  path: string;
  size: number;
  modifiedAt: number;
}

export interface PageDiagnostics {
  probe: PageProbe | null;
  console: Array<{ at: number; level: string; text: string }>;
  browserPid: number | null;
  debugPort: number;
  profileDir: string;
}

export class LoginRequiredError extends Error {
  constructor(
    message: string,
    public readonly probe: PageProbe
  ) {
    super(message);
    this.name = 'LoginRequiredError';
  }
}

// ── Page expressions ─────────────────────────────────────────────────────

const PROBE = String.raw`(async () => {
  const q = (s) => document.querySelector(s);
  const safeImport = async (s) => { try { return await import(s); } catch (e) { return { __error: String(e) }; } };
  const composer = q('textarea[aria-label="Prompt"]');
  const send = q('button[aria-label="Send"]');
  const stop = q('button[aria-label="Stop generation"]');
  const login = q('#auth-email');
  const chatMod = await safeImport('/src/store/useChatStore.ts');
  const wsMod = await safeImport('/src/store/useWorkspaceStore.ts');
  const byokMod = await safeImport('/src/store/byokSelectors.ts');
  const authMod = await safeImport('/src/config/supabaseConfig.ts');
  let sessionId = null;
  try { sessionId = wsMod?.useWorkspaceStore?.getState?.().activeSessionId ?? null; } catch {}
  let agentMode = null;
  let testerMode = null;
  let generating = false;
  try {
    const state = chatMod.useChatStore.getState();
    agentMode = state.agentMode;
    testerMode = state.testerMode;
    generating = Boolean(sessionId && state.generatingSessionIds?.[sessionId]);
  } catch {}
  let route = null;
  try { route = byokMod?.getActiveByok?.() ?? null; } catch {}
  let email = null;
  try {
    const session = await authMod?.supabase?.auth?.getSession?.();
    email = session?.data?.session?.user?.email ?? null;
  } catch {}
  const rows = Array.from(document.querySelectorAll('[data-message-id]'));
  const last = rows[rows.length - 1];
  const steps = last?.querySelector('button[aria-label="Show agent steps"]') ?? null;
  const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'))
    .map((node) => (node.getAttribute('aria-label') || node.innerText || '').trim().slice(0, 200))
    .filter(Boolean);
  const alerts = Array.from(document.querySelectorAll('[role="alert"]'))
    .map((node) => (node.innerText || '').trim())
    .filter(Boolean)
    .slice(-6);
  let sendObstructed = false;
  if (send) {
    const rect = send.getBoundingClientRect();
    const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    sendObstructed = Boolean(top && top !== send && !send.contains(top));
  }
  return {
    url: location.href,
    title: document.title,
    hasComposer: Boolean(composer),
    hasSend: Boolean(send),
    sendEnabled: Boolean(send && !send.disabled),
    hasStop: Boolean(stop),
    hasLogin: Boolean(login),
    sendObstructed,
    email,
    agentMode,
    testerMode,
    provider: route?.provider ?? null,
    model: route?.model ?? null,
    sessionId,
    generating: Boolean(generating || stop),
    messageRows: rows.length,
    lastRowText: (last?.innerText || '').slice(0, 3000),
    stepsAvailable: Boolean(steps),
    dialogs,
    alerts,
    bodySnippet: (document.body?.innerText || '').slice(0, 1800)
  };
})()`;

const DISMISS_OVERLAYS = String.raw`(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const buttonByLabel = (re) => Array.from(document.querySelectorAll('button[aria-label]'))
    .find((b) => re.test((b.getAttribute('aria-label') || '').trim()));
  const buttonByText = (re) => Array.from(document.querySelectorAll('button'))
    .find((b) => re.test((b.textContent || '').trim()));
  let clicked = 0;
  const startFresh = buttonByLabel(/^start fresh$/i);
  if (startFresh) { startFresh.click(); clicked++; }
  const close = buttonByLabel(/^(close|skip for now|not now|later)$/i);
  if (close) { close.click(); clicked++; }
  const textClose = buttonByText(/^(start fresh|skip for now|not now|later|close)$/i);
  if (textClose) { textClose.click(); clicked++; }
  await sleep(180);
  return clicked;
})()`;

function installExpression(bridgeUrl: string, sessionId: string): string {
  return `(async () => {
  const { useByokStore } = await import('/src/store/useByokStore.ts');
  const { useChatStore } = await import('/src/store/useChatStore.ts');
  const { useWorkspaceStore } = await import('/src/store/useWorkspaceStore.ts');
  const { useLanguageStore } = await import('/src/store/useLanguageStore.ts');
  const { supabase } = await import('/src/config/supabaseConfig.ts');
  // The persisted stores rehydrate asynchronously. Applying the harness route
  // before that finishes lets hydration overwrite it with the previous key.
  try {
    if (useByokStore.persist?.hasHydrated && !useByokStore.persist.hasHydrated()) {
      await new Promise((resolve) => useByokStore.persist.onFinishHydration(resolve));
    }
  } catch {}
  try {
    if (useChatStore.persist?.hasHydrated && !useChatStore.persist.hasHydrated()) {
      await new Promise((resolve) => useChatStore.persist.onFinishHydration(resolve));
    }
  } catch {}
  const ID = 'custom:aetheio-harness';
  const KEY = ${JSON.stringify(sessionId)};
  const BASE = ${JSON.stringify(bridgeUrl)};
  useByokStore.setState((state) => ({
    activeProvider: ID,
    customProviders: [
      ...state.customProviders.filter((entry) => entry.id !== ID),
      {
        id: ID,
        name: 'Aetheio Harness',
        baseUrl: BASE + '/v1',
        schema: 'openai',
        authStyle: 'bearer',
        getKeyUrl: '',
        createdAt: 1
      }
    ],
    providers: {
      ...state.providers,
      [ID]: {
        apiKey: KEY,
        validationStatus: 'valid',
        validationError: null,
        keyErrorKind: null,
        keyInfo: null
      }
    },
    selectedModelByProvider: { ...state.selectedModelByProvider, [ID]: 'aetheio-harness' },
    customModelsByProvider: {
      ...state.customModelsByProvider,
      [ID]: [{ id: 'aetheio-harness', name: 'Aetheio Harness' }]
    },
    catalogs: { ...state.catalogs, [ID]: [{ id: 'aetheio-harness', name: 'Aetheio Harness' }] }
  }));
  useChatStore.setState({
    agentMode: true,
    testerMode: false,
    appMode: 'general',
    webSearchOn: false,
    reasoningLevel: 'off',
    agentContextTokens: null,
    isSimpleModel: false
  });
  try { useWorkspaceStore.getState().setPanelOpen(false); } catch {}
  try { useLanguageStore.getState().setLanguage('english'); } catch {}
  try {
    const { data } = await supabase.auth.getSession();
    const uid = data?.session?.user?.id;
    if (uid) localStorage.setItem('aetheio_restore_dismissed:' + uid, '1');
  } catch {}
  return true;
})()`;
}

const READY_CHECK = String.raw`(async () => {
  const { getActiveByok } = await import('/src/store/byokSelectors.ts');
  const { useChatStore } = await import('/src/store/useChatStore.ts');
  const route = getActiveByok();
  return {
    provider: route?.provider ?? null,
    model: route?.model ?? null,
    agentMode: useChatStore.getState().agentMode === true
  };
})()`;

const NEW_CHAT = String.raw`(() => {
  const header = document.querySelector('button[aria-label="Start new chat"]');
  if (header) { header.click(); return 'header'; }
  const nav = Array.from(document.querySelectorAll('button'))
    .find((button) => /^new chat$/i.test((button.textContent || '').trim()));
  if (nav) { nav.click(); return 'sidebar'; }
  return null;
})()`;

function setPromptExpression(text: string): string {
  return `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const textarea = document.querySelector('textarea[aria-label="Prompt"]');
  if (!textarea) return { ok: false, error: 'Composer textarea not found.' };
  const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
  descriptor.set.call(textarea, ${JSON.stringify(text)});
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  textarea.dispatchEvent(new Event('change', { bubbles: true }));
  textarea.focus();
  const send = document.querySelector('button[aria-label="Send"]');
  if (!send) return { ok: false, error: 'Send button not found.' };
  for (let i = 0; i < 30 && send.disabled; i++) await sleep(50);
  if (send.disabled) {
    return { ok: false, error: 'Send stayed disabled after filling the composer.', value: textarea.value };
  }
  send.click();
  await sleep(160);
  return { ok: true };
})()`;
}

const STOP = String.raw`(async () => {
  const button = document.querySelector('button[aria-label="Stop generation"]');
  if (button) { button.click(); return true; }
  return false;
})()`;

const EXPAND_STEPS = String.raw`(() => {
  const rows = Array.from(document.querySelectorAll('[data-message-id]'));
  const last = rows[rows.length - 1];
  const button = last?.querySelector('button[aria-label="Show agent steps"]');
  if (!button) return false;
  button.click();
  return true;
})()`;

const SCROLL_TO_LAST = String.raw`(() => {
  const rows = Array.from(document.querySelectorAll('[data-message-id]'));
  rows[rows.length - 1]?.scrollIntoView({ block: 'end' });
  const container = document.querySelector('.custom-scrollbar');
  if (container) container.scrollTop = container.scrollHeight;
  return true;
})()`;

const CHAT = String.raw`(async () => {
  const { useWorkspaceStore } = await import('/src/store/useWorkspaceStore.ts');
  const { dbService } = await import('/src/services/supabaseService.ts');
  const sessionId = useWorkspaceStore.getState().activeSessionId ?? null;
  const domIds = Array.from(document.querySelectorAll('[data-message-id]'))
    .map((row) => row.getAttribute('data-message-id') || '');
  const rows = Array.from(document.querySelectorAll('[data-message-id]')).map((row) => ({
    id: row.getAttribute('data-message-id') || '',
    text: (row.innerText || '').slice(0, 5000)
  }));
  if (!sessionId) {
    return { sessionId: null, title: null, messages: [], domIds, rows, missingInDom: [], lastAssistant: null };
  }
  const messages = await dbService.getMessages(sessionId);
  const serialized = messages.map((message) => ({
    id: message.id,
    sender: message.sender,
    text: message.text || '',
    thought: message.thought || '',
    timestamp: message.timestamp,
    isLoading: message.isLoading === true,
    isError: message.isError === true,
    interrupted: message.interrupted === true,
    toolCalls: (message.toolCalls || []).map((tool) => ({
      id: tool.id,
      name: tool.name,
      args: tool.args,
      status: tool.status,
      output: (tool.output || '').slice(0, 20_000)
    })),
    agentFiles: (message.agentFiles || []).map((file) => ({
      name: file.name,
      path: file.path,
      type: file.type
    }))
  }));
  const ids = new Set(serialized.map((message) => message.id));
  const lastAssistant = [...serialized].reverse().find((message) => message.sender === 'assistant') || null;
  const title = document.title || null;
  return {
    sessionId,
    title,
    messages: serialized,
    domIds,
    rows,
    missingInDom: serialized.filter((message) => !domIds.includes(message.id)).map((message) => message.id),
    lastAssistant
  };
})()`;

const WORKSPACE_LIST = String.raw`(async () => {
  const { useWorkspaceStore } = await import('/src/store/useWorkspaceStore.ts');
  const { listWorkspaceFiles } = await import('/src/services/workspace/workspaceService.ts');
  const sessionId = useWorkspaceStore.getState().activeSessionId ?? null;
  if (!sessionId) throw new Error('No active chat yet. Send a prompt first.');
  const files = await listWorkspaceFiles(sessionId);
  return { sessionId, files };
})()`;

const WORKSPACE_READ = String.raw`(async (path) => {
  const { useWorkspaceStore } = await import('/src/store/useWorkspaceStore.ts');
  const { readWorkspaceFileBytes } = await import('/src/services/workspace/workspaceService.ts');
  const sessionId = useWorkspaceStore.getState().activeSessionId ?? null;
  if (!sessionId) throw new Error('No active chat yet. Send a prompt first.');
  const bytes = await readWorkspaceFileBytes(sessionId, path);
  if (!bytes) throw new Error('File not found: ' + path);
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { sessionId, path, size: bytes.byteLength, text, binary: false };
  } catch {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return { sessionId, path, size: bytes.byteLength, base64: btoa(binary), binary: true };
  }
})`;

const WORKSPACE_WRITE = String.raw`(async (files) => {
  const { useWorkspaceStore } = await import('/src/store/useWorkspaceStore.ts');
  const service = await import('/src/services/workspace/workspaceService.ts');
  const sessionId = useWorkspaceStore.getState().activeSessionId ?? null;
  if (!sessionId) throw new Error('No active chat yet. Send a prompt first.');
  const written = [];
  for (const file of files) {
    let result;
    if (file.encoding === 'base64') {
      const binary = atob(file.content);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      result = await service.writeWorkspaceFileBytes(sessionId, file.path, bytes);
    } else {
      result = await service.writeWorkspaceTextFile(sessionId, file.path, file.content);
    }
    written.push({ path: file.path, ...result });
  }
  return { sessionId, written };
})`;

const FILL_LOGIN = (emailJson: string, passwordJson: string): string => `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const email = document.querySelector('#auth-email');
  const password = document.querySelector('#auth-password');
  if (!email || !password) return false;
  const set = (element, value) => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    descriptor.set.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  };
  set(email, ${emailJson});
  set(password, ${passwordJson});
  await sleep(120);
  const form = email.closest('form');
  const submit = form?.querySelector('button[type="submit"]');
  if (!submit) return false;
  submit.click();
  return true;
})()`;

// ── Small helpers ────────────────────────────────────────────────────────

function findBrowser(): string {
  const override = process.env.AETHEIO_HARNESS_BROWSER;
  if (override && fs.existsSync(override)) return override;
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
          ]
        : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || '';
}

function killTree(child: ChildProcess | null): void {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      // Already gone.
    }
  }
}

function openLog(filePath: string): fs.WriteStream {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  return fs.createWriteStream(filePath, { flags: 'a' });
}

async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const response = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    return response;
  } catch {
    return null;
  }
}

async function isAetheioUp(appUrl: string): Promise<boolean> {
  const response = await fetchWithTimeout(`${appUrl}/`, 2500);
  if (!response?.ok) return false;
  const text = await response.text();
  return text.includes('Aetheio') && text.includes('/src/main.tsx');
}

/**
 * HTML alone is not enough: the driver configures the app by importing its
 * modules, and a half-dead Vite process can still hand out a cached index.html
 * (the first live run did exactly this). A real module response proves the
 * dev server the browser is about to use can serve the app.
 */
async function isAetheioHealthy(appUrl: string): Promise<boolean> {
  if (!(await isAetheioUp(appUrl))) return false;
  const module = await fetchWithTimeout(`${appUrl}/src/main.tsx`, 3000);
  return Boolean(module?.ok);
}

async function ensureAppServer(appUrl: string, logDir: string): Promise<{ child: ChildProcess | null; owned: boolean }> {
  if (await isAetheioHealthy(appUrl)) return { child: null, owned: false };
  const homepage = await fetchWithTimeout(`${appUrl}/`, 1500);
  if (homepage) {
    throw new Error(
      `Something is listening at ${appUrl} but it is not serving the Aetheio Vite dev modules ` +
        `(/src/main.tsx failed). Stop that process, or use AETHEIO_HARNESS_APP_URL for a working Aetheio dev server.`
    );
  }
  if (!fs.existsSync(VITE_BIN)) {
    throw new Error('Vite is not installed. Run npm install first.');
  }
  const url = new URL(appUrl);
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  const log = openLog(path.join(logDir, 'vite.log'));
  const child = spawn(
    process.execPath,
    [VITE_BIN, '--port', port, '--host', '127.0.0.1', '--strictPort'],
    { cwd: PROJECT_ROOT, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  child.on('exit', (code) => {
    log.write(`\n[harness] vite exited with ${code}\n`);
    log.end();
  });
  try {
    await waitFor(
      async () => ((await isAetheioHealthy(appUrl)) ? true : null),
      { timeoutMs: 90_000, intervalMs: 700, label: `the Aetheio dev server at ${appUrl}` }
    );
  } catch (error) {
    killTree(child);
    throw new Error(
      `${error instanceof Error ? error.message : String(error)} See ${path.join(logDir, 'vite.log')}. ` +
        'If the port is already taken by another process, start Aetheio yourself or close that process.'
    );
  }
  return { child, owned: true };
}

// ── Driver ───────────────────────────────────────────────────────────────

export interface PageDriverOptions {
  appUrl: string;
  bridgeUrl: string;
  sessionId: string;
  debugPort: number;
  headless: boolean;
  electron?: boolean;
  artifactDir: string;
  /** Persistent browser profile. Must outlive a session so the login survives. */
  profileDir?: string;
}

export class PageDriver {
  readonly appUrl: string;
  readonly bridgeUrl: string;
  readonly sessionId: string;
  readonly debugPort: number;
  readonly headless: boolean;
  readonly electron: boolean;
  readonly artifactDir: string;
  readonly profileDir: string;
  readonly logDir: string;
  private cdp: CdpConnection | null = null;
  private browser: ChildProcess | null = null;
  private appServer: ChildProcess | null = null;
  private ownsAppServer = false;
  private queue: Promise<unknown> = Promise.resolve();
  private consoleEntries: Array<{ at: number; level: string; text: string }> = [];
  private loginAttempts = 0;
  private lastLoginSubmitAt = 0;
  private navigatedToLogin = false;
  private connectPromise: Promise<PageProbe> | null = null;
  private closed = false;

  constructor(options: PageDriverOptions) {
    this.appUrl = options.appUrl.replace(/\/+$/, '');
    this.bridgeUrl = options.bridgeUrl.replace(/\/+$/, '');
    this.sessionId = options.sessionId;
    this.debugPort = options.debugPort;
    this.headless = options.headless;
    this.electron = options.electron === true;
    this.artifactDir = options.artifactDir;
    this.profileDir = options.profileDir || defaultProfileDir();
    this.logDir = path.join(options.artifactDir, 'logs');
    fs.mkdirSync(this.profileDir, { recursive: true });
    fs.mkdirSync(this.logDir, { recursive: true });
  }

  get pageUrl(): string {
    return `${this.appUrl}/chat`;
  }

  async connect(): Promise<PageProbe> {
    if (this.closed) throw new Error('The browser driver is closed.');
    if (!this.connectPromise) {
      this.connectPromise = this.openBrowser().catch((error) => {
        this.connectPromise = null;
        throw error;
      });
    }
    return this.connectPromise;
  }

  private async openBrowser(): Promise<PageProbe> {
    const app = await ensureAppServer(this.appUrl, this.logDir);
    this.appServer = app.child;
    this.ownsAppServer = app.owned;
    await this.launchBrowser();
    await this.attach();
    await this.cdp!.send('Page.enable');
    await this.cdp!.send('Runtime.enable');
    await this.cdp!.send('Log.enable');
    await this.cdp!
      .send('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false,
      })
      .catch(() => undefined);
    this.cdp!.onEvent((event) => this.handleEvent(event));

    const href = await this.evaluate<string>('location.href').catch(() => '');
    if (!href.startsWith(this.appUrl)) {
      await this.cdp!.send('Page.navigate', { url: this.pageUrl });
    }
    try {
      return await this.waitForPage({ timeoutMs: 30_000, label: 'the Aetheio app to paint' });
    } catch {
      return this.probe();
    }
  }

  async probe(): Promise<PageProbe> {
    return this.evaluate<PageProbe>(PROBE);
  }

  async waitForPage(options: { timeoutMs: number; label?: string } = { timeoutMs: 30_000 }): Promise<PageProbe> {
    return waitFor(
      async () => {
        const probe = await this.probe();
        return probe.hasComposer || probe.hasLogin || probe.bodySnippet ? probe : null;
      },
      { timeoutMs: options.timeoutMs, intervalMs: 500, label: options.label ?? 'the Aetheio page' }
    );
  }

  /**
   * One-time (per profile) sign-in. The browser is visible by default because
   * the real Supabase flow may show OAuth, captcha or a first-run prompt. When
   * AETHEIO_TEST_EMAIL/PASSWORD are present the form is filled through the
   * actual login UI, but a captcha still needs the human.
   */
  async login(options: { waitMs?: number } = {}): Promise<PageProbe> {
    await this.connect();
    const waitMs = options.waitMs ?? 10 * 60_000;
    const email = process.env.AETHEIO_TEST_EMAIL || '';
    const password = process.env.AETHEIO_TEST_PASSWORD || '';
    let lastProbe: PageProbe | null = null;
    const startedAt = Date.now();
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      const probe = await this.probe();
      lastProbe = probe;
      if (probe.hasComposer) {
        await this.ensureHarness();
        return this.probe();
      }
      if (probe.hasLogin && email && password && this.loginAttempts < 3 && Date.now() - this.lastLoginSubmitAt > 20_000) {
        // A wrong password leaves the form in place; retry a bounded number of
        // times instead of spinning until the deadline. A captcha still needs
        // the human, so auto-submit stops after three attempts.
        this.loginAttempts++;
        this.lastLoginSubmitAt = Date.now();
        await this.evaluate(FILL_LOGIN(JSON.stringify(email), JSON.stringify(password)));
        await new Promise((resolve) => setTimeout(resolve, 1200));
        continue;
      }
      // A signed-out visitor can land on the marketing page instead of the
      // login form. Take the same route a user would: open the real /login.
      if (
        !probe.hasComposer &&
        !probe.hasLogin &&
        !this.navigatedToLogin &&
        Date.now() - startedAt > 4000
      ) {
        this.navigatedToLogin = true;
        await this.cdp!.send('Page.navigate', { url: `${this.appUrl}/login` }).catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 1200));
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
    throw new LoginRequiredError(
      'The Aetheio login screen is still showing. Sign in in the opened browser window, then run login again.',
      lastProbe ?? (await this.probe())
    );
  }

  /** Install the harness provider/modes with no authentication shortcut. */
  async ensureHarness(): Promise<PageProbe> {
    await this.connect();
    // A reused dev server can disappear between turns. Restarting it here and
    // reloading the tab is what prevents a Chrome error page from being
    // mistaken for a rendered harness.
    if (!(await isAetheioHealthy(this.appUrl))) {
      const app = await ensureAppServer(this.appUrl, this.logDir);
      this.appServer = app.child;
      this.ownsAppServer = app.owned;
      await this.reloadChat();
    }
    let probe = await this.probe();
    if (!probe.hasComposer && !probe.hasLogin) {
      // A reload paints the splash before the auth gate resolves. Wait for the
      // composer or the real login form rather than declaring the page broken.
      probe =
        (await waitFor(
          async () => {
            const current = await this.probe();
            return current.hasComposer || current.hasLogin ? current : null;
          },
          { timeoutMs: 20_000, intervalMs: 400, label: 'the composer or the Aetheio login form' }
        ).catch(() => null)) ?? (await this.probe());
    }
    if (!probe.hasComposer) {
      if (probe.hasLogin) {
        throw new LoginRequiredError(
          'Aetheio is on the login screen. Run the login command and sign in in the opened browser window.',
          probe
        );
      }
      throw new Error(
        `The Aetheio composer is not visible yet. The page is at ${probe.url} (${probe.title}). ` +
          `Visible text: ${probe.bodySnippet.replace(/\s+/g, ' ').slice(0, 400)}`
      );
    }
    await this.dismissOverlays();
    await this.evaluate(installExpression(this.bridgeUrl, this.sessionId));
    await this.dismissOverlays();
    const ready = await this.evaluate<{
      provider: string | null;
      model: string | null;
      agentMode: boolean;
    }>(READY_CHECK);
    if (ready.provider !== 'custom:aetheio-harness' || ready.model !== 'aetheio-harness') {
      throw new Error(
        `Refusing to send: the app is not routed to the harness bridge (provider=${ready.provider ?? 'none'}, ` +
          `model=${ready.model ?? 'none'}). No request was sent to a real provider.`
      );
    }
    if (!ready.agentMode) {
      throw new Error('Refusing to send: Agent mode did not stay enabled after selecting New chat.');
    }
    probe = await this.probe();
    return probe;
  }

  async dismissOverlays(): Promise<void> {
    await this.evaluate(DISMISS_OVERLAYS).catch(() => undefined);
    await this.cdp?.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => undefined);
    await this.cdp?.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  /**
   * The real "Start new chat" control. If the click cannot produce an empty
   * thread, fall back to loading /chat, which also exercises the app's boot and
   * session-restoration path.
   */
  async startNewChat(): Promise<PageProbe> {
    await this.connect();
    let probe = await this.probe();
    if (!probe.hasComposer) await this.ensureHarness();
    let reloaded = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const method = await this.evaluate<string | null>(NEW_CHAT);
      if (method) {
        const clean = await waitFor(
          async () => {
            const current = await this.probe();
            return !current.sessionId && current.messageRows === 0 ? current : null;
          },
          { timeoutMs: 2500, intervalMs: 150, label: 'a clean new chat' }
        ).catch(() => null);
        if (clean) return clean;
      }
      if (reloaded) break;
      // Reloading also guarantees the app's live module graph matches the
      // modules this driver imports and configures.
      await this.reloadChat();
      await this.ensureHarness();
      reloaded = true;
    }
    throw new Error(
      'Could not start a clean new chat in the real UI. Run reset or doctor; refusing to send into the previous chat.'
    );
  }

  async reloadChat(): Promise<PageProbe> {
    await this.cdp!.send('Page.navigate', { url: this.pageUrl });
    return this.waitForPage({ timeoutMs: 30_000, label: 'the Aetheio chat page after reload' });
  }

  /**
   * Writes the prompt into the actual composer and clicks the actual Send
   * button. The UI then starts the real Agent turn, whose provider request is
   * held by the bridge.
   */
  async sendPrompt(text: string): Promise<PageProbe> {
    await this.ensureHarness();
    let probe = await this.probe();
    if (probe.hasStop || probe.generating) {
      await this.stop();
      probe = await this.probe();
    }
    const result = await this.evaluate<{ ok: boolean; error?: string }>(setPromptExpression(text));
    if (!result.ok) {
      const snapshot = await this.probe().catch(() => null);
      throw new Error(
        `${result.error ?? 'Could not submit the prompt.'}` +
          (snapshot ? ` UI state: ${JSON.stringify({ url: snapshot.url, dialogs: snapshot.dialogs, alerts: snapshot.alerts })}` : '')
      );
    }
    // The optimistic user row and the new active chat id appear immediately.
    await waitFor(
      async () => {
        const current = await this.probe();
        return current.messageRows > 0 || current.sessionId ? current : null;
      },
      { timeoutMs: 12_000, intervalMs: 250, label: 'the prompt to appear in the chat UI' }
    ).catch(() => undefined);
    return this.probe();
  }

  async stop(): Promise<PageProbe> {
    await this.evaluate(STOP).catch(() => false);
    await waitFor(
      async () => {
        const probe = await this.probe();
        return !probe.hasStop && !probe.generating ? probe : null;
      },
      { timeoutMs: 12_000, intervalMs: 300, label: 'the Stop button to clear' }
    ).catch(() => undefined);
    return this.probe();
  }

  async getChat(): Promise<ChatSnapshot> {
    return this.evaluate<ChatSnapshot>(CHAT);
  }

  async getWorkspaceFiles(): Promise<{ sessionId: string; files: WorkspaceEntry[] }> {
    return this.evaluate(WORKSPACE_LIST);
  }

  async readWorkspaceFile(
    filePath: string
  ): Promise<{ sessionId: string; path: string; size: number; text?: string; base64?: string; binary: boolean }> {
    return this.evaluate(`${WORKSPACE_READ}(${JSON.stringify(filePath)})`);
  }

  async writeWorkspaceFiles(
    files: Array<{ path: string; content: string; encoding?: 'utf8' | 'base64' }>
  ): Promise<{ sessionId: string; written: Array<{ path: string; size: number; created?: boolean; changed?: boolean }> }> {
    return this.evaluate(`${WORKSPACE_WRITE}(${JSON.stringify(files)})`);
  }

  async expandAgentSteps(): Promise<boolean> {
    const expanded = await this.evaluate<boolean>(EXPAND_STEPS).catch(() => false);
    if (expanded) await new Promise((resolve) => setTimeout(resolve, 250));
    return expanded;
  }

  async screenshot(label = 'ui'): Promise<string> {
    await this.evaluate(SCROLL_TO_LAST).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const result = await this.cdp!.send<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: false,
    });
    const dir = path.join(this.artifactDir, 'screenshots');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(dir, `${stamp}-${label.replace(/[^a-z0-9_-]+/gi, '-')}.png`);
    fs.writeFileSync(file, Buffer.from(result.data, 'base64'));
    return file;
  }

  async diagnostics(): Promise<PageDiagnostics> {
    const probe = this.cdp ? await this.probe().catch(() => null) : null;
    return {
      probe,
      console: this.consoleEntries.slice(-60),
      browserPid: this.browser?.pid ?? null,
      debugPort: this.debugPort,
      profileDir: this.profileDir,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.cdp?.send('Browser.close', {}, 1500);
    } catch {
      // Page sessions do not always accept Browser.close; kill the process.
    }
    this.cdp?.close();
    this.cdp = null;
    if (this.browser) {
      killTree(this.browser);
      this.browser = null;
    }
    if (this.appServer && this.ownsAppServer) {
      killTree(this.appServer);
      this.appServer = null;
    }
  }

  // ── internals ──────────────────────────────────────────────────────────

  private async launchBrowser(): Promise<void> {
    const electronExe = path.join(
      PROJECT_ROOT,
      'node_modules',
      'electron',
      'dist',
      process.platform === 'win32' ? 'electron.exe' : 'electron'
    );
    const browserPath = this.electron ? electronExe : findBrowser();
    if (!browserPath || !fs.existsSync(browserPath)) {
      throw new Error(
        this.electron
          ? `Electron binary not found at ${electronExe}. Run npm install first.`
          : 'No Chrome or Edge installation was found. Set AETHEIO_HARNESS_BROWSER to a Chromium-based browser executable.'
      );
    }
    const existing = await fetchJson(`http://127.0.0.1:${this.debugPort}/json/version`, undefined, 800).catch(() => null);
    if (existing) {
      throw new Error(
        `DevTools port ${this.debugPort} is already in use. Stop the other browser or pass a different --debug-port.`
      );
    }
    // Chrome only writes SingletonLock on Linux/macOS. On Windows a second
    // instance against the same profile just defers to the first and exits,
    // which the early-exit race below reports instead of a bare timeout.
    const singleton = path.join(this.profileDir, 'SingletonLock');
    if (process.platform !== 'win32' && fs.existsSync(singleton)) {
      throw new Error(
        `The harness browser profile is already in use (${singleton}). Close the Aetheio harness browser window ` +
          'from the previous run, then start serve again. The profile is kept on purpose so the login survives.'
      );
    }
    const args = this.electron
      ? [
          PROJECT_ROOT,
          `--remote-debugging-port=${this.debugPort}`,
          `--user-data-dir=${this.profileDir}`,
          '--disable-background-timer-throttling',
          '--disable-renderer-backgrounding',
        ]
      : [
          `--remote-debugging-port=${this.debugPort}`,
          `--user-data-dir=${this.profileDir}`,
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-features=Translate,MediaRouter,OptimizationHints',
          '--disable-background-timer-throttling',
          '--disable-renderer-backgrounding',
          '--disable-backgrounding-occluded-windows',
          '--window-size=1440,1000',
          ...(this.headless ? ['--headless=new', '--disable-gpu'] : []),
          this.pageUrl,
        ];
    const log = openLog(path.join(this.logDir, 'browser.log'));
    this.browser = spawn(browserPath, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      ...(this.electron
        ? {
            env: {
              ...process.env,
              NODE_ENV: 'development',
              AETHEIO_DEV_URL: this.pageUrl,
            },
          }
        : {}),
    });
    this.browser.stderr?.pipe(log);
    this.browser.on('exit', (code) => {
      log.write(`\n[harness] browser exited with ${code}\n`);
      log.end();
    });
    const earlyExit = new Promise<never>((_, reject) => {
      this.browser!.once('exit', (code) => {
        reject(
          new Error(
            `The browser exited (code ${code}) before its DevTools port opened. Another harness or browser ` +
              `window may already be using this profile (${this.profileDir}); close it and start serve again.`
          )
        );
      });
    });
    await Promise.race([
      waitFor(
        async () => (await fetchJson(`http://127.0.0.1:${this.debugPort}/json/version`, undefined, 1000).catch(() => null)),
        { timeoutMs: 30_000, intervalMs: 500, label: `the browser debug port ${this.debugPort}` }
      ),
      earlyExit,
    ]);
  }

  private async attach(): Promise<void> {
    // Prefer the Aetheio app tab: any other localhost tab (a different dev
    // server, a restored session) must never become the driven page.
    const appOrigin = new URL(this.appUrl).origin;
    const target = await waitFor(
      async () => {
        const targets = await fetchJson<any[]>(`http://127.0.0.1:${this.debugPort}/json/list`, undefined, 1500).catch(
          () => []
        );
        return (
          targets.find(
            (entry) => entry.type === 'page' && typeof entry.url === 'string' && entry.url.startsWith(appOrigin)
          ) ||
          targets.find(
            (entry) =>
              entry.type === 'page' &&
              typeof entry.url === 'string' &&
              (entry.url.startsWith('http://localhost') || entry.url.startsWith('http://127.0.0.1'))
          ) ||
          targets.find((entry) => entry.type === 'page' && 'webSocketDebuggerUrl' in entry) ||
          null
        );
      },
      { timeoutMs: 30_000, intervalMs: 500, label: 'the Aetheio browser tab' }
    );
    this.cdp = await CdpConnection.connect(target.webSocketDebuggerUrl);
  }

  private handleEvent(event: CdpEvent): void {
    if (event.method === 'Page.javascriptDialogOpening') {
      void this.cdp?.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => undefined);
      return;
    }
    if (event.method === 'Runtime.exceptionThrown') {
      const details = event.params.exceptionDetails;
      const text = details?.exception?.description || details?.text || 'Unhandled page exception';
      this.pushConsole('error', String(text));
      return;
    }
    if (event.method === 'Runtime.consoleAPICalled') {
      const level = String(event.params.type || 'log');
      if (level !== 'error' && level !== 'warning' && level !== 'assert') return;
      const text = (event.params.args || [])
        .map((arg: any) => {
          if (arg.value !== undefined) return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value);
          return arg.description ?? arg.unserializableValue ?? arg.type ?? '';
        })
        .filter(Boolean)
        .join(' ');
      this.pushConsole(level, text);
      return;
    }
    if (event.method === 'Log.entryAdded') {
      const entry = event.params.entry;
      const level = String(entry?.level || 'info');
      if (level !== 'error' && level !== 'warning') return;
      this.pushConsole(level, `${entry?.text ?? ''}${entry?.url ? ` (${entry.url})` : ''}`);
    }
  }

  private pushConsole(level: string, text: string): void {
    const clean = text.replace(/\s+/g, ' ').trim().slice(0, 2000);
    if (!clean) return;
    this.consoleEntries.push({ at: Date.now(), level, text: clean });
    if (this.consoleEntries.length > 200) this.consoleEntries.shift();
  }

  private evaluate<T>(expression: string): Promise<T> {
    const run = async (): Promise<T> => {
      const cdp = this.cdp;
      if (!cdp) throw new Error('The browser is not connected. Run serve first.');
      const result = await cdp.send<any>('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      });
      if (result.exceptionDetails) {
        const detail =
          result.exceptionDetails.exception?.description ||
          result.exceptionDetails.text ||
          'Page evaluation failed';
        throw new Error(String(detail).split('\n')[0]);
      }
      return result.result?.value as T;
    };
    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }
}
