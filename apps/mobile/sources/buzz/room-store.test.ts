import { afterEach, expect, it, vi } from 'vitest';
import type { ChatListView, RoomView, RoomViewMessage } from '@beeline/api-contract/phone';
import type { SurfaceCacheAddress } from '@/buzz/surface-registry';
import { resetClientState } from '@/sync/client-reset';
import { identityScope } from './identity-records';
import { offerRoomTail, purgeRoom, readmitRoom, roomDeckLatest, roomSurfaceRecords, writeDeckPreview } from './room-store';
import { nextSurfaceStamp } from './surface-clock';

// A purge clears the shared chat-link store, which reconnects through the live socket.
vi.mock('@/sync/transport/live-connection', () => ({
  sharedLiveConnection: () => ({ subscribeConnected: () => () => undefined }),
}));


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

it('a purged Room drops late previews until a read that started after the purge admits it', () => {
  const roomAddress: SurfaceCacheAddress = { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: `/room/${ROOM}` };
  const late = { ...reply, id: '3'.repeat(64), createdAt: 20 };
  offerRoomTail(scope, roomView(reply), 1);
  const readBeforePurge = nextSurfaceStamp();
  purgeRoom(roomAddress);
  expect(roomDeckLatest(scope, ROOM)).toBeUndefined();
  writeDeckPreview(scope, ROOM, late);
  expect(roomDeckLatest(scope, ROOM)).toBeUndefined();
  // A read already in flight when access ended cannot lift the fence.
  readmitRoom(scope, ROOM, readBeforePurge);
  writeDeckPreview(scope, ROOM, late);
  expect(roomDeckLatest(scope, ROOM)).toBeUndefined();
  // A chat list read after the purge shows membership again.
  roomSurfaceRecords.store(listAddress, listView(reply), nextSurfaceStamp());
  writeDeckPreview(scope, ROOM, late);
  expect(roomDeckLatest(scope, ROOM)?.id).toBe(late.id);
});

it('the sidebar picks the later millisecond when ids sort in the opposite order', () => {
  const earlier = { ...reply, id: 'f'.repeat(64), createdAtMs: 10001 };
  const later = { ...reply, id: ORIGINAL, createdAtMs: 10002 };
  offerRoomTail(scope, { ...roomView(later), messages: [earlier, later] }, 0);
  const list = roomSurfaceRecords.snapshot(listAddress, listView(earlier)) as ChatListView;
  expect(list.chats[0]?.latestMessage?.id).toBe(later.id);
});

it('a deleted preview falls back to the newest loaded Room row', () => {
  const earlier = { ...reply, id: '4'.repeat(64), createdAt: 5 };
  writeDeckPreview(scope, ROOM, reply, 1);
  writeDeckPreview(scope, ROOM, { ...reply, deleted: true }, 2, undefined, [earlier, reply]);
  expect(roomDeckLatest(scope, ROOM)?.id).toBe(earlier.id);
});

it('ignores hidden live status rows during tail refresh and deleted-preview fallback', () => {
  const visible = { ...reply, id: '5'.repeat(64), createdAt: 10 };
  const hiddenHandoff: RoomViewMessage = {
    ...reply,
    id: '6'.repeat(64),
    createdAt: 20,
    presentation: 'card',
    systemEvent: { kind: 'workflow-handoff', subject: { kind: 'agent', name: 'Bee' }, verb: 'handed off' },
  };
  const hiddenDecision: RoomViewMessage = {
    ...reply,
    id: '7'.repeat(64),
    createdAt: 30,
    presentation: 'card',
    systemEvent: { kind: 'squire-approval-decided', subject: { kind: 'system', name: 'Squire' }, verb: 'was allowed' },
  };

  offerRoomTail(scope, { ...roomView(visible), messages: [visible, hiddenHandoff, hiddenDecision] }, 1);
  expect(roomDeckLatest(scope, ROOM)?.id).toBe(visible.id);

  const deletedRow = { ...reply, id: '8'.repeat(64), createdAt: 40 };
  writeDeckPreview(scope, ROOM, deletedRow, 2);
  writeDeckPreview(scope, ROOM, { ...deletedRow, deleted: true }, 3, undefined, [visible, hiddenHandoff, hiddenDecision, deletedRow]);
  expect(roomDeckLatest(scope, ROOM)?.id).toBe(visible.id);
});
