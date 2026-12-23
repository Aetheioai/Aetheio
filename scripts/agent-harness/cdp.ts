/**
 * A tiny Chrome DevTools Protocol client.
 *
 * The harness drives the real Aetheio window with the same protocol Playwright
 * uses, but without adding a browser dependency: Chrome/Edge already listens on
 * a loopback debug port when the driver starts it. Node 24 ships a global
 * WebSocket, so a page session is ~100 lines of request/response matching.
 */

export interface CdpEvent {
  method: string;
  params: Record<string, any>;
  sessionId?: string;
}

interface PendingCall {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function socketText(data: unknown): Promise<string> | string {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
  const maybeBlob = data as { text?: () => Promise<string> } | null;
  if (maybeBlob && typeof maybeBlob.text === 'function') return maybeBlob.text();
  return String(data);
}

export class CdpConnection {
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private readonly handlers = new Set<(event: CdpEvent) => void>();
  private readonly socket: any;
  private closed = false;

  private constructor(socket: any) {
    this.socket = socket;
    socket.addEventListener('message', async (event: any) => {
      const text = await socketText(event.data);
      let payload: any;
      try {
        payload = JSON.parse(text);
      } catch {
        return;
      }
      if (typeof payload.id === 'number') {
        const pending = this.pending.get(payload.id);
        if (!pending) return;
        this.pending.delete(payload.id);
        clearTimeout(pending.timer);
        if (payload.error) {
          pending.reject(new Error(payload.error.message || 'CDP command failed'));
        } else {
          pending.resolve(payload.result ?? {});
        }
        return;
      }
      if (typeof payload.method === 'string') {
        for (const handler of this.handlers) {
          try {
            handler({ method: payload.method, params: payload.params ?? {}, sessionId: payload.sessionId });
          } catch {
            // A listener must never break the protocol loop.
          }
        }
      }
    });
    socket.addEventListener('close', () => this.failAll(new Error('The browser DevTools connection closed.')));
    socket.addEventListener('error', () => this.failAll(new Error('The browser DevTools connection failed.')));
  }

  static async connect(wsUrl: string, timeoutMs = 15_000): Promise<CdpConnection> {
    const WebSocketCtor = (globalThis as any).WebSocket;
    if (!WebSocketCtor) throw new Error('Node 22+ is required (global WebSocket is missing).');
    const socket = new WebSocketCtor(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out connecting to ${wsUrl}`)), timeoutMs);
      const cleanup = () => clearTimeout(timer);
      socket.addEventListener('open', () => {
        cleanup();
        resolve();
      });
      socket.addEventListener('error', () => {
        cleanup();
        reject(new Error(`Could not connect to ${wsUrl}`));
      });
    });
    return new CdpConnection(socket);
  }

  onEvent(handler: (event: CdpEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('The browser DevTools connection is closed.'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.close();
    } catch {
      // Already closed.
    }
    this.failAll(new Error('The browser DevTools connection closed.'));
  }

  private failAll(error: Error): void {
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

export async function fetchJson<T = any>(url: string, init?: RequestInit, timeoutMs = 10_000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText} for ${url}`);
    return (await response.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function waitFor<T>(
  probe: () => Promise<T | null | undefined | false>,
  options: { timeoutMs: number; intervalMs?: number; label: string }
): Promise<T> {
  const deadline = Date.now() + options.timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 400));
  }
  const suffix = lastError ? ` Last error: ${lastError instanceof Error ? lastError.message : String(lastError)}` : '';
  throw new Error(`Timed out waiting for ${options.label}.${suffix}`);
}
