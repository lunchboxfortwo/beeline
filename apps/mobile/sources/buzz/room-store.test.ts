import * as React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import type { ChatListView, RoomView, RoomViewMessage } from '@beeline/api-contract/phone';
import type { SurfaceCacheAddress } from '@/buzz/surface-registry';
import { resetClientState } from '@/sync/client-reset';
import { identityScope } from './identity-records';
import { roomTurns, writeRoomTurn, offerRoomView, purgeRoom, readmitRoom, roomMessageRecord, roomSurfaceRecords, stampRoomMessageRows, useRoomMessageRecords, useRoomTurnRecords, writeRoomMessage } from './room-store';
import { nextSurfaceStamp } from './surface-clock';

// A purge clears the shared chat-link store, which reconnects through the live socket.
vi.mock('@/sync/transport/live-connection', () => ({
  sharedLiveConnection: () => ({ subscribeConnected: () => () => undefined }),
}));

// Reproduction R1 on web: the Room read gives the reply its preview, then the
// chat list's latest-message copy of the same reply arrives without one.

const ROOM = '11111111-1111-4111-8111-111111111111';
const ORIGINAL = '1'.repeat(64), REPLY = '2'.repeat(64);
const VIEWER = 'a'.repeat(64), RELAY = 'https://relay.test';
const scope = identityScope(RELAY, VIEWER);
const author = { pubkey: 'b'.repeat(64), kind: 'human' as const, name: 'Sample Person' };
const reply: RoomViewMessage = {
  id: REPLY, text: 'Ship it', createdAt: 10, presentation: 'message', author,
  reply: { channelId: ROOM, eventId: ORIGINAL, rootId: ORIGINAL },
};
const replyPreview = { author: { pubkey: 'c'.repeat(64), kind: 'agent' as const, name: 'Sample Agent' }, text: 'Deploy plan ready' };
const roomView = (message: RoomViewMessage): RoomView => ({
  room: { id: ROOM, workspaceId: '22222222-2222-4222-8222-222222222222', name: 'Samples', visibility: 'public', archived: false, createdAt: 1, updatedAt: 1 },
  viewer: author, messages: [message], members: [], latestAgentTurns: [], pendingAgentCommands: [],
} as unknown as RoomView);
const listAddress: SurfaceCacheAddress = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: '/workspace/:id/chats' };
const listView = (message: RoomViewMessage): ChatListView => ({
  workspace: { id: '22222222-2222-4222-8222-222222222222', name: 'Samples', role: 'owner', updatedAt: 1 },
  viewer: author, chats: [{ room: roomView(message).room, latestMessage: message }], watchFilters: [], truncated: false,
} as unknown as ChatListView);

afterEach(() => resetClientState());

it('the chat list copy of a reply keeps the preview the Room read gave it', () => {
  offerRoomView(scope, roomView({ ...reply, replyPreview }), 1);
  roomSurfaceRecords.store(listAddress, listView({ ...reply }), 2);
  expect(roomMessageRecord(scope, ROOM, REPLY)?.replyPreview).toEqual(replyPreview);
});

it('a fresh Room read without a preview clears it, so a deleted original stops showing', () => {
  offerRoomView(scope, roomView({ ...reply, replyPreview }), 1);
  offerRoomView(scope, roomView({ ...reply }), 2);
  expect(roomMessageRecord(scope, ROOM, REPLY)?.replyPreview).toBeUndefined();
});

it('a live update without a preview clears it', () => {
  writeRoomMessage(scope, ROOM, { ...reply, replyPreview });
  writeRoomMessage(scope, ROOM, { ...reply });
  expect(roomMessageRecord(scope, ROOM, REPLY)?.replyPreview).toBeUndefined();
});

it('a chat list copy that names a different original does not borrow the old preview', () => {
  offerRoomView(scope, roomView({ ...reply, replyPreview }), 1);
  roomSurfaceRecords.store(listAddress, listView({ ...reply, reply: { channelId: ROOM, eventId: '3'.repeat(64), rootId: '3'.repeat(64) } }), 2);
  expect(roomMessageRecord(scope, ROOM, REPLY)?.replyPreview).toBeUndefined();
});

it('signs out with a two-Room desktop sidebar still reading its chat list', () => {
  const view = listView(reply);
  const [first] = view.chats;
  const second = { ...first, room: { ...first.room, id: '33333333-3333-4333-8333-333333333333' } };
  const stored = roomSurfaceRecords.store(listAddress, { ...view, chats: [first, second] }, 2);
  const previewIds = () => (roomSurfaceRecords.snapshot(listAddress, stored) as ChatListView)
    .chats.map(chat => chat.latestMessage?.id);
  expect(previewIds()).toEqual([REPLY, REPLY]);

  const snapshots: ReturnType<typeof previewIds>[] = [];
  let notifications = 0;
  const unsubscribe = roomSurfaceRecords.subscribe(() => {
    // A desktop sidebar reads immediately. Cap the reads so the previous
    // implementation fails the test instead of keeping the iterator alive.
    if (notifications++ < 5) snapshots.push(previewIds());
  });
  try {
    resetClientState();
    expect(notifications).toBe(2);
    expect(snapshots).toEqual([[undefined, undefined], [undefined, undefined]]);
  } finally {
    unsubscribe();
  }
});

it('a purged Room drops late writes until a read that started after the purge admits it', () => {
  const roomAddress: SurfaceCacheAddress = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${ROOM}` };
  const late = { ...reply, id: '3'.repeat(64), createdAt: 20 };
  offerRoomView(scope, roomView(reply), 1);
  const readBeforePurge = nextSurfaceStamp();
  purgeRoom(roomAddress);
  expect(roomMessageRecord(scope, ROOM, REPLY)).toBeUndefined();
  writeRoomMessage(scope, ROOM, late);
  expect(roomMessageRecord(scope, ROOM, late.id)).toBeUndefined();
  // A read already in flight when access ended cannot lift the fence.
  readmitRoom(scope, ROOM, readBeforePurge);
  writeRoomMessage(scope, ROOM, late);
  expect(roomMessageRecord(scope, ROOM, late.id)).toBeUndefined();
  // A chat list read after the purge shows membership again.
  roomSurfaceRecords.store(listAddress, listView(reply), nextSurfaceStamp());
  writeRoomMessage(scope, ROOM, late);
  expect(roomMessageRecord(scope, ROOM, late.id)).toBeDefined();
});

it('a mounted history window keeps rows read before a purge out, also after the Room is admitted again', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const roomAddress: SurfaceCacheAddress = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${ROOM}` };
  const row = (n: string, createdAt: number): RoomViewMessage => ({ ...reply, id: n.repeat(64), createdAt });
  const older = row('4', 5);
  let groups: (readonly RoomViewMessage[])[] = [[reply], [older]];
  let shown: readonly (readonly RoomViewMessage[])[] = [];
  function Window() {
    shown = useRoomMessageRecords(scope, ROOM, groups);
    return null;
  }
  const ids = () => shown.map(rows => rows.map(item => item.id));
  let renderer!: ReactTestRenderer;
  act(() => { renderer = create(React.createElement(Window)); });
  expect(ids()).toEqual([[REPLY], [older.id]]);
  const pageReadBeforePurge = nextSurfaceStamp();
  act(() => purgeRoom(roomAddress));
  act(() => renderer.update(React.createElement(Window)));
  expect(ids()).toEqual([[], []]);
  expect(roomMessageRecord(scope, ROOM, older.id)).toBeUndefined();

  // A newer Room read admits the Room and replaces the tail; the mounted
  // history group still holds the rows read before the purge.
  const fresh = row('5', 30);
  const readStamp = nextSurfaceStamp();
  stampRoomMessageRows([fresh], readStamp);
  readmitRoom(scope, ROOM, readStamp);
  groups = [[fresh], groups[1]!];
  act(() => renderer.update(React.createElement(Window)));
  expect(ids()).toEqual([[fresh.id], []]);
  expect(roomMessageRecord(scope, ROOM, fresh.id)).toBeDefined();
  expect(roomMessageRecord(scope, ROOM, older.id)).toBeUndefined();

  // A history page requested before the purge lands after readmission.
  const late = row('6', 3);
  stampRoomMessageRows([late], pageReadBeforePurge);
  groups = [[fresh], [late, older]];
  act(() => renderer.update(React.createElement(Window)));
  expect(ids()).toEqual([[fresh.id], []]);
  expect(roomMessageRecord(scope, ROOM, late.id)).toBeUndefined();
  act(() => renderer.unmount());
});

it('publishes a room response once and keeps its turn snapshot through a history edit', () => {
  const turn = { agentPubkey: author.pubkey, requestId: ORIGINAL, status: 'working' as const, createdAt: 10 };
  const view = { ...roomView(reply), latestAgentTurns: [turn] };
  const listener = vi.fn();
  const unsubscribe = roomSurfaceRecords.subscribe(listener);
  try {
    offerRoomView(scope, view, 1);
    expect(listener).toHaveBeenCalledTimes(1);
    const turns = roomTurns(scope, ROOM);
    writeRoomMessage(scope, ROOM, { ...reply, text: 'Edited' });
    expect(roomTurns(scope, ROOM)).toBe(turns);
    writeRoomTurn(scope, ROOM, { ...turn, status: 'complete' });
    expect(roomTurns(scope, ROOM)[0]?.status).toBe('complete');
  } finally {
    unsubscribe();
  }
});

it('the sidebar picks the later millisecond when ids sort in the opposite order', () => {
  const earlier = { ...reply, id: 'f'.repeat(64), createdAtMs: 10001 };
  const later = { ...reply, id: ORIGINAL, createdAtMs: 10002 };
  offerRoomView(scope, { ...roomView(later), messages: [earlier, later] }, 0);
  const list = roomSurfaceRecords.snapshot(listAddress, listView(earlier)) as ChatListView;
  expect(list.chats[0]?.latestMessage?.id).toBe(later.id);
});

it('an unrelated render and editing one history message leave other history records unread', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let reads = 0;
  const history = Array.from({ length: 600 }, (_, index) => ({
    ...reply, get id() { reads++; return String(index).padStart(64, '0'); },
  }));
  const turn = { agentPubkey: author.pubkey, requestId: ORIGINAL, status: 'working' as const, createdAt: 10 };
  offerRoomView(scope, { ...roomView(reply), latestAgentTurns: [turn] }, 1);
  let turns: ReturnType<typeof roomTurns> = [];
  let rows: readonly RoomViewMessage[] = [];
  function Window() {
    [rows] = useRoomMessageRecords(scope, ROOM, [history]);
    turns = useRoomTurnRecords(scope, ROOM);
    return null;
  }
  let renderer!: ReactTestRenderer;
  act(() => { renderer = create(React.createElement(Window)); });
  const originalTurns = turns;
  const edit = { ...history[300]!, text: 'Edited' };
  reads = 0;
  try {
    act(() => renderer.update(React.createElement(Window)));
    expect(reads).toBe(0);
    act(() => writeRoomMessage(scope, ROOM, edit));
    expect(rows[300]?.text).toBe('Edited');
    expect(reads).toBeLessThan(5);
    expect(turns).toBe(originalTurns);
  } finally {
    act(() => renderer.unmount());
  }
});
