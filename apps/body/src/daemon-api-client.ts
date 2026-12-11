import {
  isAgentCommand,
  type AgentCommand,
  type AgentPlaceReset,
  type AgentSignInFrame,
  type DaemonOperationMap,
} from '@beeline/api-contract/daemon';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { agentSignInFrame } from './agent-sign-in.js';
import { postChangedAgentUsage } from './helper-usage-binding.js';
import { invalidateUsageAccountAttachment } from './helper-usage-publisher.js';
import { helperVersion, helperVersionHeader } from './helper-version.js';
import {
  retryAfterMs,
  type LiveLink,
  type LiveLinkTiming,
  type LiveSocketFactory,
} from './live-link.js';
import { MachineLink, type AgentChannel } from './machine-link.js';
import {
  readRuntimeRecord,
  runtimeDirectory,
  writeRuntimeRecord,
  type AgentRuntimeRecord,
} from './runtime.js';
import { renewSquireShareOnViewerActivity } from './squire-share-renewals.js';
import { unknownServerEventLogger } from './unknown-server-event.js';
import { ask } from './wait.js';

type Input<Name extends keyof DaemonOperationMap> = DaemonOperationMap[Name]['input'];
type Output<Name extends keyof DaemonOperationMap> = DaemonOperationMap[Name]['output'];

/** Membership / corner set change pushed on the daemon live socket. */
export type RoomMembershipChange = {
  readonly roomId?: string;
  readonly parentRoomId?: string;
  /** The corner's opener, carried by the same row that announces the corner. */
  readonly openedBy?: string;
  /** The named Room/corner is already archived, so nothing is started for it. */
  readonly archived?: boolean;
  readonly removed?: boolean;
  readonly repositoryChanged?: boolean;
};

export type DaemonFetch = typeof fetch;
export type DaemonWebSocketFactory = LiveSocketFactory;

export class DaemonApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
    /** The server's machine-readable refusal code, `request_failed` if none. */
    readonly code: string = 'request_failed',
    readonly retryAfterMs?: number,
    readonly minVersion?: string,
  ) {
    super(message);
    this.name = 'DaemonApiError';
  }
}

/** The server's one settled answer that this agent no longer exists. */
export const AGENT_REMOVED_CODE = 'agent_removed';

/**
 * Whether the server has definitively said this agent was removed.
 *
 * Nothing else may stand in for it. A refused connection, a timeout, a 5xx,
 * an ordinary 401 from a token that could still be restored — every one of
 * those is uncertainty, and a helper that tore itself down on uncertainty
 * would delete a working runtime the first time the server hiccuped. Only a
 * 403 carrying `agent_removed`, which the server answers exactly when the
 * presented token is revoked AND its agent holds no live membership at all,
 * is proof.
 */
export function isAgentRemovedError(error: unknown): boolean {
  return (
    error instanceof DaemonApiError && error.status === 403 && error.code === AGENT_REMOVED_CODE
  );
}

function membershipChange(event: Record<string, unknown>): RoomMembershipChange {
  return {
    ...(typeof event.roomId === 'string' && event.roomId ? { roomId: event.roomId } : {}),
    ...(typeof event.parentRoomId === 'string' ? { parentRoomId: event.parentRoomId } : {}),
    ...(typeof event.openedBy === 'string' ? { openedBy: event.openedBy } : {}),
    ...(event.archived === true ? { archived: true } : {}),
    ...(event.removed === true ? { removed: true } : {}),
    ...(event.repositoryChanged === true ? { repositoryChanged: true } : {}),
  };
}

function endpoint(origin: string, path: string): string {
  return new URL(path, `${origin}/`).toString();
}

async function responseError(response: Response): Promise<DaemonApiError> {
  let code = 'request_failed';
  let minVersion: string | undefined;
  try {
    const value = (await response.json()) as { error?: unknown; minVersion?: unknown };
    if (typeof value.error === 'string' && value.error) code = value.error;
    if (typeof value.minVersion === 'string') minVersion = value.minVersion;
  } catch {
    // Bodies are deliberately not reflected: they can contain operator data.
  }
  return new DaemonApiError(
    `monolith daemon request failed (${response.status}: ${code})`,
    response.status,
    response.status === 408 || response.status === 429 || response.status >= 500,
    code,
    retryAfterMs(response.headers.get('retry-after')),
    minVersion,
  );
}

const DAEMON_LIVE_EVENT_TYPES = new Set<unknown>([
  'share-viewer-activity',
  'vault-save',
  'helper-release',
  'rooms-changed',
  'discovery-wake',
  'corner-complete',
  'connector-assignment',
  'usage-refresh',
  'model-catalog-check',
  'agent-sign-in',
  'config-changed',
  'commands',
]);

/** Typed client for the complete named daemon operation contract. */
export class DaemonApiClient {
  /** Only the one-shot Git credential reader selects this exact HTTP read.
   * It must never register a second execution owner for the parent agent. */
  #repositoryCredentialRoom: string | undefined;

  static async readRepositoryCredential(
    configPath: string,
    roomId: string,
    fetchImpl?: DaemonFetch,
    write = false,
  ): Promise<Output<'getRoomGitHubToken'>> {
    const runtime = await readRuntimeRecord(configPath);
    if (
      resolve(configPath) !==
      resolve(runtimeDirectory(runtime.supervisorRoot, runtime.agent.publicKey), 'runtime.json')
    )
      throw new Error('refusing repository credential read outside canonical runtime path');
    const transport = runtime.transport;
    if (!transport?.daemonToken)
      throw new Error('thread-read-token requires an activated monolith transport');
    const client = new DaemonApiClient(
      transport.baseUrl,
      transport.daemonToken,
      runtime.agent.publicKey,
      fetchImpl,
    );
    client.#repositoryCredentialRoom = roomId;
    return client.execute('getRoomGitHubToken', { roomId, ...(write ? { write: true } : {}) });
  }

  private readonly logUnknownLiveEvent = unknownServerEventLogger('daemon-live');
  private readonly presenceLifecycleId = randomUUID();
  /** This agent's registration on the machine's one live socket. */
  readonly #channel: AgentChannel;
  /** Features can observe negotiation and use the existing overlay owner, but
   * cannot obtain ordinary/turn/usage/activation request capabilities. */
  readonly channel: Readonly<Pick<AgentChannel, 'isOpen' | 'usageAccountScope' | 'overlay'>>;
  readonly #machine: MachineLink;
  private registrationRefusal?: DaemonApiError;
  private authorityRefusalListener?: (error: DaemonApiError) => void;
  private channelStateListener?: (connected: boolean, refusal?: string) => void;
  private inFlight = 0;
  private queueListener?: (
    commands: readonly AgentCommand[],
    completedCommandIds: readonly string[],
    stoppedCommandIds: readonly string[],
    resets: readonly AgentPlaceReset[],
  ) => void;
  private queueCommandIds: readonly string[] = [];
  private queueDemanded = false;
  private roomsChangedListener?: (event?: RoomMembershipChange) => void;
  private configChangedListener?: () => void;
  private connectorAssignmentListener?: () => void;
  private usageRefreshListener?: (requestId?: string) => void;
  private modelCatalogCheckListener?: () => void;
  private vaultSaveListener?: (frame: Record<string, unknown>) => void;
  private agentSignInListener?: (frame: AgentSignInFrame) => void;
  private cornerCompleteListener?: (roomId: string) => void;
  private helperReleaseListener?: (release: { version: string; sha: string }) => void;
  private forceUpdateListener?: (minVersion: string) => void;
  private helperIdentity: { releaseVersion: string; sourceSha?: string } = {
    releaseVersion: 'v0.0.0',
  };

  constructor(
    readonly baseUrl: string,
    private readonly daemonToken: string,
    readonly agentId: string,
    private readonly fetchImpl: DaemonFetch = fetch,
    webSocketFactory?: DaemonWebSocketFactory,
    linkTiming?: Partial<LiveLinkTiming>,
    /** The process's shared machine socket; a standalone client opens its own. */
    machine?: MachineLink,
  ) {
    this.#machine =
      machine ??
      new MachineLink({
        baseUrl,
        factory: webSocketFactory,
        timing: linkTiming,
      });
    this.#channel = this.#machine.attach(agentId, {
      registration: () => ({
        token: this.daemonToken,
        lifecycleId: this.presenceLifecycleId,
        releaseVersion: this.helperIdentity.releaseVersion,
        ...(this.helperIdentity.sourceSha ? { sourceSha: this.helperIdentity.sourceSha } : {}),
      }),
      onOpen: () => {
        this.liveOpened();
        this.channelStateListener?.(true);
      },
      onMessage: (event) => this.liveMessage(event),
      onClose: () => {
        this.channelStateListener?.(false);
      },
      // Registration uses the same settled retirement check as HTTP. Preserve
      // that proof even after socket selection prohibits HTTP fallback.
      onRefused: (code) => {
        if (code === AGENT_REMOVED_CODE) {
          this.registrationRefusal = new DaemonApiError(
            'Agent removed',
            403,
            false,
            AGENT_REMOVED_CODE,
          );
          this.roomsChangedListener?.();
        } else this.channelStateListener?.(false, code);
      },
      onUpdateRequired: (minVersion) => this.forceUpdateListener?.(minVersion),
      reportVault: (report) =>
        this.execute('postConnectorVault', { ...report, agentId: this.agentId }),
    });
    this.channel = this.#channel;
  }

  /** Refresh the shared machine observation after an explicit local vault event. */
  refreshMachineVault(githubReference?: string): Promise<void> {
    return this.#machine.refreshVault(githubReference);
  }

  /** The machine socket under this agent's registration. */
  get link(): Pick<LiveLink, 'state' | 'isOpen' | 'reconnects'> {
    return this.#machine.link;
  }

  /** Connection material for the daemon-owned MCP proxy and corner credentials. */
  connection(): { baseUrl: string; daemonToken: string; agentId: string; helperVersion: string } {
    return {
      baseUrl: this.baseUrl,
      daemonToken: this.daemonToken,
      agentId: this.agentId,
      helperVersion: this.helperIdentity.releaseVersion,
    };
  }

  setHelperIdentity(identity: { releaseVersion?: string; sourceSha?: string }): void {
    this.helperIdentity = {
      releaseVersion: helperVersion(identity.releaseVersion),
      ...(identity.sourceSha ? { sourceSha: identity.sourceSha } : {}),
    };
    this.#machine.setHelperIdentity(identity);
  }

  setForceUpdateListener(listener: (minVersion: string) => void): void {
    this.forceUpdateListener = listener;
  }
  setAuthorityRefusalListener(listener: (error: DaemonApiError) => void): void {
    this.authorityRefusalListener = listener;
  }
  setChannelStateListener(listener: (connected: boolean, refusal?: string) => void): void {
    this.channelStateListener = listener;
  }

  metrics(): { inFlight: number } {
    return { inFlight: this.inFlight };
  }

  /** Called on every live socket open, after resubscription and the wakes. */
  onLiveOpen(listener: () => void): () => void {
    return this.#channel.onOpen(listener);
  }

  /** End an open connection so intake resumes through authenticated live open. */
  reconnectLive(): void {
    this.#channel.reconnect();
  }

  /** The one listener for this agent's queue: every undone item, oldest first. */
  setQueueListener(
    listener: (
      commands: readonly AgentCommand[],
      completedCommandIds: readonly string[],
      stoppedCommandIds: readonly string[],
      resets: readonly AgentPlaceReset[],
    ) => void,
  ): void {
    this.queueListener = listener;
  }

  /** Ask for this agent's queue on the machine socket, now and after every reconnect. */
  subscribeQueue(): void {
    this.queueDemanded = true;
    this.ensureLiveSocket();
    if (this.#channel.isOpen())
      this.#channel.send({ type: 'subscribe-queue', knownCommandIds: this.queueCommandIds });
  }

  /** Register the one listener invoked when the server reports this agent's
   * Room/corner memberships changed — a scoped event applies incrementally;
   * an unscoped wake (reconnect) still runs the recovery reconcile. */
  setRoomsChangedListener(listener: (event?: RoomMembershipChange) => void): void {
    this.roomsChangedListener = listener;
    this.ensureLiveSocket();
  }

  /** Register the one listener invoked when the server reports the agent's
   * model/effort selection changed — the wake that hot-restarts every
   * retained session (agent-wide; the event names no single Room). */
  setConfigChangedListener(listener: () => void): void {
    this.configChangedListener = listener;
  }

  /** Connect / pending_ops drain wake. Never a catalog. */
  setConnectorAssignmentListener(listener: () => void): void {
    this.connectorAssignmentListener = listener;
  }

  /** Retire idle sessions as a phone-side config change does (a harness just signed in). */
  emitConfigChanged(): void {
    this.configChangedListener?.();
  }

  /** One `@agent /login` step the agent's owner started in a Room. */
  setUsageRefreshListener(listener: (requestId?: string) => void): void {
    this.usageRefreshListener = listener;
  }

  /** The owner opened the model picker: re-probe only if the harness program changed. */
  setModelCatalogCheckListener(listener: () => void): void {
    this.modelCatalogCheckListener = listener;
  }

  setVaultSaveListener(listener: (frame: Record<string, unknown>) => void): void {
    this.vaultSaveListener = listener;
  }

  async answerVaultSave(attemptId: string, answer: object): Promise<void> {
    // This one-use vault relay answer has an attempt lifetime, not daemon
    // operation/turn authority. Only whitelisted metadata leaves the helper.
    await this.fetchImpl(endpoint(this.baseUrl, '/v1/vault-save/answer'), {
      method: 'POST',
      headers: { authorization: `Bearer ${this.daemonToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ attemptId, answer }),
      signal: undefined,
    });
  }

  setAgentSignInListener(listener: (frame: AgentSignInFrame) => void): void {
    this.agentSignInListener = listener;
  }

  /** corner-complete on the subscribed corner — close now, poll is recovery. */
  setCornerCompleteListener(listener: (roomId: string) => void): void {
    this.cornerCompleteListener = listener;
  }

  setHelperReleaseListener(listener: (release: { version: string; sha: string }) => void): void {
    this.helperReleaseListener = listener;
  }

  /** Leave the machine socket when this agent's runtime stops. */
  closeLive(): void {
    this.#channel.stop();
  }

  /** Join the existing registration wake; socket loss is not a turn failure. */
  waitForConnection(): Promise<void> {
    return this.#channel.operationReady();
  }

  async execute<Name extends keyof DaemonOperationMap>(
    name: Name,
    input: Input<Name>,
    commandId?: string,
  ): Promise<Output<Name>> {
    if (this.registrationRefusal) throw this.registrationRefusal;
    if (this.#repositoryCredentialRoom !== undefined) {
      if (
        name !== 'getRoomGitHubToken' ||
        (input as Input<'getRoomGitHubToken'>).roomId !== this.#repositoryCredentialRoom
      )
        throw new Error('Repository credential reader cannot dispatch another operation');
      return this.#requestHttp(name, input);
    }
    const candidate = input as Record<string, unknown>;
    if (typeof candidate.agentId === 'string' && candidate.agentId !== this.agentId) {
      throw new Error('daemon operation agentId does not match the runtime identity');
    }
    await this.#channel.operationReady();
    if (name === 'postAgentUsage' && candidate.usageSource === undefined)
      return postChangedAgentUsage(
        this,
        this.agentId,
        (input as Input<'postAgentUsage'>).usage,
      ) as Promise<Output<Name>>;
    this.inFlight++;
    try {
      const result = await this.#channel.requestOperation(name, input, commandId);
      if (name === 'postAgentUsage' && (input as Input<'postAgentUsage'>).usage?.spend) {
        const scope = this.#channel.usageAccountScope();
        if (scope) invalidateUsageAccountAttachment(scope.origin, scope.ownerId, this.agentId);
      }
      return result;
    } catch (error) {
      const failure = error as { status?: number; code?: string; retryAfter?: number };
      const status = failure.status ?? 503;
      const refusal = new DaemonApiError(
        error instanceof Error ? error.message : 'Machine operation refused',
        status,
        status === 408 || status === 429 || status >= 500,
        failure.code,
        typeof failure.retryAfter === 'number' ? failure.retryAfter * 1000 : undefined,
      );
      if (status === 401) this.authorityRefusalListener?.(refusal);
      throw refusal;
    } finally {
      this.inFlight--;
    }
  }

  /** The explicit one-shot repository credential read cannot register another
   * machine owner. Every ordinary runtime operation uses the live connection. */
  async #requestHttp<Name extends keyof DaemonOperationMap>(
    name: Name,
    input: Input<Name>,
  ): Promise<Output<Name>> {
    const repositoryCredential =
      name === 'getRoomGitHubToken' &&
      this.#repositoryCredentialRoom !== undefined &&
      (input as Input<'getRoomGitHubToken'>).roomId === this.#repositoryCredentialRoom;
    if (!repositoryCredential)
      throw new Error('HTTP daemon operation requires bootstrap or a registered old server');
    this.inFlight += 1;
    try {
      const response = await ask(
        {
          url: endpoint(this.baseUrl, `/v1/daemon/operations/${String(name)}`),
          fetch: this.fetchImpl,
        },
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.daemonToken}`,
            'content-type': 'application/json',
            ...helperVersionHeader(this.helperIdentity.releaseVersion),
          },
          body: JSON.stringify(input),
        },
      );
      if (!response.ok) {
        const error = await responseError(response);
        if (error.status === 401) this.authorityRefusalListener?.(error);
        if (error.status === 426 && error.code === 'update_required' && error.minVersion)
          this.#channel.requireUpdate(error.minVersion);
        throw error;
      }
      return (await response.json()) as Output<Name>;
    } finally {
      this.inFlight -= 1;
    }
  }

  private ensureLiveSocket(): void {
    if (this.queueDemanded || this.roomsChangedListener) this.#channel.start();
  }

  private liveOpened(): void {
    if (this.queueDemanded)
      this.#channel.send({ type: 'subscribe-queue', knownCommandIds: this.queueCommandIds });
    // Every wake on this socket is fire-and-forget: a membership written, or
    // a Connect tapped, while this socket was connecting (or between
    // reconnects) never replays its frame. Treat every open as both wakes,
    // so the reconciliation and the drain still reach them.
    this.roomsChangedListener?.();
    this.connectorAssignmentListener?.();
  }

  private liveMessage(event: Record<string, unknown>): void {
    if (event.type === 'share-viewer-activity' && typeof event.sessionId === 'string') {
      renewSquireShareOnViewerActivity(event.sessionId);
      return;
    }
    if (event.type === 'vault-save') {
      this.vaultSaveListener?.(event);
      return;
    }
    if (
      event.type === 'helper-release' &&
      typeof event.version === 'string' &&
      typeof event.sha === 'string'
    ) {
      this.helperReleaseListener?.({ version: event.version, sha: event.sha });
      return;
    }
    if (event.type === 'rooms-changed') {
      this.roomsChangedListener?.(membershipChange(event));
      return;
    }
    if (
      event.type === 'discovery-wake' &&
      (event.reason === 'listener-resync' || event.reason === 'database-recovered')
    ) {
      this.roomsChangedListener?.();
      return;
    }
    if (event.type === 'corner-complete' && typeof event.roomId === 'string') {
      this.cornerCompleteListener?.(event.roomId);
      return;
    }
    if (event.type === 'connector-assignment') {
      this.connectorAssignmentListener?.();
      return;
    }
    if (event.type === 'usage-refresh') {
      this.usageRefreshListener?.(
        typeof event.requestId === 'string' && /^[0-9a-f-]{36}$/.test(event.requestId)
          ? event.requestId
          : undefined,
      );
      return;
    }
    if (event.type === 'model-catalog-check') {
      this.modelCatalogCheckListener?.();
      return;
    }
    if (event.type === 'agent-sign-in') {
      const frame = agentSignInFrame(event);
      if (frame) this.agentSignInListener?.(frame);
      if (
        event.step === 'result' &&
        event.outcome === 'signed-in' &&
        typeof event.attemptId === 'string' &&
        event.attemptId
      )
        this.configChangedListener?.();
      return;
    }
    if (event.type === 'config-changed') {
      this.configChangedListener?.();
      return;
    }
    if (event.type === 'commands' && typeof event.error === 'string') {
      // A failed queue read is answered by reading it again on a fresh registration.
      this.reconnectLive();
      return;
    }
    if (event.type === 'commands' && event.commandProtocol === 2 && Array.isArray(event.commands)) {
      if (typeof event.agentId === 'string' && event.agentId !== this.agentId) return;
      const commands = event.commands.filter(
        (command): command is AgentCommand =>
          isAgentCommand(command) && command.agentId === this.agentId,
      );
      const completed = Array.isArray(event.completedCommandIds)
        ? event.completedCommandIds.filter((id): id is string => typeof id === 'string')
        : [];
      const stopped = Array.isArray(event.stoppedCommandIds)
        ? event.stoppedCommandIds.filter((id): id is string => typeof id === 'string')
        : [];
      const resets = Array.isArray(event.resets)
        ? event.resets.filter((reset): reset is AgentPlaceReset =>
            typeof reset?.roomId === 'string' && typeof reset.id === 'string' && /^[a-f0-9]{64}$/.test(reset.id))
        : [];
      this.queueCommandIds = commands.map((command) => command.id);
      this.queueListener?.(commands, completed, stopped, resets);
      return;
    }
    if (!DAEMON_LIVE_EVENT_TYPES.has(event.type)) this.logUnknownLiveEvent(event.type);
  }
}

export interface ActivatedDaemonTransport {
  runtime: AgentRuntimeRecord;
  client: DaemonApiClient;
}

/**
 * Promote a staged one-use exchange token and persist the opaque daemon token
 * before any daemon operation runs. Re-entry with an already-promoted record
 * performs no exchange and is safe across daemon restarts.
 */
export async function activateDaemonTransport(
  path: string,
  fetchImpl: DaemonFetch = fetch,
  machine?: MachineLink,
): Promise<ActivatedDaemonTransport | undefined> {
  const runtime = await readRuntimeRecord(path);
  const expectedPath = resolve(
    runtimeDirectory(runtime.supervisorRoot, runtime.agent.publicKey),
    'runtime.json',
  );
  if (resolve(path) !== expectedPath) {
    throw new Error(`refusing daemon token exchange outside canonical runtime path: ${path}`);
  }
  const transport = runtime.transport;
  if (!transport) return undefined;
  if ('daemonToken' in transport && transport.daemonToken) {
    return {
      runtime,
      client: new DaemonApiClient(
        transport.baseUrl,
        transport.daemonToken,
        runtime.agent.publicKey,
        fetchImpl,
        undefined,
        undefined,
        machine,
      ),
    };
  }

  const response = await fetchImpl(endpoint(transport.baseUrl, '/v1/auth/daemon/exchange'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ exchangeToken: transport.exchangeToken }),
  });
  if (!response.ok) throw await responseError(response);
  const result = (await response.json()) as { daemonToken?: unknown; agentId?: unknown };
  if (
    typeof result.daemonToken !== 'string' ||
    !/^bdt_[A-Za-z0-9_-]{43}$/.test(result.daemonToken) ||
    result.agentId !== runtime.agent.publicKey
  ) {
    throw new Error('daemon token exchange returned an invalid runtime identity');
  }
  const promoted: AgentRuntimeRecord = {
    ...runtime,
    transport: {
      kind: 'monolith',
      baseUrl: transport.baseUrl,
      daemonToken: result.daemonToken,
    },
  };
  await writeRuntimeRecord(promoted);
  return {
    runtime: promoted,
    client: new DaemonApiClient(
      transport.baseUrl,
      result.daemonToken,
      runtime.agent.publicKey,
      fetchImpl,
      undefined,
      undefined,
      machine,
    ),
  };
}
