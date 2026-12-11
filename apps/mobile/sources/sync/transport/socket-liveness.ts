import { isOpen } from './phone-socket-request';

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
   * socket shortly after the write, ping it once beside the pending write.
   * The write is never delayed. Returns the timer; the request clears it
   * when it settles.
   */
  watchWrite(
    socket: WebSocket,
    unchanged: () => boolean,
    silentSinceSend: () => boolean,
    dead: () => void,
  ): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      if (!unchanged() || !silentSinceSend()) return;
      void this.probe(socket, true).then((status) => {
        if (status === 'dead' && unchanged()) dead();
      });
    }, WRITE_SILENCE_MS);
  }
}
