import { isChatListView } from '@beeline/api-contract/phone';
import { getEffectiveRelayUrl, loadBuzzViewerPubkey, peekBuzzViewerContext } from '@/auth/buzz-identity-storage';
import { monolithSession } from '@/auth/monolith-session';
import { getBuzzRuntimeConfig } from '@/buzz/runtime-config';
import { identityScope } from '@/buzz/identity-records';
import { fetchAround, prefetchRoom } from '@/buzz/room-read';
import { findRoomMessage, restorePersistedRoom, roomQueryClient, roomQueryKey } from '@/buzz/room-query';
import { mobileSurfaceCache, surfaceAddress } from '@/buzz/surface-storage';
import { clientResetGeneration } from '@/sync/client-reset';

/**
 * Start a push's or tap's Room read before the Room screen mounts. The read
 * lands in the Room query; the opening screen joins the same in-flight read.
 */
export function prefetchPushRoom(_responseId: string, roomId: string, messageId?: string): void {
  if (messageId && !/^[a-f0-9]{64}$/.test(messageId)) messageId = undefined;
  const generation = clientResetGeneration();
  const read = (relayUrl: string, viewerPubkey: string) => {
    if (generation !== clientResetGeneration()) return;
    const scope = identityScope(relayUrl, viewerPubkey);
    if (messageId) {
      restorePersistedRoom(scope, roomId);
      if (findRoomMessage(roomQueryClient.getQueryData(roomQueryKey(scope, roomId)), messageId)) return;
    }
    const flight = messageId ? fetchAround(scope, roomId, messageId, { opening: true }) : prefetchRoom(scope, roomId);
    // The route may never mount; its read must not reject unhandled.
    void flight.catch(() => undefined);
  };
  const warm = peekBuzzViewerContext();
  if (warm && warm.relayUrl === getBuzzRuntimeConfig().monolithUrl) {
    read(warm.relayUrl, warm.viewerPubkey);
    return;
  }
  // Start the local token read while locating the viewer's cached page.
  // Authorization joins this same restore if the opening needs the socket.
  void monolithSession.restoreSavedAccess().catch(() => undefined);
  void Promise.all([loadBuzzViewerPubkey(), getEffectiveRelayUrl()]).then(([viewerPubkey, relayUrl]) => {
    if (viewerPubkey) read(relayUrl, viewerPubkey);
  }).catch(() => undefined);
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
