import { isChatListView, isRoomView, isWorkspaceView, type RoomView } from '@beeline/buzz-client';
import { sharedChatLinkStore } from './chat-link-store';
import { identityScope } from './identity-records';
import { applyChatListCorners, getRoomCornerSummary, seedRoomCornerSummary } from './room-corner-store';
import {
  readStoredRoomCornerSummary,
  restorePreparedMessageOutboxSync,
} from './room-corner-storage';
import { foldRoomDeltaJournal } from './room-live-state';
import { MAX_TAP_SYNC_PARSE_BYTES } from './room-idle-prewarm';
import {
  mobileSurfaceCache,
  restoreStoredSurface,
  surfaceAddress,
} from './surface-storage';

export type PreparedRoomVisit = {
  readonly relayUrl: string;
  readonly viewerPubkey: string;
  readonly scope: string;
  readonly view: RoomView;
  readonly readStamp: number;
};

/**
 * Prepare a cached Room visit strictly outside React render (tap handler, push
 * prefetch, or route/focus effect boundary). Restores stored MMKV surfaces,
 * folds uncompacted RAM deltas once, warms per-identity outbox, seeds cached
 * chat links with their original read stamp, and seeds cached workspace roster
 * and thread counts so Frame 1 renders as one coherent read-only projection.
 */
export function prepareRoomVisit(
  relayOrigin: string,
  viewerPubkey: string,
  roomId: string,
): PreparedRoomVisit | null {
  if (!relayOrigin || !viewerPubkey || !roomId) return null;
  const scope = identityScope(relayOrigin, viewerPubkey);
  const address = surfaceAddress(relayOrigin, viewerPubkey, `/room/${roomId}`);
  const restored = restoreStoredSurface(address, isRoomView, { maxSyncBytes: MAX_TAP_SYNC_PARSE_BYTES });

  restorePreparedMessageOutboxSync(relayOrigin, viewerPubkey);

  if (getRoomCornerSummary(roomId) === undefined && typeof readStoredRoomCornerSummary === 'function') {
    const storedSummary = readStoredRoomCornerSummary(relayOrigin, viewerPubkey, roomId);
    if (storedSummary) seedRoomCornerSummary(roomId, storedSummary);
  }

  if (!restored) return null;

  const originalStamp = typeof mobileSurfaceCache.stampOf === 'function'
    ? (mobileSurfaceCache.stampOf(address) ?? 0)
    : 0;
  const folded = foldRoomDeltaJournal(scope, roomId, restored, originalStamp);
  if (
    folded.viewer.readCursor !== restored.viewer.readCursor ||
    folded.pendingAgentCommands !== restored.pendingAgentCommands
  ) {
    mobileSurfaceCache.publish(address, folded, isRoomView, originalStamp, { metadataOnly: true });
  }

  if (folded.chatLinks) {
    sharedChatLinkStore().seed(roomId, folded.chatLinks, originalStamp);
  }

  const workspaceId = folded.room.workspaceId;
  if (workspaceId) {
    const workspaceAddress = surfaceAddress(relayOrigin, viewerPubkey, '/workspace/:id', { workspaceId });
    restoreStoredSurface(workspaceAddress, isWorkspaceView, { maxSyncBytes: MAX_TAP_SYNC_PARSE_BYTES });

    if (getRoomCornerSummary(roomId) === undefined) {
      const chatsAddress = surfaceAddress(relayOrigin, viewerPubkey, '/workspace/:id/chats', { workspaceId });
      const list = restoreStoredSurface(chatsAddress, isChatListView, { maxSyncBytes: MAX_TAP_SYNC_PARSE_BYTES });
      if (list) applyChatListCorners(list.chats, -1);
    }
  }

  return {
    relayUrl: relayOrigin,
    viewerPubkey,
    scope,
    view: folded,
    readStamp: originalStamp,
  };
}
