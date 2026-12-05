import { InfiniteQueryObserver, infiniteQueryOptions } from '@tanstack/react-query';
import type { RoomView } from '@beeline/api-contract/phone';
import { clientResetGeneration } from '@/sync/client-reset';
import { RoomViewClient } from '@/sync/transport/room-view-client';
import { RoomViewHttpError } from '@/sync/transport/phone-socket-error';
import { sharedChatLinkStore } from './chat-link-store';
import { purgeCutoff, readmitRoom, readRoomCoverageWatermark, recordRoomCoverageWatermark, roomStoreKey } from './room-fence';
import { roomDeckLatest } from './room-store';
import type { RoomHistoryCursor } from './room-history-pagination';
import {
  fetchedPage, findRoomMessage, liveDuringReads, mergeRoomFetch, nextRoomCursor, olderRoomCursor, restorePersistedRoom, roomAccessEnded,
  roomQueryClient, roomQueryKey, tailView,
  type FetchedTailPage, type LiveFrame, type RoomOlderPage, type RoomPage, type RoomPages,
} from './room-query';
import { nextSurfaceStamp } from './surface-clock';
export { nextRoomCursor, olderRoomCursor };

/**
 * Network reads of a Room, run through its TanStack infinite query: the
 * newest page (opening, prefetch, socket gap, focus), older pages and
 * notification jumps. `mergeRoomFetch` lands each result in the cache.
 */
const client = new RoomViewClient();

export class StaleRoomReadError extends Error {
  constructor() {
    super('The Room read belongs to an earlier session or a removed Room.');
  }
}

/** The refusal belongs to this request: same account and no purge since it started. */
export function isRefusal(error: unknown): error is RoomViewHttpError {
  return error instanceof RoomViewHttpError && [401, 403, 404].includes(error.status);
}

/**
 * One read of the Room. A refusal purges every copy of the Room, unless the
 * account changed or the Room was purged after the read started; an answer
 * from such a read never lands.
 */
async function read<T>(scope: string, roomId: string, request: () => Promise<T>): Promise<{ value: T; stamp: number }> {
  const key = roomStoreKey(scope, roomId);
  const generation = clientResetGeneration();
  const stamp = nextSurfaceStamp();
  const current = () => generation === clientResetGeneration() && purgeCutoff(key) < stamp;
  try {
    const value = await request();
    if (!current()) throw new StaleRoomReadError();
    return { value, stamp };
  } catch (error) {
    if (isRefusal(error)) {
      if (!current()) throw new StaleRoomReadError();
      roomAccessEnded(scope, roomId);
    }
    throw error;
  }
}

async function readTail(scope: string, roomId: string, opening: boolean): Promise<FetchedTailPage> {
  const key = roomStoreKey(scope, roomId);
  // Frames committed while this read is in flight are replayed over its answer.
  const live: LiveFrame[] = [];
  liveDuringReads.set(key, live);
  try {
    const { value: fresh, stamp } = await read(scope, roomId, () => client.room(roomId, undefined, opening));
    if (fresh.room.id !== roomId) throw new StaleRoomReadError();
    readmitRoom(scope, roomId, stamp);
    if (fresh.chatLinks) sharedChatLinkStore().seed(roomId, fresh.chatLinks, stamp);
    if (fresh.coverageWatermark) recordRoomCoverageWatermark(scope, roomId, fresh.coverageWatermark);
    return fetchedPage({ kind: 'tail', view: fresh, stamp, live });
  } finally {
    // The answer lands in microtasks after this; no socket frame comes between.
    if (liveDuringReads.get(key) === live) liveDuringReads.delete(key);
  }
}

export async function readOlderRoomPage(scope: string, roomId: string, before: RoomHistoryCursor): Promise<RoomOlderPage> {
  const { value: page, stamp } = await read(scope, roomId, () => client.history(roomId, before));
  if (page.chatLinks) sharedChatLinkStore().seed(roomId, page.chatLinks, stamp);
  return fetchedPage({ kind: 'older', messages: page.messages, ...(page.nextBefore ? { nextBefore: page.nextBefore } : {}), stamp });
}

export function roomQueryOptions(scope: string, roomId: string) {
  return infiniteQueryOptions<RoomPage, Error, RoomPages, ReturnType<typeof roomQueryKey>, RoomHistoryCursor | null>({
    queryKey: roomQueryKey(scope, roomId),
    queryFn: ({ pageParam, meta }) => pageParam
      ? readOlderRoomPage(scope, roomId, pageParam)
      : readTail(scope, roomId, meta?.opening === true),
    initialPageParam: null,
    getNextPageParam: (page, _pages, cursor) => nextRoomCursor(page, cursor),
    structuralSharing: mergeRoomFetch,
  });
}

/**
 * Read the Room's newest page. Concurrent callers share TanStack's fetch;
 * older pages stay (`pages: 1` reads only the first page).
 */
/**
 * Start `request` once the Room has no fetch in flight that it must not join
 * or cancel. The last check of the active fetch, the account and purge fence,
 * and the start happen in one synchronous step; another queued request that
 * started first is waited for too. A queued read whose account changed or
 * whose Room was purged since it was asked for never starts.
 */
async function startWhenIdle<T>(
  scope: string, roomId: string, joinable: (tailRead: boolean) => boolean, request: () => Promise<T>,
): Promise<T> {
  const generation = clientResetGeneration();
  const stamp = nextSurfaceStamp();
  const key = roomStoreKey(scope, roomId);
  for (;;) {
    const query = roomQueryClient.getQueryCache().find({ queryKey: roomQueryKey(scope, roomId), exact: true });
    if (query?.state.fetchStatus !== 'fetching' || joinable(liveDuringReads.has(key))) break;
    await (query.promise ?? Promise.resolve()).catch(() => undefined);
  }
  if (generation !== clientResetGeneration() || purgeCutoff(key) >= stamp) throw new StaleRoomReadError();
  return request();
}

/**
 * Fetch the next older page. A newest-page read in flight (a socket-gap
 * recovery) lands first; `fetchNextPage` would otherwise cancel it.
 */
export function fetchOlderRoomPage(
  scope: string, roomId: string, fetchNextPage: (options: { cancelRefetch: boolean }) => Promise<{ isFetchNextPageError: boolean; error: unknown }>,
) {
  return startWhenIdle(scope, roomId, () => false, () => fetchNextPage({ cancelRefetch: false }));
}

export async function refreshRoomTail(scope: string, roomId: string, options: { opening?: boolean } = {}): Promise<RoomView> {
  // Share only a newest-page read in flight; let an older-page fetch land first.
  await startWhenIdle(scope, roomId, (tailRead) => tailRead, () => roomQueryClient.fetchInfiniteQuery({
    ...roomQueryOptions(scope, roomId), pages: 1, staleTime: 0, ...(options.opening ? { meta: { opening: true } } : {}),
  }));
  // The fetch resolves with its own pages; the cache holds them merged.
  const view = tailView(roomQueryClient.getQueryData<RoomPages>(roomQueryKey(scope, roomId)));
  if (!view) throw new StaleRoomReadError();
  return view;
}

/** A held tail whose newer changes can be covered by live subscription replay. */
export function coveredRoomTail(scope: string, roomId: string, messageId?: string): RoomView | undefined {
  const state = roomQueryClient.getQueryState<RoomPages>(roomQueryKey(scope, roomId));
  const view = tailView(state?.data);
  if (!view || state?.isInvalidated || !readRoomCoverageWatermark(scope, roomId)) return undefined;
  const latest = roomDeckLatest(scope, roomId);
  if (latest && !view.messages.some((row) => row.id === latest.id)) return undefined;
  if (messageId && !findRoomMessage(state?.data, messageId)) return undefined;
  return view;
}

/** Begin only the opening read the destination will need. */
export async function prefetchRoom(scope: string, roomId: string, messageId?: string): Promise<void> {
  restorePersistedRoom(scope, roomId);
  if (coveredRoomTail(scope, roomId, messageId)) return;
  if (messageId) await fetchAround(scope, roomId, messageId, { opening: true });
  else await refreshRoomTail(scope, roomId, { opening: true });
}

const aroundFlights = new Map<string, Promise<RoomView>>();

/** Read pages until `messageId` is loaded or history ends (a notification jump). */
export function fetchAround(
  scope: string,
  roomId: string,
  messageId: string,
  options: { opening?: boolean } = {},
): Promise<RoomView> {
  const flightKey = `${roomStoreKey(scope, roomId)}\u0000${messageId}`;
  const held = aroundFlights.get(flightKey);
  if (held) return held;
  const flight = (async () => {
    const view = await refreshRoomTail(scope, roomId, options);
    const observer = new InfiniteQueryObserver(roomQueryClient, roomQueryOptions(scope, roomId));
    for (let reads = 0; reads < 20; reads++) {
      const data = roomQueryClient.getQueryData<RoomPages>(roomQueryKey(scope, roomId));
      if (!data || findRoomMessage(data, messageId) || !olderRoomCursor(data)) break;
      const result = await fetchOlderRoomPage(scope, roomId, (options) => observer.fetchNextPage(options));
      if (result.isFetchNextPageError) throw result.error;
    }
    return view;
  })().finally(() => aroundFlights.delete(flightKey));
  aroundFlights.set(flightKey, flight);
  return flight;
}
