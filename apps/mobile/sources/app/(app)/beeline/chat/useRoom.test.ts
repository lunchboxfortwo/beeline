import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RoomHistoryView, RoomView, RoomViewMessage } from '@beeline/api-contract/phone';
import type { LiveWireEvent } from '@/sync/transport/phone-live-events';

const VIEWER = 'b'.repeat(64);
const ROOM = '11111111-1111-4111-8111-111111111111';
const server = vi.hoisted(() => ({
  room: vi.fn<(roomId: string) => Promise<RoomView>>(),
  history: vi.fn<(roomId: string, before?: { createdAt: number; id: string }) => Promise<RoomHistoryView>>(),
  identity: vi.fn<() => Promise<{ publicKey: string; secretKey: Uint8Array }>>(),
  markRead: vi.fn<(roomId: string, messageId: string) => Promise<void>>(),
  markUnread: vi.fn<(roomId: string, messageId: string) => Promise<void>>(),
  emit: [] as Array<(live: unknown) => void>,
  removed: [] as string[],
}));

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
  Platform: { OS: 'android' },
}));
vi.mock('expo-router', () => ({ router: { replace: vi.fn() } }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/auth/buzz-identity-storage', () => ({
  peekBuzzViewerContext: () => ({ relayUrl: 'https://relay.test', viewerPubkey: 'b'.repeat(64) }),
  loadBuzzViewerPubkey: async () => 'b'.repeat(64),
  getEffectiveRelayUrl: async () => 'https://relay.test',
  loadBuzzIdentity: server.identity,
}));
vi.mock('@/buzz/community-storage', () => ({ saveActiveCommunityId: async () => undefined, saveLastViewedChannel: async () => undefined }));
vi.mock('@/buzz/reopen-dismissed-room', () => ({ reopenIfDismissed: async () => undefined }));
vi.mock('@/navigation/restored-page', () => ({ finishRestoredRoom: () => false }));
vi.mock('@/push/presented-notifications', () => ({
  dismissNativePresentedNotificationsForChannel: async () => undefined,
  dismissNativePresentedNotificationsForChannels: async () => undefined,
}));
vi.mock('@/sync/transport/live-connection', () => ({
  sharedLiveConnection: () => ({
    diagnostics: () => ({ generation: 1 }), commandState: () => ({ ready: true }), subscribeConnected: () => () => undefined,
  }),
}));
vi.mock('@/sync/transport/room-view-client', async () => {
  const { RoomViewHttpError } = await vi.importActual<typeof import('@/sync/transport/phone-socket-error')>('@/sync/transport/phone-socket-error');
  return {
    RoomViewHttpError,
    RoomViewClient: class {
      room(roomId: string, afterSend?: () => void) { afterSend?.(); return server.room(roomId); }
      history(roomId: string, before?: { createdAt: number; id: string }) { return server.history(roomId, before); }
      markRead(roomId: string, messageId: string) { return server.markRead(roomId, messageId); }
      markUnread(roomId: string, messageId: string) { return server.markUnread(roomId, messageId); }
    },
  };
});
vi.mock('@/sync/transport', async () => {
  const { publishPhoneLiveEvent } = await import('@/sync/transport/phone-live-events');
  return {
    MonolithRigTransport: class {
      async surfaceSubscribe(_filters: unknown, emit: (event: { monolithLive: LiveWireEvent }) => void) {
        // The live connection publishes to the socket listener before the Room's own watch.
        server.emit.push((live) => {
          publishPhoneLiveEvent(live as never);
          emit({ monolithLive: live as LiveWireEvent });
        });
        return () => undefined;
      }
    },
  };
});
vi.mock('@/buzz/message-outbox-storage', () => ({
  createRoomOutbox: () => ({
    restore: async () => undefined, list: () => [], subscribe: () => () => undefined, state: () => undefined,
    acknowledgeFailures: async () => undefined, reconcile: async () => undefined, retry: async () => [], remove: async () => undefined,
  }),
}));
vi.mock('@/buzz/surface-storage', async () => {
  const { purgeRoom } = await import('@/buzz/room-store');
  return {
    surfaceAddress: (relayOrigin: string, viewerPubkey: string, endpoint: string) => ({ relayOrigin, viewerPubkey, endpoint }),
    mobileSurfaceCache: {
      isRemoved: () => false,
      remove: async (address: { relayOrigin: string; viewerPubkey: string; endpoint: string }) => {
        server.removed.push(address.endpoint);
        purgeRoom(address);
      },
    },
  };
});

import { resetClientState } from '@/sync/client-reset';
import { RoomViewHttpError } from '@/sync/transport/phone-socket-error';
import { identityScope } from '@/buzz/identity-records';
import { observeRoomLiveState } from '@/buzz/room-live-state';
import { flushPersistedRooms, readPersistedRoom, replaceRoomTail, roomQueryClient, roomQueryKey, storedRoomRemoved } from '@/buzz/room-query';
import { hashKey } from '@tanstack/react-query';
import { useRoom, type RoomBindings, type UseRoomResult } from './useRoom';

const scope = identityScope('https://relay.test', VIEWER);
const hex = (n: number) => n.toString(16).padStart(64, '0');
const message = (n: number, text = `row ${n}`): RoomViewMessage => ({
  id: hex(n), text, createdAt: n, presentation: 'message', author: { pubkey: 'c'.repeat(64), kind: 'human', name: 'Ada' },
});
const roomView = (messages: RoomViewMessage[] = []): RoomView => ({
  room: { id: ROOM, workspaceId: '22222222-2222-4222-8222-222222222222', name: 'Room', archived: false, createdAt: 1, updatedAt: 1 },
  messages,
  members: [],
  latestAgentTurns: [],
  viewer: { identity: { pubkey: VIEWER, kind: 'human', name: 'Captain' }, role: 'owner', permissions: { send: true, manage: true } },
  repositoryResolution: 'none',
  watchFilters: [{ '#h': [ROOM] }],
});
const ids = (rows: readonly RoomViewMessage[] | undefined) => rows?.map((row) => row.id);

let current!: UseRoomResult;
let renderer: ReactTestRenderer | undefined;
function Harness({ channelId = ROOM, targetMessageId }: { channelId?: string; targetMessageId?: string }) {
  const bindingsRef = React.useRef<RoomBindings>({
    resetTranscript: () => undefined, restoreOutboxMessages: () => undefined,
    dismissOptimisticMessage: () => undefined, observeRoomSurface: () => undefined,
  });
  current = useRoom({ channelId, bindingsRef, ...(targetMessageId ? { targetMessageId } : {}) });
  return null;
}
async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
async function open(props: { channelId?: string; targetMessageId?: string } = {}) {
  await act(async () => { renderer = create(React.createElement(Harness, props)); });
  await settle();
}
async function live(frame: unknown) {
  await act(async () => { for (const emit of server.emit) emit(frame); });
  await settle();
}

const stopLive = observeRoomLiveState(() => ({ relayUrl: 'https://relay.test', viewerPubkey: VIEWER }));
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(stopLive);
beforeEach(() => {
  resetClientState();
  server.room.mockReset();
  server.history.mockReset();
  server.markRead.mockReset().mockResolvedValue(undefined);
  server.markUnread.mockReset().mockResolvedValue(undefined);
  server.identity.mockReset().mockResolvedValue({ publicKey: VIEWER, secretKey: new Uint8Array(32) });
  server.emit.length = 0;
  server.removed.length = 0;
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
});

describe('useRoom', () => {
  it('does not redraw the first Room visit just to clear its initial state', async () => {
    server.identity.mockImplementationOnce(() => new Promise(() => undefined));
    const commits = vi.fn();
    await act(async () => {
      renderer = create(React.createElement(React.Profiler, { id: 'Room', onRender: commits },
        React.createElement(Harness)));
    });
    expect(server.identity).toHaveBeenCalledOnce();
    expect(commits).toHaveBeenCalledOnce();
  });

  it('opens a saved Room offline: cached messages show and a failed read leaves them in place', async () => {
    roomQueryClient.setQueryData(roomQueryKey(scope, ROOM), replaceRoomTail(undefined, roomView([message(1)]), 1));
    await flushPersistedRooms();
    roomQueryClient.clear();
    server.room.mockRejectedValue(new Error('offline'));
    await act(async () => { renderer = create(React.createElement(Harness)); });
    expect(ids(current.roomSurface?.messages)).toEqual([hex(1)]);
    await settle();
    expect(ids(current.roomSurface?.messages)).toEqual([hex(1)]);
  });

  it('shows a live message and a live edit without another Room read', async () => {
    server.room.mockResolvedValue(roomView([message(1)]));
    await open();
    expect(server.room).toHaveBeenCalledTimes(1);
    await live({ type: 'message-delta', roomId: ROOM, message: message(2) });
    await live({ type: 'message-delta', roomId: ROOM, message: { ...message(1, 'edited'), version: 1 } });
    expect(current.roomSurface?.messages.map((row) => row.text)).toEqual(['edited', 'row 2']);
    expect(server.room).toHaveBeenCalledTimes(1);
  });

  it('loads older pages until history ends', async () => {
    server.room.mockResolvedValue(roomView([message(10)]));
    server.history.mockResolvedValueOnce({ roomId: ROOM, messages: [message(5)], nextBefore: { createdAt: 5, id: hex(5) } })
      .mockResolvedValueOnce({ roomId: ROOM, messages: [message(1)] });
    await open();
    await act(async () => current.history.loadOlder());
    await settle();
    await act(async () => current.history.loadOlder());
    await settle();
    expect(ids(current.history.rows)).toEqual([hex(1), hex(5)]);
    expect(current.history.status).toBe('complete');
    expect(server.history.mock.calls.map(([, before]) => before?.id)).toEqual([hex(10), hex(5)]);
  });

  it('loads one older page for repeated scrolls while a gap read recovers a missed message', async () => {
    server.room.mockResolvedValueOnce(roomView([message(10)]));
    await open();
    let recover!: (view: RoomView) => void;
    server.room.mockImplementationOnce(() => new Promise((resolve) => { recover = resolve; }));
    server.history.mockResolvedValue({ roomId: ROOM, messages: [message(5)], nextBefore: { createdAt: 5, id: hex(5) } });
    await live({ type: 'invalidate', reason: 'watermark-gap', roomId: ROOM });
    for (let scroll = 0; scroll < 3; scroll++) await act(async () => current.history.loadOlder());
    expect(current.history.status).toBe('loading');
    await act(async () => recover(roomView([message(10), message(11)])));
    await settle();
    expect(ids(current.roomSurface?.messages)).toEqual([hex(10), hex(11)]);
    expect(server.history).toHaveBeenCalledTimes(1);
    expect(ids(current.history.rows)).toEqual([hex(5)]);
  });

  it('reads a notification target in older history before the jump settles', async () => {
    server.room.mockResolvedValue(roomView([message(10)]));
    server.history.mockResolvedValue({ roomId: ROOM, messages: [message(3)], nextBefore: { createdAt: 3, id: hex(3) } });
    await open({ targetMessageId: hex(3) });
    expect(ids(current.history.rows)).toEqual([hex(3)]);
    expect(current.destinationReadSettled).toBe(true);
  });

  it('removes the Room and its saved page when access ends on a read', async () => {
    roomQueryClient.setQueryData(roomQueryKey(scope, ROOM), replaceRoomTail(undefined, roomView([message(1)]), 1));
    await flushPersistedRooms();
    server.room.mockRejectedValue(new RoomViewHttpError(403, 'forbidden'));
    await open();
    expect(current.roomSurface).toBeNull();
    expect(server.removed).toEqual([`/room/${ROOM}`]);
    expect(readPersistedRoom(scope, ROOM)).toBeUndefined();
    await live({ type: 'message-delta', roomId: ROOM, message: message(2) });
    expect(current.roomSurface).toBeNull();
  });

  it('ends the visit and clears the transcript when an older page is refused', async () => {
    server.room.mockResolvedValue(roomView([message(10)]));
    server.history.mockRejectedValue(new RoomViewHttpError(403, 'forbidden'));
    await open();
    await act(async () => current.history.loadOlder());
    await settle();
    expect(current.roomSurface).toBeNull();
    expect(readPersistedRoom(scope, ROOM)).toBeUndefined();
  });

  it('clears the open Room at once when another tab removes it', async () => {
    server.room.mockResolvedValue(roomView([message(1)]));
    await open();
    expect(current.roomSurface).not.toBeNull();
    await act(async () => storedRoomRemoved(`room-${hashKey(roomQueryKey(scope, ROOM))}`));
    expect(current.roomSurface).toBeNull();
    expect(current.hydrationError).toBe('Room access ended.');
  });

  it('clears the open Room when access ends live', async () => {
    server.room.mockResolvedValue(roomView([message(1)]));
    await open();
    await live({ type: 'invalidate', reason: 'room-access', roomId: ROOM });
    expect(current.roomSurface).toBeNull();
    expect(current.hydrationError).toBe('Room access ended.');
  });

  it('shows nothing from the previous account after an account switch', async () => {
    server.room.mockResolvedValue(roomView([message(1)]));
    await open();
    await act(async () => resetClientState());
    expect(current.roomSurface).toBeNull();
  });

  it('reads the newest page once on a socket gap', async () => {
    server.room.mockResolvedValueOnce(roomView([message(1)])).mockResolvedValueOnce(roomView([message(1), message(2)]));
    await open();
    await live({ type: 'invalidate', reason: 'watermark-gap', roomId: ROOM });
    expect(server.room).toHaveBeenCalledTimes(2);
    expect(ids(current.roomSurface?.messages)).toEqual([hex(1), hex(2)]);
  });

  it('opens a draft lane from the Room watch', async () => {
    server.room.mockResolvedValue(roomView());
    await open();
    await live({ type: 'draft', roomId: ROOM, agentId: 'd'.repeat(64), turnId: 'turn', text: 'Thinking' });
    expect(current.liveOverlays.map((overlay) => overlay.kind)).toEqual(['draft']);
  });

  it('waits for the authoritative Room read before marking a cached unread Room read', async () => {
    roomQueryClient.setQueryData(roomQueryKey(scope, ROOM), replaceRoomTail(undefined, roomView([message(1)]), 1));
    await flushPersistedRooms();
    roomQueryClient.clear();
    let resolveRoom!: (view: RoomView) => void;
    server.room.mockImplementationOnce(() => new Promise((resolve) => { resolveRoom = resolve; }));

    await open();
    expect(ids(current.roomSurface?.messages)).toEqual([hex(1)]);
    expect(server.markRead).not.toHaveBeenCalled();

    await act(async () => resolveRoom(roomView([message(1), message(2)])));
    await settle();
    expect(server.markRead).toHaveBeenCalledTimes(1);
    expect(server.markRead).toHaveBeenCalledWith(ROOM, hex(2));
  });

  it('does not leak authoritativeRead from the previous Room when switching to a cached Room', async () => {
    const OTHER_ROOM = '33333333-3333-4333-8333-333333333333';
    const otherView = (messages: RoomViewMessage[]): RoomView => ({
      ...roomView(messages),
      room: { ...roomView().room, id: OTHER_ROOM, name: 'Other' },
      watchFilters: [{ '#h': [OTHER_ROOM] }],
    });
    roomQueryClient.setQueryData(roomQueryKey(scope, OTHER_ROOM), replaceRoomTail(undefined, otherView([message(1)]), 1));
    await flushPersistedRooms();
    roomQueryClient.clear();

    let resolveOther!: (view: RoomView) => void;
    server.room.mockImplementation((roomId) => roomId === ROOM
      ? Promise.resolve(roomView([message(10)]))
      : new Promise((resolve) => { resolveOther = resolve; }));

    await open({ channelId: ROOM });
    expect(server.markRead).toHaveBeenCalledWith(ROOM, hex(10));
    server.markRead.mockClear();

    await act(async () => { renderer!.update(React.createElement(Harness, { channelId: OTHER_ROOM })); });
    await settle();
    expect(ids(current.roomSurface?.messages)).toEqual([hex(1)]);
    expect(server.markRead).not.toHaveBeenCalled();

    await act(async () => resolveOther(otherView([message(1), message(2)])));
    await settle();
    expect(server.markRead).toHaveBeenCalledTimes(1);
    expect(server.markRead).toHaveBeenCalledWith(OTHER_ROOM, hex(2));
  });

  it('keeps markUnread suspended when the open Room updates', async () => {
    server.room.mockResolvedValue(roomView([message(1), message(2)]));
    await open();
    expect(server.markRead).toHaveBeenCalledWith(ROOM, hex(2));
    server.markRead.mockClear();

    await act(async () => { await current.markUnreadFrom(hex(2)); });
    expect(server.markUnread).toHaveBeenCalledWith(ROOM, hex(2));

    await live({ type: 'message-delta', roomId: ROOM, message: message(3) });
    expect(server.markRead).not.toHaveBeenCalled();
  });
});
