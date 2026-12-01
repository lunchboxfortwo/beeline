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
    expect(JSON.parse(store.get(legacyV2Key)!)).toEqual({ acknowledged: true });
    expect(store.has(v2Key)).toBe(true);

    // Restart app: legacyId must NOT resurrect, v2Id stays, and laterLegacyId from old tab imports cleanly.
    storage.resetMessageOutboxes();
    const restarted = storage.restoreMessageOutboxSync(ORIGIN, PUBKEY);
    expect(restarted.get(legacyId)).toBeUndefined();
    expect(restarted.get(v2Id)).toBeDefined();
    expect(restarted.get(laterLegacyId)).toBeDefined();
    expect(store.has(storage.outboxV2RecordKey(scope, laterLegacyId))).toBe(true);

    // Once the untouched v1 key no longer lists legacyId, its tombstone prunes cleanly.
    store.delete(legacyAppKey);
    storage.resetMessageOutboxes();
    storage.restoreMessageOutboxSync(ORIGIN, PUBKEY);
    expect(store.has(legacyV2Key)).toBe(false);
  });

  it('keeps an unpersisted v1 record recoverable on Web quota failure and restores it once space is freed', async () => {
    const smallId = 'e'.repeat(64);
    const largeId = 'f'.repeat(64);
    const encodedOrigin = encodeURIComponent(ORIGIN);
    const webNamespace = 'beeline.outbox.';
    const v1FullKey = `${webNamespace}outbox.${encodedOrigin}.${PUBKEY}.app`;

    const webMap = new Map<string, string>();
    const largeBody = 'x'.repeat(2_048);
    const smallRecord = {
      event: makeEvent(smallId),
      row: makeRow(smallId),
      status: 'pending' as const,
      attempts: 0,
      queuedAt: 50,
    };
    const largeRecord = {
      event: { ...makeEvent(largeId), content: largeBody },
      row: { ...makeRow(largeId), text: largeBody },
      status: 'pending' as const,
      attempts: 0,
      queuedAt: 60,
    };
    webMap.set(v1FullKey, JSON.stringify([smallRecord, largeRecord]));

    let maxWriteBytes = 1_000;
    const fakeLocalStorage = {
      get length() {
        return webMap.size;
      },
      key(index: number) {
        return [...webMap.keys()][index] ?? null;
      },
      getItem(key: string) {
        return webMap.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        if (value.length > maxWriteBytes) {
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        }
        webMap.set(key, value);
      },
      removeItem(key: string) {
        webMap.delete(key);
      },
      clear() {
        webMap.clear();
      },
    } as Storage;

    vi.stubGlobal('window', { document: {} });
    vi.stubGlobal('localStorage', fakeLocalStorage);
    try {
      const storage = await import('./message-outbox-storage');
      storage.configureMessageOutboxDelivery({
        send: async (event) => ({ messageId: event.id }),
        rejection: () => undefined,
      });

      const scope = storage.outboxV2Scope(ORIGIN, PUBKEY);
      const smallV2FullKey = `${webNamespace}${storage.outboxV2RecordKey(scope, smallId)}`;
      const largeV2FullKey = `${webNamespace}${storage.outboxV2RecordKey(scope, largeId)}`;

      storage.restoreMessageOutboxSync(ORIGIN, PUBKEY);
      // Small record persisted; large record hit quota and stayed unpersisted without any skip marker.
      expect(webMap.has(smallV2FullKey)).toBe(true);
      expect(webMap.has(largeV2FullKey)).toBe(false);

      // Free space and perform a fresh restore: the large unsent message MUST recover into v2.
      maxWriteBytes = Number.POSITIVE_INFINITY;
      storage.resetMessageOutboxes();
      const recovered = storage.restoreMessageOutboxSync(ORIGIN, PUBKEY);
      expect(recovered.get(largeId)).toBeDefined();
      expect(webMap.has(largeV2FullKey)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('replaces the v2 record atomically in place with an acknowledged tombstone at zero remaining quota (quota -> delivery -> fresh restore)', async () => {
    const id = '7'.repeat(64);
    const encodedOrigin = encodeURIComponent(ORIGIN);
    const webNamespace = 'beeline.outbox.';
    const v1FullKey = `${webNamespace}outbox.${encodedOrigin}.${PUBKEY}.app`;
    const record = {
      event: makeEvent(id),
      row: makeRow(id),
      status: 'pending' as const,
      attempts: 0,
      queuedAt: 50,
    };
    const v1Payload = JSON.stringify([record]);
    const v2Payload = JSON.stringify(record);
    const v2FullKey = `${webNamespace}outbox.v2:${encodedOrigin}.${PUBKEY}:${id}`;

    const webMap = new Map<string, string>([[v1FullKey, v1Payload]]);
    const totalBytes = () => {
      let sum = 0;
      for (const [k, v] of webMap) sum += k.length + v.length;
      return sum;
    };
    // Exact zero-free-space quota after v2 is written: zero bytes remain for any second key.
    const quotaBytes =
      v1FullKey.length + v1Payload.length + v2FullKey.length + v2Payload.length;

    const fakeLocalStorage = {
      get length() {
        return webMap.size;
      },
      key(index: number) {
        return [...webMap.keys()][index] ?? null;
      },
      getItem(key: string) {
        return webMap.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        const prev = webMap.get(key);
        const delta =
          key.length + value.length - (prev !== undefined ? key.length + prev.length : 0);
        if (totalBytes() + delta > quotaBytes) {
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        }
        webMap.set(key, value);
      },
      removeItem(key: string) {
        webMap.delete(key);
      },
      clear() {
        webMap.clear();
      },
    } as Storage;

    vi.stubGlobal('window', { document: {} });
    vi.stubGlobal('localStorage', fakeLocalStorage);
    try {
      let sendCount = 0;
      const storage = await import('./message-outbox-storage');
      storage.configureMessageOutboxDelivery({
        send: async (event) => {
          sendCount += 1;
          return { messageId: event.id };
        },
        rejection: () => undefined,
      });

      const owner = storage.restoreMessageOutboxSync(ORIGIN, PUBKEY);
      expect(webMap.has(v2FullKey)).toBe(true);
      expect(totalBytes()).toBe(quotaBytes);

      // Accepted auto-delivery overwrites the SAME key in place with the smaller tombstone.
      await owner.connectionChanged(true);
      expect(sendCount).toBe(1);
      expect(JSON.parse(webMap.get(v2FullKey)!)).toEqual({ acknowledged: true });
      expect(webMap.has(v1FullKey)).toBe(true);

      // Fresh restore MUST NOT re-queue or resend the already-accepted v1 message.
      storage.resetMessageOutboxes();
      const restarted = storage.restoreMessageOutboxSync(ORIGIN, PUBKEY);
      expect(restarted.get(id)).toBeUndefined();
      expect(restarted.list()).toHaveLength(0);
      await restarted.connectionChanged(true);
      expect(sendCount).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('defers automatic delivery of a v1-only record at zero free space until durable persistence is possible', async () => {
    const id = '8'.repeat(64);
    const encodedOrigin = encodeURIComponent(ORIGIN);
    const webNamespace = 'beeline.outbox.';
    const v1FullKey = `${webNamespace}outbox.${encodedOrigin}.${PUBKEY}.app`;
    const record = {
      event: makeEvent(id),
      row: makeRow(id),
      status: 'pending' as const,
      attempts: 0,
      queuedAt: 50,
    };
    const v1Payload = JSON.stringify([record]);
    const v2FullKey = `${webNamespace}outbox.v2:${encodedOrigin}.${PUBKEY}:${id}`;

    const webMap = new Map<string, string>([[v1FullKey, v1Payload]]);
    const totalBytes = () => {
      let sum = 0;
      for (const [k, v] of webMap) sum += k.length + v.length;
      return sum;
    };
    // Zero free bytes at restore: neither the v2 record nor any acknowledgement key can fit.
    let quotaBytes = v1FullKey.length + v1Payload.length;

    const fakeLocalStorage = {
      get length() {
        return webMap.size;
      },
      key(index: number) {
        return [...webMap.keys()][index] ?? null;
      },
      getItem(key: string) {
        return webMap.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        const prev = webMap.get(key);
        const delta =
          key.length + value.length - (prev !== undefined ? key.length + prev.length : 0);
        if (totalBytes() + delta > quotaBytes) {
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        }
        webMap.set(key, value);
      },
      removeItem(key: string) {
        webMap.delete(key);
      },
      clear() {
        webMap.clear();
      },
    } as Storage;

    vi.stubGlobal('window', { document: {} });
    vi.stubGlobal('localStorage', fakeLocalStorage);
    try {
      let sendCount = 0;
      const storage = await import('./message-outbox-storage');
      storage.configureMessageOutboxDelivery({
        send: async (event) => {
          sendCount += 1;
          return { messageId: event.id };
        },
        rejection: () => undefined,
      });

      // Restore at 0 free space -> v2 write fails -> reconnect MUST defer automatic delivery.
      const owner = storage.restoreMessageOutboxSync(ORIGIN, PUBKEY);
      expect(webMap.has(v2FullKey)).toBe(false);
      await owner.connectionChanged(true);
      expect(sendCount).toBe(0);
      expect(owner.get(id)).toBeDefined();

      // Reconcile/remove at 0 free space MUST NOT drop the record while acceptance cannot be persisted.
      await owner.reconcile(new Set([id]));
      expect(owner.get(id)).toBeDefined();

      // Fresh restore while still at 0 free space still defers auto-delivery (no duplicate sends).
      storage.resetMessageOutboxes();
      const stillFull = storage.restoreMessageOutboxSync(ORIGIN, PUBKEY);
      await stillFull.connectionChanged(true);
      expect(sendCount).toBe(0);

      // Once space is freed, reconnect persists v2, delivers exactly once, and commits the tombstone.
      quotaBytes = Number.POSITIVE_INFINITY;
      await stillFull.flush();
      expect(sendCount).toBe(1);
      expect(stillFull.get(id)).toBeUndefined();
      expect(JSON.parse(webMap.get(v2FullKey)!)).toEqual({ acknowledged: true });

      // Fresh restore after acceptance MUST NOT re-queue or resend.
      storage.resetMessageOutboxes();
      const restarted = storage.restoreMessageOutboxSync(ORIGIN, PUBKEY);
      expect(restarted.get(id)).toBeUndefined();
      expect(restarted.list()).toHaveLength(0);
      await restarted.connectionChanged(true);
      expect(sendCount).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('surfaces Web storage write failure on enqueue without retaining a volatile record', async () => {
    const webMap = new Map<string, string>();
    const fakeLocalStorage = {
      get length() {
        return webMap.size;
      },
      key(index: number) {
        return [...webMap.keys()][index] ?? null;
      },
      getItem(key: string) {
        return webMap.get(key) ?? null;
      },
      setItem() {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      },
      removeItem(key: string) {
        webMap.delete(key);
      },
      clear() {
        webMap.clear();
      },
    } as Storage;

    vi.stubGlobal('window', { document: {} });
    vi.stubGlobal('localStorage', fakeLocalStorage);
    try {
      const storage = await import('./message-outbox-storage');
      storage.configureMessageOutboxDelivery({
        send: async (event) => ({ messageId: event.id }),
        rejection: () => undefined,
      });

      const owner = storage.restoreMessageOutboxSync(ORIGIN, PUBKEY);
      const id = '9'.repeat(64);
      await expect(owner.enqueue(makeEvent(id), makeRow(id))).rejects.toThrow(/Quota exceeded/i);
      expect(owner.get(id)).toBeUndefined();
      expect(owner.list()).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('replays a queued outbox.v2 kind:9 reply persisted by the previous release with original id, parent, mentions, attachments, and room', async () => {
    const roomId = 'room-upgrade';
    const replyId = 'f'.repeat(64);
    const parentId = 'e'.repeat(64);
    const agentPubkey = 'd'.repeat(64);
    const attachment = {
      url: 'https://server.usebeeline.app/v1/media/att-1',
      name: 'note.png',
      mimeType: 'image/png',
      size: 512,
    };
    const previousReleaseEvent = {
      id: replyId,
      pubkey: PUBKEY,
      created_at: 1_700_000_000,
      kind: 9,
      tags: [
        ['h', roomId],
        ['monolith-attachments', JSON.stringify([attachment])],
        ['monolith-mentions', JSON.stringify([agentPubkey])],
        ['monolith-parent', parentId],
      ],
      content: 'Follow-up after app upgrade',
      sig: '',
    };
    const previousReleaseRow = {
      ...makeRow(replyId),
      text: 'Follow-up after app upgrade',
      replyToId: parentId,
      attachments: [attachment],
    };

    const { preparedMessageOperation } = await import('./prepared-message-operation');
    const storage = await import('./message-outbox-storage');
    const store = fixture.stores.get('buzz-surface-outbox') ?? new Map<string, string>();
    fixture.stores.set('buzz-surface-outbox', store);
    const key = storage.outboxV2RecordKey(storage.outboxV2Scope(ORIGIN, PUBKEY), replyId);
    store.set(
      key,
      JSON.stringify({
        event: previousReleaseEvent,
        row: previousReleaseRow,
        status: 'pending',
        attempts: 1,
        queuedAt: 1_700_000_000_000,
      }),
    );

    const dispatched: Array<{ operation: string; input: Record<string, unknown> }> = [];
    storage.configureMessageOutboxDelivery({
      send: async (event) => {
        dispatched.push(preparedMessageOperation(event));
        return { messageId: event.id };
      },
      rejection: () => undefined,
    });

    const owner = storage.restoreMessageOutboxSync(ORIGIN, PUBKEY);
    expect(owner.list(roomId)).toHaveLength(1);
    await owner.connectionChanged(true);

    expect(dispatched).toEqual([
      {
        operation: 'sendRoomReply',
        input: {
          roomId,
          messageId: replyId,
          parentMessageId: parentId,
          text: 'Follow-up after app upgrade',
          mentions: [agentPubkey],
          attachments: [attachment],
        },
      },
    ]);
    expect(owner.list(roomId)).toHaveLength(0);
  });
});
