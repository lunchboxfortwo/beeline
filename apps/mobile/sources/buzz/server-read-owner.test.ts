import { afterEach, expect, it, vi } from 'vitest';
import type { ChatListView, RoomView, RoomViewMessage } from '@beeline/api-contract/phone';
import { identityScope } from './identity-records';
const io = vi.hoisted(() => ({
  chats: vi.fn(),
  value: null as ChatListView | null,
  onTailRead: undefined as undefined | ((scope: string, view: RoomView, stamp: number) => void),
}));
vi.mock('react-native', () => ({ AppState: { currentState: 'active' } }));
vi.mock('@/auth/buzz-identity-storage', () => ({
  loadBuzzIdentity: async () => ({ publicKey: 'viewer' }),
  peekBuzzViewerContext: () => null,
}));
vi.mock('@/sync/client-reset', () => ({ subscribeClientReset: () => () => {} }));
vi.mock('@/sync/transport/live-connection', () => ({
  sharedLiveConnection: () => ({ register: async () => () => {}, isViewing: () => false }),
}));
vi.mock('@/sync/transport/room-view-client', () => ({
  RoomViewClient: class {
    chats = io.chats;
  },
}));
vi.mock('./room-store', () => ({ indexedPreviewId: () => undefined }));
vi.mock('./room-live-state', () => ({
  observeRoomLiveState: (_viewer: unknown, onTailRead?: (scope: string, view: RoomView, stamp: number) => void) => {
    io.onTailRead = onTailRead;
  },
}));
vi.mock('./room-corner-store', () => ({
  applyChatListCorners: () => {},
  cornerStoreClock: () => 0,
  getRoomCornerSummary: () => undefined,
}));
vi.mock('./surface-storage', () => ({
  surfaceAddress: () => 'chats',
  mobileSurfaceCache: {
    peek: () => io.value,
    read: async () => io.value,
    publish: (_address: unknown, value: ChatListView) => {
      io.value = value;
    },
    persist: async () => {},
    subscribe: () => () => {},
    clear: () => {
      io.value = null;
    },
  },
}));
import { acquireChatList, readChatList, resetChatListStoresForTest } from './server-read-owner';
const key = { relayUrl: 'https://server.test', viewerPubkey: 'viewer', workspaceId: 'workspace' };
const view = (name: string) =>
  ({
    workspace: { id: 'workspace', name },
    chats: [],
    watchFilters: [],
    viewer: {},
  }) as unknown as ChatListView;
afterEach(() => {
  resetChatListStoresForTest();
  vi.clearAllMocks();
});

it('waits for a post-action list read despite cached and older in-flight answers', async () => {
  io.value = view('cached');
  const pending: Array<(value: ChatListView) => void> = [];
  io.chats.mockImplementation(() => new Promise<ChatListView>((resolve) => pending.push(resolve)));
  const held = acquireChatList(key, { visible: () => true });
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  pending.shift()!(view('confirmed before close'));
  await vi.waitFor(() => expect(held.confirmed()).toBe(true));
  expect(await readChatList(key)).toEqual(view('confirmed before close'));
  held.force();
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  let settled = false;
  const fresh = readChatList(key, true).then((value) => {
    settled = true;
    return value;
  });
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  pending.shift()!(view('old in-flight answer'));
  await vi.waitFor(() => expect(held.current()?.workspace.name).toBe('old in-flight answer'));
  expect(settled).toBe(false);
  pending.shift()!(view('after close'));
  expect(await fresh).toEqual(view('after close'));
  held.release();
});

it('reconciles stale unread:true from an authoritative Room read without clobbering newer countable arrivals', async () => {
  const ROOM = '11111111-1111-4111-8111-111111111111';
  const AGENT = 'b'.repeat(64);
  const M1: RoomViewMessage = {
    id: '1'.repeat(64),
    text: 'first',
    createdAt: 10,
    presentation: 'message',
    author: { pubkey: AGENT, kind: 'agent', name: 'Bee' },
  };
  const M2: RoomViewMessage = {
    id: '2'.repeat(64),
    text: 'second',
    createdAt: 20,
    presentation: 'message',
    author: { pubkey: AGENT, kind: 'agent', name: 'Bee' },
  };
  const chatList = (latestMessage: RoomViewMessage, unread: boolean): ChatListView => ({
    workspace: { id: 'workspace', name: 'Hive', visibility: 'public', role: 'owner', updatedAt: 1 },
    viewer: { pubkey: 'viewer', kind: 'human', name: 'Owner' },
    chats: [{
      room: { id: ROOM, workspaceId: 'workspace', name: 'experiments', visibility: 'public', archived: false, createdAt: 1, updatedAt: 1 },
      leaveDeletesRoom: false,
      memberCount: 2,
      latestAgentTurns: [],
      latestMessage,
      unread,
    }],
    truncated: false,
    watchFilters: [],
  });
  const roomTail = (
    messages: RoomViewMessage[],
    readCursor: RoomView['viewer']['readCursor'],
    unavailableEnrichment?: RoomView['unavailableEnrichment'],
  ): RoomView => ({
    room: { id: ROOM, workspaceId: 'workspace', name: 'experiments', visibility: 'public', archived: false, createdAt: 1, updatedAt: 1 },
    messages,
    members: [],
    latestAgentTurns: [],
    viewer: {
      identity: { pubkey: 'viewer', kind: 'human', name: 'Owner' },
      role: 'owner',
      permissions: { send: true, manage: true },
      readCursor,
    },
    ...(unavailableEnrichment ? { unavailableEnrichment } : {}),
    repositoryResolution: 'none',
    watchFilters: [{ '#h': [ROOM] }],
  });

  const scope = identityScope(key.relayUrl, key.viewerPubkey);
  io.chats.mockResolvedValueOnce(chatList(M1, true));
  const held = acquireChatList(key, { visible: () => true });
  await vi.waitFor(() => expect(held.confirmed()).toBe(true));
  expect(held.current()?.chats[0]?.unread).toBe(true);

  // Degraded readCursor must not clear unread.
  io.onTailRead?.(scope, roomTail([M1], { messageId: M1.id, firstUnreadMessageId: null, unreadCount: 0 }, ['readCursor']), 10);
  expect(held.current()?.chats[0]?.unread).toBe(true);

  // Explicit unread cursor must not clear unread.
  io.onTailRead?.(scope, roomTail([M1], { messageId: null, firstUnreadMessageId: M1.id, unreadCount: 1 }), 11);
  expect(held.current()?.chats[0]?.unread).toBe(true);

  // Authoritative readCursor with firstUnreadMessageId: null clears stale unread:true.
  io.onTailRead?.(scope, roomTail([M1], { messageId: M1.id, firstUnreadMessageId: null, unreadCount: 0 }), 12);
  expect(held.current()?.chats[0]?.unread).toBe(false);

  // If a newer incoming countable message already replaced latestMessage, do not clear unread:true.
  io.value = chatList(M2, true);
  io.onTailRead?.(scope, roomTail([M1], { messageId: M1.id, firstUnreadMessageId: null, unreadCount: 0 }), 13);
  expect(held.current()?.chats[0]?.unread).toBe(true);

  // Also do not clear if the newer incoming message was replayed onto view.messages after readCursor.messageId.
  io.onTailRead?.(scope, roomTail([M1, M2], { messageId: M1.id, firstUnreadMessageId: null, unreadCount: 0 }), 14);
  expect(held.current()?.chats[0]?.unread).toBe(true);

  // If a Room tail read reconciles while a chat-list read is in flight, it must not clobber a newer M2 returned by that read.
  let finishRead!: (value: ChatListView) => void;
  io.chats.mockImplementationOnce(() => new Promise<ChatListView>((resolve) => { finishRead = resolve; }));
  io.value = chatList(M1, true);
  held.force();
  await vi.waitFor(() => expect(finishRead).toBeTypeOf('function'));
  io.onTailRead?.(scope, roomTail([M1], { messageId: M1.id, firstUnreadMessageId: null, unreadCount: 0 }), 15);
  expect(held.current()?.chats[0]?.unread).toBe(false);
  finishRead(chatList(M2, true));
  await vi.waitFor(() => expect(held.current()?.chats[0]?.latestMessage?.id).toBe(M2.id));
  expect(held.current()?.chats[0]?.unread).toBe(true);

  held.release();
});
