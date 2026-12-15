import { MonolithRequestTimeoutError } from '@/auth/monolith-session';
import { PhoneSocketError } from './phone-socket-error';

export const isOpen = (socket: WebSocket | undefined): socket is WebSocket & { readyState: 1 } => socket?.readyState === 1;

export type SocketReceipt = (receivedAt: number, firstByteAt?: number) => void;

/** An instrumented native socket may attach its own performance-clock timestamp.
 * MessageEvent.timeStamp describes event creation and cannot establish wire arrival. */
export function wireFirstByte(event: MessageEvent, receivedAt: number): number | undefined {
  const at = 'wireFirstByteAt' in event ? event.wireFirstByteAt : undefined;
  return typeof at === 'number' && Number.isFinite(at) && at >= 0 && at <= receivedAt ? at : undefined;
}

export type RequestOptions = {
  afterSend?: () => void;
  onReceived?: SocketReceipt;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Internal confirming read: the one replacement must never retry itself. */
  reconnectAttempt?: true;
  /** Durable sends have their own one-replay budget on this same connection. */
  reconnectOwnedByOutbox?: true;
  /** Verify a silent open socket with one zero-DB ping after a timeout and replace if dead. */
  recoverSilentSocket?: true;
};
export type PendingRequest = {
  opening: boolean;
  afterSend?: () => void;
  onReceived?: SocketReceipt;
  operation: string;
  roomId?: string;
  frame: string;
  socket?: WebSocket;
  generation?: number;
  onSent?: (socket: WebSocket, generation: number, activityAtSend: number) => void;
  /** A write whose socket gets one liveness ping if it stays silent after the send. Stop keeps its own outcome. */
  watchSilence?: 'write' | 'stop';
  silenceCheck?: () => void;
  resolve(value: unknown): void;
  reject(reason: unknown, transportFailed?: boolean): void;
};
export function requestRoomId(args: unknown): string | undefined {
  return args && typeof args === 'object' && 'roomId' in args && typeof args.roomId === 'string'
    ? args.roomId
    : undefined;
}

export function abortRequestError(): Error {
  const error = new Error('The request was aborted.');
  error.name = 'AbortError';
  return error;
}

export function parseLiveFrame(event: MessageEvent): unknown {
  try {
    return JSON.parse(String(event.data));
  } catch {
    return undefined;
  }
}

export function settlePhoneRequest(
  pending: PendingRequest,
  reply: Record<string, unknown>,
  recordCoverage: (roomId: string, watermark: string) => void,
  clearCoverage: (roomId: string) => void,
  invalidateAuthorization: () => void,
): void {
  if (reply.ok === true) {
    if (!pending.opening && pending.operation === 'readRoom' && pending.roomId && reply.result && typeof reply.result === 'object') {
      const watermark = (reply.result as { coverageWatermark?: unknown }).coverageWatermark;
      if (typeof watermark === 'string' && watermark && watermark.length <= 512) recordCoverage(pending.roomId, watermark);
    }
    pending.resolve(reply.result);
    return;
  }
  const error = reply.error as { code: string; message: string; retryable: boolean };
  if (error.code === 'unauthorized') invalidateAuthorization();
  const socketError = new PhoneSocketError(error.code, error.message, error.retryable);
  if (pending.operation === 'readRoom' && pending.roomId &&
      (socketError.status === 401 || socketError.status === 403 || socketError.status === 404)) {
    clearCoverage(pending.roomId);
  }
  pending.reject(socketError);
}

/**
 * Settles Stop requests on a dead socket as their own deadline would: the
 * result is unknown and Stop is never replayed. Returns the Room whose
 * recovery read confirms the replacement socket.
 */
export function settleSilentStops(requests: Iterable<PendingRequest>, socket: WebSocket): string | undefined {
  let roomId: string | undefined;
  for (const request of [...requests]) {
    if (request.socket !== socket || request.watchSilence !== 'stop') continue;
    roomId ??= request.roomId;
    request.reject(Object.assign(new MonolithRequestTimeoutError(), { socketRequest: true }));
  }
  return roomId;
}

/** Bound for the one-shot zero-DB ping check. */
export const LIVENESS_PING_TIMEOUT_MS = 2_500;
/** Silence after a write before its socket gets the one-shot liveness ping. */
export const WRITE_SILENCE_MS = 1_000;

export type Liveness = 'alive' | 'dead' | 'aborted';

/**
 * Event-driven one-shot liveness check, triggered only beside a silent
 * pending write or after an explicit silent request timeout. Uses the
 * server's zero-DB ping handler and never schedules periodic heartbeats or
 * probes on idle sockets.
 */
export class SocketLiveness {
  private check?: { socket: WebSocket; promise: Promise<Liveness>; finish: (result: Liveness) => void };

  /** Any frame received on the probed socket proves it alive. */
  heard(socket: WebSocket): void {
    if (this.check?.socket === socket) this.check.finish('alive');
  }

  abort(): void {
    this.check?.finish('aborted');
  }

  /** Concurrent callers on one socket share one ping. */
  probe(socket: WebSocket, current: boolean): Promise<Liveness> {
    if (this.check?.socket === socket) return this.check.promise;
    this.abort();
    if (!current || !isOpen(socket)) return Promise.resolve('aborted');
    let finish!: (result: Liveness) => void;
    const promise = new Promise<Liveness>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => finish('dead'), LIVENESS_PING_TIMEOUT_MS);
      finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.check?.promise === promise) this.check = undefined;
        resolve(result);
      };
    });
    this.check = { socket, promise, finish };
    try {
      socket.send('{"type":"ping"}');
    } catch {
      finish('dead');
    }
    return promise;
  }

  /**
   * A socket can die without a close event and still read OPEN. A write sent
   * on it would wait for its full deadline. If nothing at all arrives on the
   * socket for WRITE_SILENCE_MS while the write is still pending (re-arming
   * past any unrelated incoming frames), ping it once beside the pending write.
   * The write is never delayed. Returns a cancel callback; the request calls it
   * when it settles.
   */
  watchWrite(
    socket: WebSocket,
    unchanged: () => boolean,
    activity: () => { count: number; lastAt: number },
    dead: () => void,
  ): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    let seen = activity().count;
    const schedule = (delayMs: number) => {
      timer = setTimeout(() => {
        timer = undefined;
        if (cancelled || !unchanged()) return;
        const current = activity();
        if (current.count !== seen) {
          seen = current.count;
          const elapsed = Date.now() - current.lastAt;
          const remaining = elapsed >= 0 ? WRITE_SILENCE_MS - elapsed : WRITE_SILENCE_MS;
          if (remaining > 0) {
            schedule(remaining);
            return;
          }
        }
        void this.probe(socket, true).then((status) => {
          if (!cancelled && status === 'dead' && unchanged()) dead();
        });
      }, delayMs);
    };
    schedule(WRITE_SILENCE_MS);
    return () => {
      cancelled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
  }
}
