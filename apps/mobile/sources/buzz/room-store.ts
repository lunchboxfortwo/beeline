import equal from 'fast-deep-equal';
import { isHiddenStatusMessage, type ChatListView, type RoomView, type RoomViewMessage } from '@beeline/api-contract/phone';
import type { SurfaceCacheAddress } from '@/buzz/surface-registry';
import { subscribeClientReset } from '@/sync/client-reset';
import { sharedChatLinkStore } from './chat-link-store';
import { identityScope } from './identity-records';
import { purgeRoomCornerSummary } from './room-corner-store';
import { removeStoredRoomCornerSummary, restorePreparedMessageOutboxSync } from './room-corner-storage';
import { fenceRoom, isRoomPurged, readmitRoom, roomStoreKey } from './room-fence';
import { removeRoomQuery } from './room-query';
import { type DeckLatestEntry, clearRoomRecords, compareRows, deckLatestByRoom, rooms, surfaceListeners } from './room-records';
import { offerRoomTurns, roomTurns, writeRoomTurn } from './room-turn-records';
import { nextSurfaceStamp } from './surface-clock';
export {
  clearRoomCoverageWatermark, isRoomPurged, readmitRoom, readRoomCoverageWatermark, recordRoomCoverageWatermark,
  roomStoreKey, setActiveWatermarkScopeReader,
} from './room-fence';
export { offerRoomTurns, roomTurns, writeRoomTurn };

/**
 * The Room list's per-Room records, keyed by (identity scope, Room id): the
 * newest message preview and agent turns. A Room's messages live in its query
 * (`room-query.ts`). `purgeRoom` clears both with every other cache that holds
 * the Room.
 */

/** List delivery metadata contains an id, never another message body. */
export const indexedPreviewId = Symbol('indexed-preview-id');
const keyOf = roomStoreKey;

/**
 * Access to one Room ended (401/403/404). The surface registry calls this when
 * it removes the Room's response: every copy the phone holds of the Room goes
 * at once — its query and saved page, preview, watermark, chat links, thread
 * counts and unsent messages (surface-storage adds file bytes and image
 * previews) — and late writes stay fenced until an authoritative read admits
 * the Room again.
 */
export function purgeRoom(address: SurfaceCacheAddress): void {
  const roomId = /^\/room\/([^/]+)$/.exec(address.endpoint)?.[1];
  if (!roomId) return;
  const { relayOrigin, viewerPubkey } = address;
  const scope = identityScope(relayOrigin, viewerPubkey);
  const key = keyOf(scope, roomId);
  fenceRoom(key, nextSurfaceStamp());
  removeRoomQuery(scope, roomId);
  const hadRecords = rooms.has(key) || deckLatestByRoom.has(key);
  clearRoomRecords(key);
  if (hadRecords) for (const listener of surfaceListeners) listener(scope, roomId);
  sharedChatLinkStore().clearRoom(roomId);
  purgeRoomCornerSummary(roomId);
  removeStoredRoomCornerSummary(relayOrigin, viewerPubkey, roomId);
  const outbox = restorePreparedMessageOutboxSync(relayOrigin, viewerPubkey);
  for (const record of outbox?.list(roomId) ?? []) void outbox!.remove(record.event.id).catch(() => undefined);
}

subscribeClientReset(() => {
  const previous = [...new Set([...rooms.keys(), ...deckLatestByRoom.keys()])];
  for (const key of previous) clearRoomRecords(key);
  // Settings can leave the chat list mounted. A synchronous snapshot read
  // during notification must see every room cleared before the account changes.
  for (const key of previous) {
    const [scope, roomId] = key.split('\u0000') as [string, string];
    for (const listener of surfaceListeners) listener(scope, roomId);
  }
});

function viewerMentioned(scope: string, message: RoomViewMessage): true | undefined {
  const viewerPubkey = (JSON.parse(scope) as string[])[1]!;
  if (message.mentionPubkeys?.includes(viewerPubkey)) return true;
  if ('mentionsViewer' in message && message.mentionsViewer === true) return true;
  return undefined;
}

export function isPreviewPresentation(
  message: Pick<RoomViewMessage, 'presentation' | 'deleted'> &
    Partial<Pick<RoomViewMessage, 'systemTranscript' | 'systemEvent' | 'workflowRunEnd'>> & {
      readonly hidden?: boolean;
    },
): boolean {
  return !message.deleted && ['message', 'system', 'card'].includes(message.presentation) && !isHiddenStatusMessage(message);
}

function setDeck(key: string, scope: string, roomId: string, next: DeckLatestEntry | undefined): boolean {
  const current = deckLatestByRoom.get(key);
  if (!next) {
    if (!current) return false;
    deckLatestByRoom.delete(key);
  } else {
    deckLatestByRoom.set(key, next);
    if (current && equal(current.message, next.message) && current.mentionsViewer === next.mentionsViewer) return false;
  }
  for (const listener of surfaceListeners) listener(scope, roomId);
  return true;
}

/**
 * Store a ChatListView latestMessage, sidebar preview or live message as the
 * Room list's preview. `rows` are the Room's loaded rows, which replace a
 * deleted preview.
 */
export function writeDeckPreview(
  scope: string | null,
  roomId: string,
  preview: RoomViewMessage | (Omit<RoomViewMessage, 'presentation'> & { presentation?: RoomViewMessage['presentation'] }),
  stamp = nextSurfaceStamp(),
  mentionsViewerOverride?: true,
  rows: readonly RoomViewMessage[] = [],
): boolean {
  if (!scope || isRoomPurged(keyOf(scope, roomId))) return false;
  const key = keyOf(scope, roomId);
  const message: RoomViewMessage = preview.presentation
    ? (preview as RoomViewMessage)
    : ({ ...preview, presentation: 'message' as const } as RoomViewMessage);
  const current = deckLatestByRoom.get(key);
  if (message.deleted) {
    if (current?.message.id !== message.id) return false;
    const replacement = rows.filter((row) => row.id !== message.id && isPreviewPresentation(row)).at(-1);
    return setDeck(key, scope, roomId, replacement
      ? { message: replacement, mentionsViewer: viewerMentioned(scope, replacement), stamp }
      : undefined);
  }
  if (isHiddenStatusMessage(message as Parameters<typeof isHiddenStatusMessage>[0])) return false;
  const latest = !current || (current.stamp <= stamp && (stamp > 0 || compareRows(message, current.message) >= 0)) ||
    compareRows(message, current.message) > 0;
  if (latest) {
    const mentionsViewer = mentionsViewerOverride ?? viewerMentioned(scope, message);
    return setDeck(key, scope, roomId, { message, ...(mentionsViewer ? { mentionsViewer } : {}), stamp });
  }
  if (current.message.id === message.id && !equal(current.message, message))
    return setDeck(key, scope, roomId, { ...current, message });
  return false;
}

/** A Room read is authoritative for the Room list's preview too. */
export function offerRoomTail(scope: string | null, view: RoomView, stamp: number): void {
  if (!scope || isRoomPurged(keyOf(scope, view.room.id))) return;
  const key = keyOf(scope, view.room.id);
  const current = deckLatestByRoom.get(key);
  const latest = view.messages.filter(isPreviewPresentation).at(-1);
  if (current && current.stamp > stamp && (!latest || compareRows(current.message, latest) > 0)) return;
  setDeck(key, scope, view.room.id, latest
    ? { message: latest, mentionsViewer: viewerMentioned(scope, latest), stamp }
    : undefined);
}

/** The Room list's newest message for this Room, when it holds one. */
export function roomDeckLatest(scope: string | null, roomId: string): RoomViewMessage | undefined {
  return scope ? deckLatestByRoom.get(keyOf(scope, roomId))?.message : undefined;
}

function newestPreviewForRoom(key: string): { message: RoomViewMessage; mentionsViewer?: true } | undefined {
  const deck = deckLatestByRoom.get(key);
  if (!deck || deck.message.deleted) return undefined;
  return { message: deck.message, ...(deck.mentionsViewer ? { mentionsViewer: true as const } : {}) };
}

/** The chat list keeps metadata in the registry and selects previews and
 * turns from these records. Rooms keep their own query. */
export const roomSurfaceRecords = {
  snapshot(address: SurfaceCacheAddress, value: unknown): unknown {
    if (address.endpoint !== '/workspace/:id/chats') return value;
    const scope = identityScope(address.relayOrigin, address.viewerPubkey);
    // Select records here, never through stored object-literal getters: Metro
    // lowers spreads to Object.assign, which evaluates those getters once.
    const view = value as ChatListView;
    return { ...view, chats: view.chats.map(item => {
      const preview = newestPreviewForRoom(keyOf(scope, item.room.id));
      return { ...item,
        latestMessage: preview ? { ...preview.message, ...(preview.mentionsViewer ? { mentionsViewer: true as const } : {}) } : undefined,
        latestAgentTurns: roomTurns(scope, item.room.id),
      };
    }) };
  },
  subscribe(listener: (scope: string, roomId: string) => void) {
    surfaceListeners.add(listener);
    return () => { surfaceListeners.delete(listener); };
  },
  purge: purgeRoom,
  matches(address: SurfaceCacheAddress, scope: string, _roomId?: string) {
    return identityScope(address.relayOrigin, address.viewerPubkey) === scope && address.endpoint === '/workspace/:id/chats';
  },
  store(address: SurfaceCacheAddress, value: unknown, stamp: number): unknown {
    if (address.endpoint !== '/workspace/:id/chats') return value;
    const scope = identityScope(address.relayOrigin, address.viewerPubkey);
    const view = value as ChatListView;
    return { ...view, chats: view.chats.map(item => {
      const latest = item.latestMessage;
      // The list read shows the viewer is a member again.
      if (stamp > 0) readmitRoom(scope, item.room.id, stamp);
      if (latest) writeDeckPreview(scope, item.room.id, latest, stamp, latest.mentionsViewer);
      if (item.latestAgentTurns) offerRoomTurns(scope, item.room.id, item.latestAgentTurns, stamp);
      const { latestMessage: _latest, latestAgentTurns: _turns, ...metadata } = item;
      return { ...metadata, [indexedPreviewId]: latest?.id };
    }) };
  },
};
