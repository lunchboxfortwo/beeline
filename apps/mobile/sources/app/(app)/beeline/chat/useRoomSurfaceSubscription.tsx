import { readActiveToolStep } from '@beeline/api-contract/helper-overlay';
import { sharedChatLinkStore } from '@/buzz/chat-link-store';
import type { MessageSendState } from '@/buzz/message-outbox';
import { appReadErrorCopy } from '@/buzz/app-error-copy';
import { useEffect, useRef, type MutableRefObject } from 'react';
import { AppState } from 'react-native';
import { router } from 'expo-router';
import { finishRestoredRoom } from '@/navigation/restored-page';
import { KIND_AGENT_DRAFT, LiveOverlayDecoder, isRoomView, type LiveOverlay, type RoomView, type RoomViewMessage } from '@beeline/buzz-client';
import { clientResetGeneration } from '@/sync/client-reset';
import { RoomViewClient, RoomViewHttpError } from '@/sync/transport/room-view-client';
import { sharedLiveConnection } from '@/sync/transport/live-connection';
import { isPhoneSocketTransportError } from '@/sync/transport/phone-socket-error';
import { loadBuzzIdentity, loadBuzzViewerPubkey, peekBuzzViewerContext, getEffectiveRelayUrl } from '@/auth/buzz-identity-storage';
import { markRoomOpen, markRoomOpenWeight } from '@/buzz/room-open-trace';
import { displayRoomMessages, reconcileRoomView, reconcileRoomMessageDelta } from '@/buzz/room-view-presentation';
import { offerRoomView, purgeRoomMessageRecords, selectRoomViewRecords } from '@/buzz/room-message-records';
import {
  clearRoomCoverageWatermark,
  memberPresencesFromRoomView,
  noteAuthoritativeRoomRead,
  projectRoomDeltaJournal,
  purgeRoomDeltaJournal,
  readRoomCoverageWatermark,
  recordRoomCoverageWatermark,
} from '@/buzz/room-live-state';
import { purgeRoomCornerSummary } from '@/buzz/room-corner-store';
import { removeStoredRoomCornerSummary } from '@/buzz/room-corner-storage';
import { prepareRoomVisit } from '@/buzz/room-visit-preparation';
import { saveActiveCommunityId, saveLastViewedChannel } from '@/buzz/community-storage';
import { ReadCursorAdvancer } from '@/buzz/read-cursor-advance';
import { liveDraftRowId } from '@/buzz/draft-settle';
import { applyLiveOverlayStructure, liveDraftDrainKey, type LiveDraftDrainStore } from '@/buzz/live-draft-drain';
import { createRoomOutbox, mobileSurfaceCache, surfaceAddress } from '@/buzz/surface-storage';
import { identityScope } from '@/buzz/identity-records';
import { nextSurfaceStamp } from '@/buzz/surface-clock';
import { BuzzRigTransport } from '@/sync/transport';
import type { MonolithSurfaceEvent } from '@/sync/transport/monolith-rig-transport';
import { mergeAgentPresenceBatch, type RoomAgentPresence } from '@/buzz/agent-presence';
import { takePrefetchedPushRoom } from '@/push/push-room-prefetch';
import { LIVE_CACHE_WRITE_DELAY_MS, ROOM_READ_UNCHANGED_REASONS, ReceivedLiveTrace, logLiveTrace, queueNewestFrameMark, logLivePaintAck, eventTag, eventMarkers, reopenIfDismissed, RoomSurfaceSessionBindings } from './useRoomSurfaceSession';

type Props = [
  liveDraftDrainStore: LiveDraftDrainStore,
  channelId: string,
  sessionActivated: boolean,
  isCornerRef: import("react/index").RefObject<boolean>,
  setFirstUnreadMessageId: import("react/index").Dispatch<import("react/index").SetStateAction<string | null>>,
  isFocusedRef: import("react/index").RefObject<boolean>,
  sessionStartedRef: import("react/index").RefObject<boolean>,
  openingCache: { view: RoomView; scope: string; relayUrl: string; viewerPubkey: string; } | null,
  agentPresencesRef: import("react/index").RefObject<Record<string, RoomAgentPresence>>,
  reconnectGraceRef: import("react/index").RefObject<Record<string, number>>,
  setAgentPresences: import("react/index").Dispatch<import("react/index").SetStateAction<Record<string, RoomAgentPresence>>>,
  setPresenceReconnectGrace: import("react/index").Dispatch<import("react/index").SetStateAction<Record<string, number>>>,
  setPresenceResolved: import("react/index").Dispatch<import("react/index").SetStateAction<boolean>>,
  liveOverlaysRef: import("react/index").RefObject<readonly LiveOverlay[]>,
  setLiveOverlays: import("react/index").Dispatch<import("react/index").SetStateAction<readonly LiveOverlay[]>>,
  reconciledViewRef: import("react/index").RefObject<RoomView | null>,
  setFailedIds: import("react/index").Dispatch<import("react/index").SetStateAction<ReadonlySet<string>>>,
  setOutboxStates: import("react/index").Dispatch<import("react/index").SetStateAction<ReadonlyMap<string, MessageSendState>>>,
  setHydrationFailed: import("react/index").Dispatch<import("react/index").SetStateAction<boolean>>,
  setHydrationError: import("react/index").Dispatch<import("react/index").SetStateAction<string | null>>,
  bindingsRef: MutableRefObject<RoomSurfaceSessionBindings>,
  applyAgentPresence: (presence: RoomAgentPresence | undefined) => void,
  readCursorRef: import("react/index").RefObject<ReadCursorAdvancer | null>,
  messageRecordScopeRef: import("react/index").RefObject<string | null>,
  setRoomSurface: import("react/index").Dispatch<import("react/index").SetStateAction<RoomView | null>>,
  setPresenceNow: import("react/index").Dispatch<import("react/index").SetStateAction<number>>,
  outboxRef: import("react/index").RefObject<ReturnType<typeof createRoomOutbox> | null>,
  scheduleCacheWriteRef: import("react/index").RefObject<(() => void) | undefined>,
  notificationResponseId: string | undefined,
  readCursorViewerRef: import("react/index").RefObject<string>,
  pendingPaintTracesRef: import("react/index").RefObject<readonly ReceivedLiveTrace[]>,
  setUserPubkey: import("react/index").Dispatch<import("react/index").SetStateAction<string>>,
  setIdentityRecordScope: import("react/index").Dispatch<import("react/index").SetStateAction<string | null>>,
  setTransport: import("react/index").Dispatch<import("react/index").SetStateAction<BuzzRigTransport | null>>,
  setRoomClient: import("react/index").Dispatch<import("react/index").SetStateAction<RoomViewClient | null>>,
  roomReadStampRef: import("react/index").RefObject<number>,
  readRoomRef: import("react/index").RefObject<((newVisit?: boolean) => Promise<void>) | null>,
  hydrationAttempt: number,
];
export function useRoomSurfaceSubscription([
  liveDraftDrainStore,
  channelId, sessionActivated, isCornerRef, setFirstUnreadMessageId, isFocusedRef,
  sessionStartedRef, openingCache, agentPresencesRef, reconnectGraceRef, setAgentPresences,
  setPresenceReconnectGrace, setPresenceResolved, liveOverlaysRef, setLiveOverlays,
  reconciledViewRef, setFailedIds, setOutboxStates, setHydrationFailed, setHydrationError,
  bindingsRef, applyAgentPresence, readCursorRef, messageRecordScopeRef, setRoomSurface,
  setPresenceNow, outboxRef, scheduleCacheWriteRef, notificationResponseId, readCursorViewerRef,
  pendingPaintTracesRef, setUserPubkey, setIdentityRecordScope, setTransport, setRoomClient,
  roomReadStampRef, readRoomRef, hydrationAttempt,
]: Props): [

] {
  const visitEpochRef = useRef(0);

  useEffect(() => {
    if ((!channelId)) return;
    if (!sessionActivated) return;
    const visitEpoch = ++visitEpochRef.current;
    const sessionEpoch = clientResetGeneration();
    isCornerRef.current = false;
    setFirstUnreadMessageId(openingCache?.view.room.id === channelId ? openingCache.view.viewer.readCursor?.firstUnreadMessageId ?? null : null);
    liveDraftDrainStore.setActive(true);

    let cancelled = false;
    let stopOutbox: (() => void) | undefined;
    let unsubscribe: (() => void) | undefined;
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
    const readVisibleRoom = (): Promise<void> | undefined => {
      if (
        !isCurrentVisit() ||
        !isFocusedRef.current ||
        AppState.currentState === 'background' ||
        AppState.currentState === 'inactive'
      ) {
        return undefined;
      }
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
    // Any frame on this watch since the last applied read. A read that finds a
    // newer message while the socket stayed silent proves the socket missed it.
    // Turn deltas heard while a Room read is in flight. Turn times are whole
    // seconds, so the read cannot tell a same-second retry from a stale turn;
    // replaying these in order on top of the read keeps what the socket said.
    type ReadFlight = {
      readonly seq: number;
      commandsDuringRead?: RoomView['pendingAgentCommands'];
      cursorDuringRead?: RoomView['viewer']['readCursor'];
    };
    const activeReadFlights = new Set<ReadFlight>();
    let nextReadSeq = 0;
    let appliedReadSeq = 0;
    let decoder: LiveOverlayDecoder | undefined;
    let pendingOverlayEvents: Parameters<LiveOverlayDecoder['decode']>[0][] = [];
    let watchGeneration = 0;
    let subscribedGeneration: number | undefined;
    let hasPainted = false;
    let openingReadTransportFailed = false;
    let reopenedChat = false;
    let pendingReadTraces: ReceivedLiveTrace[] = [];
    let capturedUnreadBoundary = false;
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
      reconnectGraceRef.current = {};
      setAgentPresences({});
      setPresenceReconnectGrace({});
      setPresenceResolved(false);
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

    const paintView = (view: RoomView, fresh: boolean, readStamp = 0): RoomView | null => {
      if (cancelled) return null;
      isCornerRef.current = Boolean(view.parent?.id ?? view.room.parentId);
      offerRoomView(
        messageRecordScopeRef.current,
        view,
        fresh ? readStamp : 0,
        fresh ? { authoritative: true } : { authoritative: false },
      );
      const selectedView = selectRoomViewRecords(messageRecordScopeRef.current, view);
      const stableView = (reconcileRoomView(reconciledViewRef.current, selectedView));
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
      if (!capturedUnreadBoundary) {
        // This is the last server answer before markRead advances to the tail.
        // Keep the exact id for the whole focused visit; later refreshes may
        // clear the cursor but must not move the divider under the reader.
        capturedUnreadBoundary = fresh;
        setFirstUnreadMessageId(view.viewer.readCursor?.firstUnreadMessageId ?? null);
      }
      setRoomSurface(stableView);
      if (fresh) {
        const newest = stableView.messages.at(-1)?.id;
        markRoomOpen('fresh-apply', newest);
        queueNewestFrameMark(newest, channelId);
      }
      setHydrationFailed(false);
      setHydrationError(null);
      return stableView;
    };

    const enrichView = (
      stableView: RoomView,
      identityPubkey: string,
      relayUrl: string,
      fresh: boolean,
      readStamp = 0,
    ) => {
      if (cancelled) return;
      const viewWorkspaceId = stableView.room.workspaceId;
      if (viewWorkspaceId) {
        void Promise.all([
          saveActiveCommunityId(identityPubkey, viewWorkspaceId),
          saveLastViewedChannel(identityPubkey, viewWorkspaceId, channelId),
        ]).catch(() => undefined);
      }

      const presences = memberPresencesFromRoomView(stableView);
      const mergedPresences = mergeAgentPresenceBatch(
        agentPresencesRef.current,
        Object.values(presences),
      );
      agentPresencesRef.current = mergedPresences;
      setAgentPresences(mergedPresences);
      if (fresh) setPresenceResolved(true);
      setPresenceNow(Date.now());

      decoder = new LiveOverlayDecoder(
        channelId,
        new Set(
          stableView.members
            .filter((member) => member.identity.kind === 'agent')
            .map((member) => member.identity.pubkey),
        ),
        new Set([channelId, ...(stableView.parent ? [stableView.parent.id] : [])]),
      );
      const replayedOverlays = pendingOverlayEvents;
      pendingOverlayEvents = [];
      for (const event of replayedOverlays) {
        const overlay = decoder.decode(event);
        if (overlay) applyDecodedOverlay(overlay);
      }
      cacheAddress = surfaceAddress(relayUrl, identityPubkey, `/room/${channelId}`);
      if ((fresh)) {
        void mobileSurfaceCache.write(cacheAddress, stableView, isRoomView, readStamp, { authoritative: true });
      }
    };

    // Live deltas reach disk too, so a cold open never paints a tail older
    // than what this screen last showed. One write per burst of deltas.
    const flushCacheWrite = () => {
      if (!cacheWriteTimer) return;
      clearTimeout(cacheWriteTimer);
      cacheWriteTimer = undefined;
      const view = reconciledViewRef.current;
      if (cancelled || !view || !cacheAddress) return;
      const persistable = selectRoomViewRecords(messageRecordScopeRef.current, view, { includeDeckPreview: false });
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
      readStamp = 0,
    ) => {
      const stableView = paintView(view, fresh, readStamp);
      if (stableView) enrichView(stableView, identityPubkey, relayUrl, fresh, readStamp);
    };

    const installWatch = async (): Promise<void> => {
      const generation = ++watchGeneration;
      const currentTransport = transportForEffect;
      if (!currentTransport) return;
      const client = await currentTransport.ensureClient();
      let replaying = true;
      // One Room open is one live subscription. watchFilters still name the
      // workspace, parent, and (from a stale cache) every corner; expanding
      // those #h/#d keys is the subscribe storm. The opened Room is the only
      // lane this surface paints.
      const stop = await client.surfaceSubscribe(
        [{ '#h': [channelId] }],
        (event: Parameters<LiveOverlayDecoder['decode']>[0] | MonolithSurfaceEvent) => {
          if (!isCurrentVisit() || generation !== watchGeneration) return;

          if ('monolithLive' in event) {
            const surfaceEvent = event as MonolithSurfaceEvent;
            const live = surfaceEvent.monolithLive;
            if (live.type === 'trace-painted') {
              logLivePaintAck(live);
              return;
            }
            if (live.type === 'sync-ok') return;
            if (live.type === 'subscribed') {
              markRoomOpen('subscribed', live.roomId);
              const scope = messageRecordScopeRef.current;
              if (live.coverageWatermark) {
                recordRoomCoverageWatermark(scope, live.roomId, live.coverageWatermark);
              }
              // First admission covers a cold open whose read already failed
              // on the socket. Later admissions cover missed push updates unless
              // the matching subscribe actually sent a watermark token and replayed
              // without a gap, or watermark-gap already triggered a covering read.
              const socketGeneration = sharedLiveConnection().diagnostics().generation;
              const replayedCleanly =
                subscribedGeneration !== undefined &&
                surfaceEvent.watermarkReplayed === true &&
                Boolean(live.coverageWatermark) &&
                gapCoveredGeneration !== socketGeneration;
              const needsCoveringRead = subscribedGeneration === undefined
                ? openingReadTransportFailed && !hasPainted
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
              for (const flight of activeReadFlights) {
                if (live.type === 'read-state') flight.cursorDuringRead = live.readCursor;
                else flight.commandsDuringRead = live.commands;
              }
              if (live.type === 'read-state' && live.readCursor.messageId)
                readCursorRef.current?.acknowledge(live.readCursor.messageId);
              return;
            }
            if (live.type === 'message-delta' || live.type === 'turn-delta') {
              if (live.roomId !== channelId) return;
              // The shared committed-frame owner has already published this
              // response. This listener owns only visit effects and read replay.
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
              if (live.reason === 'watermark-gap') {
                if (live.roomId === channelId) {
                  clearRoomCoverageWatermark(messageRecordScopeRef.current, channelId);
                  readForWatermarkGap();
                }
                return;
              }
              // Wait for replacement admission rather than starting a second
              // Room read during recovery. An in-place resync still reads now.
              if (live.reason === 'reconnect' && !sharedLiveConnection().commandState().ready) return;
              if (ROOM_READ_UNCHANGED_REASONS.has(live.reason)) return;
              // A committed row's own delta follows this hint and paints it.
              // Only a row the server could not read (its fallback, which
              // `reconcilesDelivery` names) or a change no row describes
              // falls through to one Room read.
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
              // A claim has already committed its WORKING receipt before the
              // server emits this invalidation. Give that receipt an immediate
              // authoritative read instead of placing it behind ordinary
              // surface coalescing, where a short turn can complete first.
              if (['message', 'turn', 'activity', 'phone-write'].includes(live.reason)) {
                // A same-process committed-row delta follows only when the
                // invalidation names its row. A targetless phone-write is the
                // whole hint — swallowing it leaves the newest message
                // unpainted until remount.
                const namedRow =
                  typeof live.messageId === 'string' ||
                  (typeof live.agentId === 'string' && typeof live.requestId === 'string');
                if (!namedRow) readVisibleRoom();
              } else if (live.reason === 'postgres:agent_turns') {
                readVisibleRoom();
              } else {
                readVisibleRoom();
              }
            } else if (live.roomId !== channelId) {
              // A Room watch no longer includes child corners. An ephemeral
              // lane still belongs exclusively to its emitting Room.
              return;
            } else if (live.type === 'presence') {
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
            return;
          }
          if (!decoder && event.kind === KIND_AGENT_DRAFT) {
            pendingOverlayEvents = [...pendingOverlayEvents.slice(-63), event];
            return;
          }
          const overlay = decoder?.decode(event);
          if (overlay) {
            applyDecodedOverlay(overlay);
            return;
          }

          const markers = eventMarkers(event);
          const requestId = eventTag(event, 'request');
          const replayedWorkingReceipt = replaying && eventTag(event, 'status') === 'working';
          if (
            event.kind === 9 &&
            eventTag(event, 'h') === channelId &&
            markers.includes('agent-turn') &&
            requestId &&
            (!replaying || replayedWorkingReceipt)
          ) {
            readVisibleRoom();
            return;
          }
          if (replaying) return;
          const expectsPaintedMessage =
            event.kind === 9 &&
            eventTag(event, 'h') === channelId &&
            (markers.length === 0 ||
              markers.some((marker: string) =>
                [
                  'agent-message',
                  'github-event',
                  'buzz-attachment',
                  'corner-branch-ended',
                  'corner-worktree-cleaned',
                ].includes(marker),
              ));
          if (expectsPaintedMessage) {
            readVisibleRoom();
          } else {
            readVisibleRoom();
          }
        },
      );
      replaying = false;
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
        const view = mobileSurfaceCache.peek(address, isRoomView);
        if (view && view !== reconciledViewRef.current) {
          const previous = reconciledViewRef.current;
          paintView(view, false);
          responseChanged = reconciledViewRef.current !== previous;
          queueNewestFrameMark(view.messages.at(-1)?.id, channelId);
        }
      };
      stopResponse = mobileSurfaceCache.subscribe(address, paintResponse);
      paintResponse();
      responseChanged = false;
    };
    if (openingViewer) observeResponse(openingViewer.relayUrl, openingViewer.viewerPubkey);

    let transportForEffect: BuzzRigTransport | undefined;
    void (async () => {
      try {
        markRoomOpen('session-effect', channelId);
        markRoomOpen('identity-start');
        const viewerPubkey = await loadBuzzViewerPubkey();
        markRoomOpen('identity-ready');
        if (!viewerPubkey) {
          router.replace('/beeline/onboarding');
          return;
        }
        if (!isCurrentVisit()) return;
        setUserPubkey(viewerPubkey);

        markRoomOpen('relay-start');
        const relayUrl = await getEffectiveRelayUrl();
        markRoomOpen('relay-ready');
        if (!isCurrentVisit()) return;
        boundViewer = { relayUrl, viewerPubkey };
        observeResponse(relayUrl, viewerPubkey);
        const scope = identityScope(relayUrl, viewerPubkey);
        messageRecordScopeRef.current = scope;
        setIdentityRecordScope(scope);
        const address = surfaceAddress(relayUrl, viewerPubkey, `/room/${channelId}`);
        if (!openingFrame) prepareRoomVisit(relayUrl, viewerPubkey, channelId);
        markRoomOpen('session-start', channelId);
        markRoomOpen('cache-read-start');
        const cached = (await mobileSurfaceCache.read(address, isRoomView));
        markRoomOpen('cache-read-end', cached ? 'hit' : 'miss');
        let paintedCache: RoomView | null = null;
        if (cached && isCurrentVisit()) {
          if (cached.coverageWatermark && !readRoomCoverageWatermark(scope, channelId)) {
            recordRoomCoverageWatermark(scope, channelId, cached.coverageWatermark);
          }
          paintedCache = paintView(cached, false);
          const cachedNewest = cached.messages.at(-1)?.id;
          markRoomOpen('cache-apply', cachedNewest);
          queueNewestFrameMark(cachedNewest, channelId);
        }
        if (!isCurrentVisit()) return;

        markRoomOpen('auth-start');
        const identity = await loadBuzzIdentity();
        markRoomOpen('auth-ready');
        if (!identity) {
          router.replace('/beeline/onboarding');
          return;
        }
        if (cancelled) return;

        const nextTransport = new BuzzRigTransport(identity);
        const nextRoomClient = new RoomViewClient({
          baseUrl: relayUrl,
          identity,
          onPhysicalRequest: ({ method, path }) => {
            markRoomOpen('physical-request', `${method} ${path}`);
          },
        });
        transportForEffect = nextTransport;

        const outbox = createRoomOutbox(relayUrl, identity, channelId);
        outboxRef.current = outbox;
        await outbox.restore();
        if (cancelled) return;
        if (paintedCache) {
          setTransport(nextTransport);
          setRoomClient(nextRoomClient);
        }
        const restored = outbox
          .list()
          .map((record) => displayRoomMessages([record.row], identity.publicKey)[0]!);
        if (restored.length) bindingsRef.current.restoreOutboxMessages(restored);
        const updateOutbox = () => {
          if (cancelled) return;
          if (isFocusedRef.current && AppState.currentState === 'active') void outbox.acknowledgeFailures();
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
        stopOutbox = outbox.subscribe(updateOutbox);
        updateOutbox();
        if (paintedCache) enrichView(paintedCache, identity.publicKey, relayUrl, false);
        if (cancelled) return;

        let openingPrefetch = takePrefetchedPushRoom(notificationResponseId ?? `room-open:${channelId}`, channelId);
        readRoom = async (opening = false) => {
          if (!isCurrentVisit()) return;

          const traces = pendingReadTraces;
          pendingReadTraces = [];
          logLiveTrace('room-read-start', traces);
          markRoomOpen('room-read-start');
          const flight: ReadFlight = { seq: ++nextReadSeq };
          activeReadFlights.add(flight);
          try {
            const prefetched = openingPrefetch;
            openingPrefetch = null;
            const localReadStamp = prefetched ? 0 : nextSurfaceStamp();
            const openingRead = prefetched ? await prefetched : null;
            const view = openingRead?.view ?? await nextRoomClient.room(channelId);
            const effectiveReadStamp = openingRead?.readStamp ?? (localReadStamp || nextSurfaceStamp());
            logLiveTrace('room-read-end', traces);
            markRoomOpen('room-read-end', view.messages.at(-1)?.id);
            markRoomOpenWeight(view);
            pendingPaintTracesRef.current = traces;

            if (!isCurrentVisit() || flight.seq < appliedReadSeq) return;
            appliedReadSeq = flight.seq;
            if (finishRestoredRoom(channelId, view.room.archived !== true)) {
              router.replace('/');
              return;
            }
            if (view.chatLinks) sharedChatLinkStore().seed(view.room.id, view.chatLinks, effectiveReadStamp);
            const viewWithDeltas = projectRoomDeltaJournal(
              messageRecordScopeRef.current,
              channelId,
              view,
              effectiveReadStamp,
            );
            noteAuthoritativeRoomRead(messageRecordScopeRef.current, channelId, effectiveReadStamp);
            if (view.coverageWatermark) {
              recordRoomCoverageWatermark(messageRecordScopeRef.current, channelId, view.coverageWatermark);
            }
            roomReadStampRef.current = effectiveReadStamp;
            setTransport(nextTransport);
            setRoomClient(nextRoomClient);
            applyView(
              {
                ...viewWithDeltas,
                ...(flight.commandsDuringRead ? { pendingAgentCommands: flight.commandsDuringRead } : {}),
                ...(flight.cursorDuringRead ? { viewer: { ...viewWithDeltas.viewer, readCursor: flight.cursorDuringRead } } : {}),
              },
              identity.publicKey,
              relayUrl,
              true,
              effectiveReadStamp,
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
            markRoomOpen('room-read-error');

            if (cancelled) return;
            if (opening) openingReadTransportFailed = isPhoneSocketTransportError(error);
            setPresenceResolved(false);
            const terminal =
              error instanceof RoomViewHttpError &&
              (error.status === 401 || error.status === 403 || error.status === 404);
            // A failed read waits for the next subscribed frame or foreground.
            // It does not schedule another read.
            if (terminal) {
              terminalDenied = true;
              activeReadFlights.clear();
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
              void mobileSurfaceCache.remove(address);
              purgeRoomMessageRecords(messageRecordScopeRef.current, channelId);
              purgeRoomDeltaJournal(messageRecordScopeRef.current, channelId);
              clearRoomCoverageWatermark(messageRecordScopeRef.current, channelId);
              sharedChatLinkStore().clearRoom(channelId);
              purgeRoomCornerSummary(channelId);
              if (typeof removeStoredRoomCornerSummary === 'function') {
                removeStoredRoomCornerSummary(relayUrl, identity.publicKey, channelId);
              }
              if (finishRestoredRoom(channelId, false)) {
                router.replace('/');
                return;
              }
            }
            const copy = appReadErrorCopy(error);
            setHydrationFailed(Boolean(copy));
            setHydrationError(copy || null);
          } finally {
            activeReadFlights.delete(flight);
          }
        };
        readRoomRef.current = async (newVisit) => {
          if (newVisit) capturedUnreadBoundary = false;
          await readRoom?.();
        };
        markRoomOpen('watch-install');
        await Promise.all([installWatch(), readRoom(true)]);
        if (!isCurrentVisit()) return;
        markRoomOpen('watch-ready');
      } catch (error) {
        if (cancelled) return;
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
      reconciledViewRef.current = null;
      scheduleCacheWriteRef.current = undefined;
      for (const overlay of liveOverlaysRef.current) {
        if (overlay.kind === 'draft') {
          liveDraftDrainStore.remove(liveDraftDrainKey(overlay.agentPubkey, overlay.requestId));
        }
      }
      liveOverlaysRef.current = [];
    };
  }, [applyAgentPresence, bindingsRef, channelId, hydrationAttempt, notificationResponseId, sessionActivated]);
return [

  ];
}
