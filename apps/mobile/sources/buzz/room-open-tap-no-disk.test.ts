import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isChatListView, isRoomView, isWorkspaceView, type ChatListView, type RoomView, type RoomViewMessage, type WorkspaceView } from '@beeline/api-contract/phone';
import { surfaceCacheKey } from '@/buzz/surface-registry';

const storage = vi.hoisted(() => ({
  stores: new Map<string, Map<string, string>>(),
  getStringCalls: [] as Array<{ id: string; key: string }>,
  setCalls: [] as Array<{ id: string; key: string }>,
  deleteCalls: [] as Array<{ id: string; key: string }>,
  networkReads: [] as string[],
  viewer: { relayUrl: 'https://relay.test', viewerPubkey: 'a'.repeat(64) } as {
    relayUrl: string;
    viewerPubkey: string;
  } | null,
}));

vi.mock('react-native-mmkv', () => ({
  MMKV: class {
    private readonly id: string;
    private readonly map: Map<string, string>;

    constructor({ id }: { id: string }) {
      this.id = id;
      this.map = storage.stores.get(id) ?? new Map<string, string>();
      storage.stores.set(id, this.map);
    }

    getString(key: string) {
      storage.getStringCalls.push({ id: this.id, key });
      return this.map.get(key);
    }

    set(key: string, value: string) {
      storage.setCalls.push({ id: this.id, key });
      this.map.set(key, value);
    }

    delete(key: string) {
      storage.deleteCalls.push({ id: this.id, key });
      this.map.delete(key);
    }

    getAllKeys() {
      return [...this.map.keys()];
    }
  },
}));

vi.mock('@/buzz/room-transition-work', () => ({
  deferRoomWrite: (_key: string, work: () => Promise<void>) => work(),
}));

vi.mock('@/auth/buzz-identity-storage', () => ({
  peekBuzzViewerContext: () => storage.viewer,
  loadBuzzViewerPubkey: async () => storage.viewer?.viewerPubkey ?? null,
}));

vi.mock('@/buzz/runtime-config', () => ({
  getBuzzRuntimeConfig: () => ({
    monolithUrl: 'https://relay.test',
    relayUrl: 'https://usebeeline.app',
  }),
}));

vi.mock('@/sync/transport/room-view-client', () => ({
  readPushedMonolithRoom: (roomId: string) => {
    storage.networkReads.push(roomId);
    return new Promise<RoomView>(() => undefined);
  },
}));

import { resetClientState } from '@/sync/client-reset';
import { publishPhoneLiveEvent } from '@/sync/transport/phone-live-events';
import { dispatchRoomOpenTap } from './room-open-prefetch';
import { getRoomCornerSummary } from './room-corner-store';
import { registerCornerSummaryViewer } from './room-corner-storage';
import { observeRoomLiveState } from './room-live-state';
import {
  clearMobileSurfaceStorage,
  mobileSurfaceCache,
  surfaceAddress,
} from './surface-storage';
import { nextSurfaceStamp } from './surface-clock';

const RELAY = 'https://relay.test';
const VIEWER = 'a'.repeat(64);
const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const WARM_ROOM = '11111111-1111-4111-8111-111111111101';
const COLD_DISK_ROOM = '11111111-1111-4111-8111-111111111102';
const viewerIdentity = { pubkey: VIEWER, kind: 'human' as const, name: 'Captain' };

function makeMessage(index: number): RoomViewMessage {
  return {
    id: String(index).padStart(64, '0'),
    text: `Message ${index}`,
    createdAt: 1_000 + index,
    presentation: 'message',
    author: viewerIdentity,
  };
}

function makeRoom(roomId: string, messages: RoomViewMessage[]): RoomView {
  return {
    room: { id: roomId, name: `Room ${roomId.slice(-2)}`, workspaceId: WORKSPACE },
    messages,
    members: [{ identity: viewerIdentity, role: 'owner' }],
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

function seedStoredSurface(endpoint: string, value: unknown, params?: Record<string, string>): void {
  const responseStore = storage.stores.get('buzz-surface-responses')!;
  const key = `surface.${encodeURIComponent(
    surfaceCacheKey(surfaceAddress(RELAY, VIEWER, endpoint, params)),
  )}`;
  responseStore.set(key, JSON.stringify(value));
}

describe('tap navigation never reads or parses stored surfaces before dispatch', () => {
  const stops: Array<() => void> = [];

  beforeEach(() => {
    storage.getStringCalls.length = 0;
    storage.setCalls.length = 0;
    storage.deleteCalls.length = 0;
    storage.networkReads.length = 0;
    registerCornerSummaryViewer(() => storage.viewer);
    clearMobileSurfaceStorage();
    resetClientState();
  });

  afterEach(() => {
    stops.splice(0).forEach((stop) => stop());
    clearMobileSurfaceStorage();
    resetClientState();
  });

  it('performs zero MMKV reads, writes, deletes, and zero JSON.parse calls before navigate() on both warm and cold/unprewarmed taps', async () => {
    // Seed disk with an unprewarmed room, workspace, and chat list.
    const coldRoom = makeRoom(COLD_DISK_ROOM, [makeMessage(1), makeMessage(2)]);
    const warmRoom = makeRoom(WARM_ROOM, [makeMessage(10), makeMessage(11)]);
    const workspaceView: WorkspaceView = {
      workspace: { id: WORKSPACE, name: 'Beeline', role: 'owner', updatedAt: 1 },
      viewer: viewerIdentity,
      members: [{ identity: viewerIdentity, role: 'owner' }],
      rooms: [],
    } as unknown as WorkspaceView;
    const listView: ChatListView = {
      workspace: { id: WORKSPACE, name: 'Beeline', role: 'owner', updatedAt: 1 },
      viewer: viewerIdentity,
      chats: [
        {
          room: warmRoom.room,
          latestMessage: makeMessage(11),
          cornerCount: 2,
          openCorners: [{ id: 'c1', name: 'thread-a', state: 'working' }],
        },
        { room: coldRoom.room, latestMessage: makeMessage(2) },
      ],
      watchFilters: [],
      truncated: false,
    } as ChatListView;

    seedStoredSurface(`/room/${COLD_DISK_ROOM}`, coldRoom);
    seedStoredSurface('/workspace/:id', workspaceView, { workspaceId: WORKSPACE });
    seedStoredSurface('/workspace/:id/chats', listView, { workspaceId: WORKSPACE });

    // Seed WARM_ROOM and ChatListView in RAM (leaving WARM_ROOM's corner summary unseeded
    // so warm tap exercises RAM-only corner-summary seeding without persisting to MMKV).
    stops.push(observeRoomLiveState(mobileSurfaceCache, () => storage.viewer));
    mobileSurfaceCache.publish(
      surfaceAddress(RELAY, VIEWER, '/workspace/:id/chats', { workspaceId: WORKSPACE }),
      listView,
      isChatListView,
      nextSurfaceStamp(),
    );
    mobileSurfaceCache.publish(
      surfaceAddress(RELAY, VIEWER, `/room/${WARM_ROOM}`),
      warmRoom,
      isRoomView,
      nextSurfaceStamp(),
    );
    publishPhoneLiveEvent({
      type: 'read-state',
      roomId: WARM_ROOM,
      readCursor: { messageId: makeMessage(11).id, firstUnreadMessageId: null },
    });

    // Sanity check: WARM_ROOM + ChatListView are in RAM (corner summary still absent),
    // while COLD_DISK_ROOM is ONLY on disk (not in RAM).
    expect(mobileSurfaceCache.peek(surfaceAddress(RELAY, VIEWER, `/room/${WARM_ROOM}`), isRoomView)).not.toBeNull();
    expect(mobileSurfaceCache.peek(surfaceAddress(RELAY, VIEWER, '/workspace/:id/chats', { workspaceId: WORKSPACE }), isChatListView)).not.toBeNull();
    expect(getRoomCornerSummary(WARM_ROOM)).toBeUndefined();
    expect(mobileSurfaceCache.peek(surfaceAddress(RELAY, VIEWER, `/room/${COLD_DISK_ROOM}`), isRoomView)).toBeNull();
    expect(mobileSurfaceCache.peek(surfaceAddress(RELAY, VIEWER, '/workspace/:id', { workspaceId: WORKSPACE }), isWorkspaceView)).toBeNull();

    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      // 1. Warm tap (with missing corner summary + uncompacted RAM cursor delta):
      //    zero disk reads, zero disk writes/deletes, and zero JSON.parse before navigate(),
      //    while seeding the tapped room's corner summary in RAM.
      storage.getStringCalls.length = 0;
      storage.setCalls.length = 0;
      storage.deleteCalls.length = 0;
      parseSpy.mockClear();
      let warmGetsBeforeNavigate = -1;
      let warmSetsBeforeNavigate = -1;
      let warmDeletesBeforeNavigate = -1;
      let warmParsesBeforeNavigate = -1;
      const warmNavigate = vi.fn(() => {
        warmGetsBeforeNavigate = storage.getStringCalls.length;
        warmSetsBeforeNavigate = storage.setCalls.length;
        warmDeletesBeforeNavigate = storage.deleteCalls.length;
        warmParsesBeforeNavigate = parseSpy.mock.calls.length;
      });

      dispatchRoomOpenTap(WARM_ROOM, { navigate: warmNavigate });
      expect(warmNavigate).toHaveBeenCalledExactlyOnceWith(WARM_ROOM);
      expect(warmGetsBeforeNavigate).toBe(0);
      expect(warmSetsBeforeNavigate).toBe(0);
      expect(warmDeletesBeforeNavigate).toBe(0);
      expect(warmParsesBeforeNavigate).toBe(0);
      expect(getRoomCornerSummary(WARM_ROOM)).toEqual({
        cornerCount: 2,
        openCorners: [{ id: 'c1', name: 'thread-a', state: 'working' }],
      });

      // 2. Cold/unprewarmed tap (room exists in MMKV on disk, NOT in RAM):
      //    zero disk reads, writes, deletes, and zero JSON.parse before navigate().
      storage.getStringCalls.length = 0;
      storage.setCalls.length = 0;
      storage.deleteCalls.length = 0;
      parseSpy.mockClear();
      let coldGetsBeforeNavigate = -1;
      let coldSetsBeforeNavigate = -1;
      let coldDeletesBeforeNavigate = -1;
      let coldParsesBeforeNavigate = -1;
      const coldNavigate = vi.fn(() => {
        coldGetsBeforeNavigate = storage.getStringCalls.length;
        coldSetsBeforeNavigate = storage.setCalls.length;
        coldDeletesBeforeNavigate = storage.deleteCalls.length;
        coldParsesBeforeNavigate = parseSpy.mock.calls.length;
      });

      dispatchRoomOpenTap(COLD_DISK_ROOM, { navigate: coldNavigate });
      expect(coldNavigate).toHaveBeenCalledExactlyOnceWith(COLD_DISK_ROOM);
      expect(coldGetsBeforeNavigate).toBe(0);
      expect(coldSetsBeforeNavigate).toBe(0);
      expect(coldDeletesBeforeNavigate).toBe(0);
      expect(coldParsesBeforeNavigate).toBe(0);
      expect(storage.networkReads).toContain(COLD_DISK_ROOM);
    } finally {
      parseSpy.mockRestore();
    }

    // Off-tap async disk hydration restores the unprewarmed room after tap dispatch completes.
    await vi.waitFor(() => {
      const hydrated = mobileSurfaceCache.peek(
        surfaceAddress(RELAY, VIEWER, `/room/${COLD_DISK_ROOM}`),
        isRoomView,
      );
      expect(hydrated?.messages.map((m) => m.id)).toEqual([makeMessage(1).id, makeMessage(2).id]);
    });
  });
});
