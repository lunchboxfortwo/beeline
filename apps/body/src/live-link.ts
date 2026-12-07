import WebSocket from 'ws';
import { HELPER_UPDATE_CLOSE_CODE, HELPER_UPDATE_CLOSE_REASON } from '@beeline/api-contract/daemon';
export { isNetworkFailure } from './network-failure.js';

export type LiveLinkState = 'connected' | 'disconnected';
export type LiveSocketFactory = (url: string, protocols: string[], options: WebSocket.ClientOptions) => WebSocket;
export interface LiveLinkTiming {
  keepAliveDelayMs: number;
  pingIntervalMs: number;
  inboundTimeoutMs: number;
}
export const LIVE_LINK_TIMING: Readonly<LiveLinkTiming> = Object.freeze({
  keepAliveDelayMs: 30_000,
  pingIntervalMs: 15_000,
  inboundTimeoutMs: 60_000,
});

export function retryAfterMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) && delay >= 0 ? Math.min(delay, 60_000) : undefined;
}

/** The sole owner of the machine's physical connection. Only close opens a successor. */
export class LiveLink {
  #socket?: WebSocket;
  #endAttempt?: () => void;
  #heartbeat?: NodeJS.Timeout;
  #wanted = false;
  #updateAnnounced = false;
  #reconnects = 0;
  #state: LiveLinkState = 'disconnected';
  constructor(private readonly options: {
    url: () => string; protocols: () => string[]; factory?: LiveSocketFactory;
    onOpen: () => void; onMessage: (data: string) => void; onClose: () => void;
    onUpdateRequired: (minVersion: string) => void; timing?: Partial<LiveLinkTiming>;
    subscribeResume?: (listener: () => void) => () => void;
  }) {}
  get state(): LiveLinkState { return this.#state; }
  get reconnects(): number { return this.#reconnects; }
  isOpen(): boolean { return this.#state === 'connected'; }
  start(): void {
    if (this.#wanted || this.#updateAnnounced) return;
    this.#wanted = true;
    this.#connect();
  }
  /** Actual close still owns recovery; concurrent failures share that close. */
  reconnect(): void {
    if (this.#socket?.readyState === WebSocket.OPEN) this.#endAttempt?.();
  }
  stop(forUpdate = false): void {
    this.#wanted = false;
    const socket = this.#socket;
    this.#clearConnection();
    socket?.close(forUpdate ? HELPER_UPDATE_CLOSE_CODE : undefined, forUpdate ? HELPER_UPDATE_CLOSE_REASON : undefined);
  }
  send(data: string): boolean {
    if (!this.isOpen() || this.#socket?.readyState !== WebSocket.OPEN) return false;
    try { this.#socket.send(data); return true; }
    catch { return false; } // The socket's close event owns recovery.
  }
  requireUpdate(minVersion: string): void {
    if (this.#updateAnnounced) return;
    this.#updateAnnounced = true;
    this.stop(true);
    this.options.onUpdateRequired(minVersion);
  }
  #clearConnection(): void {
    clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
    this.#socket = undefined;
    this.#endAttempt = undefined;
    this.#state = 'disconnected';
  }
  #connect(): void {
    const { url, protocols, factory } = this.options;
    const socket = factory ? factory(url(), protocols(), {}) : new WebSocket(url(), protocols());
    this.#socket = socket;
    const {
      keepAliveDelayMs = LIVE_LINK_TIMING.keepAliveDelayMs,
      pingIntervalMs = LIVE_LINK_TIMING.pingIntervalMs,
      inboundTimeoutMs = LIVE_LINK_TIMING.inboundTimeoutMs,
    } = this.options.timing ?? {};
    let lastInboundAt = 0;
    let timeoutReason: string | undefined;
    const noteInbound = () => { lastInboundAt = performance.now(); };
    const endAttempt = () => socket.terminate();
    this.#endAttempt = endAttempt;
    const disposeResume = this.options.subscribeResume?.(endAttempt);
    socket.on?.('upgrade', response => {
      response.socket?.setKeepAlive?.(true, keepAliveDelayMs);
    });
    socket.on?.('unexpected-response', (_request, response) => {
      // A failed upgrade ends this attempt, never the demand for a link.
      // `close` also covers truncated responses: `end` alone can strand a
      // CONNECTING WebSocket after its underlying TCP socket is already gone.
      let body = '';
      response.on('data', (chunk: Buffer) => { if (body.length < 1024) body += chunk.toString('utf8').slice(0, 1024 - body.length); });
      response.on('close', () => {
        if (response.statusCode === 426 && response.complete) {
          try {
            const value = JSON.parse(body) as { error?: string; minVersion?: string };
            if (value.error === 'update_required' && typeof value.minVersion === 'string') this.requireUpdate(value.minVersion);
          } catch { /* A malformed refusal cannot authorize an install. */ }
        }
        endAttempt();
      });
    });
    socket.onopen = () => {
      if (this.#socket !== socket) return;
      this.#state = 'connected';
      noteInbound();
      this.#heartbeat = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (performance.now() - lastInboundAt >= inboundTimeoutMs) {
          timeoutReason = `no inbound WebSocket frames for ${inboundTimeoutMs} ms`;
          endAttempt();
          return;
        }
        // The machine endpoint automatically answers WebSocket control pings.
        socket.ping();
      }, pingIntervalMs).unref();
      this.options.onOpen();
    };
    socket.on?.('ping', noteInbound);
    socket.on?.('pong', noteInbound);
    socket.onmessage = message => {
      if (this.#socket !== socket) return;
      noteInbound();
      this.options.onMessage(String(message.data));
    };
    socket.onerror = () => undefined;
    socket.onclose = event => {
      disposeResume?.();
      if (this.#socket !== socket) return;
      this.#clearConnection();
      this.options.onClose();
      if (this.#wanted) {
        const reason = timeoutReason ?? event?.reason ?? '';
        console.info(`[live-link] machine connection closed (code=${event?.code ?? 1006}, reason=${JSON.stringify(reason)}); reconnecting`);
        this.#reconnects++;
        queueMicrotask(() => { if (this.#wanted && !this.#socket) this.#connect(); });
      }
    };
  }
}

/** The server keeps the bare code for older helpers and puts the full refusal in `reason`. */
export function refusalCode(error: string, reason: unknown): string {
  return typeof reason === 'string' && reason.startsWith(error) ? reason : error;
}
