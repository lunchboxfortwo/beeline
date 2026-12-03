import { isRoomView, isChatListView } from '@beeline/api-contract/phone';
import { mobileSurfaceCache, surfaceAddress } from '@/buzz/surface-storage';
import type { RoomView } from '@beeline/api-contract/phone';
import { loadBuzzViewerPubkey, peekBuzzViewerContext } from '@/auth/buzz-identity-storage';
import { getBuzzRuntimeConfig } from '@/buzz/runtime-config';
import { clientResetGeneration, subscribeClientReset } from '@/sync/client-reset';
import { readPushedMonolithRoom } from '@/sync/transport/room-view-client';
import { currentRoomVisit, markRoomOpen } from '@/buzz/room-open-trace';
import { reconcileRoomView } from '@/buzz/room-view-presentation';
import { identityScope } from '@/buzz/identity-records';
import { purgeCutoff, roomStoreKey } from '@/buzz/room-fence';
import { roomTailNeedsCoverage } from '@/buzz/room-store';
import { noteAuthoritativeRoomRead, projectRoomDeltaJournal } from '@/buzz/room-live-state';
import { recordRoomCoverageWatermark } from '@/buzz/room-store';
import { hydrateRoomVisitFromDisk, prepareRoomVisit } from '@/buzz/room-visit-preparation';
import { sharedChatLinkStore } from '@/buzz/chat-link-store';

type OpeningRead = { view: RoomView; readStamp: number; freshNetworkRead?: boolean };

/** Marks a failure from a coalesced read that started before the caller asked. */
class SharedOpeningReadError {
  constructor(readonly cause: unknown) {}
}

export function unwrapSharedOpeningReadError(error: unknown): { shared: boolean; error: unknown } {
  return error instanceof SharedOpeningReadError
    ? { shared: true, error: error.cause }
    : { shared: false, error };
}

type PendingRoom = {
  responseId: string;
  target?: string;
  roomId: string;
  /** The server and account the read was sent for. */
  origin: string;
  viewer: Promise<string | null>;
  generation: number;
  startedAt: number;
  view: Promise<OpeningRead>;
};

let pending: PendingRoom | null = null;
const MAX_PREFETCH_AGE_MS = 20_000;

// A read started for the previous account or server must not open for the next one.
subscribeClientReset(() => {
  pending = null;
});

/** Room reads share the registry flight and publish only after its revision check. */
export async function fetchOpeningRoom(
  origin: string, pubkey: string, roomId: string, request: () => Promise<RoomView>,
): Promise<OpeningRead> {
  const address = surfaceAddress(origin, pubkey, `/room/${roomId}`);
  const scope = identityScope(origin, pubkey);
  const generation = clientResetGeneration();
  let startedNetworkRead = false;
  let view: RoomView | null;
  try {
    view = await mobileSurfaceCache.fetch(address, isRoomView, () => {
      startedNetworkRead = true;
      return request();
    }, (response, stamp) => {
      if (response.room.id !== roomId || response.viewer.identity.pubkey !== pubkey)
        throw new Error('The opening response belongs to another Room or viewer.');
      const current = peekBuzzViewerContext();
      if (generation !== clientResetGeneration() || (current &&
          (current.relayUrl !== origin || current.viewerPubkey !== pubkey)))
        throw new Error('The opening Room belongs to another session.');
      if (response.chatLinks) sharedChatLinkStore().seed(roomId, response.chatLinks, stamp);
      const folded = projectRoomDeltaJournal(scope, roomId, response, stamp);
      noteAuthoritativeRoomRead(scope, roomId, stamp);
      if (response.coverageWatermark) recordRoomCoverageWatermark(scope, roomId, response.coverageWatermark);
      return reconcileRoomView(mobileSurfaceCache.peek(address, isRoomView), folded);
    });
  } catch (error) {
    throw startedNetworkRead ? error : new SharedOpeningReadError(error);
  }
  if (!view || generation !== clientResetGeneration() || mobileSurfaceCache.isRemoved(address)) {
    const stale = new Error('The opening Room is no longer current.');
    throw startedNetworkRead ? stale : new SharedOpeningReadError(stale);
  }
  return { view, readStamp: mobileSurfaceCache.stampOf(address) ?? 0, freshNetworkRead: startedNetworkRead };
}

/** Start the push or tap's single Room read immediately without waiting for paint. */
export function prefetchPushRoom(responseId: string, roomId: string, messageId?: string): void {
  if (messageId && !/^[a-f0-9]{64}$/.test(messageId)) messageId = undefined;
  const config = getBuzzRuntimeConfig();
  if (pending?.responseId === responseId && pending.roomId === roomId && pending.target === messageId &&
      Date.now() - pending.startedAt <= MAX_PREFETCH_AGE_MS) return;
  const visit = currentRoomVisit(roomId);
  markRoomOpen(visit, 'prefetch-start');
  markRoomOpen(visit, 'prefetch-target', messageId ?? 'unspecified');
  const generation = clientResetGeneration();
  const warmViewer = peekBuzzViewerContext();
  const hotViewer = warmViewer?.relayUrl === config.monolithUrl ? warmViewer.viewerPubkey : null;
  const viewer = hotViewer ? Promise.resolve(hotViewer) : loadBuzzViewerPubkey().catch(() => null);
  const openCached = async (pubkey: string | null, cached: RoomView | null): Promise<OpeningRead> => {
    const address = pubkey ? surfaceAddress(config.monolithUrl, pubkey, `/room/${roomId}`) : null;
    const scope = pubkey ? identityScope(config.monolithUrl, pubkey) : null;
    const list = pubkey && cached?.room.workspaceId ? mobileSurfaceCache.peek(surfaceAddress(
      config.monolithUrl, pubkey, '/workspace/:id/chats', { workspaceId: cached.room.workspaceId },
    ), isChatListView) : null;
    const newestId = list?.chats.find((chat) => chat.room.id === roomId)?.latestMessage?.id;
    const tailNeedsCoverage = roomTailNeedsCoverage(scope, roomId);
    const hasAnchor = !messageId || Boolean(cached?.messages.some((message) => message.id === messageId));
    const hasNewest = !newestId || Boolean(cached?.messages.some((message) => message.id === newestId));
    const received = Boolean(cached && !tailNeedsCoverage && hasAnchor && hasNewest);
    markRoomOpen(visit, 'prefetch-cache', `${received ? 'received' : 'missing'}:${cached?.messages.at(-1)?.id ?? 'empty'}`);
    if (!address || !pubkey || generation !== clientResetGeneration())
      throw new Error('The opening Room has no current viewer.');
    if (received && cached?.coverageWatermark)
      return { view: cached, readStamp: mobileSurfaceCache.stampOf(address) ?? 0, freshNetworkRead: false };
    const hydrate = cached ? undefined : () => {
      if (generation === clientResetGeneration() && !mobileSurfaceCache.isRemoved(address))
        void hydrateRoomVisitFromDisk(config.monolithUrl, pubkey, roomId).catch(() => undefined);
    };
    return fetchOpeningRoom(config.monolithUrl, pubkey, roomId, () => {
      markRoomOpen(visit, 'prefetch-network-start');
      return hydrate ? readPushedMonolithRoom(roomId, visit ?? null, hydrate) : readPushedMonolithRoom(roomId, visit ?? null);
    });
  };
  const hotPrepared = hotViewer ? prepareRoomVisit(config.monolithUrl, hotViewer, roomId) : null;
  const hotCache = hotPrepared?.view ?? null;
  // Tap preparation is strictly RAM-only: warm hits fold in sub-millisecond RAM
  // lookup, while cold/unprewarmed misses start the network read and async disk
  // hydration off the tap stack without reading or parsing disk before navigate.
  const view = hotViewer
    ? openCached(hotViewer, hotCache)
    : viewer.then((pubkey) => {
      const prepared = pubkey
        ? prepareRoomVisit(config.monolithUrl, pubkey, roomId)
        : null;
      return openCached(pubkey, prepared?.view ?? null);
    });
  void view.then(() => markRoomOpen(visit, 'prefetch-end'), () => markRoomOpen(visit, 'prefetch-error'));
  // The route may never mount (for example, if the tap is superseded). Its
  // read must not produce an unhandled rejection in that case.
  pending = { responseId, target: messageId, roomId, origin: config.monolithUrl, viewer, generation, startedAt: Date.now(), view };
}

/**
 * A response id binds this read to one push, rather than any later Room visit.
 * The read is refused when the account or server changed after it started.
 */
export function takePrefetchedPushRoom(responseId: string, roomId: string): Promise<OpeningRead> | null {
  const current = pending;
  if (!current || current.responseId !== responseId || current.roomId !== roomId) return null;
  pending = null;
  if (Date.now() - current.startedAt > MAX_PREFETCH_AGE_MS) return null;
  if (current.generation !== clientResetGeneration() ||
      current.origin !== getBuzzRuntimeConfig().monolithUrl) return null;
  return Promise.all([current.view, current.viewer, loadBuzzViewerPubkey()]).then(([view, started, viewer]) => {
    if (!started || started !== viewer || current.generation !== clientResetGeneration())
      throw new Error('The pushed Room was read for another account.');
    const address = surfaceAddress(current.origin, started, `/room/${roomId}`);
    const cutoff = purgeCutoff(roomStoreKey(identityScope(current.origin, started), roomId));
    if (mobileSurfaceCache.isRemoved(address) || (cutoff && cutoff >= view.readStamp))
      throw new Error('The pushed Room is no longer current.');
    return view;
  });
}

/** Room-list taps share the scoped opening read without changing navigation. */
export function prefetchRoomOpen(roomId: string): void {
  prefetchPushRoom(`room-open:${roomId}`, roomId);
}

/** An authorized chat list supplies the existing DM destination. */
export function prefetchDirectMessageOpen(workspaceId: string, participantId: string): string | undefined {
  const viewer = peekBuzzViewerContext();
  if (!viewer || viewer.relayUrl !== getBuzzRuntimeConfig().monolithUrl) return;
  const list = mobileSurfaceCache.peek(surfaceAddress(
    viewer.relayUrl, viewer.viewerPubkey, '/workspace/:id/chats', { workspaceId },
  ), isChatListView);
  const room = list?.chats.find(chat => chat.directMessage?.peer.pubkey === participantId);
  if (!room || mobileSurfaceCache.isRemoved(surfaceAddress(viewer.relayUrl, viewer.viewerPubkey, `/room/${room.room.id}`))) return;
  prefetchRoomOpen(room.room.id);
  return room.room.id;
}
