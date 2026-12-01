import { MMKV } from 'react-native-mmkv';
import { webStringStorage } from '@/sync/browser-string-storage';
import { webRuntimeStorage } from '@/utils/web-storage';
import type { Identity } from '@beeline/buzz-client';
import {
  MessageOutbox,
  type MessageOutboxLoadSyncResult,
  type MessageOutboxRecord,
} from './message-outbox';
import type { NostrEvent } from '@beeline/nostr';
import type { AgentMessageWriteResult } from '@beeline/api-contract/phone';

const OUTBOX_WEB_NAMESPACE = 'beeline.outbox.';
const web = webRuntimeStorage();
const mutations = web
  ? webStringStorage(web.storage, OUTBOX_WEB_NAMESPACE)
  : new MMKV({ id: 'buzz-surface-outbox' });

const OUTBOX_V1_PREFIX = 'outbox.';
const OUTBOX_V2_PREFIX = 'outbox.v2:';
const OUTBOX_V2_MIGRATED_PREFIX = 'outbox.v2-migrated:';

/**
 * Persist one outbox key durably and surface quota/denial failures instead of
 * swallowing them through best-effort browser cache storage.
 */
function writeDurableKey(key: string, value: string): void {
  if (web) {
    if (!web.storage) {
      throw new Error('Message outbox storage is unavailable');
    }
    const fullKey = `${OUTBOX_WEB_NAMESPACE}${key}`;
    web.storage.setItem(fullKey, value);
    if (web.storage.getItem(fullKey) !== value) {
      throw new Error('Message outbox write was not persisted');
    }
    return;
  }
  mutations.set(key, value);
  if (mutations.getString(key) !== value) {
    throw new Error('Message outbox write was not persisted');
  }
}

function relayScope(relayOrigin: string): string {
  try {
    return encodeURIComponent(new URL(relayOrigin).origin);
  } catch {
    return encodeURIComponent(relayOrigin);
  }
}

export function outboxV2Scope(relayOrigin: string, publicKey: string): string {
  return `${relayScope(relayOrigin)}.${publicKey}`;
}

export function outboxV2RecordKey(scope: string, messageId: string): string {
  return `${OUTBOX_V2_PREFIX}${scope}:${messageId}`;
}

function outboxV2MigratedKey(scope: string, messageId: string): string {
  return `${OUTBOX_V2_MIGRATED_PREFIX}${scope}:${messageId}`;
}

const appOutboxes = new Map<string, MessageOutbox>();
const roomHandles = new Map<string, ReturnType<typeof roomOutboxHandle>>();
let delivery: {
  send(event: NostrEvent, cause?: 'send' | 'reconnect'): Promise<AgentMessageWriteResult>;
  rejection(error: unknown): string | undefined;
};
export function configureMessageOutboxDelivery(next: typeof delivery): void {
  delivery = next;
}

function readStoredOutboxSync(relayOrigin: string, publicKey: string): MessageOutboxLoadSyncResult {
  const scope = outboxV2Scope(relayOrigin, publicKey);
  const v2Prefix = `${OUTBOX_V2_PREFIX}${scope}:`;
  const migratedPrefix = `${OUTBOX_V2_MIGRATED_PREFIX}${scope}:`;
  const v1Prefix = `${OUTBOX_V1_PREFIX}${relayScope(relayOrigin)}.${publicKey}.`;
  const allKeys = mutations.getAllKeys();

  const v2Records = new Map<string, MessageOutboxRecord>();
  const storedV2Ids: string[] = [];
  const invalidIds: string[] = [];
  const migratedIds = new Set<string>();
  for (const key of allKeys) {
    if (key.startsWith(migratedPrefix)) {
      const migratedId = key.slice(migratedPrefix.length);
      if (migratedId) migratedIds.add(migratedId);
      continue;
    }
    if (!key.startsWith(v2Prefix)) continue;
    const suffixId = key.slice(v2Prefix.length);
    try {
      const parsed = JSON.parse(mutations.getString(key) ?? 'null') as MessageOutboxRecord | null;
      if (parsed && typeof parsed === 'object' && parsed.event?.id) {
        v2Records.set(parsed.event.id, parsed);
        if (parsed.event.id !== suffixId) invalidIds.push(suffixId);
        else storedV2Ids.push(parsed.event.id);
      } else {
        invalidIds.push(suffixId);
      }
    } catch {
      invalidIds.push(suffixId);
    }
  }

  // Import v1 array keys non-destructively so an older tab or OTA rollback keeps its
  // format intact and never deletes our isolated `outbox.v2:` entries. Per-message
  // migration markers are committed only after each valid v2 record persists durably
  // (or on retirement after server acceptance).
  const currentV1Ids = new Set<string>();
  const pendingWrites: MessageOutboxRecord[] = [];
  const v1Keys = allKeys.filter((candidate) => candidate.startsWith(v1Prefix));
  for (const storedKey of v1Keys) {
    try {
      const parsed: unknown = JSON.parse(mutations.getString(storedKey) ?? '[]');
      if (!Array.isArray(parsed)) continue;
      for (const candidate of parsed) {
        const record = candidate as MessageOutboxRecord | null;
        const id = record?.event?.id;
        if (!id) continue;
        currentV1Ids.add(id);
        if (!v2Records.has(id) && !migratedIds.has(id)) {
          v2Records.set(id, record);
          pendingWrites.push(record);
        }
      }
    } catch {
      /* Ignore malformed v1 outbox data. */
    }
  }

  // Prune per-message markers whose v1 array entry is no longer present.
  for (const id of migratedIds) {
    if (!currentV1Ids.has(id)) {
      mutations.delete(outboxV2MigratedKey(scope, id));
    }
  }

  return {
    records: [...v2Records.values()],
    migrated: pendingWrites.length > 0,
    invalidIds,
    pendingWrites,
    v1PresentIds: [...currentV1Ids],
    previouslyMigratedV1Ids: [...migratedIds].filter((id) => currentV1Ids.has(id)),
    storedV2Ids,
  };
}

export function getMessageOutbox(
  relayOrigin: string,
  identity: Pick<Identity, 'publicKey'>,
): MessageOutbox {
  const scope = outboxV2Scope(relayOrigin, identity.publicKey);
  let owner = appOutboxes.get(scope);
  if (owner) return owner;
  const unmarkedV1Ids = new Set<string>();
  const pendingBookkeepingRetireIds = new Set<string>();

  const commitMigratedIdSync = (id: string): boolean => {
    try {
      writeDurableKey(outboxV2MigratedKey(scope, id), '1');
      unmarkedV1Ids.delete(id);
      return true;
    } catch {
      return false;
    }
  };

  const trackUnmarkedV1IdSync = (id: string): void => {
    unmarkedV1Ids.add(id);
  };

  const retireOneRecordSync = (id: string): boolean => {
    const v2Key = outboxV2RecordKey(scope, id);
    if (!unmarkedV1Ids.has(id)) {
      mutations.delete(v2Key);
      return true;
    }
    // Commit durable acknowledgement bookkeeping before retiring a v1-backed record.
    if (commitMigratedIdSync(id)) {
      mutations.delete(v2Key);
      pendingBookkeepingRetireIds.delete(id);
      return true;
    }
    // If a v2 record occupies the remaining quota, free it to make room for the
    // smaller 1-byte marker; restore v2 if bookkeeping still cannot persist.
    const previousV2 = mutations.getString(v2Key);
    if (previousV2 !== undefined) {
      mutations.delete(v2Key);
      if (commitMigratedIdSync(id)) {
        pendingBookkeepingRetireIds.delete(id);
        return true;
      }
      try {
        writeDurableKey(v2Key, previousV2);
      } catch {
        /* Storage remains completely unwritable. */
      }
    }
    pendingBookkeepingRetireIds.add(id);
    return false;
  };

  const flushPendingRetirements = (): void => {
    if (!pendingBookkeepingRetireIds.size) return;
    for (const id of [...pendingBookkeepingRetireIds]) {
      retireOneRecordSync(id);
    }
  };

  const putRecordSync = (record: MessageOutboxRecord) => {
    writeDurableKey(outboxV2RecordKey(scope, record.event.id), JSON.stringify(record));
  };

  const deleteRecordSync = (id: string): boolean => {
    const retired = retireOneRecordSync(id);
    flushPendingRetirements();
    return retired;
  };

  owner = new MessageOutbox({
    load: async () => readStoredOutboxSync(relayOrigin, identity.publicKey).records,
    loadSync: () => readStoredOutboxSync(relayOrigin, identity.publicKey),
    save: async (records) => {
      for (const record of records) putRecordSync(record);
    },
    putRecordSync,
    deleteRecordSync,
    commitMigratedIdSync,
    trackUnmarkedV1IdSync,
    send: (event) => delivery.send(event),
    sendWithCause: (event, cause) => delivery.send(event, cause),
    rejection: (error) => delivery.rejection(error),
  });
  appOutboxes.set(scope, owner);
  return owner;
}

/** Restore and migrate the app-wide outbox synchronously once per authenticated identity (outside render). */
export function restoreMessageOutboxSync(relayOrigin: string, viewerPubkey: string): MessageOutbox {
  const owner = getMessageOutbox(relayOrigin, { publicKey: viewerPubkey });
  owner.restoreSync();
  return owner;
}

/** Pure read-only peek of a room outbox handle when the viewer's outbox is already restored. */
export function peekRoomOutbox(relayOrigin: string, viewerPubkey: string, roomId: string) {
  const scope = outboxV2Scope(relayOrigin, viewerPubkey);
  const owner = appOutboxes.get(scope);
  if (!owner || !owner.isRestored()) return null;
  return createRoomOutbox(relayOrigin, { publicKey: viewerPubkey }, roomId);
}

function roomOutboxHandle(owner: MessageOutbox, roomId: string) {
  return {
    restore: () => owner.restore(),
    list: () => owner.list(roomId),
    get: (id: string) => owner.get(id),
    enqueue: owner.enqueue.bind(owner),
    enqueueSync: owner.enqueueSync.bind(owner),
    fail: owner.fail.bind(owner),
    remove: owner.remove.bind(owner),
    reconcile: owner.reconcile.bind(owner),
    send: owner.send.bind(owner),
    retry: (ids: readonly string[]) => {
      const roomIds = new Set(owner.list(roomId).map((record) => record.event.id));
      return owner.retry(ids.filter((id) => roomIds.has(id)));
    },
    state: owner.state.bind(owner),
    acknowledgeFailures: () => owner.acknowledgeFailures(roomId),
    subscribe: owner.subscribe,
  };
}

/** A Room selector over the app-wide owner; it never starts a second sender. */
export function createRoomOutbox(
  relayOrigin: string,
  identity: Pick<Identity, 'publicKey'>,
  roomId: string,
) {
  const key = JSON.stringify([relayScope(relayOrigin), identity.publicKey, roomId]);
  let handle = roomHandles.get(key);
  if (!handle) {
    handle = roomOutboxHandle(getMessageOutbox(relayOrigin, identity), roomId);
    roomHandles.set(key, handle);
  }
  return handle;
}

export function resetMessageOutboxes(): void {
  for (const owner of appOutboxes.values()) owner.dispose();
  appOutboxes.clear();
  roomHandles.clear();
}

export function clearMessageOutboxStorage(): void {
  resetMessageOutboxes();
  for (const key of mutations.getAllKeys()) {
    if (
      key.startsWith(OUTBOX_V1_PREFIX) ||
      key.startsWith(OUTBOX_V2_PREFIX) ||
      key.startsWith(OUTBOX_V2_MIGRATED_PREFIX)
    ) {
      mutations.delete(key);
    }
  }
}
