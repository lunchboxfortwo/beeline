import { isRoomView, isChatListView } from '@beeline/buzz-client';
import { mobileSurfaceCache, surfaceAddress } from '@/buzz/surface-storage';
import type { RoomView } from '@beeline/api-contract/phone';
import { loadBuzzViewerPubkey, peekBuzzViewerContext } from '@/auth/buzz-identity-storage';
import { getBuzzRuntimeConfig } from '@/buzz/runtime-config';
import { clientResetGeneration, subscribeClientReset } from '@/sync/client-reset';
import { readPushedMonolithRoom } from '@/sync/transport/room-view-client';
import { markRoomOpen } from '@/buzz/room-open-trace';
import { nextSurfaceStamp } from '@/buzz/surface-clock';
import { reconcileRoomView } from '@/buzz/room-view-presentation';
import { identityScope } from '@/buzz/identity-records';
import { roomTailNeedsCoverage, selectRoomViewRecords } from '@/buzz/room-message-records';
import { noteAuthoritativeRoomRead } from '@/buzz/room-live-state';
import { hydrateRoomVisitFromDisk, prepareRoomVisit } from '@/buzz/room-visit-preparation';
import { sharedChatLinkStore } from '@/buzz/chat-link-store';

type OpeningRead = { view: RoomView; readStamp: number };

type PendingRoom = {
  responseId: string;
  roomId: string;
  /** The server and account the read was sent for. */
  origin: string;
  viewer: Promise<string | null>;
  generation: number;
  startedAt: number;
  view: Promise<OpeningRead>;
  releaseRead: () => void;
};

let pending: PendingRoom | null = null;
const MAX_PREFETCH_AGE_MS = 20_000;

// A read started for the previous account or server must not open for the next one.
subscribeClientReset(() => {
  pending = null;
});

/** Start the push's single Room read while initial landing is still resolving. */
export function prefetchPushRoom(responseId: string, roomId: string, messageId?: string): void {
  const config = getBuzzRuntimeConfig();
  if (pending?.responseId === responseId && pending.roomId === roomId) return;
  markRoomOpen('prefetch-start');
  markRoomOpen('prefetch-target', messageId ?? 'unspecified');
  const generation = clientResetGeneration();
  const warmViewer = peekBuzzViewerContext();
  const hotViewer = warmViewer?.relayUrl === config.monolithUrl ? warmViewer.viewerPubkey : null;
  const viewer = hotViewer ? Promise.resolve(hotViewer) : loadBuzzViewerPubkey().catch(() => null);
  let releaseRead!: () => void;
  const afterPaint = new Promise<void>((resolve) => { releaseRead = resolve; });
  const read = async (): Promise<OpeningRead> => {
    if (generation !== clientResetGeneration() || config.monolithUrl !== getBuzzRuntimeConfig().monolithUrl)
      throw new Error('The Room open belongs to another account or server.');
    markRoomOpen('prefetch-network-start');
    const readStamp = nextSurfaceStamp();
    return { view: await readPushedMonolithRoom(roomId), readStamp };
  };
  const openCached = async (pubkey: string | null, cached: RoomView | null): Promise<OpeningRead> => {
    const address = pubkey ? surfaceAddress(config.monolithUrl, pubkey, `/room/${roomId}`) : null;
    const scope = pubkey ? identityScope(config.monolithUrl, pubkey) : null;
    const list = pubkey && cached?.room.workspaceId ? mobileSurfaceCache.peek(surfaceAddress(
      config.monolithUrl, pubkey, '/workspace/:id/chats', { workspaceId: cached.room.workspaceId },
    ), isChatListView) : null;
    const newestId = messageId ?? list?.chats.find((chat) => chat.room.id === roomId)?.latestMessage?.id;
    const tailNeedsCoverage = roomTailNeedsCoverage(scope, roomId);
    const hasAnchor = !messageId || Boolean(cached?.messages.some((message) => message.id === messageId));
    const hasNewest = !newestId || Boolean(cached?.messages.some((message) => message.id === newestId));
    // A received row paints from the scoped response first ONLY when the
    // transcript window is coherent (!tailNeedsCoverage) and holds the target
    // anchor. Otherwise start the covering read immediately on tap.
    const received = Boolean(cached && !tailNeedsCoverage && hasAnchor && hasNewest);
    markRoomOpen('prefetch-cache', `${received ? 'received' : 'missing'}:${cached?.messages.at(-1)?.id ?? 'empty'}`);
    if (received) {
      return afterPaint.then(read);
    }
    if (!address) return read();
    // On a RAM miss, kick off disk hydration asynchronously off the tap stack
    // so tap navigation runs with zero synchronous disk reads or JSON parsing.
    if (!cached && pubkey) {
      void hydrateRoomVisitFromDisk(config.monolithUrl, pubkey, roomId);
    }
    // An opening read can finish before the Room's asynchronous session setup.
    // Publish its authorized response now so that setup sees the fresh rows.
    const { view, readStamp } = await read();
    if (generation !== clientResetGeneration() ||
        config.monolithUrl !== getBuzzRuntimeConfig().monolithUrl ||
        pubkey !== await loadBuzzViewerPubkey())
      throw new Error('The opening Room was read for another account or server.');
    if (view.chatLinks) sharedChatLinkStore().seed(roomId, view.chatLinks, readStamp);
    noteAuthoritativeRoomRead(scope, roomId, readStamp);
    const response = mobileSurfaceCache.publish(
      address,
      reconcileRoomView(mobileSurfaceCache.peek(address, isRoomView), view),
      isRoomView,
      readStamp,
      { authoritative: true },
    );
    const persistable = selectRoomViewRecords(scope, response, { includeDeckPreview: false });
    void mobileSurfaceCache.persist(address, persistable, isRoomView).catch(() => undefined);
    return { view: response, readStamp };
  };
  const hotPrepared = hotViewer ? prepareRoomVisit(config.monolithUrl, hotViewer, roomId) : null;
  const hotCache = hotPrepared?.view ?? null;
  // Tap preparation is strictly RAM-only: warm hits fold in sub-millisecond RAM
  // lookup, while cold/unprewarmed misses start the network read and async disk
  // hydration off the tap stack without reading or parsing disk before navigate.
  const view = hotViewer
    ? openCached(hotViewer, hotCache)
    : viewer.then(async (pubkey) => {
      const prepared = pubkey
        ? (prepareRoomVisit(config.monolithUrl, pubkey, roomId) ??
          await hydrateRoomVisitFromDisk(config.monolithUrl, pubkey, roomId))
        : null;
      return openCached(pubkey, prepared?.view ?? null);
    });
  void view.then(() => markRoomOpen('prefetch-end'), () => markRoomOpen('prefetch-error'));
  // The route may never mount (for example, if the tap is superseded). Its
  // read must not produce an unhandled rejection in that case.
  void view.catch(() => undefined);
  pending = { responseId, roomId, origin: config.monolithUrl, viewer, generation, startedAt: Date.now(), view, releaseRead };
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
  current.releaseRead();
  return Promise.all([current.view, current.viewer, loadBuzzViewerPubkey()]).then(([view, started, viewer]) => {
    if (started !== viewer || current.generation !== clientResetGeneration())
      throw new Error('The pushed Room was read for another account.');
    return view;
  });
}

/** Room-list taps share the scoped opening read without changing navigation. */
export function prefetchRoomOpen(roomId: string): void {
  prefetchPushRoom(`room-open:${roomId}`, roomId);
}

/** An existing server-indexed DM can start its read before profile rendering
 * or the canonical resolution write. Resolution still owns navigation. */
export function prefetchDirectMessageOpen(workspaceId: string, participantId: string): void {
  const viewer = peekBuzzViewerContext();
  if (!viewer || viewer.relayUrl !== getBuzzRuntimeConfig().monolithUrl) return;
  const list = mobileSurfaceCache.peek(surfaceAddress(
    viewer.relayUrl, viewer.viewerPubkey, '/workspace/:id/chats', { workspaceId },
  ), isChatListView);
  const room = list?.chats.find(chat => chat.directMessage?.peer.pubkey === participantId);
  if (room) prefetchRoomOpen(room.room.id);
}
