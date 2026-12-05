import { readRoomChatLinks } from './chat-links.js';
import { ROOM_VIEW_MESSAGE_LIMIT } from './phone-types.js';
import type { RoomViewMessage } from './phone-types.js';
import { record, integer, readList, nonempty, field, hex64, uuid, readNewestList } from './phone-guards.js';
import { readScopedMessage } from './phone-guards-read-choice-card.js';

/**
 * One page of the Room list's message search: messages in the viewer's Rooms
 * and direct messages in one Workspace (never corners), newest first.
 */
export type MessageSearchView = {
  readonly workspaceId: string;
  readonly results: readonly MessageSearchResult[];
  /** The last result's message id; pass it back as `before` for the next older page. */
  readonly nextBefore?: string;
};


export type MessageSearchResult = {
  readonly messageId: string;
  readonly roomId: string;
  /** The Room's name, or the other person's handle in a direct message. */
  readonly roomName: string;
  readonly directMessage: boolean;
  readonly authorName: string;
  readonly createdAt: number;
  /** The message around the match, in order; `match` parts are the matched words. */
  readonly snippet: readonly MessageSearchSnippetPart[];
};


export type MessageSearchSnippetPart = {
  readonly text: string;
  readonly match: boolean;
};


/**
 * The whole Room history, one entry per local calendar day in the reader's
 * time zone, so the transcript scrubber can place its handle and a marker for
 * every day against every message, not only the pages loaded so far. Counts
 * use the same rows `RoomHistoryView` pages through.
 */
export type RoomHistoryOutline = {
  readonly roomId: string;
  /** The IANA time zone the days were cut in, as the reader asked. */
  readonly timeZone: string;
  readonly total: number;
  /** The newest message counted, so later arrivals can extend `total`. */
  readonly newest?: { readonly id: string; readonly createdAt: number };
  /** Every day with a message, oldest first. */
  readonly days: readonly RoomHistoryOutlineDay[];
};


export type RoomHistoryOutlineDay = {
  /** `YYYY-MM-DD` in `timeZone`. */
  readonly day: string;
  readonly count: number;
  /** The day's oldest message. */
  readonly first: {
    readonly id: string;
    readonly createdAt: number;
    readonly authorName: string;
    readonly authorHandle?: string;
  };
};


export type RoomHistoryView = {
  readonly chatLinks?: import('./chat-links.js').RoomChatLinks;
  readonly roomId: string;
  readonly messages: readonly RoomViewMessage[];
  readonly nextBefore?: { readonly createdAt: number; readonly id: string; readonly micros?: number };
};


export function readRoomHistoryView(value: unknown): RoomHistoryView | null {
  const item = record(value);
  if (!item || !uuid(item.roomId)) return null;
  const messages = readNewestList(
    item.messages,
    (candidate) => readScopedMessage(candidate, item.roomId as string),
    ROOM_VIEW_MESSAGE_LIMIT,
  );
  // A dropped history row would let a short page claim the beginning while
  // hiding the very message the reader was trying to load.
  if (!messages || !Array.isArray(item.messages) || messages.length !== item.messages.length)
    return null;
  const before = record(item.nextBefore);
  if (item.nextBefore !== undefined && (!before || !integer(before.createdAt) || !hex64(before.id)))
    return null;
  const nextBefore =
    before && integer(before.createdAt) && hex64(before.id)
      ? { createdAt: before.createdAt, id: before.id, ...field('micros', integer(before.micros) ? before.micros : undefined) }
      : undefined;
  return { roomId: item.roomId, messages, ...field('chatLinks', readRoomChatLinks(item.chatLinks)), ...field('nextBefore', nextBefore) };
}


/** A Room list search page holds at most this many results. */
const MESSAGE_SEARCH_RESULT_LIMIT = 50;


function readMessageSearchSnippetPart(value: unknown): MessageSearchSnippetPart | null {
  const item = record(value);
  if (!item || typeof item.text !== 'string' || typeof item.match !== 'boolean') return null;
  return { text: item.text, match: item.match };
}


function readMessageSearchResult(value: unknown): MessageSearchResult | null {
  const item = record(value);
  if (
    !item ||
    !nonempty(item.messageId) ||
    !uuid(item.roomId) ||
    typeof item.roomName !== 'string' ||
    typeof item.directMessage !== 'boolean' ||
    typeof item.authorName !== 'string' ||
    !integer(item.createdAt) ||
    !Array.isArray(item.snippet)
  )
    return null;
  const snippet = readList(item.snippet, readMessageSearchSnippetPart) ?? [];
  if (snippet.length !== item.snippet.length) return null;
  return {
    messageId: item.messageId,
    roomId: item.roomId,
    roomName: item.roomName,
    directMessage: item.directMessage,
    authorName: item.authorName,
    createdAt: item.createdAt,
    snippet,
  };
}


export function readMessageSearchView(value: unknown): MessageSearchView | null {
  const item = record(value);
  if (!item || !uuid(item.workspaceId) || !Array.isArray(item.results)) return null;
  if (item.nextBefore !== undefined && !nonempty(item.nextBefore)) return null;
  const results = readList(item.results, readMessageSearchResult, MESSAGE_SEARCH_RESULT_LIMIT) ?? [];
  return {
    workspaceId: item.workspaceId,
    results,
    ...field('nextBefore', item.nextBefore as string | undefined),
  };
}


const OUTLINE_DAY = /^\d{4}-\d{2}-\d{2}$/;


function readRoomHistoryOutlineDay(value: unknown): RoomHistoryOutlineDay | null {
  const item = record(value);
  const first = record(item?.first);
  if (
    !item ||
    !first ||
    typeof item.day !== 'string' ||
    !OUTLINE_DAY.test(item.day) ||
    !integer(item.count) ||
    item.count < 1 ||
    !hex64(first.id) ||
    !integer(first.createdAt) ||
    typeof first.authorName !== 'string'
  )
    return null;
  const authorHandle = typeof first.authorHandle === 'string' ? first.authorHandle : undefined;
  return {
    day: item.day,
    count: item.count,
    first: {
      id: first.id,
      createdAt: first.createdAt,
      authorName: first.authorName,
      ...field('authorHandle', authorHandle),
    },
  };
}


export function readRoomHistoryOutline(value: unknown): RoomHistoryOutline | null {
  const item = record(value);
  if (
    !item ||
    !uuid(item.roomId) ||
    !nonempty(item.timeZone) ||
    !integer(item.total) ||
    !Array.isArray(item.days)
  )
    return null;
  // One dropped day would misplace every day marker older than it.
  const days = readList(item.days, readRoomHistoryOutlineDay) ?? [];
  if (days.length !== item.days.length) return null;
  const newest = record(item.newest);
  if (item.newest !== undefined && (!newest || !hex64(newest.id) || !integer(newest.createdAt)))
    return null;
  return {
    roomId: item.roomId,
    timeZone: item.timeZone,
    total: item.total,
    ...field(
      'newest',
      newest ? { id: newest.id as string, createdAt: newest.createdAt as number } : undefined,
    ),
    days,
  };
}
