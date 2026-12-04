import { hashKey, useInfiniteQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { AppState } from 'react-native';
import { router } from 'expo-router';
import type { RoomViewMessage } from '@beeline/api-contract/phone';
import { getEffectiveRelayUrl, loadBuzzIdentity, loadBuzzViewerPubkey, peekBuzzViewerContext } from '@/auth/buzz-identity-storage';
import { appReadErrorCopy } from '@/buzz/app-error-copy';
import { saveActiveCommunityId, saveLastViewedChannel } from '@/buzz/community-storage';
import { IdentitySelection, identityScope, useIdentityRecords } from '@/buzz/identity-records';
import { liveDraftDrainKey } from '@/buzz/live-draft-drain';
import { createRoomOutbox } from '@/buzz/message-outbox-storage';
import { reopenIfDismissed } from '@/buzz/reopen-dismissed-room';
import { seedOpeningPresences } from '@/buzz/room-live-state';
import { StaleRoomReadError, fetchAround, refreshRoomTail, roomQueryOptions } from '@/buzz/room-read';
import {
  compareRoomRows, findRoomMessage, olderRows, roomPersister, roomQueryClient, roomQueryKey, roomWrites, tailView,
  type RoomPages,
} from '@/buzz/room-query';
import { readRoomCoverageWatermark, recordRoomCoverageWatermark, roomDeckLatest } from '@/buzz/room-store';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { mobileSurfaceCache, surfaceAddress } from '@/buzz/surface-storage';
import { sameElementRefs, useStable } from '@/buzz/use-stable';
import { nextSurfaceStamp } from '@/buzz/surface-clock';
import { finishRestoredRoom } from '@/navigation/restored-page';
import { clientResetGeneration } from '@/sync/client-reset';
import { MonolithRigTransport } from '@/sync/transport';
import { sharedLiveConnection } from '@/sync/transport/live-connection';
import { isPhoneSocketTransportError } from '@/sync/transport/phone-socket-error';
import type { LiveWireTrace, MonolithSurfaceEvent } from '@/sync/transport/phone-live-events';
import { RoomViewClient, RoomViewHttpError } from '@/sync/transport/room-view-client';
import { liveOverlayFrom, useRoomLiveLanes } from './useRoomLiveLanes';
import { useRoomOlderPages } from './useRoomOlderPages';
import { useRoomOutbox } from './useRoomOutbox';
import { useRoomReadCursor } from './useRoomReadCursor';
export type { RoomOutboxHandle } from './useRoomOutbox';
export type { TranscriptHistoryStatus } from './useRoomOlderPages';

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

type Clients = { transport: MonolithRigTransport | null; roomClient: RoomViewClient | null };
type Settled = { room: string | null; authoritative: boolean; destination: string | null };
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
 * hook opens and reads it and subscribes the Room's live lane. Presence and
 * draft lanes, the outbox, older pages and the read mark have their own hooks.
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
  const [viewer, setViewer] = useState(() => {
    const peeked = peekBuzzViewerContext();
    return peeked ? { relayUrl: peeked.relayUrl, viewerPubkey: peeked.viewerPubkey } : null;
  });
  const scope = viewer ? identityScope(viewer.relayUrl, viewer.viewerPubkey) : null;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const [denied, setDenied] = useState(false);
  // Focus starts a session once; a covered route keeps it.
  const sessionStartedRef = useRef(false);
  const sessionActivated = isFocused || sessionStartedRef.current;
  // Pages read after this stamp were read for this visit (the query's own
  // first fetch on mount included).
  const [hydrationAttempt, setHydrationAttempt] = useState(0);
  const visitStamp = useMemo(() => nextSurfaceStamp(), [channelId, hydrationAttempt]);
  const query = useInfiniteQuery({
    ...roomQueryOptions(scope ?? '', channelId),
    enabled: Boolean(scope) && !denied && sessionActivated,
    meta: { opening: true },
  }, roomQueryClient);
  const data = scope && !denied ? query.data : undefined;
  const identityVersion = useIdentityRecords();
  const selected = useMemo(() => selectIdentities(scope, data, identityVersion), [scope, data, identityVersion]);
  const roomSurface = selected.view;
  const historyRows = useStable(selected.older, sameElementRefs);
  // A refusal ends only the visit that made the request.
  const visitEpochRef = useRef(0);
  const refuseRef = useRef<((error: unknown) => void) | null>(null);
  const currentVisit = useCallback(() => visitEpochRef.current, []);
  const onRefused = useCallback((visit: number, error: unknown) => {
    if (visit === visitEpochRef.current) refuseRef.current?.(error);
  }, []);
  const history = useRoomOlderPages(query, data, historyRows, currentVisit, onRefused);

  const [clients, setClients] = useState<Clients>({ transport: null, roomClient: null });
  const [userPubkey, setUserPubkey] = useState(viewer?.viewerPubkey ?? '');
  const [hydration, setHydration] = useState<{ failed: boolean; error: string | null }>({ failed: false, error: null });
  const [settled, setSettled] = useState<Settled>({ room: null, authoritative: false, destination: null });

  const isFocusedRef = useRef(isFocused);
  isFocusedRef.current = isFocused;
  const isCornerRef = useRef(false);
  const readRoomRef = useRef<((focusOnly?: boolean) => Promise<void>) | null>(null);
  const readRoom = useCallback(() => readRoomRef.current?.() ?? Promise.resolve(), []);
  const pendingPaintTracesRef = useRef<readonly ReceivedLiveTrace[]>([]);
  const paintedDataRef = useRef<RoomPages | undefined>(undefined);
  const destination = targetMessageId?.trim()
    ? { key: `${channelId}:${notificationResponseId ?? targetMessageId}:${targetMessageId.trim()}`, target: targetMessageId.trim() }
    : null;
  const destinationRef = useRef(destination);
  destinationRef.current = destination;
  const settledDestinationRef = useRef<string | null>(null);
  const settleDestination = useCallback((key: string) => {
    settledDestinationRef.current = key;
    setSettled((current) => ({ ...current, destination: key }));
  }, []);

  const live = useRoomLiveLanes(channelId, scope, tailView(data));
  const { liveDraftStore, lanes } = live;
  const { outboxRef, outbox, control: outboxControl } = useRoomOutbox({ viewer, channelId, bindingsRef, isFocusedRef, readRoom });
  const cursor = useRoomReadCursor({
    channelId, openToken, targetMessageId, notificationResponseId, isFocused, userPubkey,
    roomClient: clients.roomClient, roomSurface, isCornerRef, authoritativeRead: settled.authoritative,
  });
  const { readCursorRef, readCursorViewerRef } = cursor;

  // A changed Room page settles drafts, outbox rows and pending paint traces.
  useEffect(() => {
    paintedDataRef.current = data;
    if (!roomSurface) return;
    isCornerRef.current = Boolean(roomSurface.parent?.id ?? roomSurface.room.parentId);
    for (const message of roomSurface.messages) {
      if (message.presentation === 'message' && message.requestId)
        liveDraftStore.finalize(liveDraftDrainKey(message.author.pubkey, message.requestId));
    }
    for (const turn of roomSurface.latestAgentTurns) {
      if (turn.status === 'complete') liveDraftStore.finalize(liveDraftDrainKey(turn.agentPubkey, turn.requestId));
    }
    outboxControl.settle(new Set([...roomSurface.messages, ...historyRows].map((message) => message.id)));
    bindingsRef.current.observeRoomSurface();
    const traces = pendingPaintTracesRef.current;
    pendingPaintTracesRef.current = [];
    for (const trace of traces) trace.acknowledgePaint?.();
  }, [data, roomSurface, historyRows, liveDraftStore, outboxControl, bindingsRef]);

  // Focus refreshes the surface. A covered route keeps its session.
  const readVisitFocusRef = useRef(isFocused);
  useEffect(() => {
    const becameFocused = isFocused && !readVisitFocusRef.current;
    readVisitFocusRef.current = isFocused;
    liveDraftStore.setActive(isFocused);
    if (!isFocused) return;
    void outboxRef.current?.acknowledgeFailures();
    void readRoomRef.current?.(becameFocused);
  }, [channelId, isFocused, liveDraftStore, outboxRef]);

  // A new notification target in a warm Room reads until the target is loaded.
  useEffect(() => {
    if (!destination || settledDestinationRef.current === destination.key) return;
    if (settled.authoritative && findRoomMessage(roomQueryClient.getQueryData(roomQueryKey(scope ?? '', channelId)), destination.target)) {
      settleDestination(destination.key);
      return;
    }
    void readRoomRef.current?.();
  }, [destination?.key]);

  useEffect(() => {
    if (!channelId || !sessionActivated) return;
    const visitEpoch = ++visitEpochRef.current;
    const sessionEpoch = clientResetGeneration();
    const firstSession = !sessionStartedRef.current;
    sessionStartedRef.current = true;
    isCornerRef.current = false;
    liveDraftStore.setActive(true);
    setSettled((current) => ({ ...current, room: null, authoritative: false }));
    setHydration({ failed: false, error: null });
    setDenied(false);
    if (!firstSession) {
      lanes.reset();
      outboxControl.reset();
      bindingsRef.current.resetTranscript();
    }

    let cancelled = false;
    let terminalDenied = false;
    let boundViewer: { relayUrl: string; viewerPubkey: string } | null = null;
    let unsubscribe: (() => void) | undefined;
    let stopRemoved: (() => void) | undefined;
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
      const current = boundViewer && peekBuzzViewerContext();
      return !current || (current.relayUrl === boundViewer!.relayUrl && current.viewerPubkey === boundViewer!.viewerPubkey);
    };
    const failHydration = (error: string | null) => setHydration({ failed: Boolean(error), error });
    const settleOpening = () => setSettled((current) =>
      current.room === channelId ? current : { ...current, room: channelId, authoritative: false });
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
    const denyVisit = () => {
      if (terminalDenied) return;
      terminalDenied = true;
      watchGeneration += 1;
      unsubscribe?.();
      unsubscribe = undefined;
      lanes.reset();
      setDenied(true);
      // Always purge: a Room readmitted after an earlier removal is still
      // marked removed in the surface registry.
      if (boundViewer) void mobileSurfaceCache.remove(surfaceAddress(boundViewer.relayUrl, boundViewer.viewerPubkey, `/room/${channelId}`));
      setClients({ transport: null, roomClient: null });
    };

    refuseRef.current = (error) => {
      if (!isCurrentVisit()) return;
      denyVisit();
      failHydration(appReadErrorCopy(error) || null);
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
        // A purge anywhere (a refusal, another tab, a sign-out) ends this visit at once.
        stopRemoved = roomQueryClient.getQueryCache().subscribe((event) => {
          if (event.type !== 'removed' || event.query.queryHash !== hashKey(key) || !isCurrentVisit()) return;
          denyVisit();
          failHydration('Room access ended.');
        });
        if (!roomQueryClient.getQueryData(key))
          await roomPersister.restoreQueries(roomQueryClient, { queryKey: key, exact: true }).catch(() => undefined);
        if (!isCurrentVisit()) return;
        const heldView = tailView(roomQueryClient.getQueryData<RoomPages>(key));
        if (heldView?.coverageWatermark && !readRoomCoverageWatermark(visitScope, channelId))
          recordRoomCoverageWatermark(visitScope, channelId, heldView.coverageWatermark);

        const identity = await loadBuzzIdentity();
        if (!identity) {
          router.replace('/beeline/onboarding');
          return;
        }
        if (!isCurrentVisit()) return;
        const visitClients: Clients = {
          transport: new MonolithRigTransport(identity),
          roomClient: new RoomViewClient({ baseUrl: relayUrl, identity }),
        };
        if (heldView) setClients(visitClients);
        const outboxVisit = outboxControl.attach(createRoomOutbox(relayUrl, identity, channelId), identity.publicKey, isCurrentVisit);
        stopOutbox = outboxVisit.stop;
        const restore = outboxVisit.restore;

        const applyRoomRead = async (opening: boolean) => {
          if (!isCurrentVisit()) return;
          const traces = pendingReadTraces;
          pendingReadTraces = [];
          const target = destinationRef.current;
          const destinationKey = target && settledDestinationRef.current !== target.key ? target.key : null;
          try {
            const options = { opening };
            // Unsent messages restore beside the read instead of after it.
            void Promise.resolve().then(restore).catch(() => undefined);
            const current = roomQueryClient.getQueryData<RoomPages>(key);
            const currentView = tailView(current);
            const deckLatest = roomDeckLatest(visitScope, channelId);
            // A held page the socket can replay from opens without a read.
            const clean = opening && currentView && readRoomCoverageWatermark(visitScope, channelId) &&
              !roomQueryClient.getQueryState(key)?.isInvalidated &&
              (!deckLatest || currentView.messages.some((row) => row.id === deckLatest.id)) &&
              (!target || findRoomMessage(current, target.target));
            openedFromWatermark = Boolean(clean);
            const tail = current?.pages[0];
            const readThisVisit = opening && tail?.kind === 'tail' && tail.stamp > visitStamp;
            const view = destinationKey && !findRoomMessage(current, target!.target)
              ? await fetchAround(visitScope, channelId, target!.target, options)
              : clean || readThisVisit ? currentView! : await refreshRoomTail(visitScope, channelId, options);
            if (!isCurrentVisit()) return;
            pendingPaintTracesRef.current = [...pendingPaintTracesRef.current, ...traces];
            if (finishRestoredRoom(channelId, view.room.archived !== true)) {
              router.replace('/');
              return;
            }
            hasPainted = true;
            setClients(visitClients);
            setSettled((now) => ({ ...now, room: channelId, authoritative: true }));
            failHydration(null);
            const mark = view.viewer.readCursor?.messageId;
            if (mark) readCursorRef.current?.seed(mark);
            const workspaceId = view.room.workspaceId;
            if (workspaceId) void Promise.all([
              saveActiveCommunityId(identity.publicKey, workspaceId),
              saveLastViewedChannel(identity.publicKey, workspaceId, channelId),
            ]).catch(() => undefined);
            lanes.seed(seedOpeningPresences(visitScope, view));
            if (!view.parent && !reopenedChat) {
              reopenedChat = true;
              // Only a Room the reader dismissed from the list needs reopening.
              void reopenIfDismissed(visitClients.transport!, view, relayUrl, identity.publicKey).catch(() => {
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
            failHydration(appReadErrorCopy(error) || null);
          } finally {
            if (opening && !cancelled) settleOpening();
            if (destinationKey && !cancelled) settleDestination(destinationKey);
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

        const onFrame = (event: MonolithSurfaceEvent, generation: number) => {
          if (!isCurrentVisit() || generation !== watchGeneration) return;
          const frame = event.monolithLive;
          const trace = (reason: string): ReceivedLiveTrace | undefined => 'trace' in frame && frame.trace
            ? { ...frame.trace, reason, receivedAt: Date.now(), ...(event.acknowledgePaint ? { acknowledgePaint: event.acknowledgePaint } : {}) }
            : undefined;
          switch (frame.type) {
            case 'trace-painted':
              return;
            case 'subscribed': {
              const socketGeneration = sharedLiveConnection().diagnostics().generation;
              const replayedCleanly = subscribedGeneration !== undefined && event.watermarkReplayed === true &&
                Boolean(frame.coverageWatermark) && gapCoveredGeneration !== socketGeneration;
              const needsCoveringRead = subscribedGeneration === undefined
                ? (openingReadTransportFailed && !hasPainted) ||
                  (openedFromWatermark && !event.watermarkReplayed && gapCoveredGeneration !== socketGeneration)
                : socketGeneration !== subscribedGeneration && gapCoveredGeneration !== socketGeneration && !replayedCleanly;
              subscribedGeneration = socketGeneration;
              if (needsCoveringRead) void readVisibleRoom();
              return;
            }
            case 'sidebar-preview':
              if (frame.roomId === channelId) void readVisibleRoom();
              return;
            case 'read-state':
              if (frame.roomId === channelId && frame.readCursor.messageId) readCursorRef.current?.acknowledge(frame.readCursor.messageId);
              return;
            case 'room-commands':
              return;
            case 'message-delta':
            case 'turn-delta': {
              if (frame.roomId !== channelId) return;
              if (frame.type === 'message-delta' && frame.message.author.pubkey === readCursorViewerRef.current)
                readCursorRef.current?.acknowledge(frame.message.id);
              const received = trace(frame.type);
              // The socket listener already wrote the frame; ack once it paints.
              if (received && roomQueryClient.getQueryData(key) !== paintedDataRef.current)
                pendingPaintTracesRef.current = [...pendingPaintTracesRef.current, received];
              else received?.acknowledgePaint?.();
              return;
            }
            case 'invalidate': {
              if (frame.reason === 'room-access' && frame.roomId === channelId) {
                denyVisit();
                failHydration('Room access ended.');
                return;
              }
              if (frame.reason === 'watermark-gap') {
                if (frame.roomId === channelId) readForWatermarkGap();
                return;
              }
              if (frame.reason === 'reconnect' && !sharedLiveConnection().commandState().ready) return;
              if (ROOM_READ_UNCHANGED_REASONS.has(frame.reason) || frame.deliveryId) return;
              const received = trace(frame.reason);
              if (received) pendingReadTraces = [...pendingReadTraces.slice(-15), received];
              const namedRow = typeof frame.messageId === 'string' ||
                (typeof frame.agentId === 'string' && typeof frame.requestId === 'string');
              if (!['message', 'turn', 'activity', 'phone-write'].includes(frame.reason) || !namedRow) void readVisibleRoom();
              return;
            }
          }
          const overlay = 'roomId' in frame && frame.roomId === channelId ? liveOverlayFrom(frame) : null;
          if (overlay) lanes.apply(overlay);
        };
        const installWatch = async () => {
          const generation = ++watchGeneration;
          // One Room open is one live subscription: the opened Room's own lane.
          const stop = await visitClients.transport!.surfaceSubscribe([{ '#h': [channelId] }],
            (event: MonolithSurfaceEvent) => onFrame(event, generation));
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
        settleOpening();
        const target = destinationRef.current;
        if (target) settleDestination(target.key);
        failHydration(appReadErrorCopy(error) || null);
      }
    })();

    return () => {
      cancelled = true;
      watchGeneration += 1;
      unsubscribe?.();
      stopRemoved?.();
      stopOutbox?.();
      readRoomRef.current = null;
      refuseRef.current = null;
      lanes.clear();
    };
  }, [lanes, outboxControl, bindingsRef, channelId, hydrationAttempt, sessionActivated]);

  const writes = useMemo(() => roomWrites(() => scopeRef.current, channelId), [channelId]);
  const adoptTransport = useCallback((transport: MonolithRigTransport) =>
    setClients((current) => ({ ...current, transport })), []);
  const retryHydration = useCallback(() => setHydrationAttempt((attempt) => attempt + 1), []);

  const openingReadSettled = settled.room === channelId;
  const hasAuthoritativeRead = (openingReadSettled && settled.authoritative) || hydration.failed;
  return {
    transport: clients.transport,
    adoptTransport,
    roomClient: clients.roomClient,
    roomSurface,
    messageRecordScope: scope,
    history,
    ...writes,
    advanceReadCursor: cursor.advanceReadCursor,
    finishTargetJump: cursor.finishTargetJump,
    markUnreadFrom: cursor.markUnreadFrom,
    acknowledgeReadMark: cursor.acknowledgeReadMark,
    liveOverlays: live.liveOverlays,
    liveDraftStore,
    userPubkey,
    heartbeatPresences: live.heartbeatPresences,
    presenceNow: live.presenceNow,
    setPresenceNow: live.setPresenceNow,
    openingReadSettled,
    destinationReadSettled: destination ? settled.destination === destination.key : hasAuthoritativeRead || openingReadSettled,
    hasAuthoritativeRead,
    hydrationFailed: hydration.failed,
    hydrationError: hydration.error,
    retryHydration,
    readRoom,
    outbox,
  };
}

export type UseRoomResult = ReturnType<typeof useRoom>;
