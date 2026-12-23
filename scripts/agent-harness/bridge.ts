/**
 * The local model bridge.
 *
 * Aetheio is routed to this server as if it were an OpenAI-compatible
 * provider. Every real Agent request the ChatInterface makes is parked here
 * until the external coding agent answers it. The answer is streamed back as
 * ordinary OpenAI SSE, so the app's actual Pi harness executes the tools and
 * renders the stream exactly as it would for a hosted model.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  normalizeToolSchemas,
  validateAgentReply,
  type HarnessReply,
  type HarnessToolSchema,
} from './protocol';
import {
  LoginRequiredError,
  PROJECT_ROOT,
  type ChatMessageSnapshot,
  type ChatSnapshot,
  type PageDriver,
  type PageProbe,
} from './browser';

export interface ModelRequestRecord {
  id: string;
  turnId: string;
  round: number;
  createdAt: number;
  deliveredAt?: number;
  status: 'pending' | 'answered' | 'cancelled' | 'error';
  body: any;
  tools: HarnessToolSchema[];
  stream: boolean;
  reply?: HarnessReply;
  artifactPath: string;
}

export type TurnStatus = 'running' | 'complete' | 'error' | 'cancelled';

export interface TurnRecord {
  id: string;
  prompt: string;
  newChat: boolean;
  startedAt: number;
  completedAt?: number;
  status: TurnStatus;
  sessionId: string | null;
  requests: ModelRequestRecord[];
  finalMessage?: ChatMessageSnapshot | null;
  finalText?: string;
  error?: string;
  stopRequested?: boolean;
  screenshotPath?: string;
}

interface PendingRequest {
  record: ModelRequestRecord;
  res: ServerResponse;
  finished: boolean;
}

export interface BridgeOptions {
  sessionId: string;
  page: PageDriver;
  artifactDir: string;
  port: number;
  host?: string;
}

interface BridgeLogEntry {
  at: number;
  text: string;
}

const MAX_BODY_BYTES = 24 * 1024 * 1024;
const REPLY_TIMEOUT_MS = 30 * 60_000;
const FINALIZE_TIMEOUT_MS = 10 * 60_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function applyModelCors(req: IncomingMessage, res: ServerResponse, appOrigin: string): void {
  // Only the Aetheio app origin may call the model endpoint from a browser.
  // Reflecting arbitrary origins would let any local web page drive the
  // harness cross-origin; /api/* gets no CORS headers at all.
  res.setHeader('Access-Control-Allow-Origin', appOrigin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  // SDK clients add headers such as x-stainless-os, x-stainless-lang and
  // x-stainless-runtime. Echo whatever the preflight asks for instead of
  // maintaining a list that every SDK upgrade can outgrow.
  const requested = req.headers['access-control-request-headers'];
  res.setHeader(
    'Access-Control-Allow-Headers',
    typeof requested === 'string' && requested.trim()
      ? requested
      : 'authorization, content-type, x-api-key, anthropic-version, anthropic-dangerous-direct-browser-access'
  );
  res.setHeader('Access-Control-Max-Age', '86400');
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error(`Request body exceeds ${MAX_BODY_BYTES} bytes.`);
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  return text.trim() ? JSON.parse(text) : {};
}

function compactText(value: string | undefined, limit = 1200): string {
  if (!value) return '';
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

function summarizeTurn(turn: TurnRecord | null) {
  if (!turn) return null;
  return {
    id: turn.id,
    prompt: turn.prompt,
    newChat: turn.newChat,
    status: turn.status,
    startedAt: turn.startedAt,
    completedAt: turn.completedAt ?? null,
    sessionId: turn.sessionId,
    requests: turn.requests.length,
    finalText: turn.finalText ?? '',
    error: turn.error ?? null,
    screenshotPath: turn.screenshotPath ?? null,
  };
}

function summarizeMessage(message: ChatMessageSnapshot | null | undefined) {
  if (!message) return null;
  return {
    id: message.id,
    sender: message.sender,
    text: message.text,
    thought: message.thought ?? '',
    isLoading: message.isLoading === true,
    isError: message.isError === true,
    interrupted: message.interrupted === true,
    toolCalls: (message.toolCalls ?? []).map((tool) => ({
      id: tool.id,
      name: tool.name,
      status: tool.status,
      args: tool.args,
      output: compactText(tool.output, 2000),
    })),
    agentFiles: message.agentFiles ?? [],
  };
}

function estimateTokens(value: unknown): number {
  try {
    return Math.max(1, Math.ceil(JSON.stringify(value).length / 4));
  } catch {
    return 1;
  }
}

export class HarnessBridge {
  readonly sessionId: string;
  readonly page: PageDriver;
  readonly artifactDir: string;
  readonly port: number;
  readonly host: string;
  private server: http.Server | null = null;
  private activeTurn: TurnRecord | null = null;
  private lastTurn: TurnRecord | null = null;
  private pending: PendingRequest | null = null;
  private waiters = new Set<() => void>();
  private finalizeToken = 0;
  private requestSerial = 0;
  private readonly logs: BridgeLogEntry[] = [];
  private stopping = false;

  constructor(options: BridgeOptions) {
    this.sessionId = options.sessionId;
    this.page = options.page;
    this.artifactDir = options.artifactDir;
    this.port = options.port;
    this.host = options.host || '127.0.0.1';
    fs.mkdirSync(this.artifactDir, { recursive: true });
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      void this.route(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.port, this.host, () => resolve());
    });
    this.log(`bridge listening on http://${this.host}:${this.port}`);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.cancelPending('The harness is shutting down.');
    for (const waiter of this.waiters) waiter();
    this.waiters.clear();
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
  }

  get url(): string {
    return `http://${this.host}:${this.port}`;
  }

  private get appOrigin(): string {
    return new URL(this.page.appUrl).origin;
  }

  private isAuthorized(req: IncomingMessage): boolean {
    const authorization = String(req.headers.authorization || '');
    const key =
      String(req.headers['x-harness-key'] || '').trim() ||
      authorization.replace(/^Bearer\s+/i, '').trim() ||
      String(req.headers['x-api-key'] || '').trim();
    return key === this.sessionId;
  }

  // ── HTTP routing ───────────────────────────────────────────────────────

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', `http://${req.headers.host || `${this.host}:${this.port}`}`);
    const pathname = url.pathname;
    if (pathname.startsWith('/api/')) {
      // The control plane is key-protected like the model endpoint. Without
      // CORS headers a browser cannot read responses, but the key is what
      // stops another local origin or process from driving the harness.
      if (!this.isAuthorized(req)) {
        json(res, 401, {
          error:
            'Missing or wrong harness key. The CLI reads it from .agent-harness/bridge.json; ' +
            'set AETHEIO_HARNESS_KEY to override.',
          code: 'harness_key_required',
        });
        return;
      }
    } else {
      applyModelCors(req, res, this.appOrigin);
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
    }
    try {
      if (pathname.startsWith('/api/')) {
        await this.handleApi(pathname, url, req, res);
        return;
      }
      if (pathname === '/v1/models' && req.method === 'GET') {
        return json(res, 200, {
          object: 'list',
          data: [
            {
              id: 'aetheio-harness',
              object: 'model',
              created: 1,
              owned_by: 'aetheio-harness',
            },
          ],
        });
      }
      if (pathname.startsWith('/v1/models/') && req.method === 'GET') {
        const id = decodeURIComponent(pathname.slice('/v1/models/'.length));
        return json(res, 200, { id, object: 'model', created: 1, owned_by: 'aetheio-harness' });
      }
      if (pathname === '/v1/chat/completions' && req.method === 'POST') {
        void this.handleModelRequest(req, res).catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          this.log(`model request failed: ${message}`);
          if (!res.headersSent) {
            json(res, 500, { error: { message, type: 'harness_error' } });
          } else if (!res.writableEnded) {
            res.end();
          }
        });
        return;
      }
      json(res, 404, { error: 'Not found' });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`request failed: ${pathname}: ${message}`);
      if (res.headersSent) {
        res.end();
        return;
      }
      const statusCode =
        typeof (error as { statusCode?: unknown })?.statusCode === 'number'
          ? (error as { statusCode: number }).statusCode
          : error instanceof SyntaxError
            ? 400
            : 500;
      json(res, statusCode, {
        error: message,
        ...(typeof (error as { code?: unknown })?.code === 'string'
          ? { code: (error as { code: string }).code }
          : {}),
        ...(Array.isArray((error as { errors?: unknown })?.errors)
          ? { errors: (error as { errors: string[] }).errors }
          : {}),
        ...(error instanceof LoginRequiredError ? { probe: (error as LoginRequiredError).probe } : {}),
      });
    }
  }

  private async handleApi(
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    if (pathname === '/api/status' && req.method === 'GET') {
      return json(res, 200, await this.status());
    }
    if (pathname === '/api/login' && req.method === 'POST') {
      const body = await readJson(req).catch(() => ({}));
      return json(res, 200, await this.login(Number(body.waitMs) || 10 * 60_000));
    }
    if (pathname === '/api/prompt' && req.method === 'POST') {
      const body = await readJson(req);
      return json(res, 200, await this.prompt(body));
    }
    if (pathname === '/api/next' && req.method === 'GET') {
      const waitMs = Math.max(0, Math.min(120_000, Number(url.searchParams.get('wait') || 25_000)));
      return json(res, 200, await this.next(waitMs));
    }
    if (pathname === '/api/reply' && req.method === 'POST') {
      const body = await readJson(req);
      return json(res, 200, await this.reply(body));
    }
    if (pathname === '/api/stop' && req.method === 'POST') {
      return json(res, 200, await this.stopTurn());
    }
    if (pathname === '/api/reset' && req.method === 'POST') {
      return json(res, 200, await this.reset());
    }
    if (pathname === '/api/chat' && req.method === 'GET') {
      return json(res, 200, await this.chat());
    }
    if (pathname === '/api/ui' && req.method === 'GET') {
      const steps = url.searchParams.get('steps') === '1';
      return json(res, 200, await this.ui(steps));
    }
    if (pathname === '/api/workspace/files' && req.method === 'GET') {
      return json(res, 200, await this.workspaceFiles());
    }
    if (pathname === '/api/workspace/file' && req.method === 'GET') {
      const filePath = url.searchParams.get('path') || '';
      return json(res, 200, await this.workspaceRead(filePath));
    }
    if (pathname === '/api/workspace/write' && req.method === 'POST') {
      const body = await readJson(req);
      return json(res, 200, await this.workspaceWrite(body));
    }
    if (pathname === '/api/diagnostics' && req.method === 'GET') {
      const diagnostics = await this.page.diagnostics();
      return json(res, 200, {
        ...diagnostics,
        bridge: {
          sessionId: this.sessionId,
          url: this.url,
          artifactDir: this.artifactDir,
          activeTurn: summarizeTurn(this.activeTurn),
          lastTurn: summarizeTurn(this.lastTurn),
          pendingRequest: this.pending ? this.requestSummary(this.pending.record) : null,
          logs: this.logs.slice(-60),
        },
        pageUrl: this.page.pageUrl,
      });
    }
    if (pathname === '/api/shutdown' && req.method === 'POST') {
      json(res, 200, { ok: true });
      setTimeout(() => void this.shutdown(), 100);
      return;
    }
    json(res, 404, { error: 'Not found' });
  }

  // ── Turn lifecycle ─────────────────────────────────────────────────────

  private async prompt(body: any): Promise<any> {
    const prompt = typeof body.prompt === 'string' ? body.prompt : '';
    if (!prompt.trim()) throw new Error('prompt must be a non-empty string');
    if (this.activeTurn?.status === 'running') {
      throw Object.assign(new Error('A harness turn is already running. Wait for it, or run stop.'), {
        statusCode: 409,
      });
    }
    try {
      await this.page.ensureHarness();
      if (body.newChat !== false) {
        // A full reload gives every new chat a clean module graph, a clean
        // React tree and a fresh read of the persisted provider route. It is
        // also what makes HMR edits between tests irrelevant to this turn.
        await this.page.reloadChat();
        await this.page.ensureHarness();
        await this.page.startNewChat();
        await this.page.ensureHarness();
      }
    } catch (error) {
      if (error instanceof LoginRequiredError) {
        throw Object.assign(error, { statusCode: 401, code: 'login_required' });
      }
      throw error;
    }

    const turn: TurnRecord = {
      id: `turn_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
      prompt,
      newChat: body.newChat !== false,
      startedAt: Date.now(),
      status: 'running',
      sessionId: null,
      requests: [],
    };
    this.activeTurn = turn;
    this.log(`turn ${turn.id} started (${prompt.length} chars, ${turn.newChat ? 'new chat' : 'continue'})`);

    try {
      const probe = await this.page.sendPrompt(prompt);
      turn.sessionId = probe.sessionId;
      const first = await this.waitForFirstRequest(turn, 40_000);
      if (!first) {
        const ui = await this.page.probe().catch(() => probe);
        const chat = await this.page.getChat().catch(() => null);
        const reason =
          ui.alerts?.length > 0
            ? ui.alerts.join(' | ')
            : 'The composer accepted the prompt, but no model request reached the local bridge.';
        throw Object.assign(new Error(reason), { statusCode: 502, probe: ui, chat: chat?.lastAssistant ?? null });
      }
      return {
        ok: true,
        turn: summarizeTurn(turn),
        request: this.requestSummary(first),
        ui: this.uiSummary(probe),
        hint: 'The real UI is waiting for the model. Run next to inspect the request.',
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      turn.status = 'error';
      turn.error = message;
      turn.completedAt = Date.now();
      this.activeTurn = null;
      this.lastTurn = turn;
      this.saveTurn(turn);
      this.log(`turn ${turn.id} failed before a request: ${message}`);
      throw error;
    }
  }

  private async waitForFirstRequest(
    turn: TurnRecord,
    timeoutMs: number
  ): Promise<ModelRequestRecord | null> {
    if (turn.requests.length > 0) return turn.requests[0];
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (turn.status !== 'running') return null;
      if (turn.requests.length > 0) return turn.requests[0];
      await this.waitForChange(400);
    }
    return null;
  }

  private async next(waitMs: number): Promise<any> {
    const immediate = this.nextResult();
    if (immediate.kind !== 'waiting') return immediate;
    await this.waitForChange(waitMs);
    return this.nextResult();
  }

  private nextResult(): any {
    if (this.pending) {
      this.pending.record.deliveredAt ??= Date.now();
      return {
        kind: 'request',
        request: this.requestSummary(this.pending.record),
        body: this.pending.record.body,
        tools: this.pending.record.tools,
        artifactPath: this.pending.record.artifactPath,
        turn: summarizeTurn(this.activeTurn),
      };
    }
    if (this.activeTurn?.status === 'running') {
      return {
        kind: 'waiting',
        message: 'The real UI is still working. No model request is pending right now.',
        turn: summarizeTurn(this.activeTurn),
        hint: 'Run next again. A tool may be executing, or the UI may be settling.',
      };
    }
    if (this.lastTurn) {
      // The result stays available until a new prompt or reset clears it, so
      // a lost CLI response can simply call next again.
      return {
        kind: this.lastTurn.status === 'cancelled' ? 'turn_cancelled' : this.lastTurn.status === 'error' ? 'turn_error' : 'turn_complete',
        turn: summarizeTurn(this.lastTurn),
        finalMessage: summarizeMessage(this.lastTurn.finalMessage),
        screenshotPath: this.lastTurn.screenshotPath ?? null,
        hint: 'The UI turn finished. Use chat or ui to verify the real screen, then prompt again.',
      };
    }
    return {
      kind: 'idle',
      message: 'No harness turn is running.',
      lastTurn: summarizeTurn(this.lastTurn),
      hint: 'Run prompt "<text>" to send a new message through the real ChatInterface.',
    };
  }

  private async reply(body: any): Promise<any> {
    const requestId = typeof body.requestId === 'string' ? body.requestId : '';
    const pending = this.pending;
    if (!pending) {
      throw Object.assign(new Error('No model request is waiting for a reply.'), { statusCode: 409 });
    }
    if (requestId && requestId !== pending.record.id) {
      throw Object.assign(
        new Error(`Request ${requestId} is no longer pending; the current request is ${pending.record.id}.`),
        { statusCode: 409 }
      );
    }
    const validation = validateAgentReply(
      {
        text: body.text,
        thinking: body.thinking,
        toolCalls: body.toolCalls,
        empty: body.empty,
      },
      pending.record.tools
    );
    if (!validation.ok || !validation.reply) {
      const errors = validation.errors ?? ['The reply could not be validated.'];
      throw Object.assign(new Error(errors.join('\n')), { statusCode: 400, errors });
    }
    if (pending.record.status !== 'pending') {
      throw Object.assign(new Error('That request was already answered or cancelled.'), { statusCode: 409 });
    }
    const reply = validation.reply;
    pending.record.status = 'answered';
    pending.record.reply = reply;
    this.log(
      `answered ${pending.record.id}: ${reply.empty ? 'empty' : `${reply.toolCalls?.length ?? 0} tool call(s), ${reply.text?.length ?? 0} chars`}`
    );

    try {
      if (pending.record.stream) {
        await this.streamReply(pending, reply);
      } else {
        this.nonStreamReply(pending, reply);
      }
    } finally {
      pending.finished = true;
      if (this.pending === pending) this.pending = null;
      this.notify();
      this.scheduleFinalize(this.activeTurn);
    }
    return {
      ok: true,
      requestId: pending.record.id,
      toolCalls: reply.toolCalls?.map((tool) => tool.name) ?? [],
      textLength: reply.text?.length ?? 0,
      hint: 'The real UI is applying this response. Run next for the next model request or the completed turn.',
    };
  }

  private async stopTurn(): Promise<any> {
    const turn = this.activeTurn;
    if (turn) turn.stopRequested = true;
    this.cancelPending('The harness turn was stopped by the CLI.');
    const probe = await this.page.stop().catch(() => null);
    if (turn) {
      this.scheduleFinalize(turn, 250);
      // Give the finalizer a moment so a stopped turn is reported as cancelled.
      const deadline = Date.now() + 12_000;
      while (turn.status === 'running' && Date.now() < deadline) {
        await this.waitForChange(300);
      }
    }
    return {
      ok: true,
      turn: summarizeTurn(turn),
      ui: probe ? this.uiSummary(probe) : null,
    };
  }

  private async reset(): Promise<any> {
    if (this.activeTurn?.status === 'running') {
      await this.stopTurn();
    }
    this.cancelPending('The harness was reset.');
    this.finalizeToken++;
    this.activeTurn = null;
    this.lastTurn = null;
    this.pending = null;
    this.notify();
    const probe = await this.page.startNewChat().catch(async (error) => {
      this.log(`reset new-chat failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    });
    await this.page.ensureHarness().catch(() => undefined);
    return {
      ok: true,
      message: 'Bridge state cleared and the real UI moved to a new chat.',
      ui: probe ? this.uiSummary(probe) : null,
    };
  }

  private async login(waitMs: number): Promise<any> {
    const probe = await this.page.login({ waitMs });
    await this.page.ensureHarness();
    return {
      ok: true,
      email: probe.email,
      sessionId: probe.sessionId,
      provider: probe.provider,
      model: probe.model,
      ui: this.uiSummary(probe),
      hint: 'Signed in. The harness profile keeps this session for future runs.',
    };
  }

  // ── Model request handling ─────────────────────────────────────────────

  private async handleModelRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.isAuthorized(req)) {
      this.log('rejected a model request with the wrong harness key');
      json(res, 401, {
        error: {
          message: 'This model endpoint belongs to a different harness session. Run prompt again to reinstall the route.',
          type: 'harness_auth_error',
        },
      });
      return;
    }
    let body: any;
    try {
      body = await readJson(req);
    } catch (error) {
      json(res, 400, { error: { message: error instanceof Error ? error.message : String(error), type: 'invalid_request' } });
      return;
    }
    const active = this.activeTurn;
    if (!active || active.status !== 'running') {
      this.log('rejected a stray model request (no running turn)');
      json(res, 409, {
        error: {
          message:
            'No harness turn is active. Send a prompt with the CLI before the app requests a model.',
          type: 'harness_stray_request',
        },
      });
      return;
    }
    if (this.pending?.record.status === 'answered' && this.pending.res.writableEnded) {
      // The previous SSE is fully written; the app is allowed to move on even
      // if this handler has not observed the close yet.
      this.pending = null;
    }
    if (this.pending) {
      this.log('rejected an overlapping model request');
      json(res, 409, {
        error: {
          message: 'Another model request is still waiting for the external agent.',
          type: 'harness_busy',
        },
      });
      return;
    }
    const tools = normalizeToolSchemas(body.tools);
    const round = active.requests.length + 1;
    this.requestSerial++;
    const id = `req_${this.requestSerial}`;
    const turnDir = path.join(this.artifactDir, active.id);
    const requestsDir = path.join(turnDir, 'requests');
    fs.mkdirSync(requestsDir, { recursive: true });
    const artifactPath = path.join(requestsDir, `${String(round).padStart(2, '0')}-${id}.json`);
    fs.writeFileSync(
      artifactPath,
      JSON.stringify(
        {
          id,
          turnId: active.id,
          round,
          receivedAt: new Date().toISOString(),
          body,
          tools,
        },
        null,
        2
      )
    );
    const record: ModelRequestRecord = {
      id,
      turnId: active.id,
      round,
      createdAt: Date.now(),
      status: 'pending',
      body,
      tools,
      stream: body.stream !== false,
      artifactPath,
    };
    active.requests.push(record);
    active.sessionId = (await this.page.probe().catch(() => null))?.sessionId ?? active.sessionId;
    this.log(`turn ${active.id} round ${round}: ${tools.length} tool(s), ${Array.isArray(body.messages) ? body.messages.length : 0} message(s)`);
    this.saveTurn(active);
    const pending: PendingRequest = { record, res, finished: false };
    this.pending = pending;
    this.notify();

    let replyTimeout: ReturnType<typeof setTimeout>;
    const cleanup = () => clearTimeout(replyTimeout);
    res.on('close', () => {
      if (pending.finished || res.writableEnded) return;
      pending.finished = true;
      record.status = 'cancelled';
      cleanup();
      if (this.pending === pending) this.pending = null;
      this.log(`${id} was cancelled by the UI (page abort, Stop, or reload)`);
      this.notify();
      this.scheduleFinalize(active, 500);
    });

    if (record.stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': harness waiting for the external coding agent\n\n');
    }
    replyTimeout = setTimeout(() => {
      if (pending.finished) return;
      pending.finished = true;
      record.status = 'error';
      cleanup();
      this.log(`${id} timed out waiting for an external reply`);
      if (!res.headersSent) {
        json(res, 504, {
          error: {
            message: 'The external coding agent did not answer within 30 minutes.',
            type: 'harness_reply_timeout',
          },
        });
      } else {
        res.write(
          `data: ${JSON.stringify({
            error: { message: 'The external coding agent did not answer within 30 minutes.' },
          })}\n\n`
        );
        res.write('data: [DONE]\n\n');
        res.end();
      }
      if (this.pending === pending) this.pending = null;
      this.notify();
      this.scheduleFinalize(active, 500);
    }, REPLY_TIMEOUT_MS);
  }

  private async streamReply(pending: PendingRequest, reply: HarnessReply): Promise<void> {
    const { record, res } = pending;
    const model = typeof record.body.model === 'string' ? record.body.model : 'aetheio-harness';
    const completionId = `chatcmpl-${record.id}-${randomUUID().slice(0, 8)}`;
    const created = Math.floor(Date.now() / 1000);
    const send = (delta: Record<string, unknown>, finish: string | null = null) => {
      if (pending.finished || res.destroyed || res.writableEnded) return false;
      res.write(
        `data: ${JSON.stringify({
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`
      );
      return true;
    };

    if (record.body.stream === false) {
      this.nonStreamReply(pending, reply);
      return;
    }
    send({ role: 'assistant' });
    if (reply.thinking) {
      for (const piece of this.textChunks(reply.thinking)) {
        if (!send({ reasoning_content: piece })) return;
        await sleep(8);
      }
    }
    if (reply.text) {
      for (const piece of this.textChunks(reply.text)) {
        if (!send({ content: piece })) return;
        await sleep(8);
      }
    }
    if (reply.toolCalls?.length) {
      reply.toolCalls.forEach((tool, index) => {
        send({
          tool_calls: [
            {
              index,
              id: tool.id || `call_${record.id}_${index}_${randomUUID().slice(0, 8)}`,
              type: 'function',
              function: {
                name: tool.name,
                arguments: JSON.stringify(tool.args ?? {}),
              },
            },
          ],
        });
      });
      send({}, 'tool_calls');
    } else {
      send({}, 'stop');
    }
    const promptTokens = estimateTokens(record.body.messages ?? []);
    const outputChars =
      (reply.text?.length ?? 0) + (reply.thinking?.length ?? 0) + JSON.stringify(reply.toolCalls ?? []).length;
    const completionTokens = Math.max(0, Math.ceil(outputChars / 4));
    if (!res.destroyed && !res.writableEnded) {
      res.write(
        `data: ${JSON.stringify({
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
            prompt_tokens_details: { cached_tokens: 0 },
            completion_tokens_details: { reasoning_tokens: 0 },
          },
        })}\n\n`
      );
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }

  private nonStreamReply(pending: PendingRequest, reply: HarnessReply): void {
    const { record, res } = pending;
    if (res.headersSent || res.destroyed || res.writableEnded) return;
    const promptTokens = estimateTokens(record.body.messages ?? []);
    const outputChars =
      (reply.text?.length ?? 0) + (reply.thinking?.length ?? 0) + JSON.stringify(reply.toolCalls ?? []).length;
    const completionTokens = Math.max(0, Math.ceil(outputChars / 4));
    const message: Record<string, unknown> = { role: 'assistant', content: reply.text ?? '' };
    if (reply.thinking) message.reasoning_content = reply.thinking;
    if (reply.toolCalls?.length) {
      message.tool_calls = reply.toolCalls.map((tool, index) => ({
        id: tool.id || `call_${record.id}_${index}_${randomUUID().slice(0, 8)}`,
        type: 'function',
        function: { name: tool.name, arguments: JSON.stringify(tool.args ?? {}) },
      }));
    }
    json(res, 200, {
      id: `chatcmpl-${record.id}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: typeof record.body.model === 'string' ? record.body.model : 'aetheio-harness',
      choices: [
        {
          index: 0,
          message,
          finish_reason: reply.toolCalls?.length ? 'tool_calls' : 'stop',
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    });
  }

  private textChunks(text: string): string[] {
    const characters = Array.from(text);
    const chunks: string[] = [];
    for (let index = 0; index < characters.length; index += 32) {
      chunks.push(characters.slice(index, index + 32).join(''));
    }
    return chunks.length > 0 ? chunks : [''];
  }

  // ── Finalization ───────────────────────────────────────────────────────

  private scheduleFinalize(turn: TurnRecord | null, delay = 700): void {
    if (!turn || turn.status !== 'running') return;
    const token = ++this.finalizeToken;
    const deadline = Date.now() + FINALIZE_TIMEOUT_MS;
    const check = async () => {
      if (this.finalizeToken !== token) return;
      if (!this.activeTurn || this.activeTurn.id !== turn.id) return;
      if (this.pending) return;
      if (turn.status !== 'running') return;
      if (Date.now() > deadline) {
        await this.completeTurn(turn, await this.page.getChat().catch(() => null), 'The UI did not settle within 10 minutes.', true);
        return;
      }
      let probe: PageProbe | null = null;
      try {
        probe = await this.page.probe();
      } catch (error) {
        await this.completeTurn(turn, null, error instanceof Error ? error.message : String(error), true);
        return;
      }
      if (probe.generating || probe.hasStop) {
        setTimeout(check, 700);
        return;
      }
      const chat = await this.page.getChat().catch(() => null);
      if (!chat) {
        // A failed or slow read (Supabase hiccup, CDP timeout) is not evidence
        // that the turn has no answer. Keep polling until the deadline rather
        // than reporting a false "ended without an assistant message" error.
        setTimeout(check, 1500);
        return;
      }
      const last = chat.lastAssistant ?? null;
      if (last?.isLoading) {
        setTimeout(check, 500);
        return;
      }
      await this.completeTurn(turn, chat, null, false);
    };
    setTimeout(check, delay);
  }

  private async completeTurn(
    turn: TurnRecord,
    chat: ChatSnapshot | null,
    error: string | null,
    forced: boolean
  ): Promise<void> {
    if (turn.status !== 'running') return;
    turn.sessionId = chat?.sessionId ?? turn.sessionId;
    turn.finalMessage = chat?.lastAssistant ?? null;
    turn.finalText = chat?.lastAssistant?.text ?? '';
    const last = chat?.lastAssistant;
    turn.completedAt = Date.now();
    if (error) {
      turn.status = 'error';
      turn.error = error;
    } else if (turn.stopRequested) {
      turn.status = 'cancelled';
    } else if (last?.isError) {
      turn.status = 'error';
      turn.error = last.text || 'The UI rendered an error for this turn.';
    } else if (last?.interrupted) {
      turn.status = 'cancelled';
    } else if (!last) {
      turn.status = 'error';
      turn.error = 'The turn ended without an assistant message.';
    } else {
      turn.status = 'complete';
    }
    try {
      turn.screenshotPath = await this.page.screenshot(`turn-${turn.id}`);
    } catch {
      // A screenshot is evidence, not a reason to lose the turn result.
    }
    const pending = this.pending;
    if (pending && pending.record.turnId === turn.id) {
      this.cancelPending('The turn is complete.');
    }
    this.activeTurn = null;
    this.lastTurn = turn;
    this.saveTurn(turn);
    this.log(`turn ${turn.id} ${turn.status}${turn.error ? `: ${turn.error}` : ''}`);
    this.notify();
  }

  // ── CLI data endpoints ─────────────────────────────────────────────────

  private async status(): Promise<any> {
    const diagnostics = await this.page.diagnostics().catch((error) => ({
      probe: null,
      console: [] as Array<{ at: number; level: string; text: string }>,
      browserPid: null,
      debugPort: 0,
      profileDir: '',
      error: error instanceof Error ? error.message : String(error),
    }));
    const probe = diagnostics.probe;
    const hints: string[] = [];
    if (!probe) hints.push('Run serve and make sure the browser window is open.');
    else if (probe.hasLogin) hints.push('Sign in with the real login screen: run login.');
    else if (!probe.hasComposer) hints.push('The app is not on the chat composer yet; wait or run doctor.');
    if (probe?.provider && probe.provider !== 'custom:aetheio-harness') {
      hints.push('The active provider is not the harness bridge. Run prompt to reinstall it (no real API call is made).');
    }
    if (probe?.hasComposer && !probe.email) hints.push('No Supabase session was found in this browser profile.');
    return {
      sessionId: this.sessionId,
      bridgeUrl: this.url,
      pageUrl: this.page.pageUrl,
      artifactDir: this.artifactDir,
      headless: this.page.headless,
      profileDir: this.page.profileDir,
      loggedIn: Boolean(probe?.hasComposer),
      email: probe?.email ?? null,
      provider: probe?.provider ?? null,
      model: probe?.model ?? null,
      agentMode: probe?.agentMode ?? null,
      generating: probe?.generating ?? null,
      session: probe?.sessionId ?? null,
      activeTurn: summarizeTurn(this.activeTurn),
      lastTurn: summarizeTurn(this.lastTurn),
      pendingRequest: this.pending ? this.requestSummary(this.pending.record) : null,
      ui: probe ? this.uiSummary(probe) : null,
      console: diagnostics.console.slice(-20),
      hints,
    };
  }

  private async chat(): Promise<any> {
    const chat = await this.page.getChat();
    return {
      ...chat,
      messages: chat.messages.map((message) => ({
        ...message,
        toolCalls: message.toolCalls?.map((tool) => ({
          ...tool,
          output: compactText(tool.output, 20_000),
        })),
      })),
      activeTurn: summarizeTurn(this.activeTurn),
      lastTurn: summarizeTurn(this.lastTurn),
    };
  }

  private async ui(expandSteps: boolean): Promise<any> {
    if (expandSteps) await this.page.expandAgentSteps();
    const probe = await this.page.probe();
    const screenshotPath = await this.page.screenshot(expandSteps ? 'ui-steps' : 'ui');
    const diagnostics = await this.page.diagnostics();
    return {
      ...probe,
      screenshotPath,
      console: diagnostics.console.slice(-20),
      activeTurn: summarizeTurn(this.activeTurn),
      lastTurn: summarizeTurn(this.lastTurn),
      pendingRequest: this.pending ? this.requestSummary(this.pending.record) : null,
    };
  }

  private async workspaceFiles(): Promise<any> {
    try {
      return await this.page.getWorkspaceFiles();
    } catch (error) {
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { statusCode: 409 });
    }
  }

  private async workspaceRead(filePath: string): Promise<any> {
    if (!filePath.trim()) throw Object.assign(new Error('path is required'), { statusCode: 400 });
    try {
      return await this.page.readWorkspaceFile(filePath);
    } catch (error) {
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { statusCode: 404 });
    }
  }

  private async workspaceWrite(body: any): Promise<any> {
    const files = Array.isArray(body.files) ? body.files : null;
    if (!files || files.length === 0) throw Object.assign(new Error('files[] is required'), { statusCode: 400 });
    for (const file of files) {
      if (!file || typeof file.path !== 'string' || !file.path.trim()) {
        throw Object.assign(new Error('Every file needs a path.'), { statusCode: 400 });
      }
      if (typeof file.content !== 'string') {
        throw Object.assign(new Error(`File "${file.path}" needs string content.`), { statusCode: 400 });
      }
    }
    try {
      return await this.page.writeWorkspaceFiles(files);
    } catch (error) {
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { statusCode: 409 });
    }
  }

  // ── Helpers ────────────────────────────────────────────────────────────

  private requestSummary(record: ModelRequestRecord) {
    const body = record.body || {};
    const messages = Array.isArray(body.messages) ? body.messages : [];
    return {
      id: record.id,
      turnId: record.turnId,
      round: record.round,
      createdAt: record.createdAt,
      status: record.status,
      stream: record.stream,
      messageCount: messages.length,
      toolCount: record.tools.length,
      tools: record.tools.map((tool) => ({
        name: tool.name,
        description: compactText(tool.description, 220),
        required: tool.required,
        parameters: tool.parameters,
      })),
      artifactPath: record.artifactPath,
    };
  }

  private uiSummary(probe: PageProbe) {
    return {
      url: probe.url,
      title: probe.title,
      hasComposer: probe.hasComposer,
      hasLogin: probe.hasLogin,
      email: probe.email,
      agentMode: probe.agentMode,
      provider: probe.provider,
      model: probe.model,
      sessionId: probe.sessionId,
      generating: probe.generating,
      messageRows: probe.messageRows,
      lastRowText: compactText(probe.lastRowText, 700),
      dialogs: probe.dialogs,
      alerts: probe.alerts,
      sendObstructed: probe.sendObstructed,
    };
  }

  private saveTurn(turn: TurnRecord): void {
    try {
      const dir = path.join(this.artifactDir, turn.id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'turn.json'),
        JSON.stringify(
          {
            ...summarizeTurn(turn),
            requestIds: turn.requests.map((request) => request.id),
            finalMessage: summarizeMessage(turn.finalMessage),
          },
          null,
          2
        )
      );
    } catch {
      // Artifacts are diagnostic; never break the live turn for a disk error.
    }
  }

  private waitForChange(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(finish);
        resolve();
      };
      timer = setTimeout(finish, timeoutMs);
      this.waiters.add(finish);
    });
  }

  private notify(): void {
    for (const waiter of [...this.waiters]) waiter();
  }

  private cancelPending(reason: string): void {
    const pending = this.pending;
    if (!pending) return;
    pending.finished = true;
    pending.record.status = 'cancelled';
    this.pending = null;
    try {
      if (!pending.res.destroyed && !pending.res.writableEnded) pending.res.end();
    } catch {
      // The UI already disconnected.
    }
    this.log(`${pending.record.id} cancelled: ${reason}`);
    this.notify();
  }

  private log(text: string): void {
    const line = `[harness] ${text}`;
    console.log(line);
    this.logs.push({ at: Date.now(), text: line });
    if (this.logs.length > 300) this.logs.shift();
    try {
      const dir = path.join(PROJECT_ROOT, '.agent-harness', 'logs');
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, 'bridge.log'), `${new Date().toISOString()} ${line}\n`);
    } catch {
      // Logging is best effort.
    }
  }

  private async shutdown(): Promise<void> {
    if (this.stopping) return;
    await this.stop();
    await this.page.close().catch(() => undefined);
    setTimeout(() => process.exit(0), 100);
  }
}
