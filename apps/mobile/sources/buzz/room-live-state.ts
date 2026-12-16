import type { RoomView } from '@beeline/api-contract/phone';
import { subscribeClientReset } from '@/sync/client-reset';
import { subscribePhoneLiveEvents } from '@/sync/transport/phone-live-events';
import { mergeAgentPresence, mergeAgentPresenceBatch, type RoomAgentPresence } from './agent-presence';
import { sharedChatLinkStore } from './chat-link-store';
import { identityScope } from './identity-records';
import {
  applyRoomTurn,
  noteRoomLiveFrame,
  roomQueryClient,
  roomQueryKey,
  tailView,
  updateRoomPages,
  updateRoomView,
  upsertRoomMessage,
  type RoomPages,
} from './room-query';
import {
  clearRoomCoverageWatermark,
  isPreviewPresentation,
  isRoomPurged,
  offerRoomTail,
  recordRoomCoverageWatermark,
  roomStoreKey,
  setActiveWatermarkScopeReader,
  writeDeckPreview,
  writeRoomTurn,
} from './room-store';
import { nextSurfaceStamp } from './surface-clock';

type Viewer = { relayUrl: string; viewerPubkey: string };

const livePresencesByScope = new Map<string, Record<string, RoomAgentPresence>>();
subscribeClientReset(() => livePresencesByScope.clear());

/** Extract member presences from a RoomView. */
export function memberPresencesFromRoomView(view: RoomView | null | undefined): Record<string, RoomAgentPresence> {
  if (!view) return {};
  return Object.fromEntries(
    view.members.flatMap((member) =>
      member.presence
        ? [[member.identity.pubkey, {
            agentPubkey: member.identity.pubkey,
            status: member.presence.status,
            observedAt: member.presence.observedAt,
            ...(member.presence.held ? { held: true } : {}),
          }]]
        : [],
    ),
  ) as Record<string, RoomAgentPresence>;
}

/** Room member presences merged with fresher live heartbeats for the viewer scope. */
export function seedOpeningPresences(
  scope: string | null,
  view: RoomView | null | undefined,
): Record<string, RoomAgentPresence> {
  const fromView = memberPresencesFromRoomView(view);
  const live = scope ? livePresencesByScope.get(scope) : undefined;
  if (!live) return fromView;
  const relevant = view
    ? Object.values(live).filter((presence) =>
        view.members.some((member) => member.identity.pubkey === presence.agentPubkey))
    : Object.values(live);
  return relevant.length ? mergeAgentPresenceBatch(fromView, relevant) : fromView;
}

type RoomTailReadObserver = (scope: string, view: RoomView, stamp: number) => void;

/**
 * The one socket listener for Room data. Every committed frame updates the
 * Room's query (when it is loaded) and the Room list's preview, whether or not
 * the Room is on screen. Frames for a purged Room are dropped.
 */
export function observeRoomLiveState(
  viewer: () => Viewer | null,
  onRoomTailRead?: RoomTailReadObserver,
): () => void {
  const stopScopeReader = setActiveWatermarkScopeReader(() => {
    const current = viewer();
    return current ? identityScope(current.relayUrl, current.viewerPubkey) : null;
  });
  // A Room read also sets the Room list's preview and reconciles its read cursor.
  const tailStamps = new Map<string, number>();
  const stopTailReads = roomQueryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.action.type !== 'success') return;
    const [kind, scope] = event.query.queryKey;
    const data = event.query.state.data as RoomPages | undefined;
    const page = data?.pages[0];
    if (kind !== 'room' || typeof scope !== 'string' || page?.kind !== 'tail' || page.stamp === 0) return;
    if (tailStamps.get(event.query.queryHash) === page.stamp) return;
    tailStamps.set(event.query.queryHash, page.stamp);
    offerRoomTail(scope, page.view, page.stamp);
    onRoomTailRead?.(scope, page.view, page.stamp);
  });
  const stopEvents = subscribePhoneLiveEvents((event) => {
    const current = viewer();
    if (!current) return;
    const scope = identityScope(current.relayUrl, current.viewerPubkey);

    if (event.type === 'presence') {
      const existing = livePresencesByScope.get(scope) ?? {};
      const next = mergeAgentPresence(existing, {
        agentPubkey: event.agentId,
        status: event.status,
        observedAt: event.observedAt,
        ...(event.held === true ? { held: true } : {}),
      });
      if (next !== existing) livePresencesByScope.set(scope, next);
      return;
    }

    if (!('roomId' in event) || !event.roomId || isRoomPurged(roomStoreKey(scope, event.roomId))) return;
    const roomId = event.roomId;

    switch (event.type) {
      case 'subscribed':
        if (event.coverageWatermark) recordRoomCoverageWatermark(scope, roomId, event.coverageWatermark);
        return;
      case 'invalidate':
        if (event.reason === 'watermark-gap') {
          clearRoomCoverageWatermark(scope, roomId);
          void roomQueryClient.invalidateQueries({ queryKey: roomQueryKey(scope, roomId), refetchType: 'none' });
        }
        return;
      case 'turn-delta':
        writeRoomTurn(scope, roomId, event.turn);
        noteRoomLiveFrame(scope, roomId, { kind: 'turn', turn: event.turn });
        updateRoomPages(scope, roomId, (data) => applyRoomTurn(data, event.turn));
        return;
      case 'sidebar-preview':
        if (event.deckPreview) {
          writeDeckPreview(scope, roomId, { ...event.deckPreview, presentation: event.deckPreview.presentation ?? 'message' }, nextSurfaceStamp());
        } else if (event.preview.deleted || isPreviewPresentation(event.preview)) {
          writeDeckPreview(scope, roomId, event.preview, nextSurfaceStamp());
        }
        return;
      case 'message-delta': {
        const stamp = nextSurfaceStamp();
        if (event.chatLinks) sharedChatLinkStore().seed(roomId, event.chatLinks, stamp);
        const message = event.version === undefined ? event.message : { ...event.message, version: event.version };
        // A read in flight (also a cold open with no page yet) applies it again over its answer.
        noteRoomLiveFrame(scope, roomId, { kind: 'message', message });
        updateRoomPages(scope, roomId, (data) => upsertRoomMessage(data, message));
        const rows = tailView(roomQueryClient.getQueryData<RoomPages>(roomQueryKey(scope, roomId)))?.messages;
        if (event.deckPreview) {
          writeDeckPreview(scope, roomId, { ...event.deckPreview, presentation: event.deckPreview.presentation ?? 'message' },
            stamp, undefined, rows);
        } else if (message.deleted || isPreviewPresentation(message)) {
          writeDeckPreview(scope, roomId, message, stamp, undefined, rows);
        }
        return;
      }
      case 'read-state':
        noteRoomLiveFrame(scope, roomId, { kind: 'read-state', readCursor: event.readCursor });
        updateRoomView(scope, roomId, (view) => ({ ...view, viewer: { ...view.viewer, readCursor: event.readCursor } }));
        return;
      case 'room-commands':
        noteRoomLiveFrame(scope, roomId, { kind: 'commands', commands: event.commands });
        updateRoomView(scope, roomId, (view) => ({ ...view, pendingAgentCommands: event.commands }));
        return;
    }
  });
  return () => {
    stopScopeReader();
    stopTailReads();
    stopEvents();
  };
}
