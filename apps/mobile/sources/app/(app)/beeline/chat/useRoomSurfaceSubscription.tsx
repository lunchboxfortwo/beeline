import { readActiveToolStep, type LiveOverlay } from '@beeline/api-contract/helper-overlay';
import { isRoomView, type RoomView } from '@beeline/api-contract/phone';
import { markRoomRowsReady, logLivePaintAck, logLiveTrace, type ReceivedLiveTrace } from './room-live-trace';
import { sharedChatLinkStore } from '@/buzz/chat-link-store';
import type { MessageSendState } from '@/buzz/message-outbox';
import { appReadErrorCopy } from '@/buzz/app-error-copy';
import { useEffect, useRef, useState, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react';
import { AppState } from 'react-native';
import { router } from 'expo-router';
import { finishRestoredRoom } from '@/navigation/restored-page';
import { clientResetGeneration } from '@/sync/client-reset';
import { RoomViewClient, RoomViewHttpError } from '@/sync/transport/room-view-client';
import { sharedLiveConnection } from '@/sync/transport/live-connection';
import { isPhoneSocketTransportError } from '@/sync/transport/phone-socket-error';
import { loadBuzzIdentity, loadBuzzViewerPubkey, peekBuzzViewerContext, getEffectiveRelayUrl } from '@/auth/buzz-identity-storage';
import { currentRoomVisit, markRoomOpen, markRoomOpenWeight } from '@/buzz/room-open-trace';
import { displayOutboxMessages } from '@/buzz/room-transcript-store';
import { reconcileRoomView, type ChatDisplayMessage } from '@/buzz/room-view-presentation';
import {
  clearRoomCoverageWatermark,
  readRoomCoverageWatermark,
  roomTailNeedsCoverage,
  recordRoomCoverageWatermark,
  selectRoomViewRecords,
} from '@/buzz/room-store';
import { seedOpeningPresences } from '@/buzz/room-live-state';
import { purgeCutoff, roomStoreKey } from '@/buzz/room-fence';
import { reopenIfDismissed } from '@/buzz/reopen-dismissed-room';
import { prepareRoomVisit } from '@/buzz/room-visit-preparation';
import { saveActiveCommunityId, saveLastViewedChannel } from '@/buzz/community-storage';
import { ReadCursorAdvancer } from '@/buzz/read-cursor-advance';
import { liveDraftRowId } from '@/buzz/draft-settle';
import { applyLiveOverlayStructure, liveDraftDrainKey, type LiveDraftDrainStore } from '@/buzz/live-draft-drain';
import { createRoomOutbox } from '@/buzz/message-outbox-storage';
import { mobileSurfaceCache, surfaceAddress } from '@/buzz/surface-storage';
import { identityScope } from '@/buzz/identity-records';
import { nextSurfaceStamp } from '@/buzz/surface-clock';
import { MonolithRigTransport } from '@/sync/transport';
import type { MonolithSurfaceEvent } from '@/sync/transport/phone-live-events';
import type { RoomAgentPresence } from '@/buzz/agent-presence';
import { fetchOpeningRoom, takePrefetchedPushRoom } from '@/push/push-room-prefetch';
import {
  roomViewHasMessage,
  useRoomDestinationReadState,
} from './room-destination-read';

const LIVE_CACHE_WRITE_DELAY_MS = 1_000;

/**
 * Invalidations that change nothing this Room read shows, so they read
 * nothing: a child corner's list status; a stored draft, thought or presence
 * row (each arrives as its own live frame); an agent's command queue and
 * schedules; and the viewer's own read mark, which the open visit captured.
 */
const ROOM_READ_UNCHANGED_REASONS: ReadonlySet<string> = new Set([
  'corner-status',
  'read-mark',
  'postgres:live_outputs',
  'postgres:agent_schedules',
  'postgres:room_read_marks',
  'postgres:registry_mcp_oauth_attempts',
]);

export interface RoomSurfaceSessionBindings {
  resetTranscript(): void;
  restoreOutboxMessages(messages: readonly ChatDisplayMessage[]): void;
  dismissOptimisticMessage(eventId: string): void;
  /** Refresh render-time lease evaluation whenever a RoomView is applied. */
  observeRoomSurface(): void;
}

type Props = {
  liveDraftDrainStore: LiveDraftDrainStore;
  channelId: string;
  sessionActivated: boolean;
  isCornerRef: RefObject<boolean>;
  isFocusedRef: RefObject<boolean>;
  sessionStartedRef: RefObject<boolean>;
  openingCache: { view: RoomView; scope: string; relayUrl: string; viewerPubkey: string; } | null;
  agentPresencesRef: RefObject<Record<string, RoomAgentPresence>>;
  setAgentPresences: Dispatch<SetStateAction<Record<string, RoomAgentPresence>>>;
  liveOverlaysRef: RefObject<readonly LiveOverlay[]>;
  setLiveOverlays: Dispatch<SetStateAction<readonly LiveOverlay[]>>;
  reconciledViewRef: RefObject<RoomView | null>;
  setFailedIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setOutboxStates: Dispatch<SetStateAction<ReadonlyMap<string, MessageSendState>>>;
  setHydrationFailed: Dispatch<SetStateAction<boolean>>;
  setHydrationError: Dispatch<SetStateAction<string | null>>;
  bindingsRef: MutableRefObject<RoomSurfaceSessionBindings>;
  applyAgentPresence: (presence: RoomAgentPresence | undefined) => void;
  readCursorRef: RefObject<ReadCursorAdvancer | null>;
  messageRecordScopeRef: RefObject<string | null>;
  setRoomSurface: Dispatch<SetStateAction<RoomView | null>>;
  setPresenceNow: Dispatch<SetStateAction<number>>;
  outboxRef: RefObject<ReturnType<typeof createRoomOutbox> | null>;
  scheduleCacheWriteRef: RefObject<(() => void) | undefined>;
  readCursorViewerRef: RefObject<string>;
  pendingPaintTracesRef: RefObject<readonly ReceivedLiveTrace[]>;
  setUserPubkey: Dispatch<SetStateAction<string>>;
  setIdentityRecordScope: Dispatch<SetStateAction<string | null>>;
  setTransport: Dispatch<SetStateAction<MonolithRigTransport | null>>;
  setRoomClient: Dispatch<SetStateAction<RoomViewClient | null>>;
  roomReadStampRef: RefObject<number>;
  destination: { targetMessageId?: string; notificationResponseId?: string };
  readRoomRef: RefObject<((newVisit?: boolean) => Promise<void>) | null>;
  hydrationAttempt: number;
};
export function useRoomSurfaceSubscription({
  destination, liveDraftDrainStore, channelId, sessionActivated, isCornerRef, isFocusedRef, sessionStartedRef, openingCache, agentPresencesRef, setAgentPresences, liveOverlaysRef, setLiveOverlays, reconciledViewRef, setFailedIds, setOutboxStates, setHydrationFailed, setHydrationError, bindingsRef, applyAgentPresence, readCursorRef, messageRecordScopeRef, setRoomSurface, setPresenceNow, outboxRef, scheduleCacheWriteRef, readCursorViewerRef, pendingPaintTracesRef, setUserPubkey, setIdentityRecordScope, setTransport, setRoomClient, roomReadStampRef, readRoomRef, hydrationAttempt,
}: Props) {
  const [settledRoom, setSettledRoom] = useState<string | null>(null);
  const openingResponse = useRef(destination.notificationResponseId);
  openingResponse.current = destination.notificationResponseId;
  const destinationState = useRoomDestinationReadState(channelId, sessionActivated, destination);
  const visitEpochRef = useRef(0);

  useEffect(() => {
    if (!channelId) return;
    if (!sessionActivated) return;
    setSettledRoom(null);
    destinationState.reset();
    const visit = currentRoomVisit(channelId);
    const visitEpoch = ++visitEpochRef.current;
    const sessionEpoch = clientResetGeneration();
    isCornerRef.current = false;
    liveDraftDrainStore.setActive(true);

    let cancelled = false;
    let stopOutbox: (() => void) | undefined;
    let unsubscribe: (() => void) | undefined;
    let currentRead: Promise<void> | undefined;
    let invalidatedDuringRead = false;
    let readRoom: ((opening?: boolean) => Promise<void>) | undefined;
    let boundViewer: { relayUrl: string; viewerPubkey: string } | null = null;
    let terminalDenied = false;
    const isCurrentVisit = () => {
      if (cancelled || terminalDenied || visitEpoch !== visitEpochRef.current || sessionEpoch !== clientResetGeneration()) {
        return false;
      }
      if (boundViewer) {
        const liveViewer = peekBuzzViewerContext();
        if (liveViewer && (liveViewer.relayUrl !== boundViewer.relayUrl || liveViewer.viewerPubkey !== boundViewer.viewerPubkey)) {
          return false;
        }
      }
      return true;
    };
    const destinationReads = destinationState.bind({
      isCurrentVisit,
      isCancelled: () => cancelled,
      hasAuthoritativeRead: () => roomReadStampRef.current >= 0,
      currentView: () => reconciledViewRef.current,
      hasInFlightRead: () => Boolean(currentRead),
      triggerRead: () => { void readRoom?.(false); },
    });
    let needsFocusRead = false;
    let openedFromWatermark = false;
    const readVisibleRoom = (): Promise<void> | undefined => {
      if (
        !isCurrentVisit() ||
        !isFocusedRef.current ||
        AppState.currentState === 'background' ||
        AppState.currentState === 'inactive'
      ) {
        needsFocusRead = true;
        return undefined;
      }
      if (currentRead) invalidatedDuringRead = true;
      return readRoom?.();
    };
    let pendingGapRead: Promise<void> | null = null;
    let gapCoveredGeneration: number | undefined;
    const readForWatermarkGap = () => {
      if (pendingGapRead) return;
      const promise = readVisibleRoom();
      if (!promise) return;
      gapCoveredGeneration = sharedLiveConnection().diagnostics().generation;
      const clearFlight = () => {
        if (pendingGapRead === flight) pendingGapRead = null;
      };
      const flight = promise.then(clearFlight, clearFlight);
      pendingGapRead = flight;
    };
    // Preserve cursor and command events that arrive while the snapshot is in flight.
    type ReadFlight = {
      commandsDuringRead?: RoomView['pendingAgentCommands'];
      cursorDuringRead?: RoomView['viewer']['readCursor'];
    };
    let activeRead: ReadFlight | undefined;
    let watchGeneration = 0;
    let subscribedGeneration: number | undefined;
    let hasPainted = false;
    let openingReadTransportFailed = false;
    let reopenedChat = false;
    let pendingReadTraces: ReceivedLiveTrace[] = [];
    let cacheAddress: ReturnType<typeof surfaceAddress> | undefined;
    let cacheWriteTimer: ReturnType<typeof setTimeout> | undefined;

    const firstSession = !sessionStartedRef.current;
    const openingViewer = peekBuzzViewerContext();
    const openingFrame = !sessionStartedRef.current && openingCache &&
      openingCache.view.room.id === channelId &&
      openingCache.viewerPubkey === openingViewer?.viewerPubkey &&
      openingCache.relayUrl === openingViewer?.relayUrl;
    sessionStartedRef.current = true;
    // Initial state already describes this visit, including a cold empty one.
    // Reset only when an existing session changes, not before its first frame.
    if (!firstSession) {
      agentPresencesRef.current = {};
      setAgentPresences({});
      liveOverlaysRef.current = [];
      setLiveOverlays([]);
      reconciledViewRef.current = null;
      setFailedIds(new Set());
      setOutboxStates(new Map());
    }
    setHydrationFailed(false);
    setHydrationError(null);
    if (!firstSession) bindingsRef.current.resetTranscript();

    // Seconds, but not WHOLE seconds. A draft's first snapshot is the anchor
    // its row keeps for the rest of the turn (C107), and two turns starting a
    // few hundred milliseconds apart floored to the same second — leaving the
    // transcript to break the tie by row id rather than by which agent
    // started. Fractional seconds compare against durable stamps unchanged.
    const liveLaneStamp = () => Date.now() / 1000;

    const applyDecodedOverlay = (overlay: LiveOverlay) => {
      if (overlay.kind === 'presence') {
        applyAgentPresence({
          agentPubkey: overlay.agentPubkey,
          status: overlay.status,
          observedAt: overlay.createdAt,
          ...(overlay.held ? { held: true } : {}),
        });
        return;
      }
      // A cumulative draft arrival mutates only the keyed drain queue; React
      // state changes once to open/close a lane, never for text.
      const current = liveOverlaysRef.current;
      const next = applyLiveOverlayStructure(current, overlay, liveDraftDrainStore);
      if (next === current) return;
      liveOverlaysRef.current = next;
      setLiveOverlays(next);
    };

    const paintView = (view: RoomView, fresh: boolean): RoomView | null => {
      if (cancelled) return null;
      isCornerRef.current = Boolean(view.parent?.id ?? view.room.parentId);
      const stableView = reconcileRoomView(reconciledViewRef.current, view);
      for (const message of stableView.messages) {
        if (message.presentation === 'message' && message.requestId) {
          liveDraftDrainStore.finalize(liveDraftDrainKey(message.author.pubkey, message.requestId));
        }
      }
      for (const turn of stableView.latestAgentTurns) {
        if (turn.status === 'complete') {
          liveDraftDrainStore.finalize(liveDraftDrainKey(turn.agentPubkey, turn.requestId));
        }
      }
      const authoritativeIds = new Set(stableView.messages.map(message => message.id));
      void outboxRef.current?.reconcile(authoritativeIds);
      setFailedIds(current => {
        const next = new Set([...current].filter(id => !authoritativeIds.has(id)));
        return next.size === current.size ? current : next;
      });
      reconciledViewRef.current = stableView;
      hasPainted = true;
      bindingsRef.current.observeRoomSurface();
      if (fresh) {
        // The server's own mark: a viewport that sees nothing past it writes nothing.
        const mark = view.viewer.readCursor?.messageId;
        if (mark) readCursorRef.current?.seed(mark);
      }
      setRoomSurface(stableView);
      if (fresh) markRoomRowsReady(visit, 'fresh-apply', stableView.messages.at(-1)?.id);
      setHydrationFailed(false);
      setHydrationError(null);
      return stableView;
    };

    const enrichView = (
      stableView: RoomView,
      identityPubkey: string,
      relayUrl: string,
    ) => {
      if (cancelled) return;
      const viewWorkspaceId = stableView.room.workspaceId;
      if (viewWorkspaceId) {
        void Promise.all([
          saveActiveCommunityId(identityPubkey, viewWorkspaceId),
          saveLastViewedChannel(identityPubkey, viewWorkspaceId, channelId),
        ]).catch(() => undefined);
      }

      const presences = seedOpeningPresences(messageRecordScopeRef.current, stableView);
      agentPresencesRef.current = presences;
      setAgentPresences(presences);
      setPresenceNow(Date.now());

      cacheAddress = surfaceAddress(relayUrl, identityPubkey, `/room/${channelId}`);

    };

    // Live deltas reach disk too, so a cold open never paints a tail older
    // than what this screen last showed. One write per burst of deltas.
    const flushCacheWrite = () => {
      if (!cacheWriteTimer) return;
      clearTimeout(cacheWriteTimer);
      cacheWriteTimer = undefined;
      const view = reconciledViewRef.current;
      if (cancelled || !view || !cacheAddress) return;
      const persistable = selectRoomViewRecords(messageRecordScopeRef.current, view);
      void mobileSurfaceCache.persist(cacheAddress, persistable, isRoomView);
    };
    const scheduleCacheWrite = () => {
      if (!cacheAddress) return;
      const view = reconciledViewRef.current;
      if (view) mobileSurfaceCache.publish(cacheAddress, view, isRoomView, undefined, { metadataOnly: true });
      if (cacheWriteTimer) return;
      cacheWriteTimer = setTimeout(flushCacheWrite, LIVE_CACHE_WRITE_DELAY_MS);
    };
    // A retained Room can still have a debounce pending while a corner opens.
    // Enter the storage queue before the app suspends; background writes flush it.
    const cacheAppStateSubscription = AppState.addEventListener('change', (state) => {
      if (state === 'background' || state === 'inactive') flushCacheWrite();

    });
    scheduleCacheWriteRef.current = scheduleCacheWrite;

    const applyView = (
      view: RoomView,
      identityPubkey: string,
      relayUrl: string,
      fresh: boolean,
    ) => {
      const stableView = paintView(view, fresh);
      if (stableView) enrichView(stableView, identityPubkey, relayUrl);
    };

    const denyVisit = (address: ReturnType<typeof surfaceAddress> | null) => {
      terminalDenied = true;
      activeRead = undefined;
      watchGeneration += 1;
      stopResponse();
      unsubscribe?.();
      unsubscribe = undefined;
      reconciledViewRef.current = null;
      agentPresencesRef.current = {};
      setAgentPresences({});
      setRoomSurface(null);
      for (const overlay of liveOverlaysRef.current) {
        if (overlay.kind === 'draft') {
          liveDraftDrainStore.remove(liveDraftDrainKey(overlay.agentPubkey, overlay.requestId));
        }
      }
      liveOverlaysRef.current = [];
      setLiveOverlays([]);
      if (address && !mobileSurfaceCache.isRemoved(address)) void mobileSurfaceCache.remove(address);
      setTransport(null);
      setRoomClient(null);
    };

    const installWatch = async (): Promise<void> => {
      const generation = ++watchGeneration;
      const currentTransport = transportForEffect;
      if (!currentTransport) return;
      // One Room open is one live subscription. watchFilters still name the
      // workspace, parent, and (from a stale cache) every corner; expanding
      // those #h/#d keys is the subscribe storm. The opened Room is the only
      // lane this surface paints.
      const stop = await currentTransport.surfaceSubscribe(
        [{ '#h': [channelId] }],
        (surfaceEvent: MonolithSurfaceEvent) => {
          if (!isCurrentVisit() || generation !== watchGeneration) return;
          const live = surfaceEvent.monolithLive;
          if (live.type === 'trace-painted') {
            logLivePaintAck(live);
            return;
          }
          if (live.type === 'subscribed') {
            markRoomOpen(visit, 'subscribed', live.roomId);
            const scope = messageRecordScopeRef.current;
            if (live.coverageWatermark) {
              recordRoomCoverageWatermark(scope, live.roomId, live.coverageWatermark);
            }
            const socketGeneration = sharedLiveConnection().diagnostics().generation;
            const replayedCleanly =
              subscribedGeneration !== undefined &&
              surfaceEvent.watermarkReplayed === true &&
              Boolean(live.coverageWatermark) &&
              gapCoveredGeneration !== socketGeneration;
            const needsCoveringRead = subscribedGeneration === undefined
              ? (openingReadTransportFailed && !hasPainted) || (openedFromWatermark &&
                !surfaceEvent.watermarkReplayed && gapCoveredGeneration !== socketGeneration)
              : socketGeneration !== subscribedGeneration &&
                gapCoveredGeneration !== socketGeneration &&
                !replayedCleanly;
            subscribedGeneration = socketGeneration;
            if (needsCoveringRead) void readVisibleRoom();
            return;
          }
          if (live.type === 'sidebar-preview') {
            if (live.roomId === channelId) void readVisibleRoom();
            return;
          }
          if (live.type === 'read-state' || live.type === 'room-commands') {
            if (live.roomId !== channelId) return;
            if (activeRead) {
              if (live.type === 'read-state') activeRead.cursorDuringRead = live.readCursor;
              else activeRead.commandsDuringRead = live.commands;
            }
            if (live.type === 'read-state' && live.readCursor.messageId)
              readCursorRef.current?.acknowledge(live.readCursor.messageId);
            return;
          }
          if (live.type === 'message-delta' || live.type === 'turn-delta') {
            if (live.roomId !== channelId) return;
            if (live.type === 'message-delta') {
              if (live.chatLinks) {
                sharedChatLinkStore().seed(live.roomId, live.chatLinks, nextSurfaceStamp());
              }
              if (live.message.author.pubkey === readCursorViewerRef.current)
                readCursorRef.current?.acknowledge(live.message.id);
            }
            if (live.trace) {
              const received = { ...live.trace, reason: live.type, receivedAt: Date.now(),
                ...(surfaceEvent.acknowledgePaint ? { acknowledgePaint: surfaceEvent.acknowledgePaint } : {}) };
              logLiveTrace('socket-receipt', [received], received.receivedAt);
              if (responseChanged)
                pendingPaintTracesRef.current = [...pendingPaintTracesRef.current, received];
              else received.acknowledgePaint?.();
            }
            responseChanged = false;
            return;
          }
          if (live.type === 'invalidate') {
            if (live.reason === 'room-access' && live.roomId === channelId && boundViewer) {
              denyVisit(surfaceAddress(boundViewer.relayUrl, boundViewer.viewerPubkey, `/room/${channelId}`));
              setHydrationFailed(true);
              setHydrationError('Room access ended.');
              return;
            }
            if (live.reason === 'watermark-gap') {
              if (live.roomId === channelId) {
                clearRoomCoverageWatermark(messageRecordScopeRef.current, channelId);
                readForWatermarkGap();
              }
              return;
            }
            if (live.reason === 'reconnect' && !sharedLiveConnection().commandState().ready) return;
            if (ROOM_READ_UNCHANGED_REASONS.has(live.reason)) return;
            if (live.deliveryId) return;
            if (live.trace) {
              const received = {
                ...live.trace,
                reason: live.reason,
                receivedAt: Date.now(),
                ...(surfaceEvent.acknowledgePaint
                  ? { acknowledgePaint: surfaceEvent.acknowledgePaint }
                  : {}),
              };
              pendingReadTraces = [...pendingReadTraces.slice(-15), received];
              logLiveTrace('socket-receipt', [received], received.receivedAt);
            }
            if (['message', 'turn', 'activity', 'phone-write'].includes(live.reason)) {
              const namedRow =
                typeof live.messageId === 'string' ||
                (typeof live.agentId === 'string' && typeof live.requestId === 'string');
              if (!namedRow) readVisibleRoom();
            } else {
              readVisibleRoom();
            }
            return;
          }
          if (live.roomId !== channelId) return;
          if (live.type === 'presence') {
            applyDecodedOverlay({
              kind: 'presence',
              key: `presence:${live.agentId}:${live.roomId}`,
              agentPubkey: live.agentId,
              status: live.status,
              createdAt: live.observedAt,
              ...(live.held === true ? { held: true } : {}),
            });
          } else if (live.type === 'draft') {
            const activeTool = readActiveToolStep(live.overlayV1?.activeTool);
            applyDecodedOverlay({
              kind: 'draft',
              key: `draft:${live.agentId}:${live.turnId}`,
              stableId: liveDraftRowId(live.agentId, live.turnId),
              agentPubkey: live.agentId,
              requestId: live.turnId,
              text: live.text,
              ...(activeTool ? { activeTool } : {}),
              closed: false,
              createdAt: liveLaneStamp(),
            });
          } else if (live.type === 'thought') {
            applyDecodedOverlay({
              kind: 'thought',
              key: `thought:${live.agentId}:${live.turnId}`,
              agentPubkey: live.agentId,
              sessionId: live.turnId,
              text: live.text,
              closed: false,
              createdAt: liveLaneStamp(),
            });
          } else if (live.type === 'retract') {
            applyDecodedOverlay(
              live.kind === 'draft'
                ? {
                    kind: 'draft',
                    key: `draft:${live.agentId}:${live.turnId}`,
                    stableId: liveDraftRowId(live.agentId, live.turnId),
                    agentPubkey: live.agentId,
                    requestId: live.turnId,
                    closed: true,
                    createdAt: liveLaneStamp(),
                  }
                : {
                    kind: 'thought',
                    key: `thought:${live.agentId}:${live.turnId}`,
                    agentPubkey: live.agentId,
                    sessionId: live.turnId,
                    closed: true,
                    createdAt: liveLaneStamp(),
                  },
            );
          }
        },
      );
      if (!isCurrentVisit() || generation !== watchGeneration) {
        stop();
        return;
      }

      unsubscribe?.();
      unsubscribe = stop;
    };

    let stopResponse = () => {};
    let responseChanged = false;
    const observeResponse = (relayUrl: string, viewerPubkey: string) => {
      stopResponse();
      const address = surfaceAddress(relayUrl, viewerPubkey, `/room/${channelId}`);
      const paintResponse = () => {
        const viewer = peekBuzzViewerContext();
        if (cancelled || terminalDenied || (viewer && (viewer.viewerPubkey !== viewerPubkey || viewer.relayUrl !== relayUrl))) return;
        if (mobileSurfaceCache.isRemoved(address)) {
          denyVisit(address);
          return;
        }
        const view = mobileSurfaceCache.peek(address, isRoomView);
        if (view && view !== reconciledViewRef.current) {
          const previous = reconciledViewRef.current;
          paintView(view, false);
          responseChanged = reconciledViewRef.current !== previous;
          markRoomOpen(visit, 'newest-js', view.messages.at(-1)?.id);
        }
      };
      stopResponse = mobileSurfaceCache.subscribe(address, paintResponse);
      paintResponse();
      responseChanged = false;
    };
    if (openingViewer) observeResponse(openingViewer.relayUrl, openingViewer.viewerPubkey);

    let transportForEffect: MonolithRigTransport | undefined;
    void (async () => {
      try {
        markRoomOpen(visit, 'session-effect', channelId);
        markRoomOpen(visit, 'identity-start');
        const viewerPubkey = await loadBuzzViewerPubkey();
        markRoomOpen(visit, 'identity-ready');
        if (!viewerPubkey) {
          router.replace('/beeline/onboarding');
          return;
        }
        if (!isCurrentVisit()) return;
        setUserPubkey(viewerPubkey);

        markRoomOpen(visit, 'relay-start');
        const relayUrl = await getEffectiveRelayUrl();
        markRoomOpen(visit, 'relay-ready');
        if (!isCurrentVisit()) return;
        boundViewer = { relayUrl, viewerPubkey };
        observeResponse(relayUrl, viewerPubkey);
        const scope = identityScope(relayUrl, viewerPubkey);
        messageRecordScopeRef.current = scope;
        setIdentityRecordScope(scope);
        const address = surfaceAddress(relayUrl, viewerPubkey, `/room/${channelId}`);
        if (!openingFrame) prepareRoomVisit(relayUrl, viewerPubkey, channelId);
        markRoomOpen(visit, 'session-start', channelId);
        markRoomOpen(visit, 'cache-read-start');
        const cached = mobileSurfaceCache.peek(address, isRoomView);
        markRoomOpen(visit, 'cache-read-end', cached ? 'hit' : 'miss');
        let paintedCache: RoomView | null = null;
        if (cached && isCurrentVisit()) {
          if (cached.coverageWatermark && !readRoomCoverageWatermark(scope, channelId)) {
            recordRoomCoverageWatermark(scope, channelId, cached.coverageWatermark);
          }
          paintedCache = paintView(cached, false);
          markRoomRowsReady(visit, 'cache-apply', cached.messages.at(-1)?.id);
        }
        if (!isCurrentVisit()) return;

        markRoomOpen(visit, 'auth-start');
        const identity = await loadBuzzIdentity();
        markRoomOpen(visit, 'auth-ready');
        if (!identity) {
          router.replace('/beeline/onboarding');
          return;
        }
        if (cancelled) return;

        const nextTransport = new MonolithRigTransport(identity);
        const nextRoomClient = new RoomViewClient({
          baseUrl: relayUrl,
          identity,
        });
        transportForEffect = nextTransport;

        const outbox = createRoomOutbox(relayUrl, identity, channelId);

        if (cancelled) return;
        if (paintedCache) {
          setTransport(nextTransport);
          setRoomClient(nextRoomClient);
        }
        const updateOutbox = () => {
          if (cancelled) return;
          if (isFocusedRef.current && AppState.currentState === 'active') void outbox.acknowledgeFailures();
          bindingsRef.current.restoreOutboxMessages(displayOutboxMessages(outbox.list(), identity.publicKey));
          // Pending rows keep the muted treatment until committed server data arrives.
          const states = new Map<string, MessageSendState>();
          const failed = new Set<string>();
          for (const record of outbox.list()) {
            const state = outbox.state(record.event.id);
            if (state) states.set(record.event.id, state);
            if (record.status === 'failed') failed.add(record.event.id);
          }
          setOutboxStates(current => current.size === states.size && [...states].every(([id, state]) =>
            current.get(id)?.kind === state.kind && current.get(id)?.text === state.text) ? current : states);
          setFailedIds(current => current.size === failed.size && [...failed].every(id => current.has(id))
            ? current : failed);
        };
        let restoring: Promise<void> | undefined;
        const restore = () => {
          restoring ??= Promise.resolve().then(async () => {
            if (!isCurrentVisit()) return;
            outboxRef.current = outbox;
            await Promise.all([outbox.restore(), cached ? undefined : mobileSurfaceCache.read(address, isRoomView)]);
            if (!isCurrentVisit()) return;
            stopOutbox = outbox.subscribe(updateOutbox);
            updateOutbox();
          });
          return restoring;
        };
        if (paintedCache) enrichView(paintedCache, identity.publicKey, relayUrl);
        if (cancelled) return;

        let openingPrefetch = takePrefetchedPushRoom(openingResponse.current ?? `room-open:${channelId}`, channelId);
        const cleanOpening = cached?.coverageWatermark && !roomTailNeedsCoverage(scope, channelId) ? cached : null;
        const applyRoomRead = async (opening = false) => {
          if (!isCurrentVisit()) return;
          const { startedKey, activeTarget, warmPrefetch } = destinationReads.beginRead(opening);

          const traces = pendingReadTraces;
          pendingReadTraces = [];
          logLiveTrace('room-read-start', traces);
          markRoomOpen(visit, 'room-read-start');
          const flight: ReadFlight = {};
          activeRead = flight;
          try {
            const prefetched = opening ? openingPrefetch : warmPrefetch;
            if (opening) openingPrefetch = null;
            const cleanMatchesTarget = !activeTarget || roomViewHasMessage(cleanOpening, channelId, activeTarget);
            openedFromWatermark = Boolean(opening && cleanOpening && cleanMatchesTarget);
            const held = opening && cleanOpening && cleanMatchesTarget
              ? { view: cleanOpening, readStamp: mobileSurfaceCache.stampOf(address) ?? 0 }
              : null;
            const { view, readStamp: effectiveReadStamp } = await (prefetched ?? held ??
              fetchOpeningRoom(relayUrl, identity.publicKey, channelId, () => nextRoomClient.room(channelId, visit ?? null, () => { void restore().catch(() => undefined); }, true)));
            const cutoff = purgeCutoff(roomStoreKey(scope, channelId));
            if (mobileSurfaceCache.isRemoved(address) || (cutoff && effectiveReadStamp <= cutoff)) return;
            logLiveTrace('room-read-end', traces);
            markRoomOpen(visit, 'room-read-end', view.messages.at(-1)?.id);
            markRoomOpenWeight(visit, view);
            pendingPaintTracesRef.current = traces;

            if (!isCurrentVisit()) return;
            if (finishRestoredRoom(channelId, view.room.archived !== true)) {
              router.replace('/');
              return;
            }
            roomReadStampRef.current = effectiveReadStamp;
            setTransport(nextTransport);
            setRoomClient(nextRoomClient);
            applyView(
              {
                ...view,
                ...(flight.commandsDuringRead ? { pendingAgentCommands: flight.commandsDuringRead } : {}),
                ...(flight.cursorDuringRead ? { viewer: { ...view.viewer, readCursor: flight.cursorDuringRead } } : {}),
              },
              identity.publicKey,
              relayUrl,
              true,
            );
            if (!view.parent && !reopenedChat) {
              reopenedChat = true;
              // Only a Room the reader dismissed from the list needs reopening;
              // the live Room list says which, or else the server decides.
              void reopenIfDismissed(nextTransport, view, relayUrl, identity.publicKey).catch(() => {
                reopenedChat = false;
              });
            }
            // The read mark is no longer advanced from here. A fetched view
            // says what EXISTS, not what was seen, and marking its tail read
            // cleared the badge for messages sitting well below the fold.
            // The viewport owns the boundary now (`advanceReadCursor`).
          } catch (error) {
            logLiveTrace('room-read-error', traces);
            markRoomOpen(visit, 'room-read-error');

            if (cancelled) return;
            if (opening) openingReadTransportFailed = isPhoneSocketTransportError(error);
            const terminal =
              error instanceof RoomViewHttpError &&
              (error.status === 401 || error.status === 403 || error.status === 404);
            // A failed read waits for the next subscribed frame or foreground.
            // It does not schedule another read.
            if (terminal) {
              denyVisit(address);
              if (finishRestoredRoom(channelId, false)) {
                router.replace('/');
                return;
              }
            }
            const copy = appReadErrorCopy(error);
            setHydrationFailed(Boolean(copy));
            setHydrationError(copy || null);
          } finally {
            if (opening && !cancelled) setSettledRoom(channelId);
            destinationReads.finishRead(startedKey);
            activeRead = undefined;
          }
        };
        readRoom = (opening = false) => {
          currentRead ??= applyRoomRead(opening).finally(() => {
            currentRead = undefined;
            if (destinationReads.consumePending()) return;
            if (invalidatedDuringRead) {
              invalidatedDuringRead = false;
              void readVisibleRoom();
            }
          });
          return currentRead;
        };
        readRoomRef.current = async (focusOnly) => {
          if (focusOnly && !needsFocusRead) return;
          needsFocusRead = false;
          await readRoom?.();
        };
        markRoomOpen(visit, 'watch-install');
        await Promise.all([readRoom(true).finally(restore), installWatch(), cached ? restore() : undefined]);
        if (!isCurrentVisit()) return;
        markRoomOpen(visit, 'watch-ready');
      } catch (error) {
        if (cancelled) return;
        setSettledRoom(channelId);
        destinationState.settleCurrent();
        const copy = appReadErrorCopy(error);
        setHydrationFailed(Boolean(copy));
        setHydrationError(copy || null);
      }
    })();

    return () => {
      stopResponse();
      cacheAppStateSubscription.remove();
      flushCacheWrite();
      cancelled = true;
      watchGeneration += 1;
      unsubscribe?.();
      stopOutbox?.();
      outboxRef.current = null;
      readRoomRef.current = null;
      destinationReads.dispose();
      reconciledViewRef.current = null;
      scheduleCacheWriteRef.current = undefined;
      for (const overlay of liveOverlaysRef.current) {
        if (overlay.kind === 'draft') {
          liveDraftDrainStore.remove(liveDraftDrainKey(overlay.agentPubkey, overlay.requestId));
        }
      }
      liveOverlaysRef.current = [];
    };
  }, [applyAgentPresence, bindingsRef, channelId, hydrationAttempt, sessionActivated]);

  return {
    openingReadSettled: settledRoom === channelId,
    destinationReadSettled: destinationState.destinationReadSettled,
  };
}
