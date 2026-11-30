import React, { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo, type MutableRefObject } from 'react';
import { router } from 'expo-router';
import { type WorkflowRunSummaryView } from '@beeline/api-contract/phone';
import { conversationIdentityByPubkey, displayRoomMessages, mergeDisplayPages, type ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { cornerObjectiveItems } from '@/buzz/corner-context';
import { useRoomSendFrame } from '@/buzz/room-send-frame';
import { liveDraftMessages } from '@/buzz/live-turn-stream';
import { createTranscriptRowFolder, foldTranscriptRows } from '@/buzz/room-message-store';
import { useRoomMessageRecords } from '@/buzz/room-message-records';
import { type RoomSurfaceSessionBindings } from './useRoomSurfaceSession';
import {
  advanceMonotonicTranscriptWindow,
  EMPTY_MONOTONIC_WINDOW_STATE,
  TRANSCRIPT_COMPACT_IDLE_MS,
  TRANSCRIPT_WINDOW_COMPACT_TARGET,
  TRANSCRIPT_WINDOW_HIGH_WATER,
  visibleTranscriptWindow,
} from '@/buzz/transcript-presentation';
import { EMPTY_TRANSCRIPT_ARRIVAL_STATE, observeTranscriptArrivals } from '@/buzz/transcript-motion';
import { messageBoundaryIds } from '@/buzz/room-new-message-boundary';
import { useUnreadLineControl } from '@/buzz/use-new-message-control';
import { sameRecordValueMap, useStable } from '@/buzz/use-stable';
import { useRoomWorkflowRun } from '@/buzz/use-room-workflow-run';
import { workflowRunHref } from '@/buzz/workflow-run-copy';
import { TranscriptLine } from '@/ui/screens/transcript/TranscriptLine';
import { WorkflowRunCard } from '@/ui/screens/transcript/cards/WorkflowRunCard';
import { openPlace } from '@/ui/shell/panel';
import { useIsDesktop } from '@/utils/responsive';
import { LedgerHistoryLine } from '@/components/buzz/Ledger';

type Props = [
  messageRecordScope: string | null,
  decodedId: string,
  serverTailRows: import("@beeline/api-contract/phone").RoomViewMessage[],
  serverHistoryRows: readonly import("@beeline/api-contract/phone").RoomViewMessage[],
  cacheViewerPubkey: string,
  roomMessageProjector: import("@/buzz/room-view-presentation").RoomMessageProjector,
  roomSurface: import("@beeline/api-contract/phone").RoomView | null,
  liveOverlays: readonly import("@beeline/buzz-client").LiveOverlay[],
  transcriptWindowIdRef: React.RefObject<number>,
  transcriptWindowId: number,
  historyAttached: boolean,
  bindingsRef: React.MutableRefObject<RoomSurfaceSessionBindings>,
  resetTranscriptHistory: () => void,
  outbox: import("@/app/(app)/beeline/chat/useRoomSurfaceSession").RoomSurfaceOutboxHandle,
  userPubkey: string,
  isCorner: boolean,
  firstUnreadMessageId: string | null,
  visibleMessageCount: number,
  cornerTask: string | undefined,
  resolvedChannelName: string | null,
  loadOlderHistory: (residentRowCount: number) => void,
  allowOlderHistoryRef: React.RefObject<boolean>,
  retryOlderHistory: (residentRowCount: number) => void,
  transcriptJump: import("@/buzz/room-message-store").RoomJump | null,
  scrollController: import("@/buzz/transcript-scroll-controller").TranscriptScrollController<ChatDisplayMessage>,
  jumpToTranscriptMessage: (messageId: string) => void,
  transcriptNewerStatus: import("@/buzz/room-message-store").TranscriptHistoryStatus,
  retryNewerTranscriptMessages: () => void,
  transcriptHistoryStatus: import("@/buzz/room-message-store").TranscriptHistoryStatus,
  compactVisibleCount?: (target: number) => void,
];

export function useChatTranscriptHistory([
  messageRecordScope, decodedId, serverTailRows, serverHistoryRows, cacheViewerPubkey,
  roomMessageProjector, roomSurface, liveOverlays, transcriptWindowIdRef, transcriptWindowId,
  historyAttached, bindingsRef, resetTranscriptHistory, outbox, userPubkey, isCorner,
  firstUnreadMessageId, visibleMessageCount, cornerTask, resolvedChannelName, loadOlderHistory,
  allowOlderHistoryRef, retryOlderHistory, transcriptJump, scrollController,
  jumpToTranscriptMessage, transcriptNewerStatus, retryNewerTranscriptMessages,
  transcriptHistoryStatus, compactVisibleCount,
]: Props): [
  transcriptHostIdsRef: React.RefObject<ReadonlyMap<string, string>>,
  foldedMessages: ChatDisplayMessage[],
  loadOlderTranscriptMessages: () => void,
  anchoredSegmentActive: boolean,
  conversationIdentities: Map<string, import("@beeline/api-contract/phone").RoomViewIdentity>,
  durableMessages: ChatDisplayMessage[],
  unprojectedMessages: ChatDisplayMessage[],
  combinedMessages: ChatDisplayMessage[],
  arrivalMessages: ChatDisplayMessage[],
  unreadLine: { dividerMessageId: string | null; retire: () => void; },
  transcriptArrivalObservation: import("@/buzz/transcript-motion").TranscriptArrivalObservation,
  addMessages: (incoming: readonly ChatDisplayMessage[]) => void,
  removeOptimistic: (optimisticId: string) => void,
  reconcileOptimistic: (optimisticId: string, eventId: string) => void,
  openCurrentBrief: (() => void) | undefined,
  firstNewMessageId: string | null,
  cornerObjectiveText: string,
  openRoomWorkflowRun: (run: WorkflowRunSummaryView) => void,
  roomWorkflowRun: WorkflowRunSummaryView | undefined,
  roomOtherLiveRuns: readonly WorkflowRunSummaryView[] | WorkflowRunSummaryView[],
  transcriptHistoryLine: import("react/jsx-runtime").JSX.Element | null,
  transcriptForwardLine: import("react/jsx-runtime").JSX.Element | null,
  loadOlderTranscriptIfReaderAsked: () => void,
] {

  const [tailRows, historyRows] = useRoomMessageRecords(messageRecordScope, decodedId, [
    serverTailRows, serverHistoryRows,
  ]);

  const cachedMessages = useMemo(
    () => (cacheViewerPubkey ? roomMessageProjector.project(tailRows, cacheViewerPubkey) : []),
    [cacheViewerPubkey, roomMessageProjector, tailRows],
  );

  const committedMessageIds = useMemo(
    () => new Set(cachedMessages.map((message) => message.id)),
    [cachedMessages],
  );

  const liveMessages = useMemo<ChatDisplayMessage[]>(
    () =>
      roomSurface
        ? liveDraftMessages(liveOverlays, [...tailRows, ...historyRows], roomSurface.latestAgentTurns)
        : [],
    [historyRows, liveOverlays, roomSurface, tailRows],
  );

  // A detached window (a jump target far from the newest rows) shows only its
  // own rows until `loadNewer` walks it back to the live tail.
  transcriptWindowIdRef.current = transcriptWindowId;

  const anchoredSegmentActive = !historyAttached;

  const olderMessages = useMemo(
    () => (cacheViewerPubkey ? displayRoomMessages(historyRows, cacheViewerPubkey) : []),
    [cacheViewerPubkey, historyRows],
  );

  const durableMessages = useMemo(
    () =>
      anchoredSegmentActive
        ? olderMessages
        : mergeDisplayPages(olderMessages, cachedMessages, liveMessages),
    [anchoredSegmentActive, cachedMessages, liveMessages, olderMessages],
  );

  const initialOutboxMessages = useMemo(() => {
    const records = outbox.current()?.list() ?? [];
    if (records.length === 0 || !userPubkey) return [];
    return records.map((record) => displayRoomMessages([record.row], userPubkey)[0]!);
  }, []);

  const {
    frame: roomSendFrame,
    append: addMessages,
    reconcile: reconcileOptimistic,
    remove: removeOptimistic,
    clear: clearOptimistic,
  } = useRoomSendFrame(durableMessages, committedMessageIds, initialOutboxMessages);

  bindingsRef.current = {
    resetTranscript: () => {
      roomMessageProjector.reset();
      resetTranscriptHistory();
      clearOptimistic();
    },
    restoreOutboxMessages: addMessages,
    dismissOptimisticMessage: removeOptimistic,
    // A newly indexed working lease can be newer than the screen's prior
    // clock. Re-evaluate it at RoomView application time, as this screen did
    // before the surface lifecycle moved into useRoomSurfaceSession.
    observeRoomSurface: () => undefined,
  };

  useLayoutEffect(() => {
    const records = outbox.current()?.list() ?? [];
    if (records.length === 0 || !userPubkey) return;
    addMessages(records.map((record) => displayRoomMessages([record.row], userPubkey)[0]!));
  }, [addMessages, outbox, userPubkey]);

  // All four display partitions share the same chronological merge. A durable
  // outbox row may be older than the current server tail after an interrupted
  // publish, so it must never claim the inverted list's newest slot.
  const combinedMessages = useMemo(
    () =>
      anchoredSegmentActive
        ? durableMessages
        : mergeDisplayPages(durableMessages, roomSendFrame.optimistic),
    [anchoredSegmentActive, durableMessages, roomSendFrame.optimistic],
  );

  // Current server message authors refresh the same membership roster that
  // drives Room and corner bylines, mention suggestions, and mention glossing.
  // Rebuilt from every live message, so keep the previous map while no
  // identity changed: the agent/person lookups and the row renderer hang off it.
  const conversationIdentities = useStable(
    useMemo(
      () => conversationIdentityByPubkey(roomSurface?.members ?? [], combinedMessages),
      [combinedMessages, roomSurface?.members],
    ),
    sameRecordValueMap,
  );

  // Open on the tail; older history reveals from what's already resident here
  // first, then pages in from the server once that's exhausted.
  // A corner turn's per-call activity rows read back as one collapsed group
  // per turn; the window and paging count those groups, not the raw rows.
  // Same-verb system lines and adjacent GitHub lifecycle rows fold into one.
  const unreadLine = useUnreadLineControl({
    roomId: decodedId,
    firstUnreadMessageId,
  });

  const { dividerMessageId: firstNewMessageId } = unreadLine;

  const foldRoomRows = useMemo(createTranscriptRowFolder, [decodedId, messageRecordScope]);

  const foldedTranscript = useMemo(
    () => foldRoomRows(combinedMessages, firstNewMessageId),
    [combinedMessages, firstNewMessageId, foldRoomRows],
  );

  const foldedMessages = foldedTranscript.rows;

  // Every message id, folded ones included, to the id of the row that shows it.
  const transcriptHostIdsRef = useRef(foldedTranscript.hostIds);

  transcriptHostIdsRef.current = foldedTranscript.hostIds;

  const arrivalMessages = useMemo(() => {
    if (!anchoredSegmentActive) return foldedMessages;
    const tail = mergeDisplayPages(cachedMessages, liveMessages, roomSendFrame.optimistic);
    return foldTranscriptRows(tail, null).rows;
  }, [
    anchoredSegmentActive,
    cachedMessages,
    foldedMessages,
    liveMessages,
    roomSendFrame.optimistic,
  ]);

  const transcriptArrivalStateRef = useRef(EMPTY_TRANSCRIPT_ARRIVAL_STATE);

  const transcriptArrivalObservation = useMemo(() => {
    return observeTranscriptArrivals(transcriptArrivalStateRef.current, {
      surfaceId: decodedId,
      hydrated: Boolean(roomSurface),
      // A fold can gain a new durable fact without changing its host row id.
      // Observe every represented id so that arrival still joins the queue.
      ids: arrivalMessages.flatMap(messageBoundaryIds),
    });
  }, [arrivalMessages, decodedId, roomSurface]);

  useEffect(() => {
    // Keep the comparison anchored to the last committed transcript. Mutating
    // this ref during render makes React's development double-render consume a
    // live arrival before the card ever reaches the screen.
    transcriptArrivalStateRef.current = transcriptArrivalObservation.state;
  }, [transcriptArrivalObservation.state]);

  const monotonicWindowStateRef = useRef(EMPTY_MONOTONIC_WINDOW_STATE);
  const [compactionEpoch, setCompactionEpoch] = useState(0);

  const monotonicWindow = useMemo(
    () =>
      advanceMonotonicTranscriptWindow(monotonicWindowStateRef.current, {
        roomId: decodedId,
        windowId: transcriptWindowId,
        rows: foldedMessages,
        requestedCount: visibleMessageCount,
        compactionEpoch,
      }),
    [compactionEpoch, decodedId, foldedMessages, transcriptWindowId, visibleMessageCount],
  );

  useLayoutEffect(() => {
    monotonicWindowStateRef.current = monotonicWindow.state;
  }, [monotonicWindow.state]);

  useEffect(
    () => () => {
      monotonicWindowStateRef.current = EMPTY_MONOTONIC_WINDOW_STATE;
    },
    [],
  );

  const unprojectedMessages = monotonicWindow.rows;

  // High-water idle compaction: live arrivals grow the displayed window
  // monotonically so index 0 is never popped during active streaming, then
  // batch-compact 200 -> 60 rows once idle and pinned at the tail.
  useEffect(() => {
    if (anchoredSegmentActive || unprojectedMessages.length < TRANSCRIPT_WINDOW_HIGH_WATER) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const isIdleAtTail = () =>
      scrollController.isIdleAtTail
        ? scrollController.isIdleAtTail()
        : Boolean(scrollController.isPinnedToTail?.()) &&
          !scrollController.isUserDragging?.() &&
          !scrollController.isLanding?.() &&
          !scrollController.isHoldingLanding?.();

    const syncTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (!isIdleAtTail()) return;
      timer = setTimeout(() => {
        timer = null;
        if (!isIdleAtTail()) return;
        compactVisibleCount?.(TRANSCRIPT_WINDOW_COMPACT_TARGET);
        setCompactionEpoch((epoch) => epoch + 1);
      }, TRANSCRIPT_COMPACT_IDLE_MS);
    };

    syncTimer();
    const unsubscribe = scrollController.subscribeState?.(syncTimer);
    return () => {
      unsubscribe?.();
      if (timer !== null) clearTimeout(timer);
    };
  }, [
    anchoredSegmentActive,
    compactVisibleCount,
    decodedId,
    foldedMessages,
    scrollController,
    transcriptWindowId,
    unprojectedMessages.length,
  ]);

  // The immutable summary stored on the corner Room is the objective for its
  // entire lifecycle; it names the empty transcript. Mutable plans never rewrite it.
  const cornerObjective = useMemo(
    () =>
      cornerObjectiveItems({
        ...(cornerTask ? { task: cornerTask } : {}),
        ...(resolvedChannelName ? { cornerName: resolvedChannelName } : {}),
      }),
    [cornerTask, resolvedChannelName],
  );

  // The same objective as one line, for the inscription under the header and
  // for the empty state's steering copy — derived once so the two never drift.
  const cornerObjectiveText = useMemo(() => cornerObjective.join(' '), [cornerObjective]);

  // The brief's latest revision opens in the brief screen (the right panel on
  // desktop), from the title block and from a "revised the corner brief"
  // system line. No brief, no link.
  const hasCornerBrief = Boolean(roomSurface?.cornerBrief);
  const isDesktop = useIsDesktop();

  const openCurrentBrief = useMemo(
    () => (hasCornerBrief ? () => openPlace({ kind: 'brief', roomId: decodedId }, isDesktop) : undefined),
    [decodedId, hasCornerBrief, isDesktop],
  );

  // A live workflow run in this corner: one line under the objective, → its run page.
  const {
    workflow: roomWorkflowRun,
    otherLiveRuns: roomOtherLiveRuns,
  } = useRoomWorkflowRun(isCorner ? decodedId : undefined);

  const openRoomWorkflowRun = useCallback((run: WorkflowRunSummaryView) => {
    router.push(workflowRunHref(run));
  }, []);


  const loadOlderTranscriptMessages = useCallback(() => {
    const visibleRowCount = visibleTranscriptWindow(foldedMessages, Number.MAX_SAFE_INTEGER).length;
    loadOlderHistory(visibleRowCount);
  }, [foldedMessages, loadOlderHistory]);

  const loadOlderTranscriptIfReaderAsked = useCallback(() => {
    if (!allowOlderHistoryRef.current) return;
    loadOlderTranscriptMessages();
  }, [loadOlderTranscriptMessages]);

  // Lines at the newest end of the transcript, beside the composer, where the
  // reader of a notification is looking. A jump never covers the room.
  const forwardStatusLine =
    transcriptJump?.status === 'missing' ? (
      <LedgerHistoryLine text="That message is no longer available" />
    ) : transcriptNewerStatus === 'loading' ? (
      <LedgerHistoryLine text="Loading later messages…" />
    ) : null;
  // A thread's live workflow run is a card on one rail at the newest end
  // (build spec decision 20); it draws nothing when no run is live.
  const transcriptForwardLine = isCorner ? (
    <>
      <TranscriptLine><WorkflowRunCard roomId={decodedId} /></TranscriptLine>
      {forwardStatusLine}
    </>
  ) : forwardStatusLine;

  // The top of the history needs no marker: the day caption opens it (build spec).
  const transcriptHistoryLine =
    transcriptHistoryStatus === 'loading' ? (
      <LedgerHistoryLine text="Loading earlier messages…" />
    ) : null;
  return [
    transcriptHostIdsRef, foldedMessages, loadOlderTranscriptMessages, anchoredSegmentActive,
    conversationIdentities, durableMessages, unprojectedMessages, combinedMessages, arrivalMessages,
    unreadLine, transcriptArrivalObservation, addMessages, removeOptimistic, reconcileOptimistic,
    openCurrentBrief, firstNewMessageId,
    cornerObjectiveText, openRoomWorkflowRun, roomWorkflowRun, roomOtherLiveRuns,
    transcriptHistoryLine, transcriptForwardLine, loadOlderTranscriptIfReaderAsked,
  ];
}
