import { commandLogField, helperReadRetryAfter, refusalBody } from './helper-requests.js';
import type { DaemonOperationMap } from '@beeline/api-contract/daemon';
import { randomUUID } from 'node:crypto';
import type { TokenAuth } from './auth.js';
import type { ConnectionPresence } from './connection-presence.js';
import { DAEMON_OPERATION_NAMES,type DaemonService } from './daemon-service.js';
import type { SqlDatabase } from './database.js';
import { isTransientDatabaseConnectionError } from './database.js';
import { HelperOverlayCoalescer,helperOverlayEnabled,subscribeHelperOverlayDemand } from './helper-overlay.js';
import { helperUsageEnabled } from './helper-usage.js';
import { stoppedAnsweredCommandIds } from './agent-turn-end.js';
import type { HelperVersionGate } from './helper-version-gate.js';
import type { LiveHub } from './live.js';
import { MachineRequestResults } from './machine-request-results.js';
import type { PhoneService } from './phone-service.js';
import type { ReleaseNotifier } from './release-notify.js';
import type { VaultSaveRelay } from './vault-save-relay.js';


export interface DaemonLiveDependencies {
  readonly vaultSaveRelay?: VaultSaveRelay;
  readonly auth: TokenAuth;
  readonly phone: PhoneService;
  readonly daemon: DaemonService;
  readonly live: LiveHub;
  readonly database: SqlDatabase;
  readonly connectionPresence?: ConnectionPresence;
  readonly releaseNotify?: ReleaseNotifier;
  readonly helperVersionGate: HelperVersionGate;
  readonly acquireLiveDbTask: () => Promise<() => void>;
  readonly errors: { database: number; invalid: number; internal: number; overload: number };
  readonly counters: { helperVersionRefusals: number; helperForceUpdates: number };
  readonly registry: DaemonConnectionRegistry;
  readonly operationErrorStatus?: (error: unknown) => number;
  /** True while this server is shutting down: its connections stay held for the successor. */
  readonly shuttingDown: () => boolean;
}

function isRetryableLiveError(error: unknown): boolean {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return isTransientDatabaseConnectionError(error) || code === '57014' || code === '53300';
}

/**
 * Newest connection wins, per agent, across old per-agent sockets and machine
 * registrations on this server. Across server instances the connection epoch
 * decides: an instance drops its own session once it learns of a newer epoch.
 */
export class DaemonConnectionRegistry {
  readonly #sessions = new Map<string, DaemonAgentSession>();
  readonly #newestEpoch = new Map<string, number>();

  claim(session: DaemonAgentSession): void {
    const previous = this.#sessions.get(session.agentId);
    this.#sessions.set(session.agentId, session);
    if (previous && previous !== session) previous.evict('replaced');
  }

  release(session: DaemonAgentSession): void {
    if (this.#sessions.get(session.agentId) === session) this.#sessions.delete(session.agentId);
  }

  /** Some instance accepted connection `epoch` for this agent. */
  observeEpoch(agentId: string, epoch: number): void {
    if (epoch > (this.#newestEpoch.get(agentId) ?? 0)) this.#newestEpoch.set(agentId, epoch);
    this.#settle(agentId);
  }

  /** This instance's session learned its own epoch. */
  settled(session: DaemonAgentSession): void {
    this.#settle(session.agentId);
  }

  #settle(agentId: string): void {
    const session = this.#sessions.get(agentId);
    const newest = this.#newestEpoch.get(agentId) ?? 0;
    if (session?.epoch !== undefined && session.epoch < newest) session.evict('replaced');
    // Only the newest epoch matters; forget it once no session can be older.
    if (!session) this.#newestEpoch.delete(agentId);
  }
}

/** How a session reaches its helper: a whole old socket, or one registration on a machine socket. */
export interface DaemonSessionTransport {
  send(event: Record<string, unknown>): void;
  isOpen(): boolean;
  /** Ends this agent's session: an old socket closes; a registration is dropped. */
  drop(code: number, reason: string): void;
}

/**
 * One agent's live session: authorization, its queue push, wakes and its own
 * bounded task queue. A machine socket holds one per registered agent, so one
 * agent's overload or failure drops only its own.
 */
export class DaemonAgentSession {
  readonly connectionId = randomUUID();
  epoch: number | undefined;
  readonly #wakeReleases: Array<() => void> = [];
  #tail = Promise.resolve();
  #closed = false;
  readonly #closedSignal = new AbortController();
  #claimed = false;
  #forUpdate = false;
  readonly #projections = new Set<Promise<unknown>>();

  readonly #overlayReleases=new Map<string,()=>void>();
  readonly #overlayCoalescer: HelperOverlayCoalescer;
  usageOwnerId:string|undefined; machineChallenge:string|undefined;
  get usageAccountV1():boolean{return this.presence.usageAccountV1===true&&helperUsageEnabled()&&this.usageOwnerId!==undefined&&this.epoch!==undefined;}
  get overlayV1():boolean{return this.presence.overlayV1===true&&helperOverlayEnabled()&&this.epoch!==undefined;}
  /** Places this agent's queue has named; their room-level wakes reach its helper. */
  readonly #places = new Set<string>();
  #queueSubscribed = false;
  #queuePushing = false;
  #queueRequested = false;
  #queueCommandIds = new Set<string>();

  constructor(
    private readonly deps: DaemonLiveDependencies,
    readonly agentId: string,
    private readonly transport: DaemonSessionTransport,
    private readonly presence: {
      lifecycleId?: string;
      releaseVersion?: string;
      sourceSha?: string;
      available?: boolean;
      overlayV1?: boolean;
      usageAccountV1?:boolean;
      queueV1?:boolean;
      daemonOperationsV1?:boolean;
    } = {},
  ) {
    const { live, database } = deps;
    this.#overlayCoalescer = new HelperOverlayCoalescer(
      database,
      agentId,
      () => (this.epoch === undefined ? undefined : { connectionId: this.connectionId, epoch: this.epoch }),
      (event) => {
        if (!this.#closed) {
          const localEvent = { ...event, localOrigin: true as const };
          live.publish(localEvent);
        }
      },
    );
    this.#wakeReleases.push(deps.vaultSaveRelay?.attach(agentId, frame => {
      if (!transport.isOpen()) return false;
      transport.send(frame);
      return true;
    }) ?? (() => {}));
    // A fresh Room (or any Room/corner membership change) inserts a
    // `memberships` row whose live notification is Room-scoped — a Room this
    // daemon has never heard of, so it holds no socket subscription for it.
    // Deliver an agent-directed wake instead so discovery starts now.
    this.#wakeReleases.push(
      live.subscribeAll((event) => {
        if (event.type === 'usage-refresh') {
          if (event.agentId === agentId && transport.isOpen())
            transport.send({ type: 'usage-refresh', ...(event.requestId ? { requestId: event.requestId } : {}) });
          return;
        }
        if (event.type === 'model-catalog-check') {
          if (event.agentId === agentId && transport.isOpen()) transport.send({ type: 'model-catalog-check' });
          return;
        }
        if (event.type === 'agent-sign-in') {
          // Only this agent's own helper hears its sign-in steps; the
          // link/result answers stay on the server for the waiting phone.
          if (event.agentId !== agentId || !transport.isOpen()) return;
          if (event.step === 'start')
            transport.send({
              type: 'agent-sign-in',
              step: 'start',
              attemptId: event.attemptId,
              cardId: event.cardId,
            });
          else if (event.step === 'code')
            transport.send({
              type: 'agent-sign-in',
              step: 'code',
              attemptId: event.attemptId,
              code: event.code,
            });
          return;
        }
        if (
          event.type !== 'invalidate' ||
          event.targetAgentId !== agentId ||
          !transport.isOpen()
        )
          return;
        if(event.reason==='computer-viewer-activity'&&event.requestId){
          transport.send({type:'share-viewer-activity',sessionId:event.requestId});return;
        }
        if (event.reason === 'connector-assignment') {
          transport.send({ type: 'connector-assignment' });
          return;
        }
        if (event.reason === 'postgres:deleted_room_storage') {
          transport.send({ type: 'rooms-changed', roomId: event.roomId, archived: true, removed: true });
          return;
        }
        if (event.reason === 'postgres:agent_commands') {
          this.#pushQueue();
          // Queue subscribers receive the place and parent on the item. Only
          // older helpers without that subscription still need discovery.
          if (this.#queueSubscribed || !event.parentRoomId) return;
        } else if (event.reason === 'agent-config') {
          transport.send({ type: 'config-changed', ...(event.roomId ? { roomId: event.roomId } : {}) });
          return;
        } else if (event.reason !== 'postgres:memberships') return;
        if (event.reason === 'postgres:memberships') this.#pushQueue();
        transport.send({
          type: 'rooms-changed',
          ...(event.roomId ? { roomId: event.roomId } : {}),
          ...(event.parentRoomId ? { parentRoomId: event.parentRoomId } : {}),
          ...(event.openedBy ? { openedBy: event.openedBy } : {}),
          ...(event.archived ? { archived: true } : {}),
          ...(event.removed ? { removed: true } : {}),
        });
      }),
      // Room-level facts about a place in this agent's queue: a repository
      // change or a requested corner close.
      live.subscribeAll((event) => {
        if (event.type !== 'invalidate' || !event.roomId || !this.#places.has(event.roomId) || !transport.isOpen()) return;
        if (event.reason === 'postgres:rooms' && event.repositoryChanged)
          transport.send({ type: 'rooms-changed', roomId: event.roomId, repositoryChanged: true });
        else if (event.closeRequested && ['postgres:rooms', 'postgres:corner_facts', 'postgres:corner_github_cache'].includes(event.reason ?? ''))
          transport.send({ type: 'corner-complete', roomId: event.roomId });
      }),
      live.subscribeResync(() => {
        this.#pushQueue();
        transport.send({ type: 'discovery-wake', reason: 'listener-resync' });
      }),
    );
    const recovery = database.onRecovery?.(() => {
      this.#pushQueue();
      transport.send({ type: 'discovery-wake', reason: 'database-recovered' });
    });
    if (recovery) this.#wakeReleases.push(recovery);
  }

  get subscriptions(): number {
    return this.#queueSubscribed ? 1 : 0;
  }

  get closed(): boolean {
    return this.#closed;
  }

  async #projection<T>(read: () => Promise<T>): Promise<T> {
    const pending = read();
    this.#projections.add(pending);
    try { return await pending; }
    finally { this.#projections.delete(pending); }
  }

  /**
   * Record this connection as the agent's newest and hold its presence, from
   * the registration's own lifecycle and release fields. A failed write is
   * logged; the queue push still works.
   */
  async claim(): Promise<void> {
    this.deps.registry.claim(this);
    const presence = this.deps.connectionPresence;
    if (!presence) return;
    try {
      const epoch = await presence.claimConnection(this.agentId, {
        connectionId: this.connectionId,
        ...this.presence,
      });
      this.#claimed = true;
      if (this.#closed) {
        await this.#releaseConnection();
        return;
      }
      this.epoch = epoch;
      this.deps.registry.settled(this);

    } catch (error) {
      console.error('[presence] connection claim failed', error instanceof Error ? error.message : String(error));
    }
  }

  /** A newer connection for this agent exists (here or on another server). */
  evict(reason: string): void {
    if (this.#closed) return;
    this.transport.drop(4001, reason);
    this.close();
  }

  /** Queue one frame behind this agent's earlier frames. */
  frame(raw: Record<string, unknown>, _frameBytes: number): void {
    if (this.#closed) return;
    if (['daemon-operation','request-result','request-ack'].includes(String(raw.type))) {
      // Provider work and waitForCornerWake must not hold the serial intake
      // queue or its database semaphore: Stop/subscriptions still need service.
      // This is the same authenticated service adapter as old HTTP ingress.
      void this.#operation(raw);
      return;
    }
    if (raw.type === 'overlay-update') {
      void this.#overlayUpdate(raw);
      return;
    }
    this.#tail = this.#tail.then(async () => {
      if (this.#closed || !this.transport.isOpen()) return;
      if (!this.#closed && this.transport.isOpen()) await this.#process(raw);
    }).catch((error) => {
      const retryable = isRetryableLiveError(error);
      const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
      const kind = retryable ? 'database' : code === '22P02' ? 'invalid' : 'internal';
      this.deps.errors[kind]++;
      console.error('[live] message failed', { kind, error });
    });
  }

  close(forUpdate = false): void {
    if (this.#closed) return;
    this.#forUpdate = forUpdate;
    this.#closed = true;
    this.#closedSignal.abort();
    for (const release of this.#wakeReleases.splice(0)) release();
    this.#overlayCoalescer.clear();
    for(const release of this.#overlayReleases.values())release();this.#overlayReleases.clear();
    this.deps.registry.release(this);
    void this.#releaseConnection();
  }

  async #releaseConnection(): Promise<void> {
    if (!this.#claimed || this.deps.shuttingDown()) return;
    this.#claimed = false;
    await this.deps.connectionPresence?.releaseConnection(this.agentId, this.connectionId, this.#forUpdate)
      .catch((error) => console.error('[presence] connection release failed',
        error instanceof Error ? error.message : String(error)));
  }

  async #operation(item: Record<string, unknown>): Promise<void> {
    if (typeof item.requestId !== 'string' || !item.requestId) return;
    const results = new MachineRequestResults(this.deps.database);
    const requestId = item.requestId;
    const reply = (result:Record<string,unknown>|undefined) => {
      if (!this.#closed && this.transport.isOpen()) this.transport.send(result
        ? {type:'daemon-operation-result',requestId,...result} : {type:'request-missing',requestId});
    };
    try {
      if(item.type === 'request-result') { reply(await results.read(this.agentId,requestId,this.#closedSignal.signal));return; }
      if(item.type === 'request-ack') { await results.acknowledge(this.agentId,requestId);return; }
      if (DAEMON_OPERATION_NAMES.has(item.operation as keyof DaemonOperationMap)) {
        const operation = String(item.operation);
        const input = item.input as { commandId?: unknown } | undefined;
        console.log('[req]', 'LIVE', operation, `agent=${this.agentId}`, ...commandLogField(item.commandId ?? input?.commandId));
        const retryAfter = await helperReadRetryAfter(this.deps.database, this.agentId, operation);
        if (retryAfter) {
          reply({ error: 'helper_read_rate_limited', status: 429, retryAfter });
          return;
        }
      }
      const execute = async () => {
        try {
          const operation = item.operation as keyof DaemonOperationMap;
          if (!DAEMON_OPERATION_NAMES.has(operation)) return { error: 'invalid_daemon_operation', status: 400 };
          const input = item.input;
          const result = ['startAgentTurn', 'postAgentMachineReport', 'requestAgentGrant', 'listTurnAgentGrants'].includes(operation)
            ? await this.deps.daemon.execute(operation, input as never, this.agentId,
              this.epoch === undefined ? undefined : {connectionId:this.connectionId,epoch:this.epoch,machineChallenge:this.machineChallenge})
            : await this.deps.daemon.execute(operation, input as never, this.agentId);
          return { result };
        } catch (error) {
          return { ...refusalBody(error instanceof Error ? error.message : String(error)),
            status: this.deps.operationErrorStatus?.(error) ?? 500 };
        }
      };
      // Queue/message IDs own conversational replay, and grant checks never replay a stored
      // answer: each delivery reauthorizes against the live connection. The RPC ledger cannot claim them.
      if (['postRoomMessage', 'requestAgentGrant', 'listTurnAgentGrants'].includes(String(item.operation)))
        reply(await execute());
      else reply(await results.execute(this.agentId, requestId, {operation:item.operation,input:item.input}, execute));
    } catch(error) {
      // A refused admission or result write must answer the correlated request.
      // Otherwise a finished harness stays working while publication waits forever.
      // Keep the durable request identity: no failed operation is resubmitted here.
      console.error('[live] machine request failed',error);
      reply({error:error instanceof Error ? error.message : 'machine_request_failed',
        status: this.deps.operationErrorStatus?.(error) ?? 500});
    }
  }

  async #overlayUpdate(item: Record<string, unknown>): Promise<void> {
    if (!this.overlayV1 || typeof item.requestId !== 'string' || this.epoch === undefined) return;
    const result = await this.#overlayCoalescer.submit(item.frame);
    if (!this.#closed && this.transport.isOpen())
      this.transport.send({ type: 'overlay-ack', requestId: item.requestId, ...result.ack });
  }

  async #process(item: Record<string, unknown>): Promise<void> {
    void this.deps.connectionPresence?.renewLease().catch(error => console.warn('[presence] refresh failed', error));
    if (item.type === 'subscribe-queue') {
      if (Array.isArray(item.knownCommandIds))
        for (const id of item.knownCommandIds) if (typeof id === 'string') this.#queueCommandIds.add(id);
      this.#queueSubscribed = true;
      await this.#readQueue();
      return;
    }
    if (item.type === 'presence') {
      await this.deps.connectionPresence?.announce(undefined, this.agentId, {
        ...(typeof item.lifecycleId === 'string' ? { lifecycleId: item.lifecycleId } : { lifecycleId: this.presence.lifecycleId }),
        ...(typeof item.releaseVersion === 'string' ? { releaseVersion: item.releaseVersion } : {}),
        ...(typeof item.sourceSha === 'string' ? { sourceSha: item.sourceSha } : {}),
        ...(typeof item.available === 'boolean' ? { available: item.available } : {}),
      });
      return;
    }
    if(item.type==='usage-operation'){
      const names=['publishAgentUsageAccount','attachAgentUsageAccount','postAgentUsage'] as const;
      if(!this.usageAccountV1||typeof item.requestId!=='string'||!item.requestId||
        !names.includes(item.operation as typeof names[number]))return;
      let input:Record<string,unknown>|undefined;
      try{input=helperUsageCodecs(item.operation as typeof names[number]).params.parse(item.input) as unknown as Record<string,unknown>;}catch{
        this.transport.send({type:'usage-result',requestId:item.requestId,error:'usage_operation_invalid'});return;
      }
      const sourceInput=item.operation==='postAgentUsage'?input?.usageSource:input;
      const control=sourceInput&&typeof sourceInput==='object'?sourceInput as Record<string,unknown>:undefined;
      const source=control?.source&&typeof control.source==='object'?control.source as Record<string,unknown>:undefined;
      try{
        if(!input||input.agentId!==this.agentId||source?.connectionId!==this.connectionId||source.epoch!==this.epoch||
          (item.operation!=='attachAgentUsageAccount'&&control?.ownerId!==this.usageOwnerId))throw new Error('Usage registration source mismatch');
        const operation=item.operation as typeof names[number];
        const rawResult=await this.deps.daemon.execute(operation,input as unknown as DaemonOperationMap[typeof operation]['input'],this.agentId);
        const result=helperUsageCodecs(operation).result.parse(rawResult);
        const reply={type:'usage-result',requestId:item.requestId,result};
        if(!this.#closed&&this.transport.isOpen())this.transport.send(reply);
      }catch{
        if(!this.#closed&&this.transport.isOpen())this.transport.send({type:'usage-result',requestId:item.requestId,error:'usage_operation_refused'});
      }
      return;
    }
  }

  /** Another read follows any change that lands while one is in flight. */
  #pushQueue(): void {
    if (!this.#queueSubscribed || this.#closed) return;
    this.#queueRequested = true;
    if (this.#queuePushing) return;
    void this.#projection(() => this.#readQueue());
  }

  async #readQueue(): Promise<void> {
    if (this.#queuePushing) { this.#queueRequested = true; return; }
    this.#queuePushing = true;
    try {
      do {
        this.#queueRequested = false;
        if (this.#closed || !this.transport.isOpen()) return;
        const page = await this.deps.daemon.execute('getAgentCommands', {}, this.agentId);
        const current = new Set(page.commands.map(command => command.id));
        const removed = [...this.#queueCommandIds].filter(id => !current.has(id));
        // Queue absence also means a reply completed. Project that committed
        // fact before the helper decides whether to cancel its live harness.
        const completedCommandIds = removed.length ? (await this.deps.database.query<{ id: string }>(
          `SELECT id FROM agent_commands WHERE agent_id=$1 AND id=ANY($2::text[]) AND state='complete'`,
          [this.agentId, removed],
        )).rows.map(row => row.id) : [];
        // Stop after a reply leaves nothing to remove; name the stopped items instead.
        const stoppedCommandIds = await stoppedAnsweredCommandIds(this.deps.database, this.agentId);
        if (this.#closed || !this.transport.isOpen()) return;
        for (const command of page.commands) {
          this.#places.add(command.roomId);
          if (command.parentRoomId) this.#places.add(command.parentRoomId);
          if (this.overlayV1 && !this.#overlayReleases.has(command.roomId)) {
            const roomId = command.roomId;
            this.#overlayReleases.set(roomId, subscribeHelperOverlayDemand(this.deps.database, roomId, demand => {
              if (!this.#closed && this.transport.isOpen()) this.transport.send({ type: 'overlay-demand', ...demand });
            }));
          }
        }
        this.transport.send({ type: 'commands', commandProtocol: page.commandProtocol, commands: page.commands, completedCommandIds,
          ...(page.resets?.length ? { resets: page.resets } : {}),
          ...(stoppedCommandIds.length ? { stoppedCommandIds } : {}) });
        this.#queueCommandIds = current;
      } while (this.#queueRequested);
    } catch (error) {
      console.error('[live] queue push failed', error instanceof Error ? error.message : String(error));
      if (!this.#closed && this.transport.isOpen()) this.transport.send({
        type: 'commands',
        error: error instanceof Error ? error.message : 'daemon_operation_refused',
        status: this.deps.operationErrorStatus?.(error) ?? 500,
      });
    } finally {
      this.#queuePushing = false;
    }
  }
}


export { MACHINE_SOCKET_PROTOCOL } from './machine-connection.js';

type HelperUsageCodec<T> = Readonly<{ parse(value: unknown): T }>;
const MAX_HELPER_USAGE_INPUT_BYTES = 64 * 1024;
const USAGE_WINDOW_STATUSES = new Set(['allowed', 'allowed_warning', 'rejected']);
const USAGE_READ_STATUSES = new Set(['fresh', 'stale', 'signed_out', 'rate_limited', 'failed']);

/** Descriptor-only JSON preflight: rejects getters, non-enumerables, symbols, cycles, non-finite numbers, exotic prototypes, and oversized inputs. */
function assertPlainJson(value: unknown, maxBytes: number): void {
  let bytes = 0;
  let nodes = 0;
  const ancestors = new Set<object>();
  function add(text: string): void {
    if (text.length > maxBytes - bytes) throw new Error('network codec: byte limit');
    for (const ch of text) {
      const code = ch.codePointAt(0)!;
      bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    }
    if (bytes > maxBytes) throw new Error('network codec: byte limit');
  }
  function visit(item: unknown, depth: number): void {
    if ((Number.isFinite(maxBytes) && ++nodes > 32768) || depth > 64) {
      throw new Error('network codec: complexity limit');
    }
    if (item === undefined) return;
    if (item === null || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item))) {
      add(JSON.stringify(item));
      return;
    }
    if (typeof item === 'string') {
      if (item.length > maxBytes) throw new Error('network codec: byte limit');
      add(JSON.stringify(item));
      return;
    }
    if (typeof item !== 'object') throw new Error('network codec: non-JSON value');
    if (ancestors.has(item)) throw new Error('network codec: cyclic value');
    const proto = Object.getPrototypeOf(item);
    if (!Array.isArray(item) && proto !== Object.prototype && proto !== null) {
      throw new Error('network codec: non-JSON object');
    }
    if (Object.getOwnPropertySymbols(item).length) throw new Error('network codec: symbol property');
    ancestors.add(item);
    add('[]');
    if (Array.isArray(item)) {
      for (let i = 0; i < item.length; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(item, String(i));
        if (!descriptor || !('value' in descriptor) || descriptor.value === undefined) {
          throw new Error('network codec: invalid array');
        }
        if (i) add(',');
        visit(descriptor.value, depth + 1);
      }
    } else {
      let first = true;
      for (const key of Object.getOwnPropertyNames(item)) {
        const descriptor = Object.getOwnPropertyDescriptor(item, key)!;
        if (!('value' in descriptor) || !descriptor.enumerable) {
          throw new Error('network codec: accessor or non-enumerable field');
        }
        if (descriptor.value === undefined) continue;
        if (!first) add(',');
        add(JSON.stringify(key));
        add(':');
        visit(descriptor.value, depth + 1);
        first = false;
      }
    }
    ancestors.delete(item);
  }
  visit(value, 0);
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (obj: Record<string, unknown>, key: string): unknown => (Object.hasOwn(obj, key) ? obj[key] : undefined);
const isString = (v: unknown): v is string => typeof v === 'string';
const isNumber = (v: unknown): v is number => typeof v === 'number';
const isBoolean = (v: unknown): v is boolean => typeof v === 'boolean';
const isOptional = (v: unknown, check: (x: unknown) => boolean): boolean => v === undefined || check(v);

const isUsageSource = (v: unknown): boolean =>
  isRecord(v) && isString(own(v, 'connectionId')) && isNumber(own(v, 'epoch'));
const isUsageAccount = (v: unknown): boolean =>
  isRecord(v) && isString(own(v, 'provider')) && isString(own(v, 'key'));
const isUsageWindow = (v: unknown): boolean =>
  isRecord(v) &&
  isString(own(v, 'rateLimitType')) &&
  USAGE_WINDOW_STATUSES.has(own(v, 'status') as string) &&
  isOptional(own(v, 'utilization'), isNumber) &&
  isOptional(own(v, 'resetsAt'), isNumber) &&
  isNumber(own(v, 'updatedAt')) &&
  isOptional(own(v, 'label'), isString);
const isUsageContext = (v: unknown): boolean =>
  isRecord(v) && isNumber(own(v, 'used')) && isNumber(own(v, 'size'));
const isUsageFree = (v: unknown): boolean =>
  isRecord(v) &&
  isNumber(own(v, 'used')) &&
  isNumber(own(v, 'limit')) &&
  isNumber(own(v, 'resetsAt')) &&
  isOptional(own(v, 'paused'), isBoolean);
const isUsageSpend = (v: unknown): boolean =>
  isRecord(v) &&
  isOptional(own(v, 'today'), isNumber) &&
  isOptional(own(v, 'week'), isNumber) &&
  isOptional(own(v, 'limit'), isNumber) &&
  isOptional(own(v, 'remaining'), isNumber) &&
  isOptional(own(v, 'rejected'), isBoolean);
const isUsageCredits = (v: unknown): boolean => isRecord(v) && isNumber(own(v, 'remaining'));
const isUsageRead = (v: unknown): boolean =>
  isRecord(v) &&
  USAGE_READ_STATUSES.has(own(v, 'status') as string) &&
  isNumber(own(v, 'at')) &&
  isOptional(own(v, 'reason'), isString) &&
  isOptional(own(v, 'retryAfter'), isNumber);
const isAgentUsage = (v: unknown): boolean => {
  if (!isRecord(v)) return false;
  const windows = own(v, 'windows');
  return (
    isNumber(own(v, 'updatedAt')) &&
    Array.isArray(windows) &&
    Array.prototype.every.call(windows, isUsageWindow) &&
    isOptional(own(v, 'context'), isUsageContext) &&
    isOptional(own(v, 'free'), isUsageFree) &&
    isOptional(own(v, 'spend'), isUsageSpend) &&
    isOptional(own(v, 'plan'), isString) &&
    isOptional(own(v, 'credits'), isUsageCredits) &&
    isOptional(own(v, 'read'), isUsageRead) &&
    isOptional(own(v, 'account'), isUsageAccount) &&
    isOptional(own(v, 'sharedWith'), (a) => Array.isArray(a) && Array.prototype.every.call(a, isString)) &&
    isOptional(own(v, 'machine'), isString)
  );
};
const isUsageWriteSource = (v: unknown): boolean =>
  isRecord(v) &&
  own(v, 'v') === 1 &&
  isString(own(v, 'ownerId')) &&
  isUsageSource(own(v, 'source')) &&
  isNumber(own(v, 'revision'));
const isWriteResult = (v: unknown): v is Record<string, unknown> =>
  isRecord(v) &&
  isString(own(v, 'id')) &&
  isNumber(own(v, 'createdAt')) &&
  isOptional(own(v, 'failureReportDelivered'), isBoolean) &&
  isOptional(own(v, 'receipt'), isString);
const isPublishUsageResult = (v: unknown): boolean =>
  isWriteResult(v) &&
  isString(own(v, 'accountId')) &&
  isString(own(v, 'ownerId')) &&
  isString(own(v, 'revision')) &&
  isOptional(own(v, 'superseded'), (x) => x === true);

function usageCodec<T>(check: (value: unknown) => boolean, maxBytes: number): HelperUsageCodec<T> {
  return Object.freeze({
    parse(value: unknown): T {
      assertPlainJson(value, maxBytes);
      if (!check(value)) throw new Error('network codec: contract mismatch');
      return value as T;
    },
  });
}

function closedUsageParams<T extends object>(
  check: (value: unknown) => boolean,
  fields: Readonly<Record<keyof T, true>>,
): HelperUsageCodec<T> {
  const inner = usageCodec<T>(check, MAX_HELPER_USAGE_INPUT_BYTES);
  return Object.freeze({
    parse(value: unknown): T {
      const parsed = inner.parse(value);
      if (Object.keys(parsed).some((key) => !Object.hasOwn(fields, key))) {
        throw new Error('Helper usage unknown input field');
      }
      return parsed;
    },
  });
}

const publishUsageFields = { agentId: true, usage: true, revision: true, ownerId: true, source: true } as const satisfies Record<
  keyof DaemonOperationMap['publishAgentUsageAccount']['input'],
  true
>;
const attachUsageFields = { agentId: true, account: true, revision: true, source: true } as const satisfies Record<
  keyof DaemonOperationMap['attachAgentUsageAccount']['input'],
  true
>;
const postUsageFields = { agentId: true, usage: true, usageSource: true } as const satisfies Record<
  keyof DaemonOperationMap['postAgentUsage']['input'],
  true
>;

const HELPER_USAGE_CODECS = Object.freeze({
  publishAgentUsageAccount: Object.freeze({
    params: closedUsageParams<DaemonOperationMap['publishAgentUsageAccount']['input']>(
      (v) =>
        isRecord(v) &&
        isString(own(v, 'agentId')) &&
        isAgentUsage(own(v, 'usage')) &&
        isString(own(v, 'revision')) &&
        isString(own(v, 'ownerId')) &&
        isUsageSource(own(v, 'source')),
      publishUsageFields,
    ),
    result: usageCodec<DaemonOperationMap['publishAgentUsageAccount']['output']>(isPublishUsageResult, Infinity),
  }),
  attachAgentUsageAccount: Object.freeze({
    params: closedUsageParams<DaemonOperationMap['attachAgentUsageAccount']['input']>(
      (v) =>
        isRecord(v) &&
        isString(own(v, 'agentId')) &&
        isUsageAccount(own(v, 'account')) &&
        isString(own(v, 'revision')) &&
        isUsageSource(own(v, 'source')),
      attachUsageFields,
    ),
    result: usageCodec<DaemonOperationMap['attachAgentUsageAccount']['output']>(isWriteResult, Infinity),
  }),
  postAgentUsage: Object.freeze({
    params: closedUsageParams<DaemonOperationMap['postAgentUsage']['input']>(
      (v) =>
        isRecord(v) &&
        isString(own(v, 'agentId')) &&
        isAgentUsage(own(v, 'usage')) &&
        isOptional(own(v, 'usageSource'), isUsageWriteSource),
      postUsageFields,
    ),
    result: usageCodec<DaemonOperationMap['postAgentUsage']['output']>(isWriteResult, Infinity),
  }),
});

export type HelperUsageCodecOperation = keyof typeof HELPER_USAGE_CODECS;

export function helperUsageCodecs<K extends HelperUsageCodecOperation>(operation: K): (typeof HELPER_USAGE_CODECS)[K] {
  if (!Object.hasOwn(HELPER_USAGE_CODECS, operation)) throw new Error('Helper usage route unavailable');
  return HELPER_USAGE_CODECS[operation];
}
