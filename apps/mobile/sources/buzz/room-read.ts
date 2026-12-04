import { infiniteQueryOptions } from '@tanstack/react-query';
import type { RoomView } from '@beeline/api-contract/phone';
import { clientResetGeneration, subscribeClientReset } from '@/sync/client-reset';
import { RoomViewClient } from '@/sync/transport/room-view-client';
import { sharedChatLinkStore } from './chat-link-store';
import { purgeCutoff, readmitRoom, recordRoomCoverageWatermark, roomStoreKey } from './room-fence';
import type { RoomHistoryCursor } from './room-history-pagination';
import {
  appendOlderPage, findRoomMessage, readPersistedRoom, replaceRoomTail, roomQueryClient, roomQueryKey, tailView,
  liveDuringReads, type LiveMetadata, type RoomOlderPage, type RoomPage, type RoomPages,
} from './room-query';
import { nextSurfaceStamp } from './surface-clock';

/** Network reads into the Room query. Kept apart from the cache so the Room
 * list's store can purge a Room without loading the transport. */
type TailFlight = { promise: Promise<RoomView>; live: LiveMetadata; again: boolean; stamp: number };
const tailFlights = new Map<string, TailFlight>();
const client = new RoomViewClient();

export class StaleRoomReadError extends Error {
  constructor() {
    super('The Room read belongs to an earlier session or a removed Room.');
  }
}

async function readTail(scope: string, roomId: string, flight: TailFlight, opening: boolean, afterSend?: () => void) {
  const { live, stamp } = flight;
  const key = roomStoreKey(scope, roomId);
  const generation = clientResetGeneration();
  const fresh = await client.room(roomId, afterSend, opening);
  if (generation !== clientResetGeneration() || purgeCutoff(key) >= stamp || fresh.room.id !== roomId)
    throw new StaleRoomReadError();
  readmitRoom(scope, roomId, stamp);
  if (fresh.chatLinks) sharedChatLinkStore().seed(roomId, fresh.chatLinks, stamp);
  if (fresh.coverageWatermark) recordRoomCoverageWatermark(scope, roomId, fresh.coverageWatermark);
  const view: RoomView = {
    ...fresh,
    ...(live.commands ? { pendingAgentCommands: live.commands } : {}),
    ...(live.readCursor ? { viewer: { ...fresh.viewer, readCursor: live.readCursor } } : {}),
  };
  roomQueryClient.setQueryData<RoomPages>(roomQueryKey(scope, roomId), (data) => replaceRoomTail(data, view, stamp));
  return tailView(roomQueryClient.getQueryData<RoomPages>(roomQueryKey(scope, roomId)))!;
}

/**
 * Read the Room's newest page into the cache. Callers share one read; a
 * request made while a read is in flight runs once more after it.
 */
export function refreshRoomTail(
  scope: string,
  roomId: string,
  options: { opening?: boolean; afterSend?: () => void; again?: boolean } = {},
): Promise<RoomView> {
  const key = roomStoreKey(scope, roomId);
  const held = tailFlights.get(key);
  // A read started before the Room's last purge cannot admit it again.
  if (held && held.stamp > purgeCutoff(key)) {
    if (options.again) held.again = true;
    return held.promise;
  }
  const flight: TailFlight = { promise: Promise.resolve(null as never), live: {}, again: false, stamp: nextSurfaceStamp() };
  flight.promise = readTail(scope, roomId, flight, options.opening ?? false, options.afterSend).finally(() => {
    if (tailFlights.get(key) === flight) tailFlights.delete(key);
  }).then((view) => {
    if (!flight.again) return view;
    return refreshRoomTail(scope, roomId);
  });
  tailFlights.set(key, flight);
  liveDuringReads.set(key, flight.live);
  void flight.promise.catch(() => undefined).finally(() => {
    if (liveDuringReads.get(key) === flight.live) liveDuringReads.delete(key);
  });
  return flight.promise;
}

export async function readOlderRoomPage(scope: string, roomId: string, before: RoomHistoryCursor): Promise<RoomOlderPage> {
  const generation = clientResetGeneration();
  const stamp = nextSurfaceStamp();
  const page = await client.history(roomId, before);
  if (generation !== clientResetGeneration() || purgeCutoff(roomStoreKey(scope, roomId)) >= stamp) throw new StaleRoomReadError();
  if (page.chatLinks) sharedChatLinkStore().seed(roomId, page.chatLinks, stamp);
  return { kind: 'older', messages: page.messages, ...(page.nextBefore ? { nextBefore: page.nextBefore } : {}), stamp };
}

export function nextRoomCursor(page: RoomPage, cursor: RoomHistoryCursor | null): RoomHistoryCursor | undefined {
  if (page.kind === 'tail') {
    const oldest = page.view.messages[0];
    return oldest ? { createdAt: oldest.createdAt, id: oldest.id } : undefined;
  }
  const next = page.nextBefore;
  if (!next || (cursor && next.id === cursor.id && next.createdAt === cursor.createdAt)) return undefined;
  return next;
}

export function roomQueryOptions(scope: string, roomId: string) {
  return infiniteQueryOptions<RoomPage, Error, RoomPages, ReturnType<typeof roomQueryKey>, RoomHistoryCursor | null>({
    queryKey: roomQueryKey(scope, roomId),
    queryFn: async ({ pageParam }) => {
      if (pageParam) return readOlderRoomPage(scope, roomId, pageParam);
      await refreshRoomTail(scope, roomId);
      return roomQueryClient.getQueryData<RoomPages>(roomQueryKey(scope, roomId))!.pages[0]!;
    },
    initialPageParam: null,
    getNextPageParam: (page, _pages, cursor) => nextRoomCursor(page, cursor),
    initialData: () => readPersistedRoom(scope, roomId),
    initialDataUpdatedAt: 0,
  });
}

const aroundFlights = new Map<string, Promise<RoomView>>();

/** Read pages until `messageId` is loaded or history ends (a notification jump). */
export function fetchAround(
  scope: string,
  roomId: string,
  messageId: string,
  options: { opening?: boolean; afterSend?: () => void } = {},
): Promise<RoomView> {
  const flightKey = `${roomStoreKey(scope, roomId)}\u0000${messageId}`;
  const held = aroundFlights.get(flightKey);
  if (held) return held;
  const flight = (async () => {
    const view = await refreshRoomTail(scope, roomId, options);
    const key = roomQueryKey(scope, roomId);
    for (let reads = 0; reads < 20; reads++) {
      const data = roomQueryClient.getQueryData<RoomPages>(key);
      if (!data || findRoomMessage(data, messageId)) break;
      const last = data.pages.length - 1;
      const cursor = nextRoomCursor(data.pages[last]!, data.pageParams[last] ?? null);
      if (!cursor) break;
      const page = await readOlderRoomPage(scope, roomId, cursor);
      roomQueryClient.setQueryData<RoomPages>(key, (current) => appendOlderPage(current, page, cursor));
    }
    return view;
  })().finally(() => aroundFlights.delete(flightKey));
  aroundFlights.set(flightKey, flight);
  return flight;
}


// Reads started for the previous account never land.
subscribeClientReset(() => {
  tailFlights.clear();
  aroundFlights.clear();
});
