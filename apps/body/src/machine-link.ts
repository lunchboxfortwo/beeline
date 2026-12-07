import { HelperOverlayChannel } from './helper-overlay-channel.js';
import { randomUUID } from 'node:crypto';
import type { DaemonOperationMap, PostConnectorVaultInput } from '@beeline/api-contract/daemon';
import { helperVersion } from './helper-version.js';
import { unknownServerEventLogger } from './unknown-server-event.js';
import { setHelperErrorUser } from './sentry.js';
import { LiveLink, type LiveLinkTiming, type LiveSocketFactory } from './live-link.js';
import { answer } from './wait.js';

/** Subprotocol of the one socket a helper machine holds for all of its agents. */
export const MACHINE_SOCKET_PROTOCOL = 'beeline.machine.1';

export interface AgentChannelHandlers {
  /** The registration frame: the agent's own token and presence metadata. */
  registration: () => Record<string, unknown>;
  /** Registered (again): resubscribe and run every open wake. */
  onOpen: () => void;
  /** The registration or the whole socket ended. */
  onClose: () => void;
  onMessage: (event: Record<string, unknown>) => void;
  /** The server refused this agent; `agent_removed` is a settled removal. */
  onRefused?: (code: string) => void;
  onUpdateRequired: (minVersion: string) => void;
  /** Machine-owned metadata uses this registration's existing operation owner. */
  reportVault?: (report: Omit<PostConnectorVaultInput, 'agentId'>) => Promise<unknown>;
}

/** Agent identity and request correlation on the machine connection. Registration
 * metadata is immutable until the next handshake, never a capability lifecycle. */
export class AgentChannel {
  readonly overlay = new HelperOverlayChannel(
    (frame) => this.send(frame),
    () => this.isOpen(),
  );
  readonly #waiters = new Set<{ resolve: () => void; reject: (error: Error) => void }>();
  readonly #requests = new Map<
    string,
    {
      frame: Record<string, unknown>;
      sent: boolean;
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
    }
  >();
  readonly #openListeners = new Set<() => void>();
  #wanted = false;
  #registered = false;
  #registrationSent = false;
  #capabilities: Record<string, unknown> = {};
  /** Registration failure; cleared on socket close unless this channel is retired. */
  #ended: Error | undefined;
  #retired = false;
  constructor(
    private readonly machine: MachineLink,
    readonly agentId: string,
    private readonly handlers: AgentChannelHandlers,
  ) {}
  isOpen(): boolean {
    return this.#registered && this.machine.link.isOpen();
  }
  get reconnects(): number {
    return this.machine.link.reconnects;
  }
  usageAccountScope():
    | {
        origin: string;
        ownerId: string;
        generation: number;
        source: { connectionId: string; epoch: number };
      }
    | undefined {
    const c = this.#capabilities;
    return typeof c.usageOwnerId === 'string' &&
      typeof c.usageConnectionId === 'string' &&
      typeof c.usageConnectionEpoch === 'number'
      ? {
          origin: this.machine.origin,
          ownerId: c.usageOwnerId,
          generation: this.reconnects,
          source: { connectionId: c.usageConnectionId, epoch: c.usageConnectionEpoch },
        }
      : undefined;
  }
  async operationReady(): Promise<void> {
    if (this.isOpen()) return;
    // A refused or replaced registration is not retried on this socket.
    if (this.#ended) throw this.#ended;
    // Registration on a connection, or this channel's refusal, unregistration or retirement (D5).
    await answer<void>('Beeline server registration', [], ({ resolve, reject }) => {
      this.#waiters.add({ resolve: () => resolve(), reject });
      this.start();
    });
  }
  requestOperation<N extends keyof DaemonOperationMap>(
    operation: N,
    input: DaemonOperationMap[N]['input'],
    commandId?: string,
  ): Promise<DaemonOperationMap[N]['output']> {
    const requestId = randomUUID();
    const frame = { type: 'daemon-operation', requestId, operation, input, ...(commandId ? { commandId } : {}) };
    // The result for this requestId; refusal, unregistration, retirement or a
    // sent request's lost connection ends it (D5: unsent work waits for registration).
    return answer<DaemonOperationMap[N]['output']>(
      'Beeline server operation',
      [],
      ({ resolve, reject }) => {
        if (!this.isOpen() && this.#ended) {
          reject(this.#ended);
          return;
        }
        const pending = {
          frame,
          sent: false,
          resolve: (value: unknown) => resolve(value as DaemonOperationMap[N]['output']),
          reject,
        };
        this.#requests.set(requestId, pending);
        this.start();
        this.#dispatch(pending);
      },
    );
  }
  #dispatch(pending: { frame: Record<string, unknown>; sent: boolean }): void {
    if (!this.isOpen()) return;
    if (pending.sent) return;
    const input = { ...(pending.frame.input as Record<string, unknown>) };
    if (
      ['publishAgentUsageAccount', 'attachAgentUsageAccount'].includes(
        String(pending.frame.operation),
      )
    )
      input.source = this.usageAccountScope()?.source;
    if (pending.frame.operation === 'postAgentUsage' && input.usageSource)
      input.usageSource = {
        ...(input.usageSource as object),
        source: this.usageAccountScope()?.source,
      };
    pending.frame.input = input;
    // Mark before send: test transports and local adapters can answer inline.
    pending.sent = true;
    if (!this.send(pending.frame)) pending.sent = false;
  }
  onOpen(listener: () => void): () => void {
    this.#openListeners.add(listener);
    return () => this.#openListeners.delete(listener);
  }
  reconnect(): void {
    this.machine.link.reconnect();
  }
  start(): void {
    if (this.#wanted || this.#retired) return;
    this.#wanted = true;
    this.machine.want(this);
  }
  stop(): void {
    if (this.#retired) return;
    if (this.isOpen()) this.send({ type: 'unregister' });
    this.#wanted = false;
    this.retire();
    this.machine.unwant(this);
  }
  /**
   * This channel's lifetime is over (stopped, replaced, or its link retired
   * for an update): its work ends now, and later work on it is refused
   * instead of queueing for a registration that will never come.
   */
  retire(
    cause: Error & { code: string } = Object.assign(new Error('Agent runtime ended'), {
      code: 'runtime_ended',
    }),
  ): void {
    // Sent work gets "<cause>; outcome unknown"; waiters and unsent work get the cause.
    this.#retired = true;
    this.#end(cause);
    this.socketClosed(cause);
  }
  send(frame: Record<string, unknown>): boolean {
    return this.isOpen() && this.machine.send({ ...frame, agentId: this.agentId });
  }
  reportVault(report: Omit<PostConnectorVaultInput, 'agentId'>): Promise<unknown> | undefined {
    return this.handlers.reportVault?.(report);
  }
  requireUpdate(minVersion: string): void {
    this.machine.link.requireUpdate(minVersion);
  }
  registration(): Record<string, unknown> | undefined {
    if (this.#retired || !this.#wanted || this.#registered || this.#registrationSent) return;
    this.#registrationSent = true;
    return {
      ...this.handlers.registration(),
      agentId: this.agentId,
      overlayV1: true,
      usageAccountV1: true,
      queueV1: true,
      daemonOperationsV1: true,
    };
  }
  receive(event: Record<string, unknown>): void {
    if (this.#retired) return;
    if (event.type === 'registered') {
      if (!this.#wanted || this.#registered) return;
      this.#registered = true;
      this.#ended = undefined;
      this.#capabilities = (event.capabilities as Record<string, unknown>) ?? {};
      const c = this.#capabilities;
      if (typeof c.ownerId === 'string') setHelperErrorUser(c.ownerId);
      this.overlay.negotiate(c.overlayV1 === true);
      for (const pending of this.#requests.values()) this.#dispatch(pending);
      for (const waiter of this.#waiters) waiter.resolve();
      this.#waiters.clear();
      this.handlers.onOpen();
      this.machine.registered();
      for (const listener of [...this.#openListeners]) listener();
      return;
    }
    if (event.type === 'register-refused') {
      const code = String(event.code);
      this.handlers.onRefused?.(code);
      // A refusal never replaces the machine connection, but nothing registers
      // this agent again on it: its waiting work ends now with the code.
      this.#end(Object.assign(new Error(`Agent registration refused: ${code}`), { code }));
      return;
    }
    if (event.type === 'unregistered') {
      // A newer connection owns this agent; this socket never answers its work.
      const reason = typeof event.reason === 'string' ? event.reason : 'unregistered';
      const cause = Object.assign(new Error(`Agent registration ended: ${reason}`), {
        code: 'unregistered',
      });
      this.socketClosed(cause);
      this.#end(cause);
      return;
    }
    if (event.type === 'daemon-operation-result' && typeof event.requestId === 'string') {
      const pending = this.#requests.get(event.requestId);
      if (!pending) return;
      this.#requests.delete(event.requestId);
      if (typeof event.error === 'string') {
        const code = refusalCode(event.error, event.reason);
        pending.reject(Object.assign(new Error(code), { status: event.status, code, retryAfter: event.retryAfter }));
      }
      else {
        const input = pending.frame.input as Record<string, unknown>;
        if (
          pending.frame.operation === 'installConnector' &&
          typeof input.connectorId === 'string' &&
          input.connectorId.startsWith('squire:')
        )
          this.machine.squireInstalled();
        pending.resolve(event.result);
      }
      this.send({ type: 'request-ack', requestId: event.requestId });
      return;
    }
    if (this.#registered && !this.overlay.receive(event)) this.handlers.onMessage(event);
  }
  /** Unsent work is refused with the cause; sent work has no answer coming, so its outcome is unknown. */
  #end(cause: Error & { code: string }): void {
    this.#ended = cause;
    for (const waiter of this.#waiters) waiter.reject(cause);
    this.#waiters.clear();
    for (const [requestId, pending] of this.#requests) {
      this.#requests.delete(requestId);
      pending.reject(
        pending.sent
          ? Object.assign(new Error(`${cause.message}; outcome unknown`), { code: cause.code })
          : cause,
      );
    }
  }
  socketClosed(
    cause = Object.assign(new Error('Agent connection closed'), { code: 'connection_closed' }),
  ): void {
    const registered = this.#registered;
    this.#registered = false;
    this.#registrationSent = false;
    // A plain close lets a refused registration try again; a retirement stays.
    if (!this.#retired) this.#ended = undefined;
    this.overlay.suspend();
    for (const [requestId, pending] of this.#requests) {
      if (!pending.sent) continue;
      this.#requests.delete(requestId);
      pending.reject(
        Object.assign(new Error(`${cause.message}; outcome unknown`), { code: cause.code }),
      );
    }
    if (registered) this.handlers.onClose();
  }
  broadcast(event: Record<string, unknown>): void {
    this.handlers.onMessage(event);
  }
  updateRequired(minVersion: string): void {
    this.handlers.onUpdateRequired(minVersion);
  }
}

/**
 * The helper machine's one socket. Every agent the process hosts is an
 * `AgentChannel` on it; the socket opens while any agent wants it.
 */
export class MachineLink {
  readonly #logUnknown = unknownServerEventLogger('machine-link');
  readonly link: LiveLink;
  readonly #channels = new Map<string, AgentChannel>();
  #identity: { releaseVersion: string; sourceSha?: string } = { releaseVersion: 'v0.0.0' };
  #reconciledOnSocket = false;
  #terminalCause: (Error & { code: string }) | undefined;
  #pendingRelease: Record<string, unknown> | undefined;
  #vaultSnapshot: { content?: string } = {};
  #vaultRefresh: Promise<void> | undefined;
  #vaultRefreshRequested = false;
  #machineChallenge: string | undefined;

  constructor(
    private readonly options: {
      baseUrl: string;
      factory?: LiveSocketFactory;
      timing?: Partial<LiveLinkTiming>;
      onRegistered?: () => void;
      subscribeResume?: (listener: () => void) => () => void;
      readVault?: (
        agentId: string,
        githubReference?: string,
      ) => Promise<Omit<PostConnectorVaultInput, 'agentId'>>;
      log?: (message: string) => void;
    },
  ) {
    this.link = new LiveLink({
      url: () => this.#url(),
      protocols: () => [MACHINE_SOCKET_PROTOCOL],
      factory: options.factory,
      subscribeResume: options.subscribeResume,
      timing: options.timing,
      onOpen: () => {
        this.#reconciledOnSocket = false;
        this.#pendingRelease = undefined;
        this.#register();
      },
      onMessage: (data) => this.#message(data),
      onClose: () => {
        this.#machineChallenge = undefined;
        this.#reconciledOnSocket = false;
        this.#pendingRelease = undefined;
        for (const channel of this.#channels.values()) channel.socketClosed();
      },
      onUpdateRequired: (minVersion) => {
        // The link stops for good: its work ends now rather than waiting for a registration.
        this.#terminalCause = Object.assign(new Error('Helper update required'), {
          code: 'update_required',
        });
        for (const channel of [...this.#channels.values()]) {
          channel.retire(this.#terminalCause);
          channel.updateRequired(minVersion);
        }
      },
    });
  }

  get origin(): string {
    return new URL(this.options.baseUrl).origin;
  }

  setHelperIdentity(identity: { releaseVersion?: string; sourceSha?: string }): void {
    this.#identity = {
      releaseVersion: helperVersion(identity.releaseVersion),
      ...(identity.sourceSha ? { sourceSha: identity.sourceSha } : {}),
    };
  }

  /** The first accepted registration follows the server's cached release frame. */
  registered(): void {
    if (this.#reconciledOnSocket) return;
    this.#reconciledOnSocket = true;
    void this.refreshVault();
    this.options.onRegistered?.();
    if (this.#pendingRelease) {
      const release = this.#pendingRelease;
      this.#pendingRelease = undefined;
      this.#broadcast(release);
    }
  }

  /** Re-pair replaces server state even when the broker's keys are unchanged.
   * Keep an in-flight observation in its old cache so its ack cannot undo this. */
  squireInstalled(): void {
    this.#vaultSnapshot = {};
  }

  /** One observation at a time for the whole machine, including reconnects. */
  #githubReference?: string;
  refreshVault(githubReference?: string): Promise<void> {
    if (githubReference) this.#githubReference = githubReference;
    if (!this.options.readVault) return Promise.resolve();
    this.#vaultRefreshRequested = true;
    this.#vaultRefresh ??= this.#drainVaultRefreshes().finally(() => {
      this.#vaultRefresh = undefined;
    });
    return this.#vaultRefresh;
  }

  async #drainVaultRefreshes(): Promise<void> {
    // A real vault event during a slow read/write must not be lost. Only
    // callers request another observation; a failure never requests one.
    while (this.#vaultRefreshRequested) {
      this.#vaultRefreshRequested = false;
      const githubReference = this.#githubReference;
      this.#githubReference = undefined;
      await this.#reportVault(githubReference);
    }
  }

  async #reportVault(githubReference?: string): Promise<void> {
    const channel = [...this.#channels.values()].find((channel) => channel.isOpen());
    if (!channel) return;
    const snapshot = this.#vaultSnapshot;
    try {
      const report = await this.options.readVault!(channel.agentId, githubReference);
      // The list and host/field sets have no ordering semantics.
      const content = JSON.stringify({
        ...report,
        connections: report.connections
          .map((item) => ({
            ...item,
            fieldNames: [...item.fieldNames].sort(),
            allowedHosts: [...item.allowedHosts].sort(),
            ...(item.loginHosts ? { loginHosts: [...item.loginHosts].sort() } : {}),
          }))
          .sort((a, b) => a.reference.localeCompare(b.reference)),
      });
      if (content === snapshot.content) return;
      const current = [...this.#channels.values()].find((channel) => channel.isOpen());
      if (!current) return;
      const sent = current.reportVault(report);
      if (!sent) return;
      await sent;
      snapshot.content = content;
    } catch (error) {
      // A failed observation/delivery preserves the last broker verdict.
      this.options.log?.(
        `Squire machine report unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** A later channel for the same agent (an in-process restart) replaces the earlier one. */
  attach(agentId: string, handlers: AgentChannelHandlers): AgentChannel {
    const channel = new AgentChannel(this, agentId, handlers);
    if (this.#terminalCause) channel.retire(this.#terminalCause);
    return channel;
  }

  /** @internal */
  want(channel: AgentChannel): void {
    if (this.#terminalCause) {
      channel.retire(this.#terminalCause);
      return;
    }
    const previous = this.#channels.get(channel.agentId);
    this.#channels.set(channel.agentId, channel);
    if (previous && previous !== channel) previous.retire();
    if (this.link.isOpen()) this.#register();
    else this.link.start();
  }

  /** @internal */
  unwant(channel: AgentChannel): void {
    if (this.#channels.get(channel.agentId) === channel) this.#channels.delete(channel.agentId);
    if (!this.#channels.size) this.link.stop();
  }

  send(frame: Record<string, unknown>): boolean {
    return this.link.send(JSON.stringify(frame));
  }
  #register(): void {
    const agents = [...this.#channels.values()].flatMap((channel) => {
      const frame = channel.registration();
      return frame ? [frame] : [];
    });
    if (agents.length) this.send({ type: 'register-machine', agents });
  }

  stop(forUpdate = false): void {
    for (const channel of this.#channels.values()) channel.retire();
    this.#channels.clear();
    this.link.stop(forUpdate);
  }

  #url(): string {
    const liveUrl = new URL('/v1/phone/live', this.options.baseUrl);
    liveUrl.protocol = liveUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    liveUrl.searchParams.set('helperVersion', this.#identity.releaseVersion);
    if (this.#identity.sourceSha) liveUrl.searchParams.set('sourceSha', this.#identity.sourceSha);
    return liveUrl.toString();
  }

  #message(data: string): void {
    let value: unknown;
    try {
      value = JSON.parse(data);
    } catch {
      return;
    }
    if (!value || typeof value !== 'object') return;
    const event = value as Record<string, unknown>;
    // Machine-wide events take precedence over legacy or stray agent tags.
    if (event.type === 'force-update') {
      if (typeof event.minVersion === 'string') this.link.requireUpdate(event.minVersion);
      return;
    }
    if (event.type === 'helper-release') {
      if (!this.#reconciledOnSocket) this.#pendingRelease = event;
      else this.#broadcast(event);
      return;
    }
    if (event.type === 'registered-machine' && Array.isArray(event.agents)) {
      for (const agent of event.agents)
        if (agent && typeof agent === 'object' && typeof agent.agentId === 'string')
          this.#channels.get(agent.agentId)?.receive(agent);
      return;
    }
    if (typeof event.agentId === 'string' && event.agentId.length > 0) {
      this.#channels.get(event.agentId)?.receive(event);
      return;
    }
    // Agents sign this socket's challenge in their machine report; nothing else in hello authorizes.
    if (event.type === 'hello') this.#machineChallenge = typeof event.machineChallenge === 'string' ? event.machineChallenge : undefined;
    if (event.type !== 'hello' && event.type !== 'force-update') this.#logUnknown(event.type);
  }

  /** The current socket's machine challenge, from its hello. */
  machineChallenge(): string | undefined {
    return this.#machineChallenge;
  }

  #broadcast(event: Record<string, unknown>): void {
    for (const channel of this.#channels.values()) channel.broadcast(event);
  }
}

/** The server keeps the bare code for older helpers and puts the full refusal in `reason`. */
export function refusalCode(error: string, reason: unknown): string {
  return typeof reason === 'string' && reason.startsWith(error) ? reason : error;
}
