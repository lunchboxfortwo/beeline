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
  resolve(value: unknown): void;
  reject(reason: unknown, transportFailed?: boolean): void;
};
export function requestRoomId(args: unknown): string | undefined {
  return args && typeof args === 'object' && 'roomId' in args && typeof args.roomId === 'string'
    ? args.roomId
    : undefined;
}

export function parseLiveFrame(event: MessageEvent): unknown {
  try {
    return JSON.parse(String(event.data));
  } catch {
    return undefined;
  }
}
