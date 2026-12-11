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
  /** A write whose socket gets one liveness ping if it stays silent after the send. */
  watchSilence?: boolean;
  silenceCheck?: ReturnType<typeof setTimeout>;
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
