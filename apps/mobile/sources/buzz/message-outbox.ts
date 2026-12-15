import { verifyEvent, type NostrEvent } from '@beeline/nostr';
import { isRoomViewMessage, type AgentMessageWriteResult, type RoomViewMessage } from '@beeline/api-contract/phone';
import { isUnsignedMonolithMessage } from './unsigned-monolith-message';

export type MessageOutboxRecord = {
  readonly event: NostrEvent;
  readonly row: RoomViewMessage;
  readonly transcriptKey?: string;
  readonly status: 'pending' | 'failed';
  readonly attempts: number;
  queuedAt: number;
  reason?: string;
  failure?: 'connection' | 'refused';
  seen?: boolean;
};
export type MessageSendState = { kind: 'sending' | 'offline' | 'refused'; text: string; reason?: string };
export const outboxRoomId = (record: Pick<MessageOutboxRecord, 'event'>) =>
  record.event.tags.find((tag) => tag[0] === 'h')?.[1];

function isValidStoredEvent(event: NostrEvent): boolean {
  return verifyEvent(event) || isUnsignedMonolithMessage(event);
}

function validateOutboxEnqueue(event: NostrEvent, row: RoomViewMessage): void {
  if (!isValidStoredEvent(event) || event.id !== row.id) {
    throw new Error('outbox requires one pre-signed event and its exact render id');
  }
}

function normalizeStoredOutboxRecords(
  stored: readonly MessageOutboxRecord[],
  now: () => number,
): MessageOutboxRecord[] {
  const valid = stored.filter(
    (record) =>
      Boolean(record) &&
      typeof record === 'object' &&
      record.event &&
      record.row &&
      record.event.id === record.row.id &&
      isValidStoredEvent(record.event) &&
      isRoomViewMessage(record.row) &&
      (record.status === 'pending' || record.status === 'failed') &&
      Number.isSafeInteger(record.attempts) &&
      record.attempts >= 0 &&
      Boolean(outboxRoomId(record)),
  );
  return [
    ...new Map(
      valid.map((record) => [
        record.event.id,
        {
          ...record,
          queuedAt: record.queuedAt ?? now(),
          // Old failed records represented exhausted network retries, not refusals.
          status: record.reason || record.failure ? ('failed' as const) : ('pending' as const),
        },
      ]),
    ).values(),
  ];
}

export type MessageOutboxLoadSyncResult = {
  readonly records: readonly MessageOutboxRecord[];
  readonly invalidIds?: readonly string[];
  readonly pendingWrites?: readonly MessageOutboxRecord[];
  readonly storedV2Ids?: readonly string[];
};

/** The app owns delivery; Room handles only select records for presentation. */
export class MessageOutbox {
  private records: MessageOutboxRecord[] = [];
  private restored = false;
  private readonly listeners = new Set<() => void>();
  private readonly flights = new Map<string, Promise<AgentMessageWriteResult | undefined>>();
  private connected = false;
  private disposed = false;
  private epoch = 0;

  constructor(
    private readonly deps: {
      loadSync(): MessageOutboxLoadSyncResult;
      putRecordSync(record: MessageOutboxRecord): void;
      deleteRecordSync(id: string): boolean | void;
      trackUnpersistedV1IdSync?(id: string): void;
      canAutoDeliverSync?(record: MessageOutboxRecord): boolean;
      send(event: NostrEvent, cause?: 'send' | 'reconnect'): Promise<AgentMessageWriteResult>;
      rejection(error: unknown): string | undefined;
      now?: () => number;
    },
  ) {}

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  isRestored(): boolean {
    return this.restored;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  snapshot = () => this.records;

  private publish() {
    for (const listener of this.listeners) listener();
  }

  /** Restore synchronously from synchronous MMKV/web storage once per identity (outside render). */
  restoreSync(): readonly MessageOutboxRecord[] {
    if (this.restored) return this.records;
    const loaded = this.deps.loadSync();
    const normalized = normalizeStoredOutboxRecords(loaded.records, () => this.now());
    this.records = normalized;
    this.restored = true;
    const keptIds = new Set(normalized.map((record) => record.event.id));
    for (const id of loaded.invalidIds ?? []) this.deps.deleteRecordSync(id);
    const storedV2Ids = new Set(loaded.storedV2Ids ?? []);
    for (const raw of loaded.records) {
      if (raw?.event?.id && !keptIds.has(raw.event.id) && (!loaded.storedV2Ids || storedV2Ids.has(raw.event.id))) {
        this.deps.deleteRecordSync(raw.event.id);
      }
    }
    const rawById = new Map(
      loaded.records.filter((r) => r?.event?.id).map((record) => [record.event.id, record]),
    );
    const pendingWriteIds = new Set((loaded.pendingWrites ?? []).map((record) => record.event.id));
    for (const record of normalized) {
      const raw = rawById.get(record.event.id);
      const needsInitialV2Write = pendingWriteIds.has(record.event.id);
      if (
        needsInitialV2Write ||
        !raw ||
        raw.status !== record.status ||
        raw.queuedAt !== record.queuedAt
      ) {
        try {
          this.deps.putRecordSync(record);
        } catch {
          // A v1-only record that could not persist to v2 must defer automatic
          // delivery until storage can durably record acceptance.
          if (needsInitialV2Write && !storedV2Ids.has(record.event.id)) {
            this.deps.trackUnpersistedV1IdSync?.(record.event.id);
          }
        }
      }
    }
    return this.records;
  }

  restore(): Promise<void> {
    if (!this.restored) this.restoreSync();
    return Promise.resolve();
  }

  list(roomId?: string): readonly MessageOutboxRecord[] {
    return this.records.filter((record) => !roomId || outboxRoomId(record) === roomId);
  }

  get(id: string) {
    return this.records.find((record) => record.event.id === id);
  }

  private persist(event: NostrEvent, row: RoomViewMessage, transcriptKey?: string): boolean {
    if (!this.restored) this.restoreSync();
    validateOutboxEnqueue(event, row);
    if (this.get(event.id)) return false;
    const record: MessageOutboxRecord = {
      event,
      row,
      ...(transcriptKey ? { transcriptKey } : {}),
      status: 'pending',
      attempts: 0,
      queuedAt: this.now(),
    };
    // Persist the isolated v2 key synchronously before publishing or starting network dispatch.
    this.deps.putRecordSync(record);
    this.records = [...this.records, record];
    return true;
  }

  /** Synchronously validate and persist one record to isolated per-message storage. */
  enqueueSync(event: NostrEvent, row: RoomViewMessage, transcriptKey?: string): void {
    if (this.persist(event, row, transcriptKey)) this.publish();
  }

  enqueueAndSend(event: NostrEvent, row: RoomViewMessage, transcriptKey?: string) {
    const inserted = this.persist(event, row, transcriptKey);
    // A person's explicit Send owns an attempt even while the socket is down.
    const receipt = this.startDelivery(event.id, 'send', true);
    // Start the socket write before running synchronous transcript subscribers.
    if (inserted) this.publish();
    return receipt;
  }

  async enqueue(event: NostrEvent, row: RoomViewMessage, transcriptKey?: string): Promise<void> {
    this.enqueueSync(event, row, transcriptKey);
  }

  async remove(id: string) {
    if (!this.records.some((record) => record.event.id === id)) return;
    if (this.deps.deleteRecordSync(id) === false) return;
    this.records = this.records.filter((record) => record.event.id !== id);
    this.publish();
  }

  async reconcile(ids: ReadonlySet<string>) {
    const removed = this.records.filter((record) => ids.has(record.event.id));
    if (!removed.length) return;
    const retiredIds = new Set<string>();
    for (const record of removed) {
      if (this.deps.deleteRecordSync(record.event.id) !== false) {
        retiredIds.add(record.event.id);
      }
    }
    if (!retiredIds.size) return;
    this.records = this.records.filter((record) => !retiredIds.has(record.event.id));
    this.publish();
  }

  async acknowledgeFailures(roomId: string) {
    if (!this.records.some((record) => outboxRoomId(record) === roomId && record.reason && !record.seen)) {
      return;
    }
    const updated: MessageOutboxRecord[] = [];
    this.records = this.records.map((record) => {
      if (outboxRoomId(record) === roomId && record.reason && !record.seen) {
        const next = { ...record, seen: true };
        updated.push(next);
        return next;
      }
      return record;
    });
    for (const record of updated) {
      try {
        this.deps.putRecordSync(record);
      } catch {
        /* Best-effort failure-seen flag update when storage is full. */
      }
    }
    this.publish();
  }

  async fail(id: string, reason?: string) {
    if (this.disposed) return;
    const target = this.get(id);
    if (!target) return;
    const next: MessageOutboxRecord = {
      ...target,
      status: 'failed',
      failure: reason ? 'refused' : 'connection',
      reason,
    };
    try {
      this.deps.putRecordSync(next);
    } catch {
      /* Keep failure visible in memory even if storage quota is full. */
    }
    this.records = this.records.map((record) => (record.event.id === id ? next : record));
    this.publish();
  }

  async retry(ids: readonly string[]): Promise<readonly (AgentMessageWriteResult | undefined)[]> {
    await this.restore();
    await Promise.all(ids.map((id) => this.flights.get(id)));
    if (this.disposed) return [];
    const selected = new Set(ids);
    const toRetry = this.records.filter(
      (record) => selected.has(record.event.id) && record.status === 'failed',
    );
    if (!toRetry.length) return [];
    const updatedById = new Map<string, MessageOutboxRecord>();
    for (const record of toRetry) {
      const next: MessageOutboxRecord = {
        ...record,
        status: 'pending',
        failure: undefined,
        reason: undefined,
        seen: undefined,
      };
      this.deps.putRecordSync(next);
      updatedById.set(record.event.id, next);
    }
    this.records = this.records.map((record) => updatedById.get(record.event.id) ?? record);
    this.publish();
    // A person's explicit Retry owns an attempt even while the socket is down.
    return Promise.all([...updatedById.keys()].map((id) => this.startDelivery(id, 'send', true)));
  }

  state(id: string): MessageSendState | undefined {
    const record = this.get(id);
    if (!record) return;
    if (record.reason) return { kind: 'refused', text: `Not sent: ${record.reason}`, reason: record.reason };
    if (record.status === 'failed') return { kind: 'offline', text: 'Not sent' };
    return { kind: 'sending', text: 'Sending' };
  }

  /** Called by the shared connection owner on open and observed transport loss. */
  async connectionChanged(connected: boolean): Promise<void> {
    if (!this.restored) this.restoreSync();
    if (this.disposed) return;
    // A confirming answer on an already connected socket is not a new epoch.
    if (connected && !this.connected) this.epoch += 1;
    this.connected = connected;
    this.publish();
    if (connected) await this.flush();
  }

  async flush(): Promise<void> {
    await this.restore();
    if (!this.connected || this.disposed) return;
    await Promise.all(
      this.records
        .filter((record) => record.status === 'pending')
        .map((record) => {
          if (this.deps.canAutoDeliverSync && !this.deps.canAutoDeliverSync(record)) {
            return Promise.resolve(undefined);
          }
          return this.send(record.event.id, 'reconnect');
        }),
    );
  }

  send(id: string, cause: 'send' | 'reconnect' = 'send'): Promise<AgentMessageWriteResult | undefined> {
    return this.startDelivery(id, cause);
  }

  private startDelivery(
    id: string,
    cause: 'send' | 'reconnect',
    allowDisconnected = false,
  ): Promise<AgentMessageWriteResult | undefined> {
    const held = this.flights.get(id);
    if (held) return held;
    let settle!: (delivery: Promise<AgentMessageWriteResult | undefined>) => void;
    const work = new Promise<AgentMessageWriteResult | undefined>(resolve => { settle = resolve; })
      .finally(() => this.flights.delete(id));
    this.flights.set(id, work);
    settle(this.deliver(id, cause, allowDisconnected));
    return work;
  }

  private async deliver(
    id: string,
    cause: 'send' | 'reconnect',
    allowDisconnected = false,
  ): Promise<AgentMessageWriteResult | undefined> {
    if (!this.restored) this.restoreSync();
    if ((!this.connected && !allowDisconnected) || this.disposed) return;
    const record = this.get(id);
    if (!record || record.status !== 'pending') return;
    const epoch = this.epoch;
    try {
      const result = await this.deps.send(record.event, cause);
      if (this.disposed) return;
      await this.remove(id);
      return result;
    } catch (error) {
      if (this.disposed) return;
      const reason = this.deps.rejection(error);
      if (reason) await this.fail(id, reason);
      // A reconnect may have arrived while the old request was settling.
      else if (this.connected && epoch !== this.epoch) return this.deliver(id, 'reconnect');
      else if (cause === 'reconnect') await this.fail(id);
      return;
    }
  }

  dispose() {
    this.disposed = true;
    this.listeners.clear();
  }
}
