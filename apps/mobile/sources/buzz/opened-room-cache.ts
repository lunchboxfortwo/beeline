import { isRoomView, readRoomView } from '@beeline/api-contract/phone';
import { peekBuzzViewerContext } from '@/auth/buzz-identity-storage';
import { getBuzzRuntimeConfig } from '@/buzz/runtime-config';
import { mobileSurfaceCache, surfaceAddress } from '@/buzz/surface-storage';
import { purgeCutoff, roomStoreKey } from './room-fence';
import { identityScope } from './identity-records';
import { reconcileRoomView } from '@/buzz/room-view-presentation';

/**
 * A write that already returned the Room it opened (a new thread) publishes
 * that read for the opening screen, which then paints it at mount instead of
 * reading it again. `stamp` is the surface clock from before the write.
 */
export function publishOpenedRoom(value: unknown, stamp: number): void {
  const view = readRoomView(value);
  if (!view) return;
  const viewer = peekBuzzViewerContext();
  const config = getBuzzRuntimeConfig();
  if (!viewer || viewer.relayUrl !== config.monolithUrl || viewer.viewerPubkey !== view.viewer.identity.pubkey) return;
  const cutoff = purgeCutoff(roomStoreKey(identityScope(viewer.relayUrl, viewer.viewerPubkey), view.room.id));
  if (cutoff && stamp <= cutoff) return;
  const address = surfaceAddress(
    config.monolithUrl,
    viewer.viewerPubkey,
    `/room/${view.room.id}`,
  );
  mobileSurfaceCache.storeDecoded(
    address,
    reconcileRoomView(mobileSurfaceCache.peek(address, isRoomView), view),
    isRoomView,
    stamp,
  );
}
