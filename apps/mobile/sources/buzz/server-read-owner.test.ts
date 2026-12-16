import { afterEach, expect, it, vi } from 'vitest';
import { projectSidebarPreview, type ChatListView, type RoomView, type RoomViewMessage } from '@beeline/api-contract/phone';
import { identityScope } from './identity-records';
const io = vi.hoisted(() => ({
  chats: vi.fn(),
  value: null as ChatListView | null,
  onTailRead: undefined as undefined | ((scope: string, view: RoomView, stamp: number) => void),
  onFrame: undefined as undefined | ((event: { monolithLive: unknown }) => void),
}));
vi.mock('react-native', () => ({ AppState: { currentState: 'active' } }));
vi.mock('@/auth/buzz-identity-storage', () => ({
  loadBuzzIdentity: async () => ({ publicKey: 'viewer' }),
  peekBuzzViewerContext: () => null,
}));
vi.mock('@/sync/client-reset', () => ({ subscribeClientReset: () => () => {} }));
vi.mock('@/sync/transport/live-connection', () => ({
  sharedLiveConnection: () => ({
    register: async (_filters: unknown, handler: (event: { monolithLive: unknown }) => void) => {
      io.onFrame = handler;
      return () => {
        if (io.onFrame === handler) io.onFrame = undefined;
      };
    },
    isViewing: () => false,
  }),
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

it('preserves a newer sidebar-preview unread arrival when an older Room tail read replays during a chat-list refresh', async () => {
  const ROOM = '11111111-1111-4111-8111-111111111111';
  const AGENT = 'b'.repeat(64);
  const M1: RoomViewMessage = {
    id: '1'.repeat(64),
    text: 'old',
    createdAt: 10,
    presentation: 'message',
    author: { pubkey: AGENT, kind: 'agent', name: 'Bee' },
  };
  const M2: RoomViewMessage = {
    id: '2'.repeat(64),
    text: 'new arrival',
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
    watchFilters: [{ '#h': [ROOM] }],
  });
  const oldRoomTail: RoomView = {
    room: { id: ROOM, workspaceId: 'workspace', name: 'experiments', visibility: 'public', archived: false, createdAt: 1, updatedAt: 1 },
    messages: [M1],
    members: [],
    latestAgentTurns: [],
    viewer: {
      identity: { pubkey: 'viewer', kind: 'human', name: 'Owner' },
      role: 'owner',
      permissions: { send: true, manage: true },
      readCursor: { messageId: M1.id, firstUnreadMessageId: null, unreadCount: 0 },
    },
    repositoryResolution: 'none',
    watchFilters: [{ '#h': [ROOM] }],
  };

  const scope = identityScope(key.relayUrl, key.viewerPubkey);
  io.chats.mockResolvedValueOnce(chatList(M1, false));
  const held = acquireChatList(key, { visible: () => true });
  await vi.waitFor(() => expect(held.confirmed()).toBe(true));
  await vi.waitFor(() => expect(io.onFrame).toBeTypeOf('function'));

  let finishRefresh!: (value: ChatListView) => void;
  io.chats.mockImplementationOnce(() => new Promise<ChatListView>((resolve) => { finishRefresh = resolve; }));
  held.force();
  await vi.waitFor(() => expect(finishRefresh).toBeTypeOf('function'));

  // A newer sidebar-preview arrives during the chat-list refresh, followed by an older Room tail read at M1.
  io.onFrame!({
    monolithLive: {
      type: 'sidebar-preview',
      roomId: ROOM,
      preview: {
        id: M2.id,
        text: M2.text,
        createdAt: M2.createdAt,
        author: M2.author,
        presentation: M2.presentation,
      },
    },
  });
  expect(held.current()?.chats[0]?.unread).toBe(true);

  io.onTailRead?.(scope, oldRoomTail, 20);
  expect(held.current()?.chats[0]?.unread).toBe(true);

  // When the chat-list refresh resolves at M1, replaying both deltas must keep unread: true.
  finishRefresh(chatList(M1, false));
  await vi.waitFor(() => expect(io.chats).toHaveBeenCalledTimes(2));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(held.current()?.chats[0]?.unread).toBe(true);

  held.release();
});

it('preserves a same-second sidebar-preview arrival whose id sorts before the old message during a chat-list refresh', async () => {
  const ROOM = '11111111-1111-4111-8111-111111111111';
  const AGENT = 'b'.repeat(64);
  const M1: RoomViewMessage = {
    id: 'f'.repeat(64),
    text: 'old in same second',
    createdAt: 10,
    createdAtMs: 10_100,
    presentation: 'message',
    author: { pubkey: AGENT, kind: 'agent', name: 'Bee' },
  };
  const M2: RoomViewMessage = {
    id: '1'.repeat(64),
    text: 'newer in same second',
    createdAt: 10,
    createdAtMs: 10_200,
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
    watchFilters: [{ '#h': [ROOM] }],
  });
  const oldRoomTail: RoomView = {
    room: { id: ROOM, workspaceId: 'workspace', name: 'experiments', visibility: 'public', archived: false, createdAt: 1, updatedAt: 1 },
    messages: [M1],
    members: [],
    latestAgentTurns: [],
    viewer: {
      identity: { pubkey: 'viewer', kind: 'human', name: 'Owner' },
      role: 'owner',
      permissions: { send: true, manage: true },
      readCursor: { messageId: M1.id, firstUnreadMessageId: null, unreadCount: 0 },
    },
    repositoryResolution: 'none',
    watchFilters: [{ '#h': [ROOM] }],
  };

  const scope = identityScope(key.relayUrl, key.viewerPubkey);
  io.chats.mockResolvedValueOnce(chatList(M1, false));
  const held = acquireChatList(key, { visible: () => true });
  await vi.waitFor(() => expect(held.confirmed()).toBe(true));
  await vi.waitFor(() => expect(io.onFrame).toBeTypeOf('function'));

  let finishRefresh!: (value: ChatListView) => void;
  io.chats.mockImplementationOnce(() => new Promise<ChatListView>((resolve) => { finishRefresh = resolve; }));
  held.force();
  await vi.waitFor(() => expect(finishRefresh).toBeTypeOf('function'));

  io.onFrame!({
    monolithLive: projectSidebarPreview({ type: 'message-delta', roomId: ROOM, message: M2 }, 'viewer'),
  });
  expect(held.current()?.chats[0]?.unread).toBe(true);

  io.onTailRead?.(scope, oldRoomTail, 20);
  expect(held.current()?.chats[0]?.unread).toBe(true);

  finishRefresh(chatList(M1, false));
  await vi.waitFor(() => expect(io.chats).toHaveBeenCalledTimes(2));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(held.current()?.chats[0]?.unread).toBe(true);

  held.release();
});

it('retires a deleted unread arrival on reconcile while preserving other newer countable arrivals', async () => {
  const ROOM = '11111111-1111-4111-8111-111111111111';
  const AGENT = 'b'.repeat(64);
  const M1: RoomViewMessage = {
    id: '1'.repeat(64),
    text: 'read',
    createdAt: 10,
    createdAtMs: 10_000,
    presentation: 'message',
    author: { pubkey: AGENT, kind: 'agent', name: 'Bee' },
  };
  const M2: RoomViewMessage = {
    id: '2'.repeat(64),
    text: 'first unread',
    createdAt: 20,
    createdAtMs: 20_000,
    presentation: 'message',
    author: { pubkey: AGENT, kind: 'agent', name: 'Bee' },
  };
  const M3: RoomViewMessage = {
    id: '3'.repeat(64),
    text: 'second unread',
    createdAt: 30,
    createdAtMs: 30_000,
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
    watchFilters: [{ '#h': [ROOM] }],
  });
  const tailWith = (messages: RoomViewMessage[]): RoomView => ({
    room: { id: ROOM, workspaceId: 'workspace', name: 'experiments', visibility: 'public', archived: false, createdAt: 1, updatedAt: 1 },
    messages,
    members: [],
    latestAgentTurns: [],
    viewer: {
      identity: { pubkey: 'viewer', kind: 'human', name: 'Owner' },
      role: 'owner',
      permissions: { send: true, manage: true },
      readCursor: { messageId: M1.id, firstUnreadMessageId: null, unreadCount: 0 },
    },
    repositoryResolution: 'none',
    watchFilters: [{ '#h': [ROOM] }],
  });

  const scope = identityScope(key.relayUrl, key.viewerPubkey);
  io.chats.mockResolvedValueOnce(chatList(M1, false));
  const held = acquireChatList(key, { visible: () => true });
  await vi.waitFor(() => expect(held.confirmed()).toBe(true));
  await vi.waitFor(() => expect(io.onFrame).toBeTypeOf('function'));

  // Receive M2 -> delete M2 -> reconcile with M2's tombstone and zero-unread cursor clears the dot.
  io.onFrame!({ monolithLive: { type: 'message-delta', roomId: ROOM, message: M2 } });
  expect(held.current()?.chats[0]?.unread).toBe(true);
  const M2Deleted: RoomViewMessage = { ...M2, deleted: true, presentation: 'system', text: 'deleted' };
  io.onFrame!({ monolithLive: { type: 'message-delta', roomId: ROOM, message: M2Deleted, deckPreview: M1 } });
  io.onTailRead?.(scope, tailWith([M1, M2Deleted]), 30);
  expect(held.current()?.chats[0]?.unread).toBe(false);

  // Receive M2 -> receive M3 -> delete M3 -> reconcile at M1 keeps unread:true for M2.
  io.onFrame!({ monolithLive: { type: 'message-delta', roomId: ROOM, message: M2 } });
  io.onFrame!({ monolithLive: { type: 'message-delta', roomId: ROOM, message: M3 } });
  const M3Deleted: RoomViewMessage = { ...M3, deleted: true, presentation: 'system', text: 'deleted' };
  io.onFrame!({ monolithLive: { type: 'message-delta', roomId: ROOM, message: M3Deleted, deckPreview: M2 } });
  io.onTailRead?.(scope, tailWith([M1, M3Deleted]), 31);
  expect(held.current()?.chats[0]?.unread).toBe(true);

  held.release();
});
