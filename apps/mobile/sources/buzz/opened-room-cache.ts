import { readRoomView } from '@beeline/api-contract/phone';
import { peekBuzzViewerContext } from '@/auth/buzz-identity-storage';
import { getBuzzRuntimeConfig } from '@/buzz/runtime-config';
import { purgeCutoff, readmitRoom, recordRoomCoverageWatermark, roomStoreKey } from './room-fence';
import { identityScope } from './identity-records';
import { replaceRoomTail, roomQueryClient, roomQueryKey, type RoomPages } from './room-query';

/**
 * A write that already returned the Room it opened (a new thread) seeds that
 * Room's query, so the opening screen paints it at mount instead of reading it
 * again. `stamp` is the surface clock from before the write.
 */
export function publishOpenedRoom(value: unknown, stamp: number): void {
  const view = readRoomView(value);
  if (!view) return;
  const viewer = peekBuzzViewerContext();
  const config = getBuzzRuntimeConfig();
  if (!viewer || viewer.relayUrl !== config.monolithUrl || viewer.viewerPubkey !== view.viewer.identity.pubkey) return;
  const scope = identityScope(viewer.relayUrl, viewer.viewerPubkey);
  const cutoff = purgeCutoff(roomStoreKey(scope, view.room.id));
  if (cutoff && stamp <= cutoff) return;
  readmitRoom(scope, view.room.id, stamp);
  if (view.coverageWatermark) recordRoomCoverageWatermark(scope, view.room.id, view.coverageWatermark);
  roomQueryClient.setQueryData<RoomPages>(roomQueryKey(scope, view.room.id), (data) => replaceRoomTail(data, view, stamp));
}
