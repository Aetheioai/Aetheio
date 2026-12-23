/**
 * Command surface for an external coding agent.
 *
 * Everything here talks to the local bridge over loopback. The bridge owns the
 * real browser and the real Aetheio turn; this file only prints requests and
 * posts replies, so any agent that can run shell commands (Codex, Cursor,
 * Claude Code, Antigravity, …) can be the model.
 */
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from './browser';
import { formatNext, formatTurnStatus } from './format';

const DEFAULT_BRIDGE = 'http://127.0.0.1:3457';
const ARTIFACT_DIR = path.join(PROJECT_ROOT, '.agent-harness');

const VALUE_FLAGS = new Set([
  'bridge',
  'wait',
  'request',
  'file',
  'text',
  'thinking',
  'tool',
  'manifest',
  'content',
  'out',
]);

interface ParsedArgs {
  flags: Map<string, string | boolean>;
  tools: string[];
  positional: string[];
}

function parseArgs(args: string[]): ParsedArgs {
  const flags = new Map<string, string | boolean>();
  const tools: string[] = [];
  const positional: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') {
      positional.push(...args.slice(index + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    let key = arg.slice(2);
    let value: string | boolean = true;
    const equals = key.indexOf('=');
    if (equals >= 0) {
      value = key.slice(equals + 1);
      key = key.slice(0, equals);
    } else if (VALUE_FLAGS.has(key) && args[index + 1] !== undefined) {
      // Value flags always take the next token, even values like "--weird".
      value = args[++index];
    } else if (key === 'json' && args[index + 1]?.trimStart().startsWith('{')) {
      // reply --json '{"text":"…"}'. Other commands use --json as a boolean.
      value = args[++index];
    }
    if (key === 'tool') {
      tools.push(String(value));
      continue;
    }
    flags.set(key, value);
  }
  return { flags, tools, positional };
}

function flagString(parsed: ParsedArgs, name: string): string | undefined {
  const value = parsed.flags.get(name);
  return typeof value === 'string' ? value : undefined;
}

function flagBool(parsed: ParsedArgs, name: string): boolean {
  return parsed.flags.get(name) === true || parsed.flags.get(name) === 'true';
}

class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly data: any
  ) {
    super(message);
  }
}

let bridgeBase = process.env.AETHEIO_HARNESS_BRIDGE || DEFAULT_BRIDGE;

function harnessKey(): string {
  if (process.env.AETHEIO_HARNESS_KEY) return process.env.AETHEIO_HARNESS_KEY;
  try {
    const state = JSON.parse(fs.readFileSync(path.join(ARTIFACT_DIR, 'bridge.json'), 'utf8'));
    // A key belongs to one bridge; never send it to a different --bridge URL.
    if (typeof state?.sessionId === 'string' && (typeof state.url !== 'string' || state.url === bridgeBase)) {
      return state.sessionId;
    }
  } catch {
    // No local state file; the bridge will explain if it wants a key.
  }
  return '';
}

async function api<T = any>(
  pathname: string,
  options: { method?: string; body?: unknown; timeoutMs?: number } = {}
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000);
  try {
    const key = harnessKey();
    const response = await fetch(`${bridgeBase}${pathname}`, {
      method: options.method || 'GET',
      headers: {
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(key ? { 'x-harness-key': key } : {}),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });
    const text = await response.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { error: text };
    }
    if (!response.ok) {
      throw new ApiError(data?.error || `Bridge returned ${response.status}`, response.status, data);
    }
    return data as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(`The bridge did not answer within ${Math.round((options.timeoutMs ?? 30_000) / 1000)}s.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function printApiError(error: unknown): never {
  if (!(error instanceof ApiError)) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`ERROR: ${message}`);
    console.error('Is the harness running? Start it with: npm run agent:harness');
    process.exit(1);
  }
  console.error(`ERROR (${error.status}): ${error.message}`);
  if (error.status === 401 && error.data?.code === 'harness_key_required') {
    console.error('Start serve first (it writes .agent-harness/bridge.json for the CLI), or set AETHEIO_HARNESS_KEY.');
  }
  if (Array.isArray(error.data?.errors) && error.data.errors.length > 0) {
    for (const item of error.data.errors) console.error(`  - ${item}`);
  }
  if (error.data?.code === 'login_required' || error.data?.probe?.hasLogin) {
    console.error('');
    console.error('Aetheio is on the real login screen. Sign in in the opened browser window, then run:');
    console.error('  npm run agent:harness:cli -- login');
  }
  if (error.data?.probe) {
    const probe = error.data.probe;
    console.error(`  page: ${probe.url}`);
    console.error(`  composer: ${probe.hasComposer ? 'yes' : 'no'} · login form: ${probe.hasLogin ? 'yes' : 'no'}`);
    if (probe.email) console.error(`  signed in: ${probe.email}`);
    if (probe.bodySnippet) console.error(`  visible: ${String(probe.bodySnippet).replace(/\s+/g, ' ').slice(0, 400)}`);
  }
  if (error.data?.hint) console.error(`  hint: ${error.data.hint}`);
  process.exit(1);
}

function writeArtifact(name: string, content: string): string {
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
  const file = path.join(ARTIFACT_DIR, name);
  fs.writeFileSync(file, content);
  return file;
}

function printStatus(status: any): void {
  console.log('Aetheio Agent Harness');
  console.log(`  bridge:   ${status.bridgeUrl}`);
  console.log(`  page:     ${status.pageUrl}`);
  console.log(`  session:  ${status.sessionId}`);
  console.log(`  browser:  ${status.headless ? 'headless' : 'visible'} · ${status.profileDir}`);
  console.log(`  login:    ${status.loggedIn ? 'signed in' : 'not on the chat composer'}${status.email ? ` · ${status.email}` : ''}`);
  console.log(`  route:    ${status.provider || 'none'} / ${status.model || 'none'} · agentMode=${status.agentMode}`);
  console.log(`  chat:     ${status.session || '(none yet)'}${status.generating ? ' · generating' : ''}`);
  console.log(`  turn:     ${formatTurnStatus(status.activeTurn || status.lastTurn)}`);
  if (status.pendingRequest) {
    console.log(`  pending:  ${status.pendingRequest.id} (round ${status.pendingRequest.round}, ${status.pendingRequest.toolCount} tools)`);
  }
  if (status.hints?.length) {
    console.log('');
    for (const hint of status.hints) console.log(`  ! ${hint}`);
  }
  if (status.console?.length) {
    console.log('');
    console.log('Recent console errors/warnings:');
    for (const entry of status.console.slice(-8)) {
      console.log(`  [${entry.level}] ${String(entry.text).slice(0, 300)}`);
    }
  }
}

function printUi(ui: any): void {
  console.log(`Page: ${ui.url}`);
  console.log(`Title: ${ui.title}`);
  console.log(
    `Login: ${ui.email ? `signed in as ${ui.email}` : ui.hasLogin ? 'login screen' : 'no session'} · composer=${ui.hasComposer} · send=${ui.hasSend}`
  );
  console.log(`Route: ${ui.provider || 'none'} / ${ui.model || 'none'} · agentMode=${ui.agentMode}`);
  console.log(`Chat: ${ui.sessionId || '(none)'} · rows=${ui.messageRows} · generating=${ui.generating}`);
  if (ui.dialogs?.length) console.log(`Dialogs: ${ui.dialogs.join(' | ')}`);
  if (ui.alerts?.length) console.log(`Alerts: ${ui.alerts.join(' | ')}`);
  if (ui.sendObstructed) console.log('Composer: the Send button is visually covered by an overlay.');
  if (ui.stepsAvailable) console.log('Agent steps are collapsed (use ui --steps to expand them before a screenshot).');
  if (ui.screenshotPath) console.log(`Screenshot: ${ui.screenshotPath}`);
  if (ui.lastRowText) {
    console.log('');
    console.log('Last rendered message:');
    console.log(ui.lastRowText);
  }
  if (ui.console?.length) {
    console.log('');
    console.log('Recent console errors/warnings:');
    for (const entry of ui.console.slice(-8)) console.log(`  [${entry.level}] ${String(entry.text).slice(0, 300)}`);
  }
}

function printChat(chat: any, full: boolean): void {
  if (!chat.sessionId) {
    console.log('No active chat yet. Send a prompt through the real composer first.');
    return;
  }
  const messages = Array.isArray(chat.messages) ? chat.messages : [];
  console.log(`Chat session: ${chat.sessionId}`);
  console.log(`Messages (database): ${messages.length} · rendered rows: ${chat.domIds?.length ?? 0}`);
  if (chat.missingInDom?.length) {
    console.log(`NOT rendered in the UI: ${chat.missingInDom.join(', ')}`);
  } else {
    console.log('Every persisted message has a rendered row in the UI.');
  }
  const shown = full ? messages : messages.slice(-4);
  for (const message of shown) {
    console.log('');
    console.log(`[${message.sender}] ${message.id}${message.isLoading ? ' (loading)' : ''}${message.isError ? ' (error)' : ''}`);
    if (message.text?.trim()) console.log(message.text.trim());
    if (message.thought?.trim()) {
      console.log('--- thought ---');
      console.log(message.thought.trim());
    }
    for (const tool of message.toolCalls || []) {
      console.log(`--- tool ${tool.name} [${tool.status}] ---`);
      console.log(`args: ${JSON.stringify(tool.args)}`);
      if (tool.output) console.log(tool.output);
    }
  }
  if (!full && messages.length > shown.length) {
    console.log(`\n(${messages.length - shown.length} earlier message(s) omitted; use chat --full or chat --json)`);
  }
}

function help(): void {
  console.log(`Aetheio Agent Harness CLI

Usage:
  npm run agent:harness                     Start the real-UI harness (run in the background)
  npm run agent:harness:cli -- <command>    Talk to the running harness

First run (one time per browser profile):
  npm run agent:harness
  npm run agent:harness:cli -- login
    Sign in in the opened browser. Set AETHEIO_TEST_EMAIL / AETHEIO_TEST_PASSWORD to let the
    driver fill the real form (a captcha may still need you). The profile keeps the login.

Test loop:
  npm run agent:harness:cli -- prompt "Write notes/test.txt with hello, then answer."
  npm run agent:harness:cli -- next
  # inspect the real Pi request; write a JSON reply and submit it:
  npm run agent:harness:cli -- reply --request req_1 --file .agent-harness/reply.json
  # repeat next/reply until turn_complete
  npm run agent:harness:cli -- ui --steps
  npm run agent:harness:cli -- chat
  npm run agent:harness:cli -- files

Commands:
  login                 Wait for the real Aetheio login, then install the harness route.
  prompt <text>         Type into the real composer and click Send. --continue keeps the chat.
  next                  Wait for the next real model request or a finished turn.
  reply                 Submit one assistant message. --file <json> or --json '<json>' or --text.
  status                Bridge + page + turn state.
  doctor                Deep diagnostics, including login and console errors.
  ui                    DOM state + screenshot. --steps expands the agent activity trail.
  chat                  Persisted messages plus a check that the UI rendered them. --full / --json.
  files                 List this chat's workspace files.
  cat <path>            Read a workspace file (--out <host-file> for binary).
  write                 Seed a workspace file: <path> --content "..." | --file <host-file> | --manifest <json>.
  stop                  Click the real Stop button and settle the turn.
  reset                 Stop, clear bridge state, and click New chat in the real UI.
  shutdown              Stop the harness server and browser.

Reply format (one assistant message):
  {"text":"final answer"}
  {"thinking":"optional","toolCalls":[{"name":"write","args":{"path":"notes/a.txt","content":"hello"}}]}
  {"empty":true}

Flags:
  --bridge <url>        Bridge URL (default ${DEFAULT_BRIDGE} or AETHEIO_HARNESS_BRIDGE)
  --json                Print the raw bridge response (next/status/ui/chat)
  --continue            prompt: send in the current chat instead of starting a new one
  --steps               ui: expand the agent activity trail before the screenshot
  --wait <seconds>      next: how long to wait for a request (default 55)

The harness runs the real authenticated ChatInterface. It does not use a fake
UI or a fake session; only the model endpoint is local.`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // --bridge is global and may appear anywhere.
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === '--bridge' && argv[index + 1]) bridgeBase = argv[index + 1];
    else if (argv[index].startsWith('--bridge=')) bridgeBase = argv[index].slice('--bridge='.length);
  }
  const command = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'help';
  const parsed = parseArgs(argv.slice(command === 'help' ? 0 : 1));
  const explicitBridge = flagString(parsed, 'bridge');
  if (explicitBridge) bridgeBase = explicitBridge;

  try {
    switch (command) {
      case 'help':
      case '--help':
      case '-h':
        help();
        return;

      case 'login': {
        console.log('Waiting for the real Aetheio login screen. Sign in in the opened browser window.');
        console.log('This command returns as soon as the ChatInterface composer is visible.');
        const result = await api('/api/login', {
          method: 'POST',
          body: { waitMs: 10 * 60_000 },
          timeoutMs: 10 * 60_000 + 60_000,
        });
        console.log('');
        console.log(`Signed in${result.email ? ` as ${result.email}` : ''}.`);
        console.log(`Route installed: ${result.provider} / ${result.model}`);
        console.log(`Browser profile keeps this login: ${result.ui?.url || ''}`);
        return;
      }

      case 'prompt': {
        const text = parsed.positional.join(' ').trim();
        if (!text) {
          console.error('Usage: prompt "<text>" [--continue]');
          process.exit(1);
        }
        const result = await api('/api/prompt', {
          method: 'POST',
          body: { prompt: text, newChat: !flagBool(parsed, 'continue') },
          timeoutMs: 120_000,
        });
        if (flagBool(parsed, 'json')) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        console.log('Prompt entered into the real ChatInterface and Send clicked.');
        console.log(`Turn: ${result.turn?.id} · session: ${result.turn?.sessionId || '(being created)'}`);
        if (result.ui) {
          console.log(`UI: rows=${result.ui.messageRows} · provider=${result.ui.provider} / ${result.ui.model} · agentMode=${result.ui.agentMode}`);
        }
        if (result.request) {
          console.log(`First model request: ${result.request.id}`);
          console.log('Next: npm run agent:harness:cli -- next');
        } else {
          console.log(result.hint || 'No model request arrived yet. Run next.');
        }
        return;
      }

      case 'next': {
        const seconds = Math.max(1, Math.min(120, Number(flagString(parsed, 'wait') || 55)));
        const result = await api(`/api/next?wait=${Math.round(seconds * 1000)}`, {
          timeoutMs: seconds * 1000 + 30_000,
        });
        if (flagBool(parsed, 'json')) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        if (result.kind === 'request') {
          const formatted = formatNext(result);
          console.log(formatted);
          const md = writeArtifact('last-request.md', `${formatted}\n`);
          const json = writeArtifact(
            'last-request.json',
            JSON.stringify(
              { request: result.request, tools: result.tools, body: result.body, artifactPath: result.artifactPath },
              null,
              2
            )
          );
          console.log('');
          console.log(`Readable request: ${md}`);
          console.log(`Raw request:     ${json}`);
          console.log('');
          console.log('Write your reply JSON, then submit it with:');
          console.log(
            `  npm run agent:harness:cli -- reply --request ${result.request.id} --file .agent-harness/reply.json`
          );
        } else {
          console.log(formatNext(result));
        }
        return;
      }

      case 'reply': {
        let reply: any = null;
        const file = flagString(parsed, 'file');
        const raw = flagString(parsed, 'json');
        if (file && raw) {
          console.error('Use either --file or --json, not both.');
          process.exit(1);
        }
        if (file) {
          const filePath = path.resolve(process.cwd(), file);
          if (!fs.existsSync(filePath)) {
            console.error(`Reply file not found: ${filePath}`);
            process.exit(1);
          }
          try {
            reply = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          } catch (error) {
            console.error(`Reply file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
            process.exit(1);
          }
        } else if (raw) {
          try {
            reply = JSON.parse(raw);
          } catch (error) {
            console.error(`--json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
            process.exit(1);
          }
        } else {
          reply = {};
          const text = flagString(parsed, 'text');
          const thinking = flagString(parsed, 'thinking');
          if (text) reply.text = text;
          if (thinking) reply.thinking = thinking;
          if (flagBool(parsed, 'empty')) reply.empty = true;
          if (parsed.tools.length > 0) {
            reply.toolCalls = parsed.tools.map((entry) => {
              const colon = entry.indexOf(':');
              if (colon <= 0) {
                console.error(`--tool expects name:{json}, got: ${entry}`);
                process.exit(1);
              }
              const name = entry.slice(0, colon).trim();
              const argsText = entry.slice(colon + 1).trim();
              let args: unknown;
              try {
                args = JSON.parse(argsText);
              } catch (error) {
                console.error(`--tool ${name} arguments are not JSON: ${error instanceof Error ? error.message : String(error)}`);
                process.exit(1);
              }
              return { name, args };
            });
          }
        }
        if (!reply || typeof reply !== 'object' || Array.isArray(reply)) {
          console.error('Reply must be a JSON object.');
          process.exit(1);
        }
        const result = await api('/api/reply', {
          method: 'POST',
          body: {
            ...reply,
            // The explicit flag wins over any requestId inside the reply file.
            requestId: flagString(parsed, 'request') ?? reply.requestId,
          },
          timeoutMs: 60_000,
        });
        if (flagBool(parsed, 'json')) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        console.log(`Reply accepted for ${result.requestId}.`);
        if (result.toolCalls?.length) console.log(`The harness will execute: ${result.toolCalls.join(', ')}`);
        console.log('Next: npm run agent:harness:cli -- next');
        return;
      }

      case 'status': {
        const status = await api('/api/status');
        if (flagBool(parsed, 'json')) {
          console.log(JSON.stringify(status, null, 2));
          return;
        }
        printStatus(status);
        return;
      }

      case 'doctor': {
        const diagnostics = await api('/api/diagnostics', { timeoutMs: 45_000 });
        const status = await api('/api/status', { timeoutMs: 45_000 }).catch(() => null);
        console.log('Aetheio Harness Doctor');
        console.log(`  bridge:       ${bridgeBase}`);
        console.log(`  page:         ${diagnostics.pageUrl}`);
        console.log(`  profile:      ${diagnostics.profileDir}`);
        console.log(`  browser pid:  ${diagnostics.browserPid ?? '(none)'} · debug port ${diagnostics.debugPort}`);
        const probe = diagnostics.probe;
        if (!probe) {
          console.log('  page state:   UNAVAILABLE — the browser is not connected.');
        } else {
          console.log(`  url:          ${probe.url}`);
          console.log(`  title:        ${probe.title}`);
          console.log(`  composer:     ${probe.hasComposer ? 'yes' : 'no'} · login form: ${probe.hasLogin ? 'yes' : 'no'}`);
          console.log(`  session:      ${probe.email || '(no Supabase session)'}`);
          console.log(`  route:        ${probe.provider || 'none'} / ${probe.model || 'none'} · agentMode=${probe.agentMode}`);
          console.log(`  chat:         ${probe.sessionId || '(none)'} · rows=${probe.messageRows}`);
          if (!probe.hasComposer && probe.bodySnippet) {
            console.log(`  visible:      ${String(probe.bodySnippet).replace(/\s+/g, ' ').slice(0, 500)}`);
          }
        }
        if (status?.activeTurn || status?.lastTurn) {
          console.log(`  turn:         ${formatTurnStatus(status.activeTurn || status.lastTurn)}`);
        }
        if (status?.hints?.length) {
          console.log('');
          console.log('Hints:');
          for (const hint of status.hints) console.log(`  - ${hint}`);
        }
        if (diagnostics.console?.length) {
          console.log('');
          console.log('Console errors/warnings:');
          for (const entry of diagnostics.console.slice(-15)) {
            console.log(`  [${entry.level}] ${String(entry.text).slice(0, 500)}`);
          }
        }
        console.log('');
        console.log(`Logs: ${path.join(PROJECT_ROOT, '.agent-harness', 'logs')}`);
        return;
      }

      case 'ui': {
        const ui = await api(`/api/ui${flagBool(parsed, 'steps') ? '?steps=1' : ''}`, { timeoutMs: 45_000 });
        if (flagBool(parsed, 'json')) {
          console.log(JSON.stringify(ui, null, 2));
          return;
        }
        printUi(ui);
        return;
      }

      case 'chat': {
        const chat = await api('/api/chat', { timeoutMs: 45_000 });
        if (flagBool(parsed, 'json')) {
          console.log(JSON.stringify(chat, null, 2));
          return;
        }
        printChat(chat, flagBool(parsed, 'full'));
        return;
      }

      case 'files': {
        const result = await api('/api/workspace/files', { timeoutMs: 45_000 });
        if (flagBool(parsed, 'json')) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        console.log(`Chat session: ${result.sessionId}`);
        if (!result.files?.length) {
          console.log('(workspace is empty)');
          return;
        }
        for (const file of result.files) {
          console.log(`${String(file.size).padStart(9)}  ${file.path}`);
        }
        return;
      }

      case 'cat': {
        const filePath = parsed.positional[0];
        if (!filePath) {
          console.error('Usage: cat <workspace-path> [--out <host-file>]');
          process.exit(1);
        }
        const result = await api(`/api/workspace/file?path=${encodeURIComponent(filePath)}`, { timeoutMs: 45_000 });
        const out = flagString(parsed, 'out');
        if (out) {
          const hostPath = path.resolve(process.cwd(), out);
          fs.mkdirSync(path.dirname(hostPath), { recursive: true });
          if (result.binary) fs.writeFileSync(hostPath, Buffer.from(result.base64 || '', 'base64'));
          else fs.writeFileSync(hostPath, result.text || '');
          console.log(`Wrote ${result.size} bytes to ${hostPath}`);
          return;
        }
        if (result.binary) {
          console.log(`Binary file (${result.size} bytes). Use --out <host-file> to save it.`);
          return;
        }
        if (flagBool(parsed, 'json')) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        const text = result.text || '';
        console.log(text.length > 40_000 ? `${text.slice(0, 40_000)}\n… [${text.length - 40_000} chars omitted]` : text);
        return;
      }

      case 'write': {
        const files: any[] = [];
        const manifest = flagString(parsed, 'manifest');
        if (manifest) {
          const manifestPath = path.resolve(process.cwd(), manifest);
          let parsedManifest: any;
          try {
            parsedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          } catch (error) {
            console.error(`Cannot read manifest ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
            process.exit(1);
          }
          const entries = Array.isArray(parsedManifest) ? parsedManifest : parsedManifest?.files;
          if (!Array.isArray(entries)) {
            console.error('Manifest must be an array or { "files": [...] }.');
            process.exit(1);
          }
          files.push(...entries);
        } else {
          const workspacePath = parsed.positional[0];
          if (!workspacePath) {
            console.error('Usage: write <workspace-path> --content "..." | --file <host-file> [--base64] | --manifest <json>');
            process.exit(1);
          }
          let content = flagString(parsed, 'content');
          const hostFile = flagString(parsed, 'file');
          if (hostFile) {
            const hostPath = path.resolve(process.cwd(), hostFile);
            if (!fs.existsSync(hostPath)) {
              console.error(`Host file not found: ${hostPath}`);
              process.exit(1);
            }
            content = fs.readFileSync(hostPath, 'utf8');
          }
          if (content === undefined) {
            console.error('write needs --content or --file.');
            process.exit(1);
          }
          files.push({ path: workspacePath, content, ...(flagBool(parsed, 'base64') ? { encoding: 'base64' } : {}) });
        }
        const result = await api('/api/workspace/write', { method: 'POST', body: { files }, timeoutMs: 45_000 });
        if (flagBool(parsed, 'json')) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        console.log(`Chat session: ${result.sessionId}`);
        for (const file of result.written || []) {
          console.log(`wrote ${file.path} (${file.size} bytes)`);
        }
        return;
      }

      case 'stop': {
        const result = await api('/api/stop', { method: 'POST', timeoutMs: 30_000 });
        console.log(result.turn ? `Stopped. ${formatTurnStatus(result.turn)}` : 'No harness turn was running.');
        if (result.ui?.generating) console.log('The UI still reports that it is generating; run doctor if it does not settle.');
        return;
      }

      case 'reset': {
        const result = await api('/api/reset', { method: 'POST', timeoutMs: 60_000 });
        console.log(result.message);
        if (result.ui) {
          console.log(`UI: rows=${result.ui.messageRows} · session=${result.ui.sessionId || '(new chat)'}`);
        }
        return;
      }

      case 'shutdown': {
        await api('/api/shutdown', { method: 'POST', timeoutMs: 10_000 });
        console.log('Harness shutdown requested.');
        return;
      }

      default:
        console.error(`Unknown command: ${command}`);
        help();
        process.exit(1);
    }
  } catch (error) {
    printApiError(error);
  }
}

main().catch((error) => {
  console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
