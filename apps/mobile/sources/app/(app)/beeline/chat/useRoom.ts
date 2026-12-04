import { useInfiniteQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { AppState } from 'react-native';
import { router } from 'expo-router';
import { readActiveToolStep, type LiveOverlay } from '@beeline/api-contract/helper-overlay';
import type { RoomRepositoryResult, RoomView, RoomViewMessage } from '@beeline/api-contract/phone';
import { getEffectiveRelayUrl, loadBuzzIdentity, loadBuzzViewerPubkey, peekBuzzViewerContext } from '@/auth/buzz-identity-storage';
import { mergeAgentPresence, type RoomAgentPresence } from '@/buzz/agent-presence';
import { appErrorCopy, appReadErrorCopy } from '@/buzz/app-error-copy';
import { saveActiveCommunityId, saveLastViewedChannel } from '@/buzz/community-storage';
import { liveDraftRowId } from '@/buzz/draft-settle';
import { IdentitySelection, identityScope, useIdentityRecords } from '@/buzz/identity-records';
import { applyLiveOverlayStructure, createLiveDraftDrainStore, liveDraftDrainKey, type LiveDraftDrainStore } from '@/buzz/live-draft-drain';
import type { MessageSendState } from '@/buzz/message-outbox';
import { createRoomOutbox } from '@/buzz/message-outbox-storage';
import { reopenIfDismissed } from '@/buzz/reopen-dismissed-room';
import { peekPreparedRoomOutbox } from '@/buzz/room-corner-storage';
import { seedOpeningPresences } from '@/buzz/room-live-state';
import {
  StaleRoomReadError, fetchAround, nextRoomCursor, readOlderRoomPage, refreshRoomTail, roomQueryOptions,
} from '@/buzz/room-read';
import {
  appendOlderPage, compareRoomRows, findRoomMessage, olderRows, readPersistedRoom, roomQueryClient, roomQueryKey,
  tailView, updateRoomPages, updateRoomView, upsertRoomMessage, type RoomPages,
} from '@/buzz/room-query';
import { readRoomCoverageWatermark, recordRoomCoverageWatermark, roomDeckLatest } from '@/buzz/room-store';
import { displayOutboxMessages } from '@/buzz/room-transcript-store';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { mobileSurfaceCache, surfaceAddress } from '@/buzz/surface-storage';
import { sameElementRefs, useStable } from '@/buzz/use-stable';
import { Modal } from '@/modal';
import { finishRestoredRoom } from '@/navigation/restored-page';
import { dismissNativePresentedNotificationsForChannel } from '@/push/presented-notifications';
import { clientResetGeneration } from '@/sync/client-reset';
import { MonolithRigTransport } from '@/sync/transport';
import { sharedLiveConnection } from '@/sync/transport/live-connection';
import { isPhoneSocketTransportError } from '@/sync/transport/phone-socket-error';
import type { LiveWireTrace, MonolithSurfaceEvent } from '@/sync/transport/phone-live-events';
import { RoomViewClient, RoomViewHttpError } from '@/sync/transport/room-view-client';
import { useRoomReadCursor } from './useRoomReadCursor';

/** A live event awaiting its paint acknowledgement to the server. */
export type ReceivedLiveTrace = LiveWireTrace & { reason: string; receivedAt: number; acknowledgePaint?: () => void };

/** Invalidations that change nothing a Room read shows, so they read nothing. */
const ROOM_READ_UNCHANGED_REASONS: ReadonlySet<string> = new Set([
  'corner-status', 'read-mark', 'postgres:live_outputs', 'postgres:agent_schedules',
  'postgres:room_read_marks', 'postgres:registry_mcp_oauth_attempts',
]);

export interface RoomBindings {
  resetTranscript(): void;
  restoreOutboxMessages(messages: readonly ChatDisplayMessage[]): void;
  dismissOptimisticMessage(eventId: string): void;
  /** Refresh render-time lease evaluation whenever a RoomView is applied. */
  observeRoomSurface(): void;
}

type RoomOutbox = ReturnType<typeof createRoomOutbox>;
export interface RoomOutboxHandle {
  current(): RoomOutbox | null;
  failedIds: ReadonlySet<string>;
  states: ReadonlyMap<string, MessageSendState>;
  retry(eventIds: readonly string[]): Promise<void>;
  dismiss(eventId: string): void;
}
export type TranscriptHistoryStatus = 'idle' | 'loading' | 'error' | 'complete';

const liveLaneStamp = () => Date.now() / 1000;
const selectedRows = new WeakMap<RoomViewMessage, { scope: string; version: number; stamp: number; row: RoomViewMessage }>();

/** Newer identity records (names, avatars) over the rows each page read. */
function selectIdentities(scope: string | null, data: RoomPages | undefined, version: number) {
  const tail = data?.pages[0];
  if (!scope || tail?.kind !== 'tail') return { view: tail?.kind === 'tail' ? tail.view : null, older: olderRows(data) };
  const view = new IdentitySelection(scope, tail.stamp).roomView(tail.view);
  const older = data!.pages.slice(1).flatMap((page) => page.kind !== 'older' ? [] : page.messages.map((row) => {
    const held = selectedRows.get(row);
    if (held?.scope === scope && held.version === version && held.stamp === page.stamp) return held.row;
    const selected = new IdentitySelection(scope, page.stamp).message(row);
    selectedRows.set(row, { scope, version, stamp: page.stamp, row: selected });
    return selected;
  }));
  return { view, older: older.sort(compareRoomRows) };
}

/**
 * One Room visit: its messages come from the Room query (`room-query.ts`); this
 * hook opens and reads it, subscribes the Room's live lane, and owns the
 * visit's outbox, presence and draft overlays.
 */
export function useRoom({
  channelId, notificationResponseId, targetMessageId, openToken, isFocused = true, bindingsRef,
}: {
  channelId: string;
  notificationResponseId?: string;
  targetMessageId?: string;
  openToken?: string;
  isFocused?: boolean;
  bindingsRef: MutableRefObject<RoomBindings>;
}) {
  const liveDraftDrainStore = useMemo<LiveDraftDrainStore>(() => createLiveDraftDrainStore(), [channelId]);
  const [viewer, setViewer] = useState(() => {
    const peeked = peekBuzzViewerContext();
    return peeked ? { relayUrl: peeked.relayUrl, viewerPubkey: peeked.viewerPubkey } : null;
  });
  const scope = viewer ? identityScope(viewer.relayUrl, viewer.viewerPubkey) : null;
  const [denied, setDenied] = useState(false);
  const query = useInfiniteQuery(roomQueryOptions(scope ?? '', channelId), roomQueryClient);
  const data = scope && !denied ? query.data : undefined;
  const identityVersion = useIdentityRecords();
  const selected = useMemo(() => selectIdentities(scope, data, identityVersion), [scope, data, identityVersion]);
  const roomSurface = selected.view;
  const historyRows = useStable(selected.older, sameElementRefs);

  const [transport, setTransport] = useState<MonolithRigTransport | null>(null);
  const [roomClient, setRoomClient] = useState<RoomViewClient | null>(null);
  const [userPubkey, setUserPubkey] = useState(viewer?.viewerPubkey ?? '');
  const [liveOverlays, setLiveOverlays] = useState<readonly LiveOverlay[]>([]);
  const liveOverlaysRef = useRef(liveOverlays);
  liveOverlaysRef.current = liveOverlays;
  const [heartbeatPresences, setAgentPresences] = useState(() => seedOpeningPresences(scope, tailView(data)));
  const [presenceNow, setPresenceNow] = useState(Date.now());
  const [hydrationAttempt, setHydrationAttempt] = useState(0);
  const [hydrationFailed, setHydrationFailed] = useState(false);
  const [hydrationError, setHydrationError] = useState<string | null>(null);
  const [readSettled, setReadSettled] = useState<{ room: string | null; authoritative: boolean }>({ room: null, authoritative: false });
  const [settledDestination, setSettledDestination] = useState<string | null>(null);
  const openingOutbox = useState(() => viewer && channelId ? peekPreparedRoomOutbox(viewer.relayUrl, viewer.viewerPubkey, channelId) : null)[0];
  const outboxRef = useRef<RoomOutbox | null>(openingOutbox);
  const [outboxStates, setOutboxStates] = useState<ReadonlyMap<string, MessageSendState>>(() =>
    new Map((openingOutbox?.list() ?? []).flatMap((record) => {
      const state = openingOutbox!.state(record.event.id);
      return state ? [[record.event.id, state] as const] : [];
    })));
  const [failedIds, setFailedIds] = useState<ReadonlySet<string>>(() =>
    new Set((openingOutbox?.list() ?? []).filter((record) => record.status === 'failed').map((record) => record.event.id)));

  const isFocusedRef = useRef(isFocused);
  isFocusedRef.current = isFocused;
  const isCornerRef = useRef(false);
  const sessionStartedRef = useRef(false);
  const visitEpochRef = useRef(0);
  const readRoomRef = useRef<((focusOnly?: boolean) => Promise<void>) | null>(null);
  const pendingPaintTracesRef = useRef<readonly ReceivedLiveTrace[]>([]);
  const paintedDataRef = useRef<RoomPages | undefined>(undefined);
  const destination = targetMessageId?.trim()
    ? { key: `${channelId}:${notificationResponseId ?? targetMessageId}:${targetMessageId.trim()}`, target: targetMessageId.trim() }
    : null;
  const destinationRef = useRef(destination);
  destinationRef.current = destination;
  const settledDestinationRef = useRef<string | null>(null);

  const cursor = useRoomReadCursor({
    channelId, openToken, targetMessageId, notificationResponseId, isFocused, userPubkey, roomClient, roomSurface, isCornerRef,
  });
  const { readCursorRef, readCursorViewerRef } = cursor;

  const applyAgentPresence = useCallback((presence: RoomAgentPresence | undefined) => {
    if (!presence) return;
    setAgentPresences((current) => mergeAgentPresence(current, presence));
    setPresenceNow(Date.now());
  }, []);

  // A changed Room page settles drafts, outbox rows and pending paint traces.
  useEffect(() => {
    paintedDataRef.current = data;
    if (!roomSurface) return;
    isCornerRef.current = Boolean(roomSurface.parent?.id ?? roomSurface.room.parentId);
    for (const message of roomSurface.messages) {
      if (message.presentation === 'message' && message.requestId)
        liveDraftDrainStore.finalize(liveDraftDrainKey(message.author.pubkey, message.requestId));
    }
    for (const turn of roomSurface.latestAgentTurns) {
      if (turn.status === 'complete') liveDraftDrainStore.finalize(liveDraftDrainKey(turn.agentPubkey, turn.requestId));
    }
    const ids = new Set([...roomSurface.messages, ...historyRows].map((message) => message.id));
    void outboxRef.current?.reconcile(ids);
    setFailedIds((current) => {
      const next = new Set([...current].filter((id) => !ids.has(id)));
      return next.size === current.size ? current : next;
    });
    bindingsRef.current.observeRoomSurface();
    const traces = pendingPaintTracesRef.current;
    pendingPaintTracesRef.current = [];
    for (const trace of traces) trace.acknowledgePaint?.();
  }, [data, roomSurface, historyRows, liveDraftDrainStore, bindingsRef]);

  // An all-read Room clears its presented notifications on each fresh read.
  const lastShadeRead = useRef<RoomView | null>(null);
  useEffect(() => {
    if (!isFocused || !readSettled.authoritative || roomSurface?.room.id !== channelId || lastShadeRead.current === roomSurface) return;
    lastShadeRead.current = roomSurface;
    if (roomSurface.viewer.readCursor?.firstUnreadMessageId !== null) return;
    void dismissNativePresentedNotificationsForChannel(channelId).catch((error) =>
      console.log('Failed to dismiss read notifications:', error));
  }, [channelId, isFocused, readSettled.authoritative, roomSurface]);

  // Focus refreshes the surface. A covered route keeps its session.
  const readVisitFocusRef = useRef(isFocused);
  useEffect(() => {
    const becameFocused = isFocused && !readVisitFocusRef.current;
    readVisitFocusRef.current = isFocused;
    liveDraftDrainStore.setActive(isFocused);
    if (!isFocused) return;
    void outboxRef.current?.acknowledgeFailures();
    void readRoomRef.current?.(becameFocused);
  }, [channelId, isFocused, liveDraftDrainStore]);

  // A new notification target in a warm Room reads until the target is loaded.
  useEffect(() => {
    if (!destination || settledDestinationRef.current === destination.key) return;
    if (readSettled.authoritative && findRoomMessage(roomQueryClient.getQueryData(roomQueryKey(scope ?? '', channelId)), destination.target)) {
      settledDestinationRef.current = destination.key;
      setSettledDestination(destination.key);
      return;
    }
    void readRoomRef.current?.();
  }, [destination?.key]);

  const sessionActivated = isFocused || sessionStartedRef.current;
  useEffect(() => {
    if (!channelId || !sessionActivated) return;
    const visitEpoch = ++visitEpochRef.current;
    const sessionEpoch = clientResetGeneration();
    const firstSession = !sessionStartedRef.current;
    sessionStartedRef.current = true;
    isCornerRef.current = false;
    liveDraftDrainStore.setActive(true);
    setReadSettled({ room: null, authoritative: false });
    setHydrationFailed(false);
    setHydrationError(null);
    setDenied(false);
    if (!firstSession) {
      setAgentPresences({});
      liveOverlaysRef.current = [];
      setLiveOverlays([]);
      setFailedIds(new Set());
      setOutboxStates(new Map());
      bindingsRef.current.resetTranscript();
    }

    let cancelled = false;
    let terminalDenied = false;
    let boundViewer: { relayUrl: string; viewerPubkey: string } | null = null;
    let unsubscribe: (() => void) | undefined;
    let stopOutbox: (() => void) | undefined;
    let watchGeneration = 0;
    let currentRead: Promise<void> | undefined;
    let invalidatedDuringRead = false;
    let needsFocusRead = false;
    let readRoom: ((opening?: boolean) => Promise<void>) | undefined;
    let pendingReadTraces: ReceivedLiveTrace[] = [];
    let subscribedGeneration: number | undefined;
    let gapCoveredGeneration: number | undefined;
    let pendingGapRead: Promise<void> | null = null;
    let openingReadTransportFailed = false;
    let openedFromWatermark = false;
    let hasPainted = false;
    let reopenedChat = false;

    const isCurrentVisit = () => {
      if (cancelled || terminalDenied || visitEpoch !== visitEpochRef.current || sessionEpoch !== clientResetGeneration()) return false;
      const live = boundViewer && peekBuzzViewerContext();
      return !live || (live.relayUrl === boundViewer!.relayUrl && live.viewerPubkey === boundViewer!.viewerPubkey);
    };
    const readVisibleRoom = (): Promise<void> | undefined => {
      if (!isCurrentVisit() || !isFocusedRef.current || AppState.currentState === 'background' || AppState.currentState === 'inactive') {
        needsFocusRead = true;
        return undefined;
      }
      if (currentRead) invalidatedDuringRead = true;
      return readRoom?.();
    };
    const readForWatermarkGap = () => {
      if (pendingGapRead) return;
      const promise = readVisibleRoom();
      if (!promise) return;
      gapCoveredGeneration = sharedLiveConnection().diagnostics().generation;
      const flight: Promise<void> = promise.then(() => undefined, () => undefined).finally(() => {
        if (pendingGapRead === flight) pendingGapRead = null;
      });
      pendingGapRead = flight;
    };
    const clearDrafts = () => {
      for (const overlay of liveOverlaysRef.current) {
        if (overlay.kind === 'draft') liveDraftDrainStore.remove(liveDraftDrainKey(overlay.agentPubkey, overlay.requestId));
      }
      liveOverlaysRef.current = [];
    };
    const denyVisit = () => {
      terminalDenied = true;
      watchGeneration += 1;
      unsubscribe?.();
      unsubscribe = undefined;
      setAgentPresences({});
      clearDrafts();
      setLiveOverlays([]);
      setDenied(true);
      if (boundViewer) {
        const address = surfaceAddress(boundViewer.relayUrl, boundViewer.viewerPubkey, `/room/${channelId}`);
        if (!mobileSurfaceCache.isRemoved(address)) void mobileSurfaceCache.remove(address);
      }
      setTransport(null);
      setRoomClient(null);
    };
    const applyOverlay = (overlay: LiveOverlay) => {
      if (overlay.kind === 'presence') {
        applyAgentPresence({ agentPubkey: overlay.agentPubkey, status: overlay.status, observedAt: overlay.createdAt,
          ...(overlay.held ? { held: true } : {}) });
        return;
      }
      // A cumulative draft arrival changes only the keyed drain queue; React
      // state changes once to open or close a lane, never for text.
      const next = applyLiveOverlayStructure(liveOverlaysRef.current, overlay, liveDraftDrainStore);
      if (next === liveOverlaysRef.current) return;
      liveOverlaysRef.current = next;
      setLiveOverlays(next);
    };

    void (async () => {
      try {
        const viewerPubkey = await loadBuzzViewerPubkey();
        if (!viewerPubkey) {
          router.replace('/beeline/onboarding');
          return;
        }
        if (!isCurrentVisit()) return;
        setUserPubkey(viewerPubkey);
        const relayUrl = await getEffectiveRelayUrl();
        if (!isCurrentVisit()) return;
        boundViewer = { relayUrl, viewerPubkey };
        setViewer((current) => current?.relayUrl === relayUrl && current.viewerPubkey === viewerPubkey ? current : boundViewer);
        const visitScope = identityScope(relayUrl, viewerPubkey);
        const key = roomQueryKey(visitScope, channelId);
        const held = roomQueryClient.getQueryData<RoomPages>(key) ?? readPersistedRoom(visitScope, channelId);
        if (held && !roomQueryClient.getQueryData(key)) roomQueryClient.setQueryData(key, held);
        const heldView = tailView(held);
        if (heldView?.coverageWatermark && !readRoomCoverageWatermark(visitScope, channelId))
          recordRoomCoverageWatermark(visitScope, channelId, heldView.coverageWatermark);

        const identity = await loadBuzzIdentity();
        if (!identity) {
          router.replace('/beeline/onboarding');
          return;
        }
        if (!isCurrentVisit()) return;
        const nextTransport = new MonolithRigTransport(identity);
        const nextRoomClient = new RoomViewClient({ baseUrl: relayUrl, identity });
        if (heldView) {
          setTransport(nextTransport);
          setRoomClient(nextRoomClient);
        }
        const outbox = createRoomOutbox(relayUrl, identity, channelId);
        const updateOutbox = () => {
          if (cancelled) return;
          if (isFocusedRef.current && AppState.currentState === 'active') void outbox.acknowledgeFailures();
          bindingsRef.current.restoreOutboxMessages(displayOutboxMessages(outbox.list(), identity.publicKey));
          const states = new Map<string, MessageSendState>();
          const failed = new Set<string>();
          for (const record of outbox.list()) {
            const state = outbox.state(record.event.id);
            if (state) states.set(record.event.id, state);
            if (record.status === 'failed') failed.add(record.event.id);
          }
          setOutboxStates((current) => current.size === states.size && [...states].every(([id, state]) =>
            current.get(id)?.kind === state.kind && current.get(id)?.text === state.text) ? current : states);
          setFailedIds((current) => current.size === failed.size && [...failed].every((id) => current.has(id)) ? current : failed);
        };
        let restoring: Promise<void> | undefined;
        const restore = () => restoring ??= Promise.resolve().then(async () => {
          if (!isCurrentVisit()) return;
          outboxRef.current = outbox;
          await outbox.restore();
          if (!isCurrentVisit()) return;
          stopOutbox = outbox.subscribe(updateOutbox);
          updateOutbox();
        });

        const applyRoomRead = async (opening: boolean) => {
          if (!isCurrentVisit()) return;
          const traces = pendingReadTraces;
          pendingReadTraces = [];
          const target = destinationRef.current;
          const destinationKey = target && settledDestinationRef.current !== target.key ? target.key : null;
          try {
            const options = { opening, afterSend: () => { void restore().catch(() => undefined); } };
            const current = roomQueryClient.getQueryData<RoomPages>(key);
            const currentView = tailView(current);
            const deckLatest = roomDeckLatest(visitScope, channelId);
            // A held page the socket can replay from opens without a read.
            const clean = opening && currentView && readRoomCoverageWatermark(visitScope, channelId) &&
              !roomQueryClient.getQueryState(key)?.isInvalidated &&
              (!deckLatest || currentView.messages.some((row) => row.id === deckLatest.id)) &&
              (!target || findRoomMessage(current, target.target));
            openedFromWatermark = Boolean(clean);
            const view = clean ? currentView : destinationKey
              ? await fetchAround(visitScope, channelId, target!.target, options)
              : await refreshRoomTail(visitScope, channelId, options);
            if (!isCurrentVisit()) return;
            pendingPaintTracesRef.current = [...pendingPaintTracesRef.current, ...traces];
            if (finishRestoredRoom(channelId, view.room.archived !== true)) {
              router.replace('/');
              return;
            }
            hasPainted = true;
            setTransport(nextTransport);
            setRoomClient(nextRoomClient);
            setReadSettled({ room: channelId, authoritative: true });
            setHydrationFailed(false);
            setHydrationError(null);
            const mark = view.viewer.readCursor?.messageId;
            if (mark) readCursorRef.current?.seed(mark);
            const workspaceId = view.room.workspaceId;
            if (workspaceId) void Promise.all([
              saveActiveCommunityId(identity.publicKey, workspaceId),
              saveLastViewedChannel(identity.publicKey, workspaceId, channelId),
            ]).catch(() => undefined);
            setAgentPresences(seedOpeningPresences(visitScope, view));
            setPresenceNow(Date.now());
            if (!view.parent && !reopenedChat) {
              reopenedChat = true;
              // Only a Room the reader dismissed from the list needs reopening.
              void reopenIfDismissed(nextTransport, view, relayUrl, identity.publicKey).catch(() => {
                reopenedChat = false;
              });
            }
          } catch (error) {
            if (cancelled || error instanceof StaleRoomReadError) return;
            if (opening) openingReadTransportFailed = isPhoneSocketTransportError(error);
            if (error instanceof RoomViewHttpError && [401, 403, 404].includes(error.status)) {
              denyVisit();
              if (finishRestoredRoom(channelId, false)) {
                router.replace('/');
                return;
              }
            }
            const copy = appReadErrorCopy(error);
            setHydrationFailed(Boolean(copy));
            setHydrationError(copy || null);
          } finally {
            if (opening && !cancelled) setReadSettled((current) => current.room === channelId ? current : { room: channelId, authoritative: false });
            if (destinationKey && !cancelled) {
              settledDestinationRef.current = destinationKey;
              setSettledDestination(destinationKey);
            }
          }
        };
        readRoom = (opening = false) => {
          currentRead ??= applyRoomRead(opening).finally(() => {
            currentRead = undefined;
            const target = destinationRef.current;
            if (target && settledDestinationRef.current !== target.key && isCurrentVisit()) {
              void readRoom?.();
              return;
            }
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

        const installWatch = async () => {
          const generation = ++watchGeneration;
          // One Room open is one live subscription: the opened Room's own lane.
          const stop = await nextTransport.surfaceSubscribe([{ '#h': [channelId] }], (event: MonolithSurfaceEvent) => {
            if (!isCurrentVisit() || generation !== watchGeneration) return;
            const live = event.monolithLive;
            if (live.type === 'trace-painted') return;
            if (live.type === 'subscribed') {
              const socketGeneration = sharedLiveConnection().diagnostics().generation;
              const replayedCleanly = subscribedGeneration !== undefined && event.watermarkReplayed === true &&
                Boolean(live.coverageWatermark) && gapCoveredGeneration !== socketGeneration;
              const needsCoveringRead = subscribedGeneration === undefined
                ? (openingReadTransportFailed && !hasPainted) ||
                  (openedFromWatermark && !event.watermarkReplayed && gapCoveredGeneration !== socketGeneration)
                : socketGeneration !== subscribedGeneration && gapCoveredGeneration !== socketGeneration && !replayedCleanly;
              subscribedGeneration = socketGeneration;
              if (needsCoveringRead) void readVisibleRoom();
              return;
            }
            if (live.type === 'sidebar-preview') {
              if (live.roomId === channelId) void readVisibleRoom();
              return;
            }
            if (live.type === 'read-state' || live.type === 'room-commands') {
              if (live.roomId === channelId && live.type === 'read-state' && live.readCursor.messageId)
                readCursorRef.current?.acknowledge(live.readCursor.messageId);
              return;
            }
            if (live.type === 'message-delta' || live.type === 'turn-delta') {
              if (live.roomId !== channelId) return;
              if (live.type === 'message-delta' && live.message.author.pubkey === readCursorViewerRef.current)
                readCursorRef.current?.acknowledge(live.message.id);
              if (live.trace) {
                const received: ReceivedLiveTrace = { ...live.trace, reason: live.type, receivedAt: Date.now(),
                  ...(event.acknowledgePaint ? { acknowledgePaint: event.acknowledgePaint } : {}) };
                // The socket listener already wrote the frame; ack once it paints.
                if (roomQueryClient.getQueryData(key) !== paintedDataRef.current)
                  pendingPaintTracesRef.current = [...pendingPaintTracesRef.current, received];
                else received.acknowledgePaint?.();
              }
              return;
            }
            if (live.type === 'invalidate') {
              if (live.reason === 'room-access' && live.roomId === channelId) {
                denyVisit();
                setHydrationFailed(true);
                setHydrationError('Room access ended.');
                return;
              }
              if (live.reason === 'watermark-gap') {
                if (live.roomId === channelId) readForWatermarkGap();
                return;
              }
              if (live.reason === 'reconnect' && !sharedLiveConnection().commandState().ready) return;
              if (ROOM_READ_UNCHANGED_REASONS.has(live.reason) || live.deliveryId) return;
              if (live.trace) {
                pendingReadTraces = [...pendingReadTraces.slice(-15), { ...live.trace, reason: live.reason, receivedAt: Date.now(),
                  ...(event.acknowledgePaint ? { acknowledgePaint: event.acknowledgePaint } : {}) }];
              }
              const namedRow = typeof live.messageId === 'string' ||
                (typeof live.agentId === 'string' && typeof live.requestId === 'string');
              if (!['message', 'turn', 'activity', 'phone-write'].includes(live.reason) || !namedRow) void readVisibleRoom();
              return;
            }
            if (live.roomId !== channelId) return;
            if (live.type === 'presence') {
              applyOverlay({ kind: 'presence', key: `presence:${live.agentId}:${live.roomId}`, agentPubkey: live.agentId,
                status: live.status, createdAt: live.observedAt, ...(live.held === true ? { held: true } : {}) });
            } else if (live.type === 'draft') {
              const activeTool = readActiveToolStep(live.overlayV1?.activeTool);
              applyOverlay({ kind: 'draft', key: `draft:${live.agentId}:${live.turnId}`, stableId: liveDraftRowId(live.agentId, live.turnId),
                agentPubkey: live.agentId, requestId: live.turnId, text: live.text, ...(activeTool ? { activeTool } : {}),
                closed: false, createdAt: liveLaneStamp() });
            } else if (live.type === 'thought') {
              applyOverlay({ kind: 'thought', key: `thought:${live.agentId}:${live.turnId}`, agentPubkey: live.agentId,
                sessionId: live.turnId, text: live.text, closed: false, createdAt: liveLaneStamp() });
            } else if (live.type === 'retract') {
              applyOverlay(live.kind === 'draft'
                ? { kind: 'draft', key: `draft:${live.agentId}:${live.turnId}`, stableId: liveDraftRowId(live.agentId, live.turnId),
                    agentPubkey: live.agentId, requestId: live.turnId, closed: true, createdAt: liveLaneStamp() }
                : { kind: 'thought', key: `thought:${live.agentId}:${live.turnId}`, agentPubkey: live.agentId,
                    sessionId: live.turnId, closed: true, createdAt: liveLaneStamp() });
            }
          });
          if (!isCurrentVisit() || generation !== watchGeneration) {
            stop();
            return;
          }
          unsubscribe?.();
          unsubscribe = stop;
        };
        await Promise.all([readRoom(true).finally(restore), installWatch(), heldView ? restore() : undefined]);
      } catch (error) {
        if (cancelled) return;
        setReadSettled((current) => current.room === channelId ? current : { room: channelId, authoritative: false });
        const target = destinationRef.current;
        if (target) {
          settledDestinationRef.current = target.key;
          setSettledDestination(target.key);
        }
        const copy = appReadErrorCopy(error);
        setHydrationFailed(Boolean(copy));
        setHydrationError(copy || null);
      }
    })();

    return () => {
      cancelled = true;
      watchGeneration += 1;
      unsubscribe?.();
      stopOutbox?.();
      outboxRef.current = null;
      readRoomRef.current = null;
      clearDrafts();
    };
  }, [applyAgentPresence, bindingsRef, channelId, hydrationAttempt, sessionActivated]);

  // --- Local writes go to the same Room query -------------------------------
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const applyRoomRepositoryResult = useCallback((result: RoomRepositoryResult) => {
    if (result.channelId !== channelId) return;
    updateRoomView(scopeRef.current, channelId, (view) => (view.repository?.updatedAt ?? -1) > result.updatedAt ? view : {
      ...view,
      repositoryResolution: 'repository',
      repository: { ...result.binding, targetBranch: result.targetBranch, updatedAt: result.updatedAt,
        githubEventsEnabled: result.githubEventsEnabled },
    });
  }, [channelId]);
  const clearRoomRepository = useCallback(() => {
    updateRoomView(scopeRef.current, channelId, (view) => ({ ...view, repository: undefined, repositoryResolution: 'none' }));
  }, [channelId]);
  const applyRoomMessageResult = useCallback((message: RoomViewMessage) => {
    updateRoomPages(scopeRef.current, channelId, (current) => upsertRoomMessage(current, message));
  }, [channelId]);
  const applyPendingAgentCommands = useCallback((commands: NonNullable<RoomView['pendingAgentCommands']>) => {
    if (!commands.length) return;
    updateRoomView(scopeRef.current, channelId, (view) => {
      const active = new Set(view.latestAgentTurns.map((turn) => turn.requestId));
      const pending = [...(view.pendingAgentCommands ?? [])];
      for (const command of commands) {
        if (!active.has(command.requestId) && !pending.some((row) => row.requestId === command.requestId)) pending.push(command);
      }
      return { ...view, pendingAgentCommands: pending };
    });
  }, [channelId]);
  const applyRoomName = useCallback((name: string, expected?: string) => {
    updateRoomView(scopeRef.current, channelId, (view) =>
      expected !== undefined && view.room.name !== expected ? view : { ...view, room: { ...view.room, name } });
  }, [channelId]);
  const applyRoomReviewer = useCallback((reviewerAgentId: string | undefined) => {
    updateRoomView(scopeRef.current, channelId, (view) => ({ ...view, room: { ...view.room, reviewerAgentId } }));
  }, [channelId]);

  // --- Older pages ------------------------------------------------------------
  const [historyError, setHistoryError] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const loadingOlderRef = useRef(false);
  useEffect(() => { setHistoryError(false); }, [channelId, scope]);
  const requestOlder = useCallback((retry: boolean) => {
    const visitScope = scopeRef.current;
    if (!visitScope || loadingOlderRef.current || (historyError && !retry)) return;
    const key = roomQueryKey(visitScope, channelId);
    const current = roomQueryClient.getQueryData<RoomPages>(key);
    const last = current ? current.pages.length - 1 : -1;
    const before = current && last >= 0 ? nextRoomCursor(current.pages[last]!, current.pageParams[last] ?? null) : undefined;
    if (!before) return;
    loadingOlderRef.current = true;
    setHistoryError(false);
    setLoadingOlder(true);
    void readOlderRoomPage(visitScope, channelId, before).then((page) => {
      roomQueryClient.setQueryData<RoomPages>(key, (held) => appendOlderPage(held, page, before));
    }, (error) => {
      if (!(error instanceof StaleRoomReadError)) setHistoryError(true);
    }).finally(() => {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    });
  }, [channelId, historyError]);
  const loadOlder = useCallback(() => requestOlder(false), [requestOlder]);
  const retryOlder = useCallback(() => requestOlder(true), [requestOlder]);
  const lastPage = data ? data.pages.length - 1 : -1;
  const hasOlder = Boolean(data && nextRoomCursor(data.pages[lastPage]!, data.pageParams[lastPage] ?? null));
  const historyStatus: TranscriptHistoryStatus = loadingOlder ? 'loading' : historyError ? 'error'
    : data && !hasOlder && data.pages.length > 1 ? 'complete' : 'idle';
  const history = useMemo(() => ({ rows: historyRows, status: historyStatus, loadOlder, retryOlder }),
    [historyRows, historyStatus, loadOlder, retryOlder]);

  const dismissOutbox = useCallback((eventId: string) => {
    void outboxRef.current?.remove(eventId);
    setFailedIds((current) => {
      const next = new Set(current);
      next.delete(eventId);
      return next;
    });
    bindingsRef.current.dismissOptimisticMessage(eventId);
  }, [bindingsRef]);
  const readRoom = useCallback(() => readRoomRef.current?.() ?? Promise.resolve(), []);
  const retryOutbox = useCallback(async (eventIds: readonly string[]) => {
    try {
      const results = await outboxRef.current?.retry(eventIds);
      if (results?.some(Boolean)) await readRoomRef.current?.();
    } catch (error) {
      Modal.alert('Could not retry message', appErrorCopy(error));
    }
  }, []);
  const outbox = useMemo<RoomOutboxHandle>(() => ({
    current: () => outboxRef.current, failedIds, states: outboxStates, retry: retryOutbox, dismiss: dismissOutbox,
  }), [dismissOutbox, failedIds, outboxStates, retryOutbox]);
  const retryHydration = useCallback(() => setHydrationAttempt((attempt) => attempt + 1), []);

  const openingReadSettled = readSettled.room === channelId;
  const hasAuthoritativeRead = (readSettled.room === channelId && readSettled.authoritative) || hydrationFailed;
  return {
    transport,
    adoptTransport: setTransport as (transport: MonolithRigTransport) => void,
    roomClient,
    roomSurface,
    messageRecordScope: scope,
    history,
    applyRoomRepositoryResult,
    clearRoomRepository,
    applyRoomMessageResult,
    applyPendingAgentCommands,
    applyRoomName,
    applyRoomReviewer,
    advanceReadCursor: cursor.advanceReadCursor,
    finishTargetJump: cursor.finishTargetJump,
    markUnreadFrom: cursor.markUnreadFrom,
    acknowledgeReadMark: cursor.acknowledgeReadMark,
    liveOverlays,
    liveDraftStore: liveDraftDrainStore,
    userPubkey,
    heartbeatPresences,
    presenceNow,
    setPresenceNow,
    openingReadSettled,
    destinationReadSettled: destination
      ? settledDestination === destination.key
      : hasAuthoritativeRead || openingReadSettled,
    hasAuthoritativeRead,
    hydrationFailed,
    hydrationError,
    retryHydration,
    readRoom,
    outbox,
  };
}

export type UseRoomResult = ReturnType<typeof useRoom>;
