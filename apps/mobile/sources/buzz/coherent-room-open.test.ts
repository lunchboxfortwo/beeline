import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SurfaceResponseCache,
  isChatListView,
  isRoomView,
  type ChatListView,
  type RoomView,
  type RoomViewAgentTurn,
  type RoomViewMessage,
} from '@beeline/buzz-client';
import { clientResetGeneration, resetClientState } from '@/sync/client-reset';
import { publishPhoneLiveEvent } from '@/sync/transport/phone-live-events';
import { identityScope } from './identity-records';
import {
  offerRoomView,
  purgeRoomMessageRecords,
  roomMessageRecord,
  roomSurfaceRecords,
  roomTailNeedsCoverage,
  roomTurns,
  selectRoomViewRecords,
} from './room-message-records';
import {
  flushRoomDeltaJournal,
  foldRoomDeltaJournal,
  observeRoomLiveState,
  purgeRoomDeltaJournal,
  seedOpeningPresences,
} from './room-live-state';
import { createChatLinkStore } from './chat-link-store';
import { SurfaceRegistry } from './surface-registry';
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

    // Must preserve all 29 cached older messages alongside M30 (never a 1-row island).
    expect(projected.messages.map((m) => m.id)).toEqual([
      ...cachedMessages.map((m) => m.id),
      newest.id,
    ]);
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
    expect(afterPreview.messages).toHaveLength(30);
    expect(afterPreview.messages[0]?.id).toBe(cachedMessages[0]!.id);
    expect(afterPreview.messages.at(-1)?.id).toBe(m31.id);
    expect(roomTailNeedsCoverage(scope, ROOM)).toBe(true);

    // Authoritative covering Room read clears tailNeedsCoverage.
    const authoritative = makeRoomView([...cachedMessages.slice(1), newest, m31]);
    offerRoomView(scope, authoritative, nextSurfaceStamp(), { authoritative: true });
    expect(roomTailNeedsCoverage(scope, ROOM)).toBe(false);
    expect(selectRoomViewRecords(scope, authoritative).messages.map((m) => m.id)).toEqual(
      authoritative.messages.map((m) => m.id),
    );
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
      await registry.write(addr, makeRoomView([makeMessage(1, i + 1)], id), isRoomView, nextSurfaceStamp());
    }
    setSpy.mockClear();

    // Room 0..6 have rotated past MAX_INACTIVE_ROOMS = 3.
    const evictedRoomId = roomIds[0]!;
    const evictedAddress = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${evictedRoomId}` };
    expect(registry.peek(evictedAddress, isRoomView)).toBeNull();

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
    expect(folded.messages.map((m) => m.id)).toEqual([makeMessage(1, 1).id, makeMessage(2, 1).id]);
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
    purgeRoomMessageRecords(scope, ROOM);
    purgeRoomDeltaJournal(scope, ROOM);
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
});
