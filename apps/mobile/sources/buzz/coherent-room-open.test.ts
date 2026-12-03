import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SurfaceResponseCache } from '@/buzz/surface-registry';
import { isChatListView, isRoomView, type ChatListView, type RoomView, type RoomViewAgentTurn, type RoomViewMessage } from '@beeline/api-contract/phone';
import { clientResetGeneration, resetClientState } from '@/sync/client-reset';
import { publishPhoneLiveEvent } from '@/sync/transport/phone-live-events';
import { identityScope } from './identity-records';
import {
  offerRoomView,
  purgeRoom,
  roomMessageRecord,
  roomSurfaceRecords,
  roomTailNeedsCoverage,
  roomTurns,
  selectRoomViewRecords,
  writeDeckPreview,
} from './room-store';
import {
  flushRoomDeltaJournal,
  foldRoomDeltaJournal,
  noteAuthoritativeRoomRead,
  observeRoomLiveState,
  projectRoomDeltaJournal,
  seedOpeningPresences,
} from './room-live-state';
import { createChatLinkStore } from './chat-link-store';

// A purge clears the shared chat-link store, which reconnects through the live socket.
vi.mock('@/sync/transport/live-connection', () => ({
  sharedLiveConnection: () => ({ subscribeConnected: () => () => undefined }),
}));
import {
  MAX_WARM_INACTIVE_ROOMS,
  observeIdleRoomPrewarm,
} from './room-idle-prewarm';
import { parseStoredSurface, SurfaceRegistry } from './surface-registry';
import { nextSurfaceStamp } from './surface-clock';

const ROOM = '11111111-1111-4111-8111-111111111111';
const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const VIEWER = 'a'.repeat(64);
const AGENT = 'b'.repeat(64);
const RELAY = 'https://relay.test';

const viewerIdentity = { pubkey: VIEWER, kind: 'human' as const, name: 'Captain' };
const agentIdentity = { pubkey: AGENT, kind: 'agent' as const, name: 'Ruby' };

function makeMessage(index: number, roomSeed = 0): RoomViewMessage {
  return {
    id: `${roomSeed}${String(index).padStart(63, '0')}`,
    text: `Message ${index}`,
    createdAt: 1_000 + index,
    presentation: 'message',
    author: index % 2 === 0 ? agentIdentity : viewerIdentity,
  };
}

function makeRoomView(messages: RoomViewMessage[], roomId = ROOM): RoomView {
  return {
    room: { id: roomId, name: `Room ${roomId.slice(0, 4)}`, workspaceId: WORKSPACE },
    messages,
    members: [
      { identity: viewerIdentity, role: 'owner' },
      {
        identity: agentIdentity,
        role: 'member',
        presence: { status: 'online', observedAt: 1_500 },
      },
    ],
    latestAgentTurns: [],
    pendingAgentCommands: [],
    viewer: {
      identity: viewerIdentity,
      role: 'owner',
      permissions: { send: true, manage: true },
    },
    repositoryResolution: 'none',
    watchFilters: [{ '#h': [roomId] }],
  };
}

function makeChatList(latestMessage: RoomViewMessage, roomId = ROOM): ChatListView {
  return {
    workspace: { id: WORKSPACE, name: 'Beeline', role: 'owner', updatedAt: 1 },
    viewer: viewerIdentity,
    chats: [{ room: { id: roomId, name: 'Beeline', workspaceId: WORKSPACE }, latestMessage }],
    watchFilters: [],
    truncated: false,
  } as ChatListView;
}

describe('coherent room open (R1)', () => {
  const stops: Array<() => void> = [];

  beforeEach(() => resetClientState());
  afterEach(() => {
    stops.splice(0).forEach((stop) => stop());
    resetClientState();
  });

  it('R1: preserves cached M1..M29 when ChatListView records newer M30 before disk restore (stamp = 0) and tracks tailNeedsCoverage until authoritative read', async () => {
    const disk = new Map<string, string>();
    const durable = new SurfaceResponseCache({
      get: async (key) => disk.get(key) ?? null,
      set: async (key, value) => { disk.set(key, value); },
      remove: async (key) => { disk.delete(key); },
    });
    const roomAddress = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${ROOM}` };
    const listAddress = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: '/workspace/:id/chats', params: { workspaceId: WORKSPACE } };
    const cachedMessages = Array.from({ length: 29 }, (_, idx) => makeMessage(idx + 1));
    const newest = makeMessage(30);
    const scope = identityScope(RELAY, VIEWER);

    // Seed disk with cached 29-message room from an earlier visit, then simulate cold start.
    const previousSession = new SurfaceRegistry(durable, undefined, undefined, undefined, roomSurfaceRecords);
    await previousSession.write(roomAddress, makeRoomView(cachedMessages), isRoomView, nextSurfaceStamp());
    resetClientState();

    // Cold start: ChatListView arrives with M30 before the Room is restored from disk.
    const registry = new SurfaceRegistry(durable, undefined, undefined, undefined, roomSurfaceRecords);
    registry.publish(listAddress, makeChatList(newest), isChatListView, nextSurfaceStamp());
    expect(roomTailNeedsCoverage(scope, ROOM)).toBe(true);

    // User taps the room: disk restores cached M1..M29 with stamp = 0.
    const restored = await registry.read(roomAddress, isRoomView);
    const projected = selectRoomViewRecords(scope, restored!);

    expect(projected.messages.map(row => row.id)).toEqual(cachedMessages.map(row => row.id));
    // Disk restore (stamp = 0) must NOT clear tailNeedsCoverage.
    expect(roomTailNeedsCoverage(scope, ROOM)).toBe(true);

    // Metadata-only publish (positive stamp, e.g. read-state) must NOT clear tailNeedsCoverage.
    registry.publish(
      roomAddress,
      { ...projected, viewer: { ...projected.viewer, readCursor: { messageId: cachedMessages[28]!.id, firstUnreadMessageId: newest.id } } },
      isRoomView,
      nextSurfaceStamp(),
      { metadataOnly: true },
    );
    expect(roomTailNeedsCoverage(scope, ROOM)).toBe(true);

    // A sidebar-preview live event must also preserve M1..M29 without planting a gap island.
    stops.push(observeRoomLiveState(registry, () => ({ relayUrl: RELAY, viewerPubkey: VIEWER })));
    const m31 = makeMessage(31);
    publishPhoneLiveEvent({ type: 'sidebar-preview', roomId: ROOM, preview: m31 });
    const afterPreview = selectRoomViewRecords(scope, restored!);
    expect(afterPreview.messages).toHaveLength(29);
    expect(afterPreview.messages[0]?.id).toBe(cachedMessages[0]!.id);
    expect(afterPreview.messages.at(-1)?.id).toBe(cachedMessages.at(-1)!.id);
    expect(roomTailNeedsCoverage(scope, ROOM)).toBe(true);

    // Authoritative covering Room read clears tailNeedsCoverage.
    const authoritative = makeRoomView([...cachedMessages.slice(1), newest, m31]);
    offerRoomView(scope, authoritative, nextSurfaceStamp(), { authoritative: true });
    expect(roomTailNeedsCoverage(scope, ROOM)).toBe(false);
    expect(selectRoomViewRecords(scope, authoritative).messages.map((m) => m.id)).toEqual(
      authoritative.messages.map((m) => m.id),
    );
  });

  it('does not flip tailNeedsCoverage when an incomplete preview matches a complete message already at tailIds.at(-1)', () => {
    const scope = identityScope(RELAY, VIEWER);
    const listAddress = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: '/workspace/:id/chats', params: { workspaceId: WORKSPACE } };
    const m29 = makeMessage(29);
    const m30 = makeMessage(30);

    offerRoomView(scope, makeRoomView([m29, m30]), nextSurfaceStamp(), { authoritative: true });
    expect(roomTailNeedsCoverage(scope, ROOM)).toBe(false);

    // Lightweight sidebar preview (explicitly incomplete) for the exact same complete tip message.
    const { presentation: _dropped, ...lightweightM30 } = m30;
    writeDeckPreview(scope, ROOM, lightweightM30, false, nextSurfaceStamp());
    expect(roomTailNeedsCoverage(scope, ROOM)).toBe(false);

    // Lightweight ChatListView refresh (missing presentation -> isComplete = false) for the same tip message.
    roomSurfaceRecords.store(
      listAddress,
      {
        ...makeChatList(m30),
        chats: [{ room: { id: ROOM, name: 'Beeline', workspaceId: WORKSPACE }, latestMessage: lightweightM30 }],
      } as unknown as ChatListView,
      nextSurfaceStamp(),
    );
    expect(roomTailNeedsCoverage(scope, ROOM)).toBe(false);

    // A genuinely newer preview not in tailIds must still set tailNeedsCoverage = true.
    const m31 = makeMessage(31);
    writeDeckPreview(scope, ROOM, m31, false, nextSurfaceStamp());
    expect(roomTailNeedsCoverage(scope, ROOM)).toBe(true);
  });

  it('notifies subscribers when authoritative offerRoomView clears tailNeedsCoverage without changing tailIds', () => {
    const scope = identityScope(RELAY, VIEWER);
    const m1 = makeMessage(1);
    const m2 = makeMessage(2);

    // Cold preview sets tailNeedsCoverage = true; disk restore (authoritative: false) populates
    // matching tailIds and complete rows without clearing tailNeedsCoverage.
    writeDeckPreview(scope, ROOM, m2, false, nextSurfaceStamp());
    offerRoomView(scope, makeRoomView([m1, m2]), 0, { authoritative: false });
    expect(roomTailNeedsCoverage(scope, ROOM)).toBe(true);

    const listener = vi.fn();
    const unsubscribe = roomSurfaceRecords.subscribe(listener);
    try {
      // Authoritative read with identical rows and deck must still notify because tailNeedsCoverage flips true -> false.
      offerRoomView(scope, makeRoomView([m1, m2]), nextSurfaceStamp(), { authoritative: true });
      expect(roomTailNeedsCoverage(scope, ROOM)).toBe(false);
      expect(listener).toHaveBeenCalledWith(scope, ROOM);
    } finally {
      unsubscribe();
    }
  });

  it('retains background deltas across 10 rooms past MAX_INACTIVE_ROOMS, folds them on visit, and fences flush on reset', async () => {
    const disk = new Map<string, string>();
    const setSpy = vi.fn(async (key: string, value: string) => { disk.set(key, value); });
    const durable = new SurfaceResponseCache({
      get: async (key) => disk.get(key) ?? null,
      set: setSpy,
      remove: async (key) => { disk.delete(key); },
    });
    const registry = new SurfaceRegistry(durable, undefined, undefined, undefined, roomSurfaceRecords);
    const viewer = { relayUrl: RELAY, viewerPubkey: VIEWER };
    const scope = identityScope(RELAY, VIEWER);

    const roomIds = Array.from({ length: 10 }, (_, idx) =>
      `${String(idx + 1).padStart(8, '0')}-1111-4111-8111-111111111111`,
    );
    for (let i = 0; i < roomIds.length; i++) {
      const id = roomIds[i]!;
      const addr = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${id}` };
      await registry.write(addr, makeRoomView([makeMessage(0, i + 1), makeMessage(1, i + 1)], id), isRoomView, nextSurfaceStamp());
    }
    setSpy.mockClear();

    // Room 0..6 have rotated past MAX_INACTIVE_ROOMS = 3.
    const evictedRoomId = roomIds[0]!;
    const evictedAddress = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${evictedRoomId}` };
    expect(registry.peek(evictedAddress, isRoomView)).toBeNull();
    expect(roomMessageRecord(scope, evictedRoomId, makeMessage(0, 1).id)).toBeUndefined();

    stops.push(observeRoomLiveState(registry, () => viewer));

    // Fire a synchronous burst of deltas across all 10 rooms.
    const burstCursor = { messageId: makeMessage(2, 1).id, firstUnreadMessageId: null };
    const burstCommands = [{ agentPubkey: AGENT, requestId: 'req-evicted', createdAt: 2_000 }];
    const burstTurn: RoomViewAgentTurn = {
      agentPubkey: AGENT,
      requestId: 'req-evicted',
      status: 'working',
      createdAt: 2_000,
      version: 1,
    };

    for (let i = 0; i < roomIds.length; i++) {
      const id = roomIds[i]!;
      publishPhoneLiveEvent({ type: 'message-delta', roomId: id, message: makeMessage(2, i + 1) });
      publishPhoneLiveEvent({ type: 'turn-delta', roomId: id, turn: { ...burstTurn, requestId: `req-${i}` } });
      publishPhoneLiveEvent({
        type: 'read-state',
        roomId: id,
        readCursor: i === 0 ? burstCursor : { messageId: makeMessage(2, i + 1).id, firstUnreadMessageId: null },
      });
      publishPhoneLiveEvent({
        type: 'room-commands',
        roomId: id,
        commands: i === 0 ? burstCommands : [{ agentPubkey: AGENT, requestId: `req-${i}`, createdAt: 2_000 }],
      });
    }

    // Zero durable JSON writes happen synchronously during the 10-room burst.
    expect(setSpy).not.toHaveBeenCalled();

    // Folding the evicted room restores messages, turns, readCursor, and pendingAgentCommands in one pass.
    const restoredEvicted = await registry.read(evictedAddress, isRoomView);
    const folded = foldRoomDeltaJournal(scope, evictedRoomId, restoredEvicted!, 0);
    expect(folded.messages.map((m) => m.id)).toEqual([makeMessage(0, 1).id, makeMessage(1, 1).id, makeMessage(2, 1).id]);
    expect(folded.latestAgentTurns[0]?.status).toBe('working');
    expect(folded.viewer.readCursor).toEqual(burstCursor);
    expect(folded.pendingAgentCommands).toEqual(burstCommands);

    // Reset-epoch fencing: schedule a burst, reset before microtask flush, and assert zero writes leak.
    setSpy.mockClear();
    const generationBefore = clientResetGeneration();
    publishPhoneLiveEvent({ type: 'message-delta', roomId: roomIds[9]!, message: makeMessage(3, 10) });
    resetClientState();
    expect(clientResetGeneration()).toBeGreaterThan(generationBefore);
    await Promise.resolve();
    flushRoomDeltaJournal(registry);
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('merges cached member presences with fresher live heartbeats on opening and purges room records cleanly', () => {
    const scope = identityScope(RELAY, VIEWER);
    const registry = new SurfaceRegistry(
      new SurfaceResponseCache({ get: async () => null, set: async () => {}, remove: async () => {} }),
      undefined,
      undefined,
      undefined,
      roomSurfaceRecords,
    );
    stops.push(observeRoomLiveState(registry, () => ({ relayUrl: RELAY, viewerPubkey: VIEWER })));

    const cachedView = makeRoomView([makeMessage(1)]);
    const seededFromCache = seedOpeningPresences(scope, cachedView);
    expect(seededFromCache[AGENT]).toEqual({ agentPubkey: AGENT, status: 'online', observedAt: 1_500 });

    // A fresher live offline heartbeat overrides cached online presence.
    publishPhoneLiveEvent({
      type: 'presence',
      roomId: ROOM,
      agentId: AGENT,
      status: 'offline',
      observedAt: 1_600,
    });
    const merged = seedOpeningPresences(scope, cachedView);
    expect(merged[AGENT]).toEqual({ agentPubkey: AGENT, status: 'offline', observedAt: 1_600 });

    // Purge clears normalized rows, turns, and journal immediately.
    offerRoomView(scope, cachedView, nextSurfaceStamp(), { authoritative: true });
    expect(roomMessageRecord(scope, ROOM, makeMessage(1).id)).toBeDefined();
    purgeRoom({ relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${ROOM}` });
    expect(roomMessageRecord(scope, ROOM, makeMessage(1).id)).toBeUndefined();
    expect(roomTurns(scope, ROOM)).toEqual([]);
  });

  it('allows disk-restored chatLinks (stamp 0) to seed unknown links after reset without overwriting newer revocations', () => {
    const store = createChatLinkStore(vi.fn());
    const thread = { key: '↳fix', kind: 'thread' as const, roomId: 'c1', parentRoomId: ROOM, name: 'fix' };
    const revoked = { key: '↳old', kind: 'thread' as const, roomId: 'c2', parentRoomId: ROOM, name: 'old' };

    store.reset();
    // Newer revocation at positive stamp.
    store.seed(ROOM, { '↳old': null }, nextSurfaceStamp());
    // Disk-restored cached RoomView (stamp 0) seeds unknown ↳fix but preserves newer ↳old revocation.
    store.seed(ROOM, { '↳fix': thread, '↳old': revoked }, 0);

    expect(store.read(ROOM, '↳fix')).toEqual(thread);
    expect(store.read(ROOM, '↳old')).toBeNull();
  });

  it('pre-warms visible sidebar chats and open threads incrementally on idle ticks and cancels on reset', async () => {
    const disk = new Map<string, string>();
    const diskReads: string[] = [];
    const durable = new SurfaceResponseCache({
      get: async (key) => disk.get(key) ?? null,
      set: async (key, value) => { disk.set(key, value); },
      remove: async (key) => { disk.delete(key); },
    });
    const chatA = '11111111-1111-4111-8111-111111111101';
    const chatB = '11111111-1111-4111-8111-111111111102';
    const chatC = '11111111-1111-4111-8111-111111111103';
    const thread1 = '11111111-1111-4111-8111-111111111104';

    const seed = new SurfaceRegistry(durable, undefined, undefined, undefined, roomSurfaceRecords, MAX_WARM_INACTIVE_ROOMS);
    for (const id of [chatA, chatB, chatC, thread1]) {
      await seed.write(
        { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${id}` },
        makeRoomView([makeMessage(1)], id),
        isRoomView,
        nextSurfaceStamp(),
      );
    }
    resetClientState();

    const registry = new SurfaceRegistry(durable, undefined, undefined, undefined, roomSurfaceRecords, MAX_WARM_INACTIVE_ROOMS);
    // Warm chatA in RAM beforehand; chatB and thread1 remain cold on disk.
    const addrOf = (id: string) => ({ relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${id}` });
    registry.publish(addrOf(chatA), makeRoomView([makeMessage(1)], chatA), isRoomView, nextSurfaceStamp());

    const idleQueue: Array<{ run: () => void; cancelled: boolean }> = [];
    const restoreOutbox = vi.fn();
    const restoreWorkspace = vi.fn();
    const restoreRoom = vi.fn((address) =>
      registry.restoreStored(address, isRoomView, (key) => {
        diskReads.push(key);
        return parseStoredSurface(disk.get(key) ?? null);
      }),
    );

    stops.push(observeIdleRoomPrewarm(registry, restoreRoom, {
      restoreOutbox,
      restoreWorkspace,
      scheduleIdle: (work) => {
        const entry = { run: work, cancelled: false };
        idleQueue.push(entry);
        return () => { entry.cancelled = true; };
      },
    }));

    const listAddress = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: '/workspace/:id/chats', params: { workspaceId: WORKSPACE } };
    const listView = {
      workspace: { id: WORKSPACE, name: 'Beeline', role: 'owner', updatedAt: 1 },
      viewer: viewerIdentity,
      chats: [
        {
          room: { id: chatA, name: 'Chat A', workspaceId: WORKSPACE },
          latestMessage: makeMessage(1),
          openCorners: [{ id: thread1, name: 'Thread 1', state: 'working' as const }],
        },
        {
          room: { id: chatB, name: 'Chat B', workspaceId: WORKSPACE },
          latestMessage: makeMessage(1),
        },
      ],
      watchFilters: [],
      truncated: false,
    } as ChatListView;

    registry.publish(listAddress, listView, isChatListView, nextSurfaceStamp());

    // Zero synchronous disk reads happen while publishing the sidebar list.
    expect(diskReads).toHaveLength(0);
    expect(idleQueue).toHaveLength(1);

    // First idle slice warms workspace/outbox once and restores ONLY chatB (skipping already-hot chatA).
    idleQueue.shift()!.run();
    expect(restoreOutbox).toHaveBeenCalledTimes(1);
    expect(restoreWorkspace).toHaveBeenCalledTimes(1);
    expect(diskReads).toHaveLength(1);
    expect(registry.peek(addrOf(chatB), isRoomView)).not.toBeNull();
    expect(registry.peek(addrOf(thread1), isRoomView)).toBeNull();
    expect(idleQueue).toHaveLength(1);

    // Second idle slice warms the open thread into RAM.
    idleQueue.shift()!.run();
    expect(diskReads).toHaveLength(2);
    expect(registry.peek(addrOf(thread1), isRoomView)).not.toBeNull();
    expect(idleQueue).toHaveLength(0);

    // Reset fencing cancels pending idle pre-warm work immediately.
    const listWithC = {
      ...listView,
      chats: [{ room: { id: chatC, name: 'Chat C', workspaceId: WORKSPACE }, latestMessage: makeMessage(1) }],
    } as ChatListView;
    registry.publish(listAddress, listWithC, isChatListView, nextSurfaceStamp());
    expect(idleQueue).toHaveLength(1);
    resetClientState();
    expect(idleQueue[0]!.cancelled).toBe(true);
    expect(diskReads).toHaveLength(2);
  });

  it('compacts evicted dirty rooms off the tap path through flush and reload, fenced against revocation and reset', async () => {
    const disk = new Map<string, string>();
    const setSpy = vi.fn(async (key: string, value: string) => { disk.set(key, value); });
    const durable = new SurfaceResponseCache({
      get: async (key) => disk.get(key) ?? null,
      set: setSpy,
      remove: async (key) => { disk.delete(key); },
    });
    const registry = new SurfaceRegistry(durable, undefined, undefined, undefined, roomSurfaceRecords);
    const viewer = { relayUrl: RELAY, viewerPubkey: VIEWER };
    const scope = identityScope(RELAY, VIEWER);

    // Seed 5 rooms so rooms 0 and 1 rotate past MAX_INACTIVE_ROOMS = 3.
    const roomIds = Array.from({ length: 5 }, (_, idx) =>
      `${String(idx + 1).padStart(8, '0')}-2222-4111-8111-111111111111`,
    );
    for (let i = 0; i < roomIds.length; i++) {
      const id = roomIds[i]!;
      const addr = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${id}` };
      await registry.write(addr, makeRoomView([makeMessage(1, i + 1)], id), isRoomView, nextSurfaceStamp());
    }
    setSpy.mockClear();

    const evictedId = roomIds[0]!;
    const evictedAddr = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${evictedId}` };
    expect(registry.peek(evictedAddr, isRoomView)).toBeNull();

    stops.push(observeRoomLiveState(registry, () => viewer));

    const deltaMessage = makeMessage(2, 1);
    const deltaCursor = { messageId: deltaMessage.id, firstUnreadMessageId: null };
    const deltaCommands = [{ agentPubkey: AGENT, requestId: 'req-compact', createdAt: 2_500 }];
    const deltaTurn: RoomViewAgentTurn = {
      agentPubkey: AGENT,
      requestId: 'req-compact',
      status: 'working',
      createdAt: 2_500,
      version: 2,
    };

    publishPhoneLiveEvent({ type: 'message-delta', roomId: evictedId, message: deltaMessage });
    publishPhoneLiveEvent({ type: 'turn-delta', roomId: evictedId, turn: deltaTurn });
    publishPhoneLiveEvent({ type: 'read-state', roomId: evictedId, readCursor: deltaCursor });
    publishPhoneLiveEvent({ type: 'room-commands', roomId: evictedId, commands: deltaCommands });

    // Zero synchronous disk writes during live frame delivery.
    expect(setSpy).not.toHaveBeenCalled();

    // Flush off the tap path compacts the evicted room against its disk base without promoting it into RAM.
    await flushRoomDeltaJournal(registry);
    expect(registry.peek(evictedAddr, isRoomView)).toBeNull();
    expect(setSpy).toHaveBeenCalled();

    // Simulate process restart / cold reload into a fresh registry against the same durable store.
    resetClientState();
    const reloaded = new SurfaceRegistry(durable, undefined, undefined, undefined, roomSurfaceRecords);
    const reloadedView = await reloaded.read(evictedAddr, isRoomView);
    expect(reloadedView?.messages.map((m) => m.id)).toEqual([makeMessage(1, 1).id, deltaMessage.id]);
    expect(reloadedView?.latestAgentTurns[0]?.requestId).toBe('req-compact');
    expect(reloadedView?.viewer.readCursor).toEqual(deltaCursor);
    expect(reloadedView?.pendingAgentCommands).toEqual(deltaCommands);

    // Revocation fencing: if an evicted room is removed while durable compaction is in flight, zero writes resurrect it.
    let releaseRead: ((value: string | null) => void) | undefined;
    let capturedBase: string | null = null;
    const gatedSet = vi.fn(async (key: string, value: string) => { disk.set(key, value); });
    let gateReads = false;
    const gatedDurable = new SurfaceResponseCache({
      get: async (key) => {
        if (!gateReads) return disk.get(key) ?? null;
        capturedBase = disk.get(key) ?? null;
        return new Promise<string | null>((resolve) => { releaseRead = resolve; });
      },
      set: gatedSet,
      remove: async (key) => { disk.delete(key); },
    });
    const fencedRegistry = new SurfaceRegistry(gatedDurable, undefined, undefined, undefined, roomSurfaceRecords);
    for (let i = 0; i < 4; i++) {
      const id = roomIds[i]!;
      const addr = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${id}` };
      await fencedRegistry.write(addr, makeRoomView([makeMessage(1, i + 1)], id), isRoomView, nextSurfaceStamp());
    }
    gatedSet.mockClear();
    const revokedId = roomIds[0]!;
    const revokedAddr = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${revokedId}` };
    expect(fencedRegistry.peek(revokedAddr, isRoomView)).toBeNull();

    stops.push(observeRoomLiveState(fencedRegistry, () => viewer));
    gateReads = true;
    publishPhoneLiveEvent({ type: 'message-delta', roomId: revokedId, message: makeMessage(9, 1) });
    const compaction = flushRoomDeltaJournal(fencedRegistry);
    await vi.waitFor(() => expect(releaseRead).toBeTypeOf('function'));
    await fencedRegistry.remove(revokedAddr);
    purgeRoom(revokedAddr);
    releaseRead!(capturedBase);
    await compaction;

    expect(gatedSet).not.toHaveBeenCalled();
    gateReads = false;
    expect(await fencedRegistry.read(revokedAddr, isRoomView)).toBeNull();

    // Reset fencing: if client state resets while durable compaction is in flight, zero writes leak.
    releaseRead = undefined;
    capturedBase = null;
    const resetRoomId = roomIds[1]!;
    const resetRoomAddr = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${resetRoomId}` };
    // Push one more room so resetRoomId rotates out of RAM too.
    await fencedRegistry.write(
      { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${roomIds[4]!}` },
      makeRoomView([makeMessage(1, 5)], roomIds[4]!),
      isRoomView,
      nextSurfaceStamp(),
    );
    expect(fencedRegistry.peek(resetRoomAddr, isRoomView)).toBeNull();
    gatedSet.mockClear();
    gateReads = true;
    publishPhoneLiveEvent({ type: 'message-delta', roomId: resetRoomId, message: makeMessage(10, 2) });
    const resetCompaction = flushRoomDeltaJournal(fencedRegistry);
    await vi.waitFor(() => expect(releaseRead).toBeTypeOf('function'));
    resetClientState();
    releaseRead!(capturedBase);
    await resetCompaction;
    expect(gatedSet).not.toHaveBeenCalled();
  });

  it('retains evicted dirty room deltas across a failed compaction write so a later flush survives reload', async () => {
    const disk = new Map<string, string>();
    let failWrites = false;
    const setSpy = vi.fn(async (key: string, value: string) => {
      if (failWrites) throw new Error('disk write failed');
      disk.set(key, value);
    });
    const durable = new SurfaceResponseCache({
      get: async (key) => disk.get(key) ?? null,
      set: setSpy,
      remove: async (key) => { disk.delete(key); },
    });
    const registry = new SurfaceRegistry(durable, undefined, undefined, undefined, roomSurfaceRecords);
    const viewer = { relayUrl: RELAY, viewerPubkey: VIEWER };

    // Seed 5 rooms so room 0 rotates past MAX_INACTIVE_ROOMS = 3.
    const roomIds = Array.from({ length: 5 }, (_, idx) =>
      `${String(idx + 1).padStart(8, '0')}-3333-4111-8111-111111111111`,
    );
    for (let i = 0; i < roomIds.length; i++) {
      const id = roomIds[i]!;
      const addr = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${id}` };
      await registry.write(addr, makeRoomView([makeMessage(1, i + 1)], id), isRoomView, nextSurfaceStamp());
    }
    setSpy.mockClear();

    const evictedId = roomIds[0]!;
    const evictedAddr = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${evictedId}` };
    expect(registry.peek(evictedAddr, isRoomView)).toBeNull();

    stops.push(observeRoomLiveState(registry, () => viewer));

    const deltaMessage = makeMessage(2, 1);
    const deltaCursor = { messageId: deltaMessage.id, firstUnreadMessageId: null };
    const deltaCommands = [{ agentPubkey: AGENT, requestId: 'req-retry', createdAt: 3_000 }];
    const deltaTurn: RoomViewAgentTurn = {
      agentPubkey: AGENT,
      requestId: 'req-retry',
      status: 'working',
      createdAt: 3_000,
      version: 3,
    };

    // Fail the first compaction write.
    failWrites = true;
    publishPhoneLiveEvent({ type: 'message-delta', roomId: evictedId, message: deltaMessage });
    publishPhoneLiveEvent({ type: 'turn-delta', roomId: evictedId, turn: deltaTurn });
    publishPhoneLiveEvent({ type: 'read-state', roomId: evictedId, readCursor: deltaCursor });
    publishPhoneLiveEvent({ type: 'room-commands', roomId: evictedId, commands: deltaCommands });

    await flushRoomDeltaJournal(registry);
    expect(setSpy).toHaveBeenCalledTimes(1);

    // Storage recovers with NO new live events arriving; the next flush retries and persists cleanly.
    failWrites = false;
    await flushRoomDeltaJournal(registry);
    expect(setSpy).toHaveBeenCalledTimes(2);

    // Once persisted cleanly, a subsequent flush performs zero redundant writes.
    await flushRoomDeltaJournal(registry);
    expect(setSpy).toHaveBeenCalledTimes(2);

    // Process restart / cold reload proves the retried deltas survived on disk.
    resetClientState();
    const reloaded = new SurfaceRegistry(durable, undefined, undefined, undefined, roomSurfaceRecords);
    const reloadedView = await reloaded.read(evictedAddr, isRoomView);
    expect(reloadedView?.messages.map((m) => m.id)).toEqual([makeMessage(1, 1).id, deltaMessage.id]);
    expect(reloadedView?.latestAgentTurns[0]?.requestId).toBe('req-retry');
    expect(reloadedView?.viewer.readCursor).toEqual(deltaCursor);
    expect(reloadedView?.pendingAgentCommands).toEqual(deltaCommands);
  });

  it('fences rejected compaction writes across revocation and authoritative reopen so stale deltas stay purged', async () => {
    const disk = new Map<string, string>();
    let holdNextWrite = false;
    let rejectHeldWrite: ((reason: Error) => void) | undefined;
    const setSpy = vi.fn(async (key: string, value: string) => {
      if (holdNextWrite) {
        holdNextWrite = false;
        return new Promise<void>((_resolve, reject) => {
          rejectHeldWrite = reject;
        });
      }
      disk.set(key, value);
    });
    const durable = new SurfaceResponseCache({
      get: async (key) => disk.get(key) ?? null,
      set: setSpy,
      remove: async (key) => { disk.delete(key); },
    });
    const registry = new SurfaceRegistry(durable, undefined, undefined, undefined, roomSurfaceRecords);
    const viewer = { relayUrl: RELAY, viewerPubkey: VIEWER };
    const scope = identityScope(RELAY, VIEWER);

    // Seed 5 rooms so room 0 rotates past MAX_INACTIVE_ROOMS = 3.
    const roomIds = Array.from({ length: 5 }, (_, idx) =>
      `${String(idx + 1).padStart(8, '0')}-4444-4111-8111-111111111111`,
    );
    for (let i = 0; i < roomIds.length; i++) {
      const id = roomIds[i]!;
      const addr = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${id}` };
      await registry.write(addr, makeRoomView([makeMessage(1, i + 1)], id), isRoomView, nextSurfaceStamp());
    }
    setSpy.mockClear();

    const targetId = roomIds[0]!;
    const targetAddr = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${targetId}` };
    expect(registry.peek(targetAddr, isRoomView)).toBeNull();

    stops.push(observeRoomLiveState(registry, () => viewer));

    // Record pre-revocation deltas on the evicted room and hold its compaction write open.
    const staleMessage = makeMessage(2, 1);
    const staleCursor = { messageId: staleMessage.id, firstUnreadMessageId: null };
    const staleCommands = [{ agentPubkey: AGENT, requestId: 'req-stale', createdAt: 4_000 }];
    const staleTurn: RoomViewAgentTurn = {
      agentPubkey: AGENT,
      requestId: 'req-stale',
      status: 'working',
      createdAt: 4_000,
      version: 1,
    };

    holdNextWrite = true;
    publishPhoneLiveEvent({ type: 'message-delta', roomId: targetId, message: staleMessage });
    publishPhoneLiveEvent({ type: 'turn-delta', roomId: targetId, turn: staleTurn });
    publishPhoneLiveEvent({ type: 'read-state', roomId: targetId, readCursor: staleCursor });
    publishPhoneLiveEvent({ type: 'room-commands', roomId: targetId, commands: staleCommands });

    const compaction = flushRoomDeltaJournal(registry);
    await vi.waitFor(() => expect(rejectHeldWrite).toBeTypeOf('function'));

    // While the old compaction write is still open: revoke the room, then authoritatively reopen it.
    await registry.remove(targetAddr);
    purgeRoom(targetAddr);

    const freshMessage = makeMessage(50, 9);
    const freshView = makeRoomView([freshMessage], targetId);
    const reopenStamp = nextSurfaceStamp();
    noteAuthoritativeRoomRead(scope, targetId, reopenStamp);
    registry.publish(targetAddr, freshView, isRoomView, reopenStamp, { authoritative: true });

    // Now reject the stale in-flight compaction write.
    setSpy.mockClear();
    rejectHeldWrite!(new Error('stale compaction write failed'));
    await compaction;

    // Stale pre-revocation deltas must stay completely purged (never re-inserted into retryableEvicted).
    const projected = projectRoomDeltaJournal(scope, targetId, freshView, 0);
    expect(projected.messages.map((m) => m.id)).toEqual([freshMessage.id]);
    expect(projected.latestAgentTurns).toEqual([]);
    expect(projected.viewer.readCursor).toBeUndefined();
    expect(projected.pendingAgentCommands).toEqual([]);

    const folded = foldRoomDeltaJournal(scope, targetId, freshView, 0);
    expect(folded.messages.map((m) => m.id)).toEqual([freshMessage.id]);
    expect(folded.latestAgentTurns).toEqual([]);
    expect(folded.viewer.readCursor).toBeUndefined();
    expect(folded.pendingAgentCommands).toEqual([]);

    await flushRoomDeltaJournal(registry);
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('lets already-queued compactions finish and survive reload when a burst overflows both journal limits', async () => {
    const disk = new Map<string, string>();
    const durable = new SurfaceResponseCache({
      get: async (key) => disk.get(key) ?? null,
      set: async (key, value) => { disk.set(key, value); },
      remove: async (key) => { disk.delete(key); },
    });
    const registry = new SurfaceRegistry(durable, undefined, undefined, undefined, roomSurfaceRecords);
    const viewer = { relayUrl: RELAY, viewerPubkey: VIEWER };

    // 140 rooms exceeds BOTH deltaJournal (64) and retryableEvicted (64) limits (64 + 64 = 128).
    const totalRooms = 140;
    const roomIds = Array.from({ length: totalRooms }, (_, idx) =>
      `${String(idx + 1).padStart(8, '0')}-5555-4111-8111-111111111111`,
    );
    for (let i = 0; i < totalRooms; i++) {
      const id = roomIds[i]!;
      const addr = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${id}` };
      await registry.write(addr, makeRoomView([makeMessage(1, i + 1)], id), isRoomView, nextSurfaceStamp());
    }

    const oldestId = roomIds[0]!;
    const oldestAddr = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${oldestId}` };
    expect(registry.peek(oldestAddr, isRoomView)).toBeNull();

    stops.push(observeRoomLiveState(registry, () => viewer));

    // Fire a synchronous burst across all 140 rooms so room 0 overflows deltaJournal AND retryableEvicted.
    const oldestDelta = makeMessage(2, 1);
    const oldestCursor = { messageId: oldestDelta.id, firstUnreadMessageId: null };
    for (let i = 0; i < totalRooms; i++) {
      const id = roomIds[i]!;
      publishPhoneLiveEvent({ type: 'message-delta', roomId: id, message: makeMessage(2, i + 1) });
      if (i === 0) {
        publishPhoneLiveEvent({ type: 'read-state', roomId: id, readCursor: oldestCursor });
      }
    }

    // Wait for all queued compactions (including overflowed room 0) to complete.
    await flushRoomDeltaJournal(registry);

    // Process restart / cold reload proves the oldest overflowed room's delta survived on disk.
    resetClientState();
    const reloaded = new SurfaceRegistry(durable, undefined, undefined, undefined, roomSurfaceRecords);
    const reloadedOldest = await reloaded.read(oldestAddr, isRoomView);
    expect(reloadedOldest?.messages.map((m) => m.id)).toEqual([makeMessage(1, 1).id, oldestDelta.id]);
    expect(reloadedOldest?.viewer.readCursor).toEqual(oldestCursor);
  });

  it('skips parsing oversized payloads when a byte ceiling is provided while keeping warm RAM hits instant', async () => {
    const disk = new Map<string, string>();
    const durable = new SurfaceResponseCache({
      get: async (key) => disk.get(key) ?? null,
      set: async (key, value) => { disk.set(key, value); },
      remove: async (key) => { disk.delete(key); },
    });
    const maxBytes = 128 * 1024;
    const address = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${ROOM}` };
    const oversizedMessage: RoomViewMessage = {
      ...makeMessage(1),
      text: 'x'.repeat(maxBytes + 4_096),
    };
    const writer = new SurfaceRegistry(durable, undefined, undefined, undefined, roomSurfaceRecords);
    await writer.write(address, makeRoomView([oversizedMessage]), isRoomView, nextSurfaceStamp());
    resetClientState();

    const registry = new SurfaceRegistry(durable, undefined, undefined, undefined, roomSurfaceRecords, MAX_WARM_INACTIVE_ROOMS);
    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      const guarded = registry.restoreStored(address, isRoomView, (key) =>
        parseStoredSurface(disk.get(key) ?? null, maxBytes),
      );
      expect(guarded).toBeNull();
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }

    // Async read / idle hydration still loads the snapshot cleanly, after which warm RAM hits avoid disk.
    const hydrated = await registry.read(address, isRoomView);
    expect(hydrated?.messages[0]?.text.length).toBe(maxBytes + 4_096);

    const diskReadSpy = vi.fn(() => {
      throw new Error('warm RAM hit must not read disk');
    });
    const warmHit = registry.restoreStored(address, isRoomView, diskReadSpy);
    expect(warmHit?.messages[0]?.id).toBe(oversizedMessage.id);
    expect(diskReadSpy).not.toHaveBeenCalled();
  });
});
