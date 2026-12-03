import type { MonolithRigTransport } from '@/sync/transport';
import { liveChatList } from './chat-list-store';
import { isChatListView, isRoomView, type RoomView } from '@beeline/api-contract/phone';
import { clientResetGeneration } from '@/sync/client-reset';
import { sharedChatLinkStore } from './chat-link-store';
import { purgeCutoff, roomStoreKey } from './room-fence';
import { identityScope } from './identity-records';
import { getRoomCornerSummary, seedRoomCornerSummary } from './room-corner-store';
import {
  readStoredRoomCornerSummary,
  restorePreparedMessageOutboxSync,
} from './room-corner-storage';
import { foldRoomDeltaJournal } from './room-live-state';
import { readRoomCoverageWatermark, recordRoomCoverageWatermark } from './room-store';
import {
  mobileSurfaceCache,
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
 * Prepare a warm Room visit strictly from RAM (zero disk reads, zero JSON.parse,
 * zero outbox disk restoration). Safe on the tap stack and route focus boundary:
 * folds any uncompacted RAM deltas once, seeds cached chat links with their
 * original read stamp, and seeds cached thread counts if the chat list is hot.
 */
export function prepareRoomVisit(
  relayOrigin: string,
  viewerPubkey: string,
  roomId: string,
): PreparedRoomVisit | null {
  if (!relayOrigin || !viewerPubkey || !roomId) return null;
  const scope = identityScope(relayOrigin, viewerPubkey);
  const address = surfaceAddress(relayOrigin, viewerPubkey, `/room/${roomId}`);
  const cached = mobileSurfaceCache.peek(address, isRoomView);
  if (!cached) return null;

  const originalStamp = typeof mobileSurfaceCache.stampOf === 'function'
    ? (mobileSurfaceCache.stampOf(address) ?? 0)
    : 0;
  const folded = foldRoomDeltaJournal(scope, roomId, cached, originalStamp);
  if (
    folded.viewer.readCursor !== cached.viewer.readCursor ||
    folded.pendingAgentCommands !== cached.pendingAgentCommands
  ) {
    mobileSurfaceCache.publish(address, folded, isRoomView, originalStamp, { metadataOnly: true });
  }

  if (folded.chatLinks) {
    sharedChatLinkStore().seed(roomId, folded.chatLinks, originalStamp);
  }
  if (folded.coverageWatermark && !readRoomCoverageWatermark(scope, roomId)) {
    recordRoomCoverageWatermark(scope, roomId, folded.coverageWatermark);
  }

  const workspaceId = folded.room.workspaceId;
  if (workspaceId && getRoomCornerSummary(roomId) === undefined) {
    const chatsAddress = surfaceAddress(relayOrigin, viewerPubkey, '/workspace/:id/chats', { workspaceId });
    const list = mobileSurfaceCache.peek(chatsAddress, isChatListView);
    const chat = list?.chats.find((item) => item.room.id === roomId);
    if (chat && chat.cornerCount !== undefined) {
      seedRoomCornerSummary(roomId, {
        cornerCount: chat.cornerCount,
        openCorners: chat.openCorners ?? [],
      });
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

/**
 * Hydrate an unprewarmed Room visit from durable storage asynchronously off the
 * tap stack. Always yields before reading storage so tap dispatch completes with
 * zero synchronous disk I/O or JSON parsing.
 */
export async function hydrateRoomVisitFromDisk(
  relayOrigin: string,
  viewerPubkey: string,
  roomId: string,
): Promise<PreparedRoomVisit | null> {
  if (!relayOrigin || !viewerPubkey || !roomId) return null;
  const generation = clientResetGeneration();
  const address = surfaceAddress(relayOrigin, viewerPubkey, `/room/${roomId}`);
  const key = roomStoreKey(identityScope(relayOrigin, viewerPubkey), roomId);
  const cutoff = purgeCutoff(key);
  await Promise.resolve();
  if (generation !== clientResetGeneration() || mobileSurfaceCache.isRemoved(address) || cutoff !== purgeCutoff(key)) return null;

  restorePreparedMessageOutboxSync(relayOrigin, viewerPubkey);

  if (getRoomCornerSummary(roomId) === undefined && typeof readStoredRoomCornerSummary === 'function') {
    const storedSummary = readStoredRoomCornerSummary(relayOrigin, viewerPubkey, roomId);
    if (storedSummary) seedRoomCornerSummary(roomId, storedSummary);
  }

  const restored = await mobileSurfaceCache.read(address, isRoomView).catch(() => null);
  if (generation !== clientResetGeneration() || !restored) return null;

  const prepared = prepareRoomVisit(relayOrigin, viewerPubkey, roomId);
  return prepared;
}

export async function reopenIfDismissed(
  transport: MonolithRigTransport,
  view: RoomView,
  relayUrl: string,
  viewerPubkey: string,
): Promise<void> {
  const workspaceId = view.room.workspaceId;
  if (workspaceId) {
    const list = liveChatList({ relayUrl, viewerPubkey, workspaceId });
    const row = list?.chats.find((item) => item.room.id === view.room.id);
    if (row && !row.closed) return;
  }
  await transport.reopenChat(view.room.id);
}
