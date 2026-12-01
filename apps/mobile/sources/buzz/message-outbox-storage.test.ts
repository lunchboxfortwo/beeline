import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  stores: new Map<string, Map<string, string>>(),
  getAllKeysCalls: 0,
  setCalls: [] as Array<{ key: string; value: string }>,
  deleteCalls: [] as string[],
}));

vi.mock('react-native-mmkv', () => ({
  MMKV: class {
    values: Map<string, string>;
    constructor({ id }: { id: string }) {
      this.values = fixture.stores.get(id) ?? new Map();
      fixture.stores.set(id, this.values);
    }
    getString(key: string) {
      return this.values.get(key);
    }
    set(key: string, value: string) {
      fixture.setCalls.push({ key, value });
      this.values.set(key, value);
    }
    delete(key: string) {
      fixture.deleteCalls.push(key);
      this.values.delete(key);
    }
    getAllKeys() {
      fixture.getAllKeysCalls += 1;
      return [...this.values.keys()];
    }
  },
}));

const ORIGIN = 'https://server.example';
const PUBKEY = 'c'.repeat(64);

function makeEvent(id: string, roomId = 'room-a') {
  return {
    id,
    pubkey: PUBKEY,
    kind: 9,
    sig: '',
    created_at: 100,
    content: `msg-${id.slice(0, 6)}`,
    tags: [
      ['h', roomId],
      ['monolith-attachments', '[]'],
      ['monolith-mentions', '[]'],
    ],
  };
}

function makeRow(id: string) {
  return {
    id,
    text: `msg-${id.slice(0, 6)}`,
    createdAt: 100,
    author: { pubkey: PUBKEY, kind: 'human' as const, name: 'Kai' },
    presentation: 'message' as const,
  };
}

describe('message-outbox-storage outbox.v2 per-message isolation', () => {
  beforeEach(() => {
    vi.resetModules();
    fixture.stores.clear();
    fixture.getAllKeysCalls = 0;
    fixture.setCalls = [];
    fixture.deleteCalls = [];
  });

  afterEach(async () => {
    const mod = await import('./message-outbox-storage');
    mod.resetMessageOutboxes();
  });

  it('persists per-message outbox.v2:<scope>:<id> keys synchronously before send with zero getAllKeys scans on mutations', async () => {
    const storage = await import('./message-outbox-storage');
    const order: string[] = [];
    storage.configureMessageOutboxDelivery({
      send: async (event) => {
        order.push(`send:${event.id}`);
        // Confirm the outbox.v2 key is already durable before network send begins.
        const store = fixture.stores.get('buzz-surface-outbox')!;
        const key = storage.outboxV2RecordKey(storage.outboxV2Scope(ORIGIN, PUBKEY), event.id);
        expect(store.has(key)).toBe(true);
        return { messageId: event.id };
      },
      rejection: () => undefined,
    });

    const owner = storage.restoreMessageOutboxSync(ORIGIN, PUBKEY);
    await owner.connectionChanged(true);
    const scansAfterRestore = fixture.getAllKeysCalls;
    expect(scansAfterRestore).toBe(1);

    const id1 = '1'.repeat(64);
    const id2 = '2'.repeat(64);
    const scope = storage.outboxV2Scope(ORIGIN, PUBKEY);
    const key1 = storage.outboxV2RecordKey(scope, id1);
    const key2 = storage.outboxV2RecordKey(scope, id2);

    const setCountBefore = fixture.setCalls.length;
    await owner.enqueue(makeEvent(id1), makeRow(id1));
    order.push(`enqueued:${id1}`);
    await owner.enqueue(makeEvent(id2), makeRow(id2));

    // Only single-message keys written; zero getAllKeys calls during mutations.
    expect(fixture.getAllKeysCalls).toBe(scansAfterRestore);
    expect(fixture.setCalls.slice(setCountBefore).map((c) => c.key)).toEqual([key1, key2]);

    const store = fixture.stores.get('buzz-surface-outbox')!;
    expect(store.has(key1)).toBe(true);
    expect(store.has(key2)).toBe(true);
    expect(JSON.parse(store.get(key1)!).event.id).toBe(id1);

    await owner.fail(id2, 'Rate limited');
    await owner.acknowledgeFailures('room-a');
    await owner.send(id1);
    await owner.remove(id2);

    expect(fixture.getAllKeysCalls).toBe(scansAfterRestore);
    expect(order).toEqual([`enqueued:${id1}`, `send:${id1}`]);
    expect(store.has(key1)).toBe(false);
    expect(store.has(key2)).toBe(false);
  });

  it('migrates legacy keys non-destructively, never resurrects delivered messages, and resists old-tab legacy wipes', async () => {
    const legacyId = 'a'.repeat(64);
    const v2Id = 'b'.repeat(64);
    const laterLegacyId = 'd'.repeat(64);
    const encodedOrigin = encodeURIComponent(ORIGIN);
    const legacyPrefix = `outbox.${encodedOrigin}.${PUBKEY}.`;
    const legacyAppKey = `${legacyPrefix}app`;

    const store = new Map<string, string>();
    store.set(
      legacyAppKey,
      JSON.stringify([
        {
          event: makeEvent(legacyId),
          row: makeRow(legacyId),
          status: 'pending',
          attempts: 0,
          queuedAt: 50,
        },
      ]),
    );
    fixture.stores.set('buzz-surface-outbox', store);

    const storage = await import('./message-outbox-storage');
    storage.configureMessageOutboxDelivery({
      send: async (event) => ({ messageId: event.id }),
      rejection: () => undefined,
    });

    const scope = storage.outboxV2Scope(ORIGIN, PUBKEY);
    const legacyV2Key = storage.outboxV2RecordKey(scope, legacyId);
    const v2Key = storage.outboxV2RecordKey(scope, v2Id);

    const owner = storage.restoreMessageOutboxSync(ORIGIN, PUBKEY);
    expect(owner.get(legacyId)).toBeDefined();
    expect(store.has(legacyV2Key)).toBe(true);
    // Legacy key is preserved non-destructively.
    expect(store.has(legacyAppKey)).toBe(true);

    // Enqueue a fresh v2 message.
    await owner.enqueue(makeEvent(v2Id), makeRow(v2Id));
    expect(store.has(v2Key)).toBe(true);

    // Simulate an older tab / OTA rollback writing its legacy key and wiping sibling legacy-prefix keys.
    store.set(
      legacyAppKey,
      JSON.stringify([
        {
          event: makeEvent(legacyId),
          row: makeRow(legacyId),
          status: 'pending',
          attempts: 0,
          queuedAt: 50,
        },
        {
          event: makeEvent(laterLegacyId),
          row: makeRow(laterLegacyId),
          status: 'pending',
          attempts: 0,
          queuedAt: 60,
        },
      ]),
    );
    for (const candidate of [...store.keys()]) {
      if (candidate.startsWith(legacyPrefix) && candidate !== legacyAppKey) {
        store.delete(candidate);
      }
    }
    // Old tab wipe MUST NOT erase isolated outbox.v2 entries!
    expect(store.has(v2Key)).toBe(true);
    expect(store.has(legacyV2Key)).toBe(true);

    // Deliver only the migrated legacyId while v2Id stays queued offline.
    await owner.reconcile(new Set([legacyId]));
    expect(store.has(legacyV2Key)).toBe(false);
    expect(store.has(v2Key)).toBe(true);

    // Restart app: legacyId must NOT resurrect, v2Id stays, and laterLegacyId from old tab imports cleanly.
    storage.resetMessageOutboxes();
    const restarted = storage.restoreMessageOutboxSync(ORIGIN, PUBKEY);
    expect(restarted.get(legacyId)).toBeUndefined();
    expect(restarted.get(v2Id)).toBeDefined();
    expect(restarted.get(laterLegacyId)).toBeDefined();
    expect(store.has(storage.outboxV2RecordKey(scope, laterLegacyId))).toBe(true);
  });
});
