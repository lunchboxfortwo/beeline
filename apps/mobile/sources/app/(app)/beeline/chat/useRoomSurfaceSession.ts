import { currentRoomVisit, markRoomOpen } from '@/buzz/room-open-trace';
import {
  LIVE_TRACE_STORAGE_KEY,
  logLiveTrace,
  type ReceivedLiveTrace,
} from './room-live-trace';
import { useRoomSurfaceSubscription, type RoomSurfaceSessionBindings } from './useRoomSurfaceSubscription';
import type { MessageSendState } from '@/buzz/message-outbox';

import { appErrorCopy } from '@/buzz/app-error-copy';
import { Modal } from '@/modal';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { AppState } from 'react-native';
import {
  dismissNativePresentedNotificationsForChannel,
  dismissNativePresentedNotificationsForChannels,
} from '@/push/presented-notifications';
import { isRoomView, type RoomRepositoryResult, type RoomView, type RoomViewMessage } from '@beeline/api-contract/phone';
import type { LiveOverlay } from '@beeline/api-contract/helper-overlay';
import { RoomViewClient } from '@/sync/transport/room-view-client';

import { peekBuzzViewerContext } from '@/auth/buzz-identity-storage';
import {
  reconcileRoomView,
  reconcileRoomMessageDelta,
  type ChatDisplayMessage,
} from '@/buzz/room-view-presentation';
import { selectRoomViewRecords, useRoomTurnRecords, writeRoomMessage } from '@/buzz/room-store';
import { ReadCursorAdvancer, readBoundaries } from '@/buzz/read-cursor-advance';
import {
  createLiveDraftDrainStore,
  type LiveDraftDrainStore,
} from '@/buzz/live-draft-drain';
import { createRoomOutbox } from '@/buzz/message-outbox-storage';
import { mobileSurfaceCache, surfaceAddress } from '@/buzz/surface-storage';
import { peekPreparedRoomOutbox } from '@/buzz/room-corner-storage';
import { roomTailNeedsCoverage } from '@/buzz/room-store';
import { projectRoomDeltaJournal, seedOpeningPresences } from '@/buzz/room-live-state';
import { IdentitySelection, identityScope, useIdentityRecords } from '@/buzz/identity-records';
import { MonolithRigTransport } from '@/sync/transport';
import {
  mergeAgentPresence,
  type RoomAgentPresence,
} from '@/buzz/agent-presence';

export { LIVE_TRACE_STORAGE_KEY, type RoomSurfaceSessionBindings };

type RoomOutbox = ReturnType<typeof createRoomOutbox>;

export interface RoomSurfaceOutboxHandle {
  current(): RoomOutbox | null;
  failedIds: ReadonlySet<string>;
  states: ReadonlyMap<string, MessageSendState>;
  retry(eventIds: readonly string[]): Promise<void>;
  dismiss(eventId: string): void;
}

interface UseRoomSurfaceSessionOptions {
  channelId: string;
  notificationResponseId?: string;
  targetMessageId?: string;
  openToken?: string;
  isFocused?: boolean;
  bindingsRef: MutableRefObject<RoomSurfaceSessionBindings>;
}

export interface UseRoomSurfaceSessionResult {
  transport: MonolithRigTransport | null;
  adoptTransport(transport: MonolithRigTransport): void;
  roomClient: RoomViewClient | null;
  roomSurface: RoomView | null;
  messageRecordScope: string | null;
  /** A repository write already returned the canonical binding and version. */
  applyRoomRepositoryResult(result: RoomRepositoryResult): void;
  clearRoomRepository(): void;
  /** A message mutation returned the same canonical row as the live lane. */
  applyRoomMessageResult(message: RoomViewMessage): void;
  applyPendingAgentCommands(commands: NonNullable<RoomView['pendingAgentCommands']>): void;
  applyRoomName(name: string, expected?: string): void;
  applyRoomReviewer(reviewerAgentId: string | undefined): void;
  /**
   * Report what the transcript's viewport can currently see. The boundary it
   * publishes is debounced, so this is safe to call on every viewability pass.
   * `chronological` is the oldest-first transcript — NOT the reversed array the
   * native inverted list renders from, which would rank the oldest visible row
   * as newest and read a scroll back up the transcript as progress.
   */
  advanceReadCursor(
    chronological: readonly ChatDisplayMessage[],
    visible: readonly ChatDisplayMessage[],
    caughtUp?: boolean,
  ): void;
  finishTargetJump(): void;
  /** Move the boundary back so this message, and everything after it, is unread. */
  markUnreadFrom(messageId: string): Promise<void>;
  /** The viewer's own send moved the server's read mark to this message. */
  acknowledgeReadMark(messageId: string): void;
  liveOverlays: readonly LiveOverlay[];
  liveDraftStore: LiveDraftDrainStore;
  userPubkey: string;
  heartbeatPresences: Record<string, RoomAgentPresence>;
  presenceNow: number;
  setPresenceNow(now: number): void;
  openingReadSettled: boolean;
  updatingCachedRoom: boolean;
  hasAuthoritativeRead: boolean;
  hydrationFailed: boolean;
  hydrationError: string | null;
  retryHydration(): void;
  readRoom(): void;
  outbox: RoomSurfaceOutboxHandle;
}

/** Owns the Room response lifecycle; presentation remains in the chat screen. */
export function useRoomSurfaceSession({
  channelId,
  notificationResponseId,
  targetMessageId,
  openToken,
  isFocused = true,
  bindingsRef,
}: UseRoomSurfaceSessionOptions): UseRoomSurfaceSessionResult {
  const liveDraftDrainStore = useMemo(() => createLiveDraftDrainStore(), [channelId]);

  const [openingViewer] = useState(peekBuzzViewerContext);
  const openingScope = openingViewer ? identityScope(openingViewer.relayUrl, openingViewer.viewerPubkey) : null;
  const [openingCache] = useState(() => {
    const viewer = openingViewer;
    if (!viewer) return null;
    const address = surfaceAddress(viewer.relayUrl, viewer.viewerPubkey, `/room/${channelId}`);
    const rawView = mobileSurfaceCache.peek(address, isRoomView);
    if (!rawView) return null;
    const scope = identityScope(viewer.relayUrl, viewer.viewerPubkey);
    const stamp = typeof mobileSurfaceCache.stampOf === 'function' ? (mobileSurfaceCache.stampOf(address) ?? 0) : 0;
    const view = projectRoomDeltaJournal(scope, channelId, rawView, stamp);
    return { ...viewer, view, scope };
  });
  const [openingOutbox] = useState(() => {
    const viewer = openingViewer;
    if (!viewer || !channelId) return null;
    return peekPreparedRoomOutbox(viewer.relayUrl, viewer.viewerPubkey, channelId);
  });
  useEffect(() => {
    if (openingCache) markRoomOpen(currentRoomVisit(channelId), 'newest-js', openingCache.view.messages.at(-1)?.id);
  }, [openingCache]);
  const [transport, setTransport] = useState<MonolithRigTransport | null>(null);
  const [roomClient, setRoomClient] = useState<RoomViewClient | null>(null);
  const [roomSurface, setRoomSurface] = useState<RoomView | null>(openingCache?.view ?? null);
  const scheduleCacheWriteRef = useRef<(() => void) | undefined>(undefined);
  const [identityRecordScope, setIdentityRecordScope] = useState<string | null>(openingCache?.scope ?? openingScope);
  const messageRecordScopeRef = useRef<string | null>(openingCache?.scope ?? openingScope);
  // Prefetched server reads have stamp zero. A cached view has no fresh read yet.
  const roomReadStampRef = useRef(-1);
  const readStamp = roomReadStampRef.current;
  const lastShadeRead = useRef(readStamp);
  useEffect(() => {
    if (!isFocused || roomSurface?.room.id !== channelId || lastShadeRead.current === readStamp) return;
    lastShadeRead.current = readStamp;
    if (roomSurface.viewer.readCursor?.firstUnreadMessageId !== null) return;
    void dismissNativePresentedNotificationsForChannel(channelId).catch(error =>
      console.log('Failed to dismiss read notifications:', error));
  }, [channelId, isFocused, readStamp, roomSurface]);
  const identityVersion = useIdentityRecords();
  const turnRecords = useRoomTurnRecords(identityRecordScope, channelId);
  const selectedRoomSurface = useMemo(
    () => {
      if (!roomSurface) return null;

      const view = identityRecordScope
        ? new IdentitySelection(identityRecordScope, Math.max(0, roomReadStampRef.current)).roomView(roomSurface)
        : roomSurface;
      return reconcileRoomView(roomSurface, selectRoomViewRecords(identityRecordScope, view));
    },
    [roomSurface, identityRecordScope, identityVersion, turnRecords],
  );
  const applyRoomRepositoryResult = useCallback((result: RoomRepositoryResult) => {
    if (result.channelId !== channelId) return;
    setRoomSurface((current) => {
      if (!current || (current.repository?.updatedAt ?? -1) > result.updatedAt) return current;
      const next: RoomView = {
        ...current,
        repositoryResolution: 'repository',
        repository: {
          ...result.binding,
          targetBranch: result.targetBranch,
          updatedAt: result.updatedAt,
          githubEventsEnabled: result.githubEventsEnabled,
        },
      };
      reconciledViewRef.current = next;
      return next;
    });
  }, [channelId]);
  const clearRoomRepository = useCallback(() => {
    setRoomSurface((current) => {
      if (!current) return current;
      const next = { ...current, repository: undefined, repositoryResolution: 'none' as const };
      reconciledViewRef.current = next;
      return next;
    });
  }, []);
  const applyRoomMessageResult = useCallback((message: RoomViewMessage) => {
    // The record first: a row older than the tail lives only in loaded history.
    writeRoomMessage(messageRecordScopeRef.current, channelIdRef.current, message);
    setRoomSurface((current) => {
      if (!current) return current;
      const next = reconcileRoomMessageDelta(current, message);
      reconciledViewRef.current = next;
      void outboxRef.current?.reconcile(new Set(next.messages.map((row) => row.id)));
      scheduleCacheWriteRef.current?.();
      return next;
    });
  }, []);
  const applyPendingAgentCommands = useCallback((commands: NonNullable<RoomView['pendingAgentCommands']>) => {
    if (!commands.length) return;
    setRoomSurface((current) => {
      if (!current) return current;
      const active = new Set(current.latestAgentTurns.map((turn) => turn.requestId));
      const pending = [...(current.pendingAgentCommands ?? [])];
      for (const command of commands) {
        if (!active.has(command.requestId) && !pending.some((row) => row.requestId === command.requestId)) {
          pending.push(command);
        }
      }
      const next = { ...current, pendingAgentCommands: pending };
      reconciledViewRef.current = next;
      return next;
    });
  }, []);
  const applyRoomName = useCallback((name: string, expected?: string) => {
    setRoomSurface((current) => {
      if (!current || (expected !== undefined && current.room.name !== expected)) return current;
      const next = { ...current, room: { ...current.room, name } };
      reconciledViewRef.current = next;
      return next;
    });
  }, []);
  const applyRoomReviewer = useCallback((reviewerAgentId: string | undefined) => {
    setRoomSurface((current) => {
      if (!current) return current;
      const next = { ...current, room: { ...current.room, reviewerAgentId } };
      reconciledViewRef.current = next;
      return next;
    });
  }, []);
  const [liveOverlays, setLiveOverlays] = useState<readonly LiveOverlay[]>([]);
  const [userPubkey, setUserPubkey] = useState(openingCache?.viewerPubkey ?? openingViewer?.viewerPubkey ?? '');
  const [heartbeatPresences, setAgentPresences] = useState<Record<string, RoomAgentPresence>>(() =>
    seedOpeningPresences(openingCache?.scope ?? openingScope, openingCache?.view ?? null),
  );
  const [presenceNow, setPresenceNow] = useState(Date.now());
  const [hydrationAttempt, setHydrationAttempt] = useState(0);
  const [hydrationFailed, setHydrationFailed] = useState(false);
  const [hydrationError, setHydrationError] = useState<string | null>(null);
  const [outboxStates, setOutboxStates] = useState<ReadonlyMap<string, MessageSendState>>(() => {
    const states = new Map<string, MessageSendState>();
    if (!openingOutbox) return states;
    for (const record of openingOutbox.list()) {
      const state = openingOutbox.state(record.event.id);
      if (state) states.set(record.event.id, state);
    }
    return states;
  });
  const [failedIds, setFailedIds] = useState<ReadonlySet<string>>(() => {
    const failed = new Set<string>();
    if (!openingOutbox) return failed;
    for (const record of openingOutbox.list()) {
      if (record.status === 'failed') failed.add(record.event.id);
    }
    return failed;
  });

  const outboxRef = useRef<RoomOutbox | null>(openingOutbox);
  const roomClientRef = useRef<RoomViewClient | null>(null);
  roomClientRef.current = roomClient;
  const liveOverlaysRef = useRef(liveOverlays);
  const readRoomRef = useRef<((newVisit?: boolean) => Promise<void>) | null>(null);
  const reconciledViewRef = useRef<RoomView | null>(openingCache?.view ?? null);
  const sessionStartedRef = useRef(false);
  const agentPresencesRef = useRef(heartbeatPresences);
  const pendingPaintTracesRef = useRef<readonly ReceivedLiveTrace[]>([]);
  agentPresencesRef.current = heartbeatPresences;
  liveOverlaysRef.current = liveOverlays;

  useEffect(() => {
    const traces = pendingPaintTracesRef.current;
    if (!roomSurface || traces.length === 0) return;
    pendingPaintTracesRef.current = [];
    logLiveTrace('paint', traces);
    for (const trace of traces) trace.acknowledgePaint?.();
  }, [roomSurface]);

  const channelIdRef = useRef(channelId);
  const isFocusedRef = useRef(isFocused);
  const readVisitFocusRef = useRef(isFocused);
  const targetOpen = useMemo(() => ({ pending: Boolean(targetMessageId) }),
    [channelId, targetMessageId, notificationResponseId]);
  const finishTargetJump = useCallback(() => { targetOpen.pending = false; }, [targetOpen]);
  const activeTarget = useRef(targetOpen);
  activeTarget.current = targetOpen;
  const openedVisit = useRef<string | null>(null);
  const isCornerRef = useRef(false);
  isFocusedRef.current = isFocused;
  // One advancer per visit. It debounces the viewport's reports and writes the
  // boundary the reader actually reached; the Room switching out from under it
  // drops whatever it was still holding, because that belongs to the old Room.
  const readCursorRef = useRef<ReadCursorAdvancer | null>(null);
  const readCursorViewerRef = useRef(userPubkey);
  const readViewportRef = useRef<{ roomId: string; viewer: string;
    chronological: readonly ChatDisplayMessage[]; visible: readonly ChatDisplayMessage[] } | null>(null);
  if (readCursorRef.current === null) {
    readCursorRef.current = new ReadCursorAdvancer((messageId) => {
      const roomId = channelIdRef.current;
      const viewport = readViewportRef.current;
      void roomClientRef.current?.markRead(roomId, messageId).then(async () => {
        const boundaries = viewport?.roomId === roomId ? readBoundaries(viewport.chronological) : [];
        const end = boundaries.findIndex(row => row.id === messageId);
        const readMessageIds = boundaries.slice(0, end + 1).map(row => row.id);
        await dismissNativePresentedNotificationsForChannels(
          [{ channelId: roomId, messageId, readMessageIds }],
          { keepActionOutcomes: true },
        );
      }).catch(() => undefined);
    }, undefined, () => roomClientRef.current !== null);
  }
  useEffect(() => {
    channelIdRef.current = channelId;
    // A different Room under a mounted surface is its own fresh visit, and
    // carries none of the previous Room's suspension.
    readCursorRef.current?.resume();
    // Leaving drops whatever boundary the debounce was still holding — it
    // belongs to the Room being left, and must never be written against this
    // one.
    return () => readCursorRef.current?.cancel();
  }, [channelId]);
  useLayoutEffect(() => {
    const previous = readCursorViewerRef.current;
    readCursorViewerRef.current = userPubkey;
    if (previous && previous !== userPubkey) readCursorRef.current?.cancel();
  }, [userPubkey]);
  useLayoutEffect(() => {
    if (roomClient) readCursorRef.current?.retry();
  }, [roomClient]);
  // Focus refreshes the surface. Only deliberate navigation or catch-up rearms reads.
  useEffect(() => {
    const becameFocused = isFocused && !readVisitFocusRef.current;
    readVisitFocusRef.current = isFocused;
    liveDraftDrainStore.setActive(isFocused);
    if (isFocused) {
      void outboxRef.current?.acknowledgeFailures();
      const view = reconciledViewRef.current;
      if (becameFocused && view?.room.id === channelId)
        markRoomOpen(currentRoomVisit(channelId), 'newest-js', view.messages.at(-1)?.id);
      void readRoomRef.current?.(becameFocused);
      return;
    }
    readCursorRef.current?.flush();
  }, [channelId, isFocused, liveDraftDrainStore]);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background' || state === 'inactive') readCursorRef.current?.flush();
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    const key = JSON.stringify([channelId, openToken]);
    if (targetMessageId) {
      if (targetOpen.pending) readCursorRef.current?.cancel();
      openedVisit.current = null;
      return;
    }
    const newest = roomSurface?.messages.at(-1)?.id;
    if (!isFocused || !roomClient || roomSurface?.room.id !== channelId || !newest ||
      AppState.currentState === 'background' || AppState.currentState === 'inactive' ||
      openedVisit.current === key) return;
    openedVisit.current = key;
    readCursorRef.current?.resume();
    readCursorRef.current?.openAt(newest);
  }, [channelId, openToken, targetMessageId, targetOpen, isFocused, roomClient, roomSurface]);

  const advanceReadCursor = useCallback(
    (chronological: readonly ChatDisplayMessage[], visible: readonly ChatDisplayMessage[], caughtUp = false) => {
      readViewportRef.current = { roomId: channelIdRef.current, viewer: readCursorViewerRef.current, chronological, visible };
      if (!isFocusedRef.current || activeTarget.current.pending) return;
      if (AppState.currentState === 'background' || AppState.currentState === 'inactive') return;
      readCursorRef.current?.observe(chronological, visible, caughtUp);
    },
    [],
  );

  const markUnreadFrom = useCallback(async (messageId: string) => {
    if (isCornerRef.current) return;
    // The reader has said this message is unread. Stop the viewport from
    // reading it again on the very next report, then move the server boundary.
    openedVisit.current = JSON.stringify([channelId, openToken]);
    readCursorRef.current?.suspend();
    try {
      await roomClientRef.current?.markUnread(channelIdRef.current, messageId);
    } catch (error) {
      readCursorRef.current?.resume();
      throw error;
    }
  }, [channelId, openToken]);

  const acknowledgeReadMark = useCallback((messageId: string) => {
    readCursorRef.current?.resume();
    readCursorRef.current?.acknowledge(messageId);
  }, []);

  const applyAgentPresence = useCallback((presence: RoomAgentPresence | undefined) => {
    if (!presence) return;
    setAgentPresences((current) => {
      const next = mergeAgentPresence(current, presence);
      agentPresencesRef.current = next;
      return next;
    });
    setPresenceNow(Date.now());
  }, []);

  const dismissOutbox = useCallback(
    (eventId: string) => {
      void outboxRef.current?.remove(eventId);
      setFailedIds((current) => {
        const next = new Set(current);
        next.delete(eventId);
        return next;
      });
      bindingsRef.current.dismissOptimisticMessage(eventId);
    },
    [bindingsRef],
  );

  const readRoom = useCallback(() => readRoomRef.current?.() ?? Promise.resolve(), []);
  const retryOutbox = useCallback(async (eventIds: readonly string[]) => {
    try {
      const results = await outboxRef.current?.retry(eventIds);
      if (results?.some(Boolean)) await readRoomRef.current?.();
    } catch (error) {
      Modal.alert('Could not retry message', appErrorCopy(error));
    }
  }, []);

  // Focus starts a session once. A covered native-stack route retains its
  // transcript and transport; focus alone never tears them down or rebuilds them.
  const sessionActivated = isFocused || sessionStartedRef.current;
  const openingReadSettled = useRoomSurfaceSubscription({
    destination: { targetMessageId, notificationResponseId }, liveDraftDrainStore, channelId, sessionActivated, isCornerRef, isFocusedRef, sessionStartedRef, openingCache, agentPresencesRef, setAgentPresences, liveOverlaysRef, setLiveOverlays, reconciledViewRef, setFailedIds, setOutboxStates, setHydrationFailed, setHydrationError, bindingsRef, applyAgentPresence, readCursorRef, messageRecordScopeRef, setRoomSurface, setPresenceNow, outboxRef, scheduleCacheWriteRef, readCursorViewerRef, pendingPaintTracesRef, setUserPubkey, setIdentityRecordScope, setTransport, setRoomClient, roomReadStampRef, readRoomRef, hydrationAttempt,
  });


  const outbox = useMemo<RoomSurfaceOutboxHandle>(
    () => ({
      current: () => outboxRef.current,
      failedIds,
      states: outboxStates,
      retry: retryOutbox,
      dismiss: dismissOutbox,
    }),
    [dismissOutbox, failedIds, outboxStates, retryOutbox],
  );

  const retryHydration = useCallback(() => {
    setHydrationAttempt((attempt) => attempt + 1);
  }, []);

  return {
    transport,
    adoptTransport: setTransport,
    roomClient,
    roomSurface: selectedRoomSurface,
    messageRecordScope: identityRecordScope,
    applyRoomRepositoryResult,
    clearRoomRepository,
    applyRoomMessageResult,
    applyPendingAgentCommands,
    applyRoomName,
    applyRoomReviewer,
    advanceReadCursor,
    finishTargetJump,
    markUnreadFrom,
    acknowledgeReadMark,
    liveOverlays,
    liveDraftStore: liveDraftDrainStore,
    userPubkey,
    heartbeatPresences,
    presenceNow,
    setPresenceNow,
    openingReadSettled,
    updatingCachedRoom: Boolean(selectedRoomSurface && roomTailNeedsCoverage(identityRecordScope, channelId)),
    hasAuthoritativeRead: readStamp >= 0 || hydrationFailed,
    hydrationFailed,
    hydrationError,
    retryHydration,
    readRoom,
    outbox,
  };
}
