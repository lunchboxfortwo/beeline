import { indexedPreviewId } from './room-store';
import {
  chatActivityAt,
  isHiddenStatusMessage,
  messageCountsAsUnread,
  type SidebarPreview,
  type ChatListCorner,
} from '@beeline/api-contract/phone';
import type { ChatListItem, ChatListView, RoomViewAgentTurn, RoomViewMessage, RoomView } from '@beeline/api-contract/phone';

export type ChatListDelta =
  | { readonly type: 'read-state'; readonly roomId: string; readonly readCursor: NonNullable<RoomView['viewer']['readCursor']> }
  | SidebarPreview
  | { readonly type: 'message-delta'; readonly roomId: string; readonly message: RoomViewMessage;
      readonly deckPreview?: ChatListItem['latestMessage'] | null }
  | { readonly type: 'turn-delta'; readonly roomId: string; readonly turn: RoomViewAgentTurn;
      readonly agentState?: 'needs-you' | 'working' | null;
      readonly attentionReason?: ChatListItem['attentionReason'] }
  | { readonly type: 'corner-status'; readonly roomId: string; readonly cornerCount: number;
      readonly waitingCornerCount: number; readonly mineCornerCount?: number;
      readonly openCorners: readonly ChatListCorner[];
      readonly agentState: 'needs-you' | 'working' | null;
      readonly attentionReason?: ChatListItem['attentionReason'] };

/** The presentations the server's deck preview reads its latest message from. */
const PREVIEW_PRESENTATIONS: ReadonlySet<RoomViewMessage['presentation']> = new Set([
  'message',
  'system',
  'card',
]);

type MessageOrderRef = Pick<RoomViewMessage, 'id' | 'createdAt' | 'createdAtMs'>;
const MAX_TRACKED_UNREAD_ARRIVALS = 50;
/** Countable incoming arrivals applied to this row, even when `latestMessage` lives in room records. */
const unreadArrivals = Symbol('unread-arrivals');
type TrackedChatListItem = ChatListItem & {
  readonly [indexedPreviewId]?: string;
  readonly [unreadArrivals]?: readonly MessageOrderRef[];
};

function chatListMessageCountsAsUnread(
  message: Pick<RoomViewMessage, 'author'> &
    Partial<Pick<RoomViewMessage, 'presentation' | 'deleted' | 'agentCommand' | 'systemTranscript' | 'systemEvent' | 'workflowRunEnd'>> & {
      readonly hidden?: boolean;
      readonly countsAsUnread?: boolean;
    },
  viewerPubkey: string,
): boolean {
  return messageCountsAsUnread(message, viewerPubkey);
}

function compareMessageOrder(left: MessageOrderRef, right: MessageOrderRef): number {
  if (left.id === right.id) return 0;
  if (left.createdAtMs !== undefined && right.createdAtMs !== undefined && left.createdAtMs !== right.createdAtMs) {
    return left.createdAtMs - right.createdAtMs;
  }
  if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
  return left.id.localeCompare(right.id);
}

function withoutUnreadArrivals(item: ChatListItem): ChatListItem {
  if (!(unreadArrivals in item)) return item;
  const { [unreadArrivals]: _arrivals, ...rest } = item as TrackedChatListItem;
  return rest;
}

function recordUnreadArrival(
  existing: readonly MessageOrderRef[] | undefined,
  arrival: MessageOrderRef,
): readonly MessageOrderRef[] {
  const next = [...(existing ?? []).filter((entry) => entry.id !== arrival.id), arrival]
    .sort(compareMessageOrder);
  return next.length > MAX_TRACKED_UNREAD_ARRIVALS
    ? next.slice(next.length - MAX_TRACKED_UNREAD_ARRIVALS)
    : next;
}

function retireUnreadArrival(item: ChatListItem, messageId: string): ChatListItem {
  const existing = (item as TrackedChatListItem)[unreadArrivals];
  if (!existing?.some((entry) => entry.id === messageId)) return item;
  const remaining = existing.filter((entry) => entry.id !== messageId);
  return remaining.length
    ? ({ ...item, [unreadArrivals]: remaining } as TrackedChatListItem)
    : withoutUnreadArrivals(item);
}

export type ChatListDeltaContext = {
  /** Whether the reader has this Room on screen, so its read mark follows at once. */
  readonly viewing?: (roomId: string) => boolean;
  /** The Room's open corners from the corner store, whose waiting times order the list. */
  readonly openCorners?: (roomId: string) => readonly ChatListCorner[] | undefined;
};

function activityAt(item: ChatListItem, context: ChatListDeltaContext): number {
  return chatActivityAt({ ...item, openCorners: context.openCorners?.(item.room.id) });
}

/** `view` with `item` moved to its place in activity order. */
function placed(
  chats: readonly ChatListItem[],
  item: ChatListItem,
  context: ChatListDeltaContext,
): ChatListItem[] {
  const rest = [...chats];
  const at = rest.findIndex((candidate) => activityAt(candidate, context) <= activityAt(item, context));
  rest.splice(at < 0 ? rest.length : at, 0, item);
  return rest;
}

/** The corner facts a Room list row carries on the wire; the corner store owns them. */
type CornerFacts = Pick<ChatListItem, 'cornerCount' | 'waitingCornerCount' | 'mineCornerCount' | 'openCorners'>;

/** The view without corner facts, once the corner store holds them. */
export function withoutCornerFacts(view: ChatListView): ChatListView {
  if (!view.chats.some((item) => 'cornerCount' in item || 'openCorners' in item)) return view;
  return {
    ...view,
    chats: view.chats.map((item) => {
      const { cornerCount: _count, waitingCornerCount: _waiting, mineCornerCount: _mine,
        openCorners: _corners, ...rest } = item;
      return rest;
    }),
  };
}

/** The view with each Room's corner facts put back, for the saved copy. */
export function withCornerFacts(
  view: ChatListView,
  facts: (roomId: string) => CornerFacts | undefined,
): ChatListView {
  return { ...view, chats: view.chats.map((item) => ({ ...item, ...facts(item.room.id) })) };
}

function applyMessage(
  view: ChatListView,
  index: number,
  message: SidebarPreview['preview'] &
    Partial<Pick<RoomViewMessage, 'attachments' | 'agentCommand' | 'systemTranscript' | 'systemEvent' | 'workflowRunEnd' | 'createdAtMs'>>,
  context: ChatListDeltaContext,
  deckPreview?: ChatListItem['latestMessage'] | null,
): ChatListView {
  const item = view.chats[index]!;
  const latest = item.latestMessage;
  if (message.deleted) {
    let retired = retireUnreadArrival(item, message.id);
    if (latest?.id === message.id) {
      const { latestMessage: _deleted, ...rest } = retired;
      retired = deckPreview ? { ...rest, latestMessage: deckPreview } : rest;
    }
    return { ...view, chats: placed(view.chats.filter((_, position) => position !== index), retired, context) };
  }
  if (!PREVIEW_PRESENTATIONS.has(message.presentation) || isHiddenStatusMessage(message)) return view;
  if (latest && compareMessageOrder(latest, message) > 0) return view;
  const indexedId = indexedPreviewId in item
    ? (item as TrackedChatListItem)[indexedPreviewId] : latest?.id;
  // Message bodies are already in Room records. Edits change no list facts.
  if (indexedId === message.id) return view;
  const incoming = message.author.pubkey !== view.viewer.pubkey;
  const countsAsUnread = chatListMessageCountsAsUnread(message, view.viewer.pubkey);
  const { closed: _closed, ...open } = item;
  const marksUnread = incoming && countsAsUnread && !context.viewing?.(item.room.id);
  const candidateArrival: MessageOrderRef = {
    id: message.id,
    createdAt: message.createdAt,
    ...(message.createdAtMs !== undefined ? { createdAtMs: message.createdAtMs } : {}),
  };
  const nextArrivals = recordUnreadArrival((item as TrackedChatListItem)[unreadArrivals], candidateArrival);
  // Unread is the server's read cursor. Newer incoming activity reopens a
  // closed chat and lights unread unless the Room is on screen, where the read
  // mark follows at once, or the row never counts as unread. The viewer's own
  // message, possibly sent from another device, proves nothing about older
  // messages past the cursor: it keeps the held value, and the read-mark
  // frame's read decides.
  const next: ChatListItem = incoming
    ? marksUnread
      ? { ...open, unread: true, [unreadArrivals]: nextArrivals } as TrackedChatListItem
      : open
    : item;
  const rest = view.chats.filter((_, position) => position !== index);
  return { ...view, chats: placed(rest, next, context) };
}

/**
 * Clear a stale `unread: true` in the chat list when an authoritative Room
 * tail read proves `readCursor.firstUnreadMessageId === null`, unless a newer
 * countable incoming message already superseded that read.
 */
export function reconcileChatListReadCursor(view: ChatListView, roomView: RoomView): ChatListView {
  if (roomView.parent || roomView.room.parentId) return view;
  if (roomView.unavailableEnrichment?.includes('readCursor')) return view;
  const readCursor = roomView.viewer.readCursor;
  if (!readCursor || readCursor.firstUnreadMessageId !== null) return view;
  const index = view.chats.findIndex((item) => item.room.id === roomView.room.id);
  if (index < 0) return view;
  const item = view.chats[index]!;
  if (item.unread !== true) return view;

  const viewerPubkey = view.viewer.pubkey;
  const markIndex = readCursor.messageId
    ? roomView.messages.findIndex((row) => row.id === readCursor.messageId)
    : -1;
  const boundary = markIndex >= 0 ? roomView.messages[markIndex]! : roomView.messages.at(-1);

  const rowsAfterBoundary = readCursor.messageId === null
    ? roomView.messages
    : markIndex >= 0
      ? roomView.messages.slice(markIndex + 1)
      : [];
  if (rowsAfterBoundary.some((row) => chatListMessageCountsAsUnread(row, viewerPubkey))) return view;

  const deletedIds = new Set(roomView.messages.filter((row) => row.deleted).map((row) => row.id));
  const arrivals = (item as TrackedChatListItem)[unreadArrivals];
  if (
    arrivals?.some(
      (arrival) =>
        !deletedIds.has(arrival.id) &&
        (readCursor.messageId === null || !boundary || compareMessageOrder(arrival, boundary) > 0),
    )
  ) {
    return view;
  }

  const latest = item.latestMessage;
  if (
    latest &&
    !deletedIds.has(latest.id) &&
    chatListMessageCountsAsUnread(latest, viewerPubkey) &&
    (readCursor.messageId === null || !boundary || compareMessageOrder(latest, boundary) > 0)
  ) {
    return view;
  }

  const chats = [...view.chats];
  chats[index] = { ...withoutUnreadArrivals(item), unread: false };
  return { ...view, chats };
}

/**
 * Fold one committed Room delta into the deck. A working turn lights the row;
 * a terminal one cannot clear it here, because the row's state also rolls up
 * every corner's turns — see `chatListDeltaNeedsReadOwned`.
 */
export function applyChatListDelta(
  view: ChatListView,
  delta: ChatListDelta,
  context: ChatListDeltaContext = {},
): ChatListView {
  const index = view.chats.findIndex((item) => item.room.id === delta.roomId);
  if (index < 0) return view;
  const item = view.chats[index]!;
  if (delta.type === 'read-state') {
    const unread = delta.readCursor.firstUnreadMessageId !== null;
    if (item.unread === unread && (unread || !(unreadArrivals in item))) return view;
    const chats = [...view.chats];
    chats[index] = { ...(unread ? item : withoutUnreadArrivals(item)), unread };
    return { ...view, chats };
  }
  if (delta.type === 'sidebar-preview') {
    return applyMessage(view, index, delta.preview, context, 'deckPreview' in delta ? delta.deckPreview : undefined);
  }
  if (delta.type === 'message-delta') {
    const call = delta.message.voiceCall;
    if (call) {
      // A call card can end after newer spoken messages have become the deck
      // preview. Its live mark still changes, without replacing that preview.
      const existing = item.voiceCall;
      const newer = !existing || existing.id === call.id ||
        (call.startedAtMs ?? call.startedAt * 1000) > (existing.startedAtMs ?? existing.startedAt * 1000);
      if ((call.endedAt && existing?.id === call.id) || (!call.endedAt && newer)) {
        const { voiceCall: _old, ...rest } = item;
        const chats = [...view.chats];
        chats[index] = { ...rest, ...(!call.endedAt ? { voiceCall: call } : {}) };
        view = { ...view, chats };
      }
    }
    return applyMessage(view, index, delta.message, context, 'deckPreview' in delta ? delta.deckPreview : undefined);
  }
  if (delta.type === 'corner-status' || 'agentState' in delta) {
    const { agentState: _oldState, attentionReason: _oldReason, ...rest } = item;
    const next: ChatListItem = { ...rest,
      ...(delta.agentState ? { agentState: delta.agentState } : {}),
      ...(delta.agentState === 'needs-you'
        ? { attentionReason: delta.attentionReason ?? { kind: 'approval' as const } } : {}),
    };
    if (delta.type === 'corner-status') {
      // The corner store holds the frame's summary, which can move the row.
      const chats = view.chats.filter((_, position) => position !== index);
      return { ...view, chats: placed(chats, next, context) };
    }
    const chats = [...view.chats];
    chats[index] = next;
    return { ...view, chats };
  }
  if (delta.turn.status !== 'working' || item.agentState) return view;
  const chats = [...view.chats];
  chats[index] = { ...item, agentState: 'working' };
  return { ...view, chats };
}

/** Older live frames without a preview or terminal state need one covering read. */
export function chatListDeltaNeedsRead(view: ChatListView, delta: ChatListDelta): boolean {
  if (delta.type === 'corner-status' || delta.type === 'read-state') return false;
  if (delta.type === 'sidebar-preview') {
    return delta.preview.deleted === true && !('deckPreview' in delta) && view.chats.some((item) =>
      item.room.id === delta.roomId && item.latestMessage?.id === delta.preview.id);
  }
  if (delta.type === 'message-delta') {
    return delta.message.deleted === true && !('deckPreview' in delta) && view.chats.some((item) =>
      item.room.id === delta.roomId && item.latestMessage?.id === delta.message.id);
  }
  return !('agentState' in delta) && delta.turn.status !== 'working' &&
    view.chats.find((item) => item.room.id === delta.roomId)?.agentState === 'working';
}

/**
 * A read whose unread lookup timed out on the server says nothing about it.
 * Carry each row's last known value instead of painting every dot away until
 * the next read. A row whose unread is unknown and has no last known value
 * keeps `unread` absent, so neither memory nor disk holds it as known and a
 * later incomplete read still sees it as unknown. Corner facts are the corner
 * store's, which a read without them leaves alone.
 */
export function keepUnavailableChatFacts(
  held: ChatListView | null,
  read: ChatListView,
): ChatListView {
  const { unavailable, ...view } = read;
  if (!unavailable?.length && read.chats.every((item) => typeof item.unread === 'boolean')) return read;
  const keepUnread = unavailable?.includes('unread') ?? false;
  const heldById = new Map(held?.chats.map((item) => [item.room.id, item]) ?? []);
  const chats = read.chats.map((item) => {
    const before = heldById.get(item.room.id);
    const { unread, ...rest } = item;
    const knownUnread =
      !keepUnread && typeof unread === 'boolean'
        ? unread
        : typeof before?.unread === 'boolean'
          ? before.unread
          : undefined;
    const heldArrivals =
      (keepUnread || typeof unread !== 'boolean') && knownUnread === true
        ? (before as TrackedChatListItem | undefined)?.[unreadArrivals]
        : undefined;
    return {
      ...rest,
      ...(knownUnread !== undefined ? { unread: knownUnread } : {}),
      ...(heldArrivals?.length ? { [unreadArrivals]: heldArrivals } : {}),
    } as ChatListItem;
  });
  return chats.some((item) => item.unread === undefined)
    ? { ...view, chats, unavailable: ['unread'] }
    : { ...view, chats };
}

/**
 * The deck's watch identity. The server lists Room ids newest-activity first,
 * so every reorder would otherwise read as a new watch and resubscribe the
 * whole deck; the set of Rooms, not their order, is what the watch covers.
 */
export function chatWatchFiltersKey(filters: ChatListView['watchFilters']): string {
  return JSON.stringify(
    filters
      .map((filter) =>
        JSON.stringify(
          Object.entries(filter)
            .map(([key, values]) => [key, [...(values as readonly (string | number)[])].sort()])
            .sort(([left], [right]) => String(left).localeCompare(String(right))),
        ),
      )
      .sort(),
  );
}
