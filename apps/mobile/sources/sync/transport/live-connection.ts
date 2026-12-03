import type { DiagnosticStep } from '@beeline/api-contract/diagnostics';
import {
  PHONE_READ_OPERATIONS,
  readSidebarPreview,
  type PhoneOperationMap,
} from '@beeline/api-contract/phone';
import {
  MonolithRequestTimeoutError,
  monolithSession,
} from '@/auth/monolith-session';
import { PhoneSocketError, PhoneSocketDisconnectedError } from './phone-socket-error';
import { useSyncExternalStore } from 'react';
import { AppState, NativeEventEmitter, NativeModules, Platform } from 'react-native';
import { getBuzzRuntimeConfig } from '@/buzz/runtime-config';
import { identityScope } from '@/buzz/identity-records';
import {
  SubscribeReplayTracker,
  activeWatermarkScope,
  clearRoomCoverageWatermark,
  readRoomCoverageWatermark,
  recordRoomCoverageWatermark,
} from '@/buzz/room-fence';
import { publishPhoneLiveEvent, type LiveWireEvent, type MonolithSurfaceEvent } from './phone-live-events';
import { subscribeClientReset } from '@/sync/client-reset';

type MissedUpdates = { type: 'missed-updates'; roomIds: string[]; streams: string[]; workspace: boolean };
type SurfaceFilters = readonly {
  readonly '#h'?: readonly string[];
  readonly '#d'?: readonly string[];
}[];
const TELEMETRY_OPERATIONS: readonly string[] = ['reportDiagnostics', 'reportSigninFunnel'];
type SurfaceListener = (event: MonolithSurfaceEvent) => void;
type Registration = { roomIds: ReadonlySet<string>; listener: SurfaceListener; closed: boolean };
type RequestOptions = {
  afterSend?: () => void;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Internal confirming read: the one replacement must never retry itself. */
  reconnectAttempt?: true;
  /** Durable sends have their own one-replay budget on this same connection. */
  reconnectOwnedByOutbox?: true;
  /** Verify a silent open socket with one zero-DB ping after a timeout and replace if dead. */
  recoverSilentSocket?: true;
};
type PendingRequest = {
  opening: boolean;
  afterSend?: () => void;
  operation: string;
  roomId?: string;
  frame: string;
  socket?: WebSocket;
  generation?: number;
  onSent?: (socket: WebSocket, generation: number, activityAtSend: number) => void;
  resolve(value: unknown): void;
  reject(reason: unknown, transportFailed?: boolean): void;
};
function takeLaunch(): Window['__beelineLaunchLive'] {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return undefined;
  const launch = window.__beelineLaunchLive;
  delete window.__beelineLaunchLive;
  return launch;
}
type Dependencies = {
  telemetry?: {
    origin(): { deviceId: string; sessionId: string; viewId: string; actionId: string; requestId: string } | undefined;
    record(step: DiagnosticStep): void;
    flush(): void;
  };
  authorization(): Promise<string>;
  invalidateAuthorization?(token: string): void;
  liveUrl(): string;
  subscribeIdentityChange(listener: () => void): () => void;
  subscribeNetworkOnline?(listener: () => void): () => void;
  coverageWatermark?(roomId: string): string | undefined;
  onCoverageWatermark?(roomId: string, watermark: string): void;
  onWatermarkGap?(roomId: string): void;
};
let connectionFailed = false;
let failureSession = 0;
let outcomeSession = 0;
const stateListeners = new Set<() => void>();
const connectionFailure = () => connectionFailed && outcomeSession === failureSession;
function resetConnectionFailure(): void {
  // A new foreground/account session has no failed request outcome yet.
  failureSession++;
  for (const listener of stateListeners) listener();
}
function setConnectionFailure(failed: boolean): void {
  if (connectionFailure() === failed) return;
  connectionFailed = failed;
  outcomeSession = failureSession;
  for (const listener of stateListeners) listener();
}
export function useConnectionFailure(): boolean {
  return useSyncExternalStore(
    (listener) => {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    connectionFailure,
    () => false,
  );
}
const roomIdsFromFilters = (filters: SurfaceFilters) =>
  new Set(
    filters
      .flatMap((filter) => [
        ...(filter['#h'] ?? []),
        ...(filter['#d'] ?? []).map((value) => value.split(':').at(-1) ?? ''),
      ])
      .filter(Boolean),
  );
const isOpen = (socket: WebSocket | undefined): socket is WebSocket & { readyState: 1 } => socket?.readyState === 1;
/** Pause between socket admissions while the outage banner shows in the foreground. */
const OUTAGE_RECONNECT_MS = 5_000;
/** Bound for the one-shot zero-DB ping check after an explicit silent timeout. */
const LIVENESS_PING_TIMEOUT_MS = 2_500;

/** The production native/browser host supplies online events without probes. */
export function subscribeNetworkOnline(online: () => void): () => void {
  if (Platform.OS === 'web') {
    if (typeof window !== 'undefined') window.addEventListener('online', online);
    return () => {
      if (typeof window !== 'undefined') window.removeEventListener('online', online);
    };
  }
  if (!NativeModules.RNCNetInfo) return () => {};
  // Consume the OS event directly. NetInfo's JS reachability fallback
  // starts HTTP probes and timers, which must not own socket recovery.
  const network = new NativeEventEmitter(NativeModules.RNCNetInfo).addListener(
    'netInfo.networkStatusDidChange',
    (state: { isConnected: boolean; isInternetReachable?: boolean }) => {
      if (state.isConnected && state.isInternetReachable !== false) online();
    },
  );
  return () => network.remove();
}

/** The only phone socket. Screens call request; push listeners call their same read. */
export class LiveConnection {
  private socket?: WebSocket;
  // One owner-held connection promise prevents parallel screens opening two sockets.
  private connecting?: { promise: Promise<void>; reject(reason: unknown): void };
  private readonly requests = new Map<string, PendingRequest>();
  /** Telemetry uploads waiting for the person's own requests to finish. */
  private idleWaiters: (() => void)[] = [];
  private idleCheck?: ReturnType<typeof setTimeout>;
  private launch = takeLaunch();
  private readonly registrations = new Set<Registration>();
  private readonly roomReferences = new Map<string, number>();
  private readonly roomWatermarks = new Map<string, string>();
  private readonly subscribeReplays = new SubscribeReplayTracker();
  private readonly viewing = new Map<string, number>();
  private readonly connected = new Set<() => void>();
  private readonly disconnected = new Set<() => void>();
  private readonly paintOwners = new Map<string, Registration>();
  private recovery?: { generation: number; promise: Promise<void> };
  private recovering = false;
  /** Tracks a replacement socket opened after a silent timeout until the caller's Room read confirms it. */
  private silentReplacement?: { afterGeneration: number; roomId?: string; claimed: boolean };
  private outageRetry?: ReturnType<typeof setTimeout>;
  private notificationActions = 0;
  private requestId = 0;
  private socketEpoch = 0;
  private socketGeneration = 0;
  private socketActivity = 0;
  private lastSocketActivityAt = 0;
  private livenessCheck?: {
    socket: WebSocket;
    promise: Promise<'alive' | 'dead' | 'aborted'>;
    finish: (result: 'alive' | 'dead' | 'aborted') => void;
  };
  // Identity protects against old authorization completing after sign-out.
  private identity = 0;
  // An old screen's release must not hide a new identity's view of the same Room.
  private viewEpoch = 0;
  private disposed = false;
  private foreground = AppState.currentState !== 'background' && AppState.currentState !== 'inactive';
  private readonly stopAppState: () => void;
  private readonly stopIdentity: () => void;
  private readonly stopNetwork: () => void;

  constructor(private readonly deps: Dependencies) {
    resetConnectionFailure();
    const subscription = AppState.addEventListener('change', (state) => {
      const foreground = state === 'active';
      const returning = foreground && !this.foreground;
      if (foreground !== this.foreground) {
        this.foreground = foreground;
        resetConnectionFailure();
      }
      if (returning) this.refreshConnection();
      else if (foreground) this.refreshRoom();
      this.deps.telemetry?.flush();
    });
    this.stopAppState = () => subscription.remove();
    this.stopNetwork = deps.subscribeNetworkOnline?.(() => {
      if (this.foreground) this.refreshConnection();
    }) ?? (() => {});
    this.stopIdentity = deps.subscribeIdentityChange(() => {
      this.identity++;
      this.recovery = undefined;
      this.recovering = false;
      this.silentReplacement = undefined;
      resetConnectionFailure();
      this.viewEpoch++;
      this.viewing.clear();
      this.roomWatermarks.clear();
      this.dropConnection();
      this.refreshRoom();
    });
  }

  register(filters: SurfaceFilters, listener: SurfaceListener): Promise<() => void> {
    const registration: Registration = {
      roomIds: roomIdsFromFilters(filters),
      listener,
      closed: false,
    };
    this.registrations.add(registration);
    for (const roomId of registration.roomIds)
      this.roomReferences.set(roomId, (this.roomReferences.get(roomId) ?? 0) + 1);
    // A joining screen asks the server for current pushed state, never a local stream cache.
    if (isOpen(this.socket)) this.sendSubscribe([...registration.roomIds]);
    else void this.ensureSocket().catch(() => undefined);
    return Promise.resolve(() => {
      if (registration.closed) return;
      registration.closed = true;
      this.registrations.delete(registration);
      for (const roomId of registration.roomIds) {
        const remaining = (this.roomReferences.get(roomId) ?? 1) - 1;
        if (remaining > 0) this.roomReferences.set(roomId, remaining);
        else {
          this.roomReferences.delete(roomId);
          publishPhoneLiveEvent({ type: 'room-released', roomId });
          if (isOpen(this.socket))
            this.socket.send(JSON.stringify({ type: 'unsubscribe', roomId }));
        }
      }
    });
  }

  async request<Name extends keyof PhoneOperationMap>(
    operation: Name,
    args: PhoneOperationMap[Name]['input'],
    options: RequestOptions = {},
  ): Promise<PhoneOperationMap[Name]['output']> {
    const identity = this.identity;
    const session = failureSession;
    let failed: boolean | undefined;
    const observed = !TELEMETRY_OPERATIONS.includes(operation);
    const requestRoomId =
      args && typeof args === 'object' && 'roomId' in args && typeof args.roomId === 'string'
        ? args.roomId
        : undefined;
    const activeSilentReplacement =
      observed &&
      options.reconnectAttempt !== true &&
      !this.recovering &&
      this.silentReplacement &&
      this.socketGeneration >= this.silentReplacement.afterGeneration &&
      this.socketGeneration <= this.silentReplacement.afterGeneration + 1
        ? this.silentReplacement
        : undefined;
    const confirmingSilentReplacement = Boolean(
      activeSilentReplacement &&
      !activeSilentReplacement.claimed &&
      (activeSilentReplacement.roomId === undefined ||
        (operation === 'readRoom' && requestRoomId === activeSilentReplacement.roomId)),
    );
    if (confirmingSilentReplacement && activeSilentReplacement) {
      activeSilentReplacement.claimed = true;
    }
    const expectedReplacementGeneration = activeSilentReplacement
      ? activeSilentReplacement.afterGeneration + 1
      : undefined;
    let reconnected =
      options.reconnectAttempt === true || this.recovering || Boolean(activeSilentReplacement);
    let generation = this.socketGeneration;
    let sent: { socket: WebSocket; generation: number; activityAtSend: number } | undefined;
    const outcome = (value: boolean, socketGeneration: number) => {
      failed = value;
      generation = socketGeneration;
    };
    const onSent = (socket: WebSocket, socketGeneration: number, activityAtSend: number) => {
      sent = { socket, generation: socketGeneration, activityAtSend };
    };
    const current = () => !this.disposed && this.foreground && identity === this.identity && session === failureSession;
    const startedAt=Date.now();
    let diagnostic=observed ? this.deps.telemetry?.origin() : undefined;
    if (diagnostic && operation==='createWorkspace') {
      const workspaceId=(args as {workspaceId?:string}).workspaceId;
      if (workspaceId) diagnostic.actionId=workspaceId;
    }
    const send=() => {
      if (observed) this.deps.telemetry?.record({name:'operation_started',operation,actionId:diagnostic?.actionId,requestId:diagnostic?.requestId});
      return this.sendRequest(operation,args,options,outcome,diagnostic,onSent) as Promise<PhoneOperationMap[Name]['output']>;
    };
    try {
      let result: PhoneOperationMap[Name]['output'];
      try {
        result=await send();
      } catch (error) {
        if (
          options.recoverSilentSocket &&
          error instanceof MonolithRequestTimeoutError &&
          !reconnected &&
          current() &&
          !options.signal?.aborted &&
          sent &&
          this.socket === sent.socket &&
          this.socketGeneration === sent.generation
        ) {
          await this.recoverSilentSocket(
            sent.socket,
            sent.generation,
            sent.activityAtSend,
            current,
            options.signal,
            requestRoomId,
          );
          throw error;
        }
        if (reconnected || !failed || !current() || options.signal?.aborted) throw error;
        // The durable outbox owns the one same-id send replay and calls this
        // connection's shared recovery itself; replay failures must not get a
        // second replacement from the generic request path.
        if (options.reconnectOwnedByOutbox) throw error;
        // All failed requests on this socket share exactly one replacement and
        // confirming read. Never replay a write whose acceptance is unknown.
        failed = undefined;
        const recovery = this.reconnectAfterFailure(generation);
        if (!(PHONE_READ_OPERATIONS as readonly string[]).includes(operation)) {
          void recovery.catch(() => undefined);
          throw error;
        }
        await recovery;
        reconnected = true;
        if (!current() || options.signal?.aborted) throw error;
        if (diagnostic) diagnostic={...(this.deps.telemetry?.origin() ?? diagnostic),actionId:diagnostic.actionId};
        result=await send();
      }
      if (observed && identity===this.identity) this.deps.telemetry?.record({name:'operation_completed',operation,outcome:'success',actionId:diagnostic?.actionId,requestId:diagnostic?.requestId,durationMs:Date.now()-startedAt});
      return result;
    } catch (error) {
      if (observed && identity===this.identity) this.deps.telemetry?.record({name:'operation_failed',operation,actionId:diagnostic?.actionId,requestId:diagnostic?.requestId,
        outcome:error instanceof PhoneSocketError?'refused':'unknown',code:error instanceof PhoneSocketError?'refused':'transport_failed',durationMs:Date.now()-startedAt});
      throw error;

    } finally {
      const confirmedSilentReplacement =
        confirmingSilentReplacement && this.silentReplacement === activeSilentReplacement;
      if (confirmedSilentReplacement) this.silentReplacement = undefined;
      // Deadlines, cancellation, server refusals and background/old-account work
      // never infer an outage. Only a failed replacement can show the banner.
      if (current() && (failed === false || (reconnected && failed === true))) {
        const recovered = connectionFailure() && !failed;
        setConnectionFailure(failed);
        if (recovered && isOpen(this.socket)) this.publishConnected();
        if (
          confirmedSilentReplacement &&
          failed === false &&
          generation === expectedReplacementGeneration
        ) {
          this.refreshRoom(undefined, activeSilentReplacement?.roomId ?? requestRoomId);
        }
      }
      this.reconnectAfterOutage();
    }
  }

  /** A notification button wakes JS without a foreground AppState event. */
  async runNotificationAction<T>(answer: () => Promise<T>): Promise<T> {
    const first = this.notificationActions++ === 0;
    try {
      // OPEN may describe TCP from before suspension. Replace it before the
      // first write, just as foreground resume does. Overlapping actions share
      // that replacement, including a handshake already opening on a cold wake.
      if (first && !this.foreground && isOpen(this.socket)) this.dropConnection();
      return await answer();
    } finally {
      this.notificationActions--;
    }
  }

  private reconnectAfterFailure(generation: number): Promise<void> {
    if (this.recovery && (generation <= this.recovery.generation || this.recovering)) return this.recovery.promise;
    const recovery = { generation, promise: Promise.resolve() };
    this.recovery = recovery;
    this.recovering = true;
    // Even failed admission belongs to a real request. Lifecycle callbacks
    // cannot publish an outage; only request's explicit outcomes own the UI.
    recovery.promise = this.request('readWorkspaces', {}, { reconnectAttempt: true })
      .then(() => undefined)
      .finally(() => {
        if (this.recovery === recovery) this.recovering = false;
      });
    return recovery.promise;
  }

  /**
   * A server outage sends no client event, so while the banner shows in the
   * foreground the socket is admitted again after a pause. The admission is
   * the one reconcile read; its success clears the banner and refreshes open
   * surfaces. No HTTP probe, and no write is replayed.
   */
  private reconnectAfterOutage(): void {
    if (this.outageRetry || this.disposed || !this.foreground || !connectionFailure()) return;
    this.outageRetry = setTimeout(() => {
      this.outageRetry = undefined;
      if (this.disposed || !this.foreground || !connectionFailure() || this.recovering) return;
      this.recovering = true;
      void this.request('readWorkspaces', {}, { reconnectAttempt: true })
        .then(() => this.refreshRoom(), () => undefined)
        .finally(() => {
          this.recovering = false;
          this.reconnectAfterOutage();
        });
    }, OUTAGE_RECONNECT_MS);
  }

  // Existing update/artifact observers use this confirmed availability generation.
  commandState(): { generation: number; ready: boolean } {
    const ready = isOpen(this.socket);
    return { generation: this.socketEpoch, ready };
  }

  private sendRequest(
    operation: string,
    args: unknown,
    options: RequestOptions,
    outcome: (failed: boolean, generation: number) => void,
    diagnostic?: ReturnType<NonNullable<Dependencies['telemetry']>['origin']>,
    onSent?: (socket: WebSocket, generation: number, activityAtSend: number) => void,
  ): Promise<unknown> {
    if (options.signal?.aborted) return Promise.reject(this.abortError());
    // Native close callbacks can arrive late. Settle the old socket's requests
    // before admitting a replacement, so their deadlines cannot undo recovery.
    if (this.socket && this.socket.readyState > 1) this.dropConnection(true);
    const id = String(++this.requestId);
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = () => {
        if (settled) return false;
        settled = true;
        clearTimeout(deadline);
        options.signal?.removeEventListener('abort', abort);
        this.requests.delete(id);
        this.releaseIdleWaiters();
        return true;
      };
      const request: PendingRequest = {
        opening: operation === 'readRoom' && Boolean(args && typeof args === 'object' && 'opening' in args && args.opening),
        afterSend: options.afterSend,
        operation,
        roomId:
          args && typeof args === 'object' && 'roomId' in args && typeof (args as { roomId?: unknown }).roomId === 'string'
            ? (args as { roomId: string }).roomId
            : undefined,
        frame: JSON.stringify({
          t: 'req',
          id,
          op: operation,
          args,
          ...(diagnostic ? { diagnostic } : {}),
        }),
        onSent,
        resolve: (value) => {
          if (!finish()) return;
          outcome(false, request.generation ?? this.socketGeneration);
          resolve(value);
        },
        reject: (error, transportFailed = false) => {
          if (!finish()) return;
          if (error instanceof PhoneSocketError) outcome(false, request.generation ?? this.socketGeneration);
          else if (transportFailed) outcome(true, request.generation ?? this.socketGeneration);
          // A request deadline is not evidence that the shared socket closed.
          // Other requests (including a voice join) still own their answers.
          reject(error);
        },
      };
      const abort = () => request.reject(this.abortError());
      const deadline = setTimeout(() => {
        request.reject(
          Object.assign(new MonolithRequestTimeoutError(), { socketRequest: true }),
        );
      }, options.timeoutMs ?? 20_000);
      this.requests.set(id, request);
      options.signal?.addEventListener('abort', abort, { once: true });
      if (isOpen(this.socket)) this.sendPending(this.socket);
      else void this.ensureSocket().catch((error) => request.reject(error));
    });
  }
  private busy(): boolean {
    return [...this.requests.values()].some(request => !TELEMETRY_OPERATIONS.includes(request.operation));
  }

  /**
   * Resolves once no request the person is waiting on is in flight. A tap's
   * reads and writes then get the server's connections first; the queued
   * telemetry goes out as one later upload.
   */
  whenIdle(): Promise<void> {
    if (!this.busy()) return Promise.resolve();
    return new Promise(resolve => { this.idleWaiters.push(resolve); });
  }

  private releaseIdleWaiters(): void {
    if (!this.idleWaiters.length || this.idleCheck || this.busy()) return;
    // A reply often starts the next read in its own continuation, for example a
    // created thread's first read. Look again after that has had a chance to start.
    this.idleCheck = setTimeout(() => {
      this.idleCheck = undefined;
      if (this.busy()) return;
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const resolve of waiters) resolve();
    }, 0);
  }

  private abortError(): Error {
    const error = new Error('The request was aborted.');
    error.name = 'AbortError';
    return error;
  }
  private sendPending(socket: WebSocket): void {
    const requests = [...this.requests.values()].filter(request => !request.socket);
    // Move a visit ahead of queued reads, preserving every write boundary.
    let firstRead = 0;
    for (let index = 0; index < requests.length; index++) {
      const request = requests[index]!;
      if (request.opening) {
        requests.splice(index, 1);
        requests.splice(firstRead++, 0, request);
      } else if (!(PHONE_READ_OPERATIONS as readonly string[]).includes(request.operation)) {
        firstRead = index + 1;
      }
    }
    for (const request of requests) {
      if (request.socket) continue;
      request.socket = socket;
      request.generation = this.socketGeneration;
      request.onSent?.(socket, this.socketGeneration, this.socketActivity);
      try {
        socket.send(request.frame);
        request.afterSend?.();
      } catch {
        this.socketFailed(socket);
        return;
      }
    }
  }

  private ensureSocket(): Promise<void> {
    if (isOpen(this.socket)) return Promise.resolve();
    // A newly mounted screen can discover the same delayed native close.
    if (this.socket && this.socket.readyState > 1) this.dropConnection(true);
    if (this.connecting) return this.connecting.promise;
    if (this.disposed) return Promise.reject(new PhoneSocketDisconnectedError());
    const identity = this.identity;
    let resolve!: () => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<void>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    const connection = { promise, reject };
    this.connecting = connection;
    void this.deps
      .authorization()
      .then((token) => {
        if (this.connecting !== connection || identity !== this.identity) return;
        const launch = this.launch;
        const adopted = launch && launch.url === this.deps.liveUrl() && launch.token === token &&
          launch.socket.readyState <= 1 ? launch.socket : undefined;
        if (!adopted) this.endLaunch();
        const socket = adopted ?? new WebSocket(this.deps.liveUrl(), [`bearer.${token}`]);
        this.socket = socket;
        this.socketGeneration++;
        const opened = () => {
          if (this.socket !== socket) return;
          this.connecting = undefined;
          this.sendPending(socket);
          this.sendSubscribe([...this.roomReferences.keys()]);
          for (const roomId of this.viewing.keys()) this.sendViewing(roomId, true);
          this.publishConnected();
          resolve();
        };
        const received = (event: MessageEvent) => {
          if (this.socket !== socket) return;
          this.socketActivity++;
          this.lastSocketActivityAt = Date.now();
          if (this.livenessCheck?.socket === socket) this.livenessCheck.finish('alive');
          let frame: unknown;
          try {
            frame = JSON.parse(String(event.data));
          } catch {
            return;
          }
          if (!frame || typeof frame !== 'object') return;
          const reply = frame as Record<string, unknown>;
          if (reply.t === 'res' && typeof reply.id === 'string') {
            const pending = this.requests.get(reply.id);
            if (pending && pending.socket === socket) this.settle(pending, reply, token);
            return;
          }
          this.dispatch(frame as LiveWireEvent | { type: 'pong' }, socket);
        };
        socket.onopen = opened;
        socket.onmessage = received;
        const failed = () => {
          if (this.socket !== socket) return;
          // A network failure says nothing about the credential. Forcing an
          // HTTP renewal here delays the next read after the network returns.
          this.socketFailed(socket);
        };
        socket.onerror = failed;
        socket.onclose = failed;
        if (!adopted || !launch) return;
        // Same order as a fresh socket: admission first, then frames as received.
        const earlier = launch.release();
        if (socket.readyState === 1) opened();
        for (const event of earlier) received(event);
      })
      .catch((error) => {
        if (this.connecting !== connection) return;
        this.connecting = undefined;
        this.endLaunch();
        reject(error);
      });
    return promise;
  }

  private settle(pending: PendingRequest, reply: Record<string, unknown>, token: string): void {
    if (reply.ok === true) {
      if (!pending.opening && pending.operation === 'readRoom' && pending.roomId && reply.result && typeof reply.result === 'object') {
        const watermark = (reply.result as { coverageWatermark?: unknown }).coverageWatermark;
        if (typeof watermark === 'string' && watermark && watermark.length <= 512) {
          this.recordWatermark(pending.roomId, watermark);
        }
      }
      pending.resolve(reply.result);
    } else {
      const error = reply.error as { code: string; message: string; retryable: boolean };
      if (error.code === 'unauthorized') this.deps.invalidateAuthorization?.(token);
      const socketError = new PhoneSocketError(error.code, error.message, error.retryable);
      if (
        pending.operation === 'readRoom' &&
        pending.roomId &&
        (socketError.status === 401 || socketError.status === 403 || socketError.status === 404)
      ) {
        this.clearWatermark(pending.roomId);
      }
      pending.reject(socketError);
    }
  }

  private endLaunch(): void {
    const launch = this.launch;
    this.launch = undefined;
    if (!launch || this.socket === launch.socket) return;
    launch.release();
    launch.socket.close();
  }

  private socketFailed(socket: WebSocket): void {
    if (this.socket !== socket) return;
    const wasConnected = !this.connecting;
    const confirmingSilentReplacement = Boolean(
      this.silentReplacement && this.socketGeneration === this.silentReplacement.afterGeneration + 1,
    );
    if (confirmingSilentReplacement) this.silentReplacement = undefined;
    const requestOwnsRecovery = [...this.requests.values()].some(request =>
      !TELEMETRY_OPERATIONS.includes(request.operation));
    this.dropConnection(true);
    // Every open surface lost coverage, even when an unrelated request was
    // pending. Telemetry intentionally cannot reconnect itself; a diagnostic
    // upload must not swallow the only signal that makes the Room read again.
    // The confirming replacement retains its existing one-attempt budget.
    if (!this.recovering && !confirmingSilentReplacement && AppState.currentState === 'active') {
      // Reopen established push coverage even when a Room waits for admission
      // before reading. Failed admission alone must not open another socket.
      if (wasConnected && !requestOwnsRecovery) this.reconnectNow();
      this.refreshRoom();
    }
  }
  private dropConnection(transportFailed = false): void {
    this.livenessCheck?.finish('aborted');
    this.endLaunch();
    const socket = this.socket;
    this.socket = undefined;
    const connecting = this.connecting;
    this.connecting = undefined;
    connecting?.reject(new PhoneSocketDisconnectedError());
    socket?.close();
    for (const request of [...this.requests.values()])
      request.reject(new PhoneSocketDisconnectedError(), transportFailed);
    this.paintOwners.clear();
    this.subscribeReplays.clear();
    publishPhoneLiveEvent({ type: 'socket-dropped' });
    for (const listener of this.disconnected) listener();
  }
  reconnectNow(): void {
    if (this.socket && this.socket.readyState > 1) this.dropConnection(true);
    if (!this.socket) void this.ensureSocket().catch(() => undefined);
  }

  private refreshConnection(): void {
    // A suspended app or changed network can lose TCP without receiving close.
    // OPEN is then only local state. Retire it before reads or sends can use it;
    // lifecycle events do not diagnose an outage or replay an unknown write.
    this.silentReplacement = undefined;
    if (isOpen(this.socket)) this.dropConnection();
    this.reconnectNow();
    this.refreshRoom();
  }

  /**
   * Event-driven one-shot liveness check triggered only after an explicit
   * silent request timeout. Uses the server's zero-DB ping handler and never
   * schedules periodic heartbeats or probes on idle sockets.
   */
  private checkSocketLiveness(socket: WebSocket): Promise<'alive' | 'dead' | 'aborted'> {
    if (this.livenessCheck?.socket === socket) return this.livenessCheck.promise;
    this.livenessCheck?.finish('aborted');
    if (this.socket !== socket || !isOpen(socket)) return Promise.resolve('aborted');
    let finish!: (result: 'alive' | 'dead' | 'aborted') => void;
    const promise = new Promise<'alive' | 'dead' | 'aborted'>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => finish('dead'), LIVENESS_PING_TIMEOUT_MS);
      finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.livenessCheck?.promise === promise) this.livenessCheck = undefined;
        resolve(result);
      };
    });
    this.livenessCheck = { socket, promise, finish };
    try {
      socket.send('{"type":"ping"}');
    } catch {
      finish('dead');
    }
    return promise;
  }

  private replaceSilentSocket(generation: number, roomId?: string): void {
    // Drop the confirmed dead socket and admit one replacement without issuing
    // an extra workspace read. The caller's recovery Room read confirms the new
    // socket and owns the outage banner if that replacement fails.
    this.dropConnection();
    this.silentReplacement = { afterGeneration: generation, roomId, claimed: false };
    this.reconnectNow();
  }

  private async recoverSilentSocket(
    socket: WebSocket,
    generation: number,
    activityAtSend: number,
    current: () => boolean,
    signal?: AbortSignal,
    roomId?: string,
  ): Promise<boolean> {
    if (this.socket !== socket || this.socketGeneration !== generation || !current() || signal?.aborted) {
      return false;
    }
    if (!isOpen(socket)) {
      if (socket.readyState > 1) {
        this.replaceSilentSocket(generation, roomId);
        return true;
      }
      return false;
    }
    const recentlyActive =
      this.socketActivity > activityAtSend &&
      Date.now() - this.lastSocketActivityAt < LIVENESS_PING_TIMEOUT_MS;
    if (recentlyActive) return false;
    const status = await this.checkSocketLiveness(socket);
    if (
      status !== 'dead' ||
      this.socket !== socket ||
      this.socketGeneration !== generation ||
      !current() ||
      signal?.aborted
    ) {
      return false;
    }
    this.replaceSilentSocket(generation, roomId);
    return true;
  }

  /** One failed explicit send may replace its socket, then refresh open screens. */
  reconnectAfterFailedSend(generation: number): Promise<void> {
    // Concurrent failures share recovery; an old outcome cannot drop a new socket.
    if (this.disposed) return Promise.resolve();
    // A covering Room read may have opened the replacement before the send's
    // rejection settled. Join its socket through the shared recovery budget,
    // so a failed replacement cannot grant that read another reconnect.
    if (this.connecting) return this.reconnectAfterFailure(generation);
    if (generation !== this.socketGeneration) return Promise.resolve();
    this.dropConnection();
    return this.reconnectAfterFailure(generation);
  }

  view(roomId: string): () => void {
    const epoch = this.viewEpoch;
    this.viewing.set(roomId, (this.viewing.get(roomId) ?? 0) + 1);
    if (this.viewing.get(roomId) === 1) this.sendViewing(roomId, true);
    let released = false;
    return () => {
      if (released || epoch !== this.viewEpoch) return;
      released = true;
      const remaining = (this.viewing.get(roomId) ?? 1) - 1;
      if (remaining > 0) this.viewing.set(roomId, remaining);
      else {
        this.viewing.delete(roomId);
        this.sendViewing(roomId, false);
      }
    };
  }
  isViewing(roomId: string): boolean {
    return this.viewing.has(roomId);
  }
  private sendViewing(roomId: string, viewing: boolean): void {
    if (isOpen(this.socket)) this.socket.send(JSON.stringify({ type: 'viewing', roomId, viewing }));
  }
  private watermarkFor(roomId: string): string | undefined {
    return this.deps.coverageWatermark ? this.deps.coverageWatermark(roomId) : this.roomWatermarks.get(roomId);
  }
  private recordWatermark(roomId: string, watermark: string): void {
    if (!roomId || !watermark || watermark.length > 512) return;
    if (this.deps.onCoverageWatermark) this.deps.onCoverageWatermark(roomId, watermark);
    else this.roomWatermarks.set(roomId, watermark);
  }
  private clearWatermark(roomId: string): void {
    if (!roomId) return;
    if (this.deps.onWatermarkGap) this.deps.onWatermarkGap(roomId);
    this.roomWatermarks.delete(roomId);
  }
  private sendSubscribe(roomIds: readonly string[]): void {
    if (!isOpen(this.socket) || !roomIds.length) return;
    const sinceWatermarks: Record<string, string> = {};
    for (const roomId of roomIds) {
      const watermark = this.watermarkFor(roomId);
      if (watermark) sinceWatermarks[roomId] = watermark;
    }
    const hasWatermarks = Object.keys(sinceWatermarks).length > 0;
    this.socket.send(JSON.stringify({
      type: 'subscribe',
      roomIds,
      sidebarPreviews: false,
      roomStateProjections: true,
      ...(hasWatermarks ? { sinceWatermarks } : {}),
    }));
    for (const roomId of roomIds) this.subscribeReplays.recordSent(roomId, Boolean(sinceWatermarks[roomId]));
  }
  private publishConnected(): void {
    this.socketEpoch++;
    for (const listener of this.connected) listener();
    this.deps.telemetry?.flush();
  }
  subscribeConnected(listener: () => void): () => void {
    this.connected.add(listener);
    return () => this.connected.delete(listener);
  }
  subscribeDisconnected(listener: () => void): () => void {
    this.disconnected.add(listener);
    return () => this.disconnected.delete(listener);
  }
  notePushedMessage(roomId: string): void {
    if (this.roomReferences.has(roomId)) this.refreshRoom(roomId);
  }
  refreshRoom(roomId?: string, excludeRoomId?: string, missedUpdates = false): void {
    for (const registration of this.registrations) {
      if (registration.closed || (roomId && !registration.roomIds.has(roomId))) continue;
      const targetRoomId = roomId ?? [...registration.roomIds].find((id) => id !== excludeRoomId);
      if (excludeRoomId && !roomId && registration.roomIds.size > 0 && !targetRoomId) continue;
      registration.listener({
        monolithLive: {
          type: 'invalidate',
          roomId: targetRoomId ?? '',
          reason: roomId ? 'resync' : 'reconnect',
        },
        ...(missedUpdates ? { missedUpdates: true } : {}),
      });
    }
  }

  private dispatch(live: LiveWireEvent | { type: 'pong' | 'sync-ok' } | MissedUpdates, socket: WebSocket): void {
    let watermarkReplayed = false;
    switch (live.type) {
      case 'pong':
      case 'sync-ok':
        return;
      case 'missed-updates':
        this.refreshRoom(undefined, undefined, true);
        return;
      case 'sidebar-preview':
        if (!readSidebarPreview(live)) {
          this.refreshRoom(live.roomId);
          return;
        }
        break;
      case 'subscribed':
        watermarkReplayed = this.subscribeReplays.consumeSubscribed(live.roomId, live.coverageWatermark);
        if (live.coverageWatermark) this.recordWatermark(live.roomId, live.coverageWatermark);
        break;
      case 'invalidate':
        if (live.reason === 'watermark-gap' && live.roomId) {
          this.subscribeReplays.markGap(live.roomId);
          this.clearWatermark(live.roomId);
        }
        break;
      case 'trace-painted': {
        const owner = this.paintOwners.get(live.id);
        this.paintOwners.delete(live.id);
        if (owner && !owner.closed) owner.listener({ monolithLive: live });
        return;
      }
    }
    publishPhoneLiveEvent(live);
    if (!('roomId' in live)) return;
    for (const registration of this.registrations) {
      if (
        registration.closed ||
        (live.roomId ? !registration.roomIds.has(live.roomId) : registration.roomIds.size !== 0)
      )
        continue;
      const trace = 'trace' in live ? live.trace : undefined;
      registration.listener({
        monolithLive: live,
        ...(watermarkReplayed ? { watermarkReplayed: true } : {}),
        ...(typeof trace?.startedAt === 'number' || trace?.paintAck === 'database-clock'
          ? {
              acknowledgePaint: () => {
                if (registration.closed || this.socket !== socket || !isOpen(socket)) return;
                this.paintOwners.set(trace.id, registration);
                socket.send(JSON.stringify({ type: 'trace-paint', id: trace.id }));
              },
            }
          : {}),
      });
    }
  }
  diagnostics(): { state: number | null; connecting: boolean; generation: number } {
    return { state: this.socket?.readyState ?? null, connecting: Boolean(this.connecting), generation: this.socketGeneration };
  }
  dispose(): void {
    this.disposed = true;
    this.silentReplacement = undefined;
    clearTimeout(this.outageRetry);
    this.identity++;
    resetConnectionFailure();
    this.dropConnection();
    this.stopAppState();
    this.stopIdentity();
    this.stopNetwork();
    this.registrations.clear();
    this.roomReferences.clear();
    this.roomWatermarks.clear();
    this.viewing.clear();
    // Waiting telemetry must not hold the diagnostics queue on a closed connection.
    clearTimeout(this.idleCheck);
    this.idleCheck = undefined;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }
}
let shared: LiveConnection | undefined;
let telemetryOrigin: NonNullable<Dependencies['telemetry']>['origin'] | undefined;
let peekViewer: (() => { relayUrl: string; viewerPubkey: string } | null) | undefined;
function currentViewerScope(): string | null {
  const viewer = peekViewer?.();
  if (viewer && viewer.relayUrl === getBuzzRuntimeConfig().monolithUrl) {
    return identityScope(viewer.relayUrl, viewer.viewerPubkey);
  }
  return activeWatermarkScope();
}
export function sharedLiveConnection(): LiveConnection {
  if (shared) return shared;
  const connection = (shared = new LiveConnection({
    authorization: () => monolithSession.authorization(),
    invalidateAuthorization: (token) => monolithSession.invalidateAuthorization(token),
    liveUrl: () => `${getBuzzRuntimeConfig().monolithUrl.replace(/^http/, 'ws')}/v1/phone/live`,
    subscribeIdentityChange: subscribeClientReset,
    subscribeNetworkOnline,
    coverageWatermark: (roomId) => readRoomCoverageWatermark(currentViewerScope(), roomId),
    onCoverageWatermark: (roomId, watermark) => recordRoomCoverageWatermark(currentViewerScope(), roomId, watermark),
    onWatermarkGap: (roomId) => clearRoomCoverageWatermark(currentViewerScope(), roomId),
    telemetry: {
      origin: () => telemetryOrigin?.(),
      record: step => { void import('@/track/diagnostics').then(t=>t.diagnostic(step)).catch(()=>undefined); },
      flush: () => { void import('@/track/diagnostics').then(t=>t.flushDiagnostics()).catch(()=>undefined); },
    },
  }));
  void import('@/auth/buzz-identity-storage').then((storage) => {
    peekViewer = storage.peekBuzzViewerContext;
  }).catch(() => undefined);
  void import('@/track/diagnostics').then(async t=>{
    telemetryOrigin=t.diagnosticOrigin;
    t.attachDiagnosticSocket({ready:()=>connection.commandState().ready,send:batch=>connection.whenIdle().then(()=>connection.request('reportDiagnostics',batch,{reconnectOwnedByOutbox:true}))});
    await t.identifyDiagnostics(await monolithSession.identityId());
    t.flushDiagnostics();
  }).catch(()=>undefined);
  return connection;
}
export function reconnectNow(): void {
  const connection = sharedLiveConnection();
  connection.reconnectNow();
  void connection.request('readWorkspaces', {}).then(() => connection.refreshRoom()).catch(() => undefined);
}
export function resetSharedLiveConnection(): void {
  shared?.dispose();
  shared = undefined;
}
