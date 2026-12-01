import { type SignedOutboxRecord, type RoomViewMessage } from '@beeline/buzz-client';
import { verifyEvent, type NostrEvent } from '@beeline/nostr';
import { isRoomViewMessage, type AgentMessageWriteResult } from '@beeline/api-contract/phone';
import { isUnsignedMonolithMessage } from './unsigned-monolith-message';

export type MessageOutboxRecord = SignedOutboxRecord & {
  queuedAt: number;
  reason?: string;
  failure?: 'connection' | 'refused';
  seen?: boolean;
};
export type MessageSendState = { kind: 'sending' | 'offline' | 'refused'; text: string; reason?: string };
export const outboxRoomId = (record: Pick<MessageOutboxRecord, 'event'>) =>
  record.event.tags.find((tag) => tag[0] === 'h')?.[1];

function isValidStoredEvent(event: NostrEvent): boolean {
  return verifyEvent(event) || (event.sig === '' && isUnsignedMonolithMessage(event));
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
  readonly migrated?: boolean;
  readonly invalidIds?: readonly string[];
  readonly pendingWrites?: readonly MessageOutboxRecord[];
  readonly v1PresentIds?: readonly string[];
  readonly previouslyMigratedV1Ids?: readonly string[];
  readonly storedV2Ids?: readonly string[];
};

/** The app owns delivery; Room handles only select records for presentation. */
export class MessageOutbox {
  private records: MessageOutboxRecord[] = [];
  private restoring?: Promise<void>;
  private restored = false;
  private writes: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();
  private readonly flights = new Map<string, Promise<AgentMessageWriteResult | undefined>>();
  private connected = false;
  private disposed = false;
  private epoch = 0;

  constructor(
    private readonly deps: {
      load(): Promise<readonly MessageOutboxRecord[]>;
      loadSync?(): MessageOutboxLoadSyncResult;
      save(records: readonly MessageOutboxRecord[]): Promise<void>;
      putRecordSync?(record: MessageOutboxRecord): void;
      deleteRecordSync?(id: string): boolean | void;
      commitMigratedIdSync?(id: string): boolean;
      trackUnmarkedV1IdSync?(id: string): void;
      send(event: NostrEvent): Promise<AgentMessageWriteResult>;
      sendWithCause?(event: NostrEvent, cause: 'send' | 'reconnect'): Promise<AgentMessageWriteResult>;
      rejection(error: unknown): string | undefined;
      now?: () => number;
    },
  ) {}

  private hasPerRecordSync(): boolean {
    return Boolean(this.deps.putRecordSync && this.deps.deleteRecordSync);
  }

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

  private save(): Promise<void> {
    const write = this.writes.catch(() => undefined).then(() => this.deps.save(this.records));
    this.writes = write;
    this.publish();
    return write;
  }

  /** Restore synchronously from synchronous MMKV/web storage once per identity (outside render). */
  restoreSync(): readonly MessageOutboxRecord[] {
    if (this.restored || !this.deps.loadSync) return this.records;
    const loaded = this.deps.loadSync();
    const normalized = normalizeStoredOutboxRecords(loaded.records, () => this.now());
    this.records = normalized;
    this.restored = true;
    if (this.hasPerRecordSync()) {
      const keptIds = new Set(normalized.map((record) => record.event.id));
      for (const id of loaded.invalidIds ?? []) this.deps.deleteRecordSync!(id);
      const storedV2Ids = new Set(loaded.storedV2Ids ?? []);
      for (const raw of loaded.records) {
        if (raw?.event?.id && !keptIds.has(raw.event.id) && (!loaded.storedV2Ids || storedV2Ids.has(raw.event.id))) {
          this.deps.deleteRecordSync!(raw.event.id);
        }
      }
      const rawById = new Map(
        loaded.records.filter((r) => r?.event?.id).map((record) => [record.event.id, record]),
      );
      const pendingWriteIds = new Set((loaded.pendingWrites ?? []).map((record) => record.event.id));
      const persistedIds = new Set<string>(storedV2Ids);
      for (const record of normalized) {
        const raw = rawById.get(record.event.id);
        if (
          pendingWriteIds.has(record.event.id) ||
          !raw ||
          raw.status !== record.status ||
          raw.queuedAt !== record.queuedAt
        ) {
          try {
            this.deps.putRecordSync!(record);
            persistedIds.add(record.event.id);
          } catch {
            // Do not mark unpersisted v1 records migrated; a later restore will retry.
          }
        }
      }
      if (this.deps.commitMigratedIdSync || this.deps.trackUnmarkedV1IdSync) {
        const previouslyMigrated = new Set(loaded.previouslyMigratedV1Ids ?? []);
        for (const id of loaded.v1PresentIds ?? []) {
          if (previouslyMigrated.has(id)) continue;
          if (persistedIds.has(id) && this.deps.commitMigratedIdSync?.(id)) continue;
          // Either the v2 write failed or the marker write hit quota; track so
          // retirement performs durable acknowledgement bookkeeping before drop.
          this.deps.trackUnmarkedV1IdSync?.(id);
        }
      }
      this.restoring = Promise.resolve();
      return this.records;
    }
    const changed = loaded.migrated || normalized.length !== loaded.records.length;
    this.restoring = changed ? this.save() : Promise.resolve();
    return this.records;
  }

  restore(): Promise<void> {
    if (this.restored) return this.restoring ?? Promise.resolve();
    if (this.deps.loadSync) {
      this.restoreSync();
      return this.restoring ?? Promise.resolve();
    }
    return (this.restoring ??= (async () => {
      const stored = await this.deps.load();
      this.records = normalizeStoredOutboxRecords(stored, () => this.now());
      this.restored = true;
      await this.save();
    })());
  }

  list(roomId?: string): readonly MessageOutboxRecord[] {
    return this.records.filter((record) => !roomId || outboxRoomId(record) === roomId);
  }

  get(id: string) {
    return this.records.find((record) => record.event.id === id);
  }

  /** Synchronously validate and persist one record to isolated per-message storage. */
  enqueueSync(event: NostrEvent, row: RoomViewMessage): void {
    if (!this.hasPerRecordSync() || !this.deps.loadSync) {
      throw new Error('Synchronous outbox persistence is unavailable');
    }
    if (!this.restored) this.restoreSync();
    validateOutboxEnqueue(event, row);
    if (this.get(event.id)) return;
    const record: MessageOutboxRecord = {
      event,
      row,
      status: 'pending',
      attempts: 0,
      queuedAt: this.now(),
    };
    // Persist the isolated v2 key synchronously before publishing or starting network dispatch.
    this.deps.putRecordSync!(record);
    this.records = [...this.records, record];
    this.publish();
  }

  async enqueue(event: NostrEvent, row: RoomViewMessage): Promise<void> {
    if (this.hasPerRecordSync() && this.deps.loadSync) {
      this.enqueueSync(event, row);
      return;
    }
    await this.restore();
    validateOutboxEnqueue(event, row);
    const write = this.writes
      .catch(() => undefined)
      .then(async () => {
        if (this.get(event.id)) return;
        const record: MessageOutboxRecord = {
          event,
          row,
          status: 'pending',
          attempts: 0,
          queuedAt: this.now(),
        };
        // Only durable records may be published, delivered, or included in later saves.
        await this.deps.save([...this.records, record]);
        this.records = [...this.records, record];
        this.publish();
      });
    this.writes = write;
    await write;
  }

  async remove(id: string) {
    if (this.hasPerRecordSync()) {
      if (!this.records.some((record) => record.event.id === id)) return;
      this.deps.deleteRecordSync!(id);
      this.records = this.records.filter((record) => record.event.id !== id);
      this.publish();
      return;
    }
    this.records = this.records.filter((record) => record.event.id !== id);
    await this.save();
  }

  async reconcile(ids: ReadonlySet<string>) {
    const removed = this.records.filter((record) => ids.has(record.event.id));
    if (!removed.length) return;
    if (this.hasPerRecordSync()) {
      for (const record of removed) this.deps.deleteRecordSync!(record.event.id);
      this.records = this.records.filter((record) => !ids.has(record.event.id));
      this.publish();
      return;
    }
    this.records = this.records.filter((record) => !ids.has(record.event.id));
    await this.save();
  }

  async acknowledgeFailures(roomId: string) {
    if (!this.records.some((record) => outboxRoomId(record) === roomId && record.reason && !record.seen)) {
      return;
    }
    if (this.hasPerRecordSync()) {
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
          this.deps.putRecordSync!(record);
        } catch {
          /* Best-effort failure-seen flag update when storage is full. */
        }
      }
      this.publish();
      return;
    }
    this.records = this.records.map((record) =>
      outboxRoomId(record) === roomId && record.reason ? { ...record, seen: true } : record,
    );
    await this.save();
  }

  async fail(id: string, reason?: string) {
    if (this.disposed) return;
    if (this.hasPerRecordSync()) {
      const target = this.get(id);
      if (!target) return;
      const next: MessageOutboxRecord = {
        ...target,
        status: 'failed',
        failure: reason ? 'refused' : 'connection',
        reason,
      };
      try {
        this.deps.putRecordSync!(next);
      } catch {
        /* Keep failure visible in memory even if storage quota is full. */
      }
      this.records = this.records.map((record) => (record.event.id === id ? next : record));
      this.publish();
      return;
    }
    this.records = this.records.map((record) =>
      record.event.id === id
        ? { ...record, status: 'failed', failure: reason ? 'refused' : 'connection', reason }
        : record,
    );
    await this.save();
  }

  async retry(ids: readonly string[]): Promise<readonly (AgentMessageWriteResult | undefined)[]> {
    await this.restore();
    await Promise.all(ids.map((id) => this.flights.get(id)));
    const selected = new Set(ids);
    let failedIds: string[] = [];
    if (this.hasPerRecordSync()) {
      if (this.disposed) return [];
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
        this.deps.putRecordSync!(next);
        updatedById.set(record.event.id, next);
      }
      this.records = this.records.map((record) => updatedById.get(record.event.id) ?? record);
      failedIds = [...updatedById.keys()];
      this.publish();
      return Promise.all(failedIds.map((id) => this.startDelivery(id, 'send', true)));
    }
    const write = this.writes
      .catch(() => undefined)
      .then(async () => {
        if (this.disposed) return;
        const failed = new Set(
          this.records
            .filter((record) => selected.has(record.event.id) && record.status === 'failed')
            .map((record) => record.event.id),
        );
        if (!failed.size) return;
        const next = this.records.map((record) =>
          failed.has(record.event.id)
            ? { ...record, status: 'pending' as const, failure: undefined, reason: undefined, seen: undefined }
            : record,
        );
        await this.deps.save(next);
        this.records = next;
        failedIds = [...failed];
        this.publish();
      });
    this.writes = write;
    await write;
    // A person's explicit Retry owns an attempt even while the socket is down.
    return Promise.all(failedIds.map((id) => this.startDelivery(id, 'send', true)));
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
    await this.restore();
    if (this.disposed) return;
    // A confirming answer on an already connected socket is not a new epoch.
    if (connected && !this.connected) this.epoch += 1;
    this.connected = connected;
    if (this.hasPerRecordSync()) this.publish();
    else await this.save();
    if (connected) await this.flush();
  }

  async flush(): Promise<void> {
    await this.restore();
    if (!this.connected || this.disposed) return;
    await Promise.all(
      this.records
        .filter((record) => record.status === 'pending')
        .map((record) => this.send(record.event.id, 'reconnect')),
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
    const work = this.deliver(id, cause, allowDisconnected).finally(() => this.flights.delete(id));
    this.flights.set(id, work);
    return work;
  }

  private async deliver(
    id: string,
    cause: 'send' | 'reconnect',
    allowDisconnected = false,
  ): Promise<AgentMessageWriteResult | undefined> {
    await this.restore();
    if ((!this.connected && !allowDisconnected) || this.disposed) return;
    const record = this.get(id);
    if (!record || record.status !== 'pending') return;
    const epoch = this.epoch;
    try {
      const result = await (this.deps.sendWithCause
        ? this.deps.sendWithCause(record.event, cause)
        : this.deps.send(record.event));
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
