import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Keyboard, type ViewToken } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { router } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { Modal } from '@/modal';
import { openExternalUrl } from '@/utils/open-external-url';
import { openPlace } from '@/ui/shell/panel';
import {
  conversationIdentityByPubkey, createRoomMessageProjector, displayRoomMessages,
  mergeDisplayPages, type ChatDisplayMessage,
} from '@/buzz/room-view-presentation';
import { cornerObjectiveItems } from '@/buzz/corner-context';
import { useRoomSendFrame } from '@/buzz/room-send-frame';
import { liveDraftMessages, projectActiveTurnStream } from '@/buzz/live-turn-stream';
import { createTranscriptRowFolder, foldTranscriptRows, useRoomMessageStore } from '@/buzz/room-message-store';
import { useRoomMessageRecords } from '@/buzz/room-store';
import {
  advanceMonotonicTranscriptWindow, EMPTY_MONOTONIC_WINDOW_STATE, TRANSCRIPT_COMPACT_IDLE_MS,
  TRANSCRIPT_WINDOW_COMPACT_TARGET, TRANSCRIPT_WINDOW_HIGH_WATER, visibleTranscriptWindow,
} from '@/buzz/transcript-presentation';
import { EMPTY_TRANSCRIPT_ARRIVAL_STATE, observeTranscriptArrivals } from '@/buzz/transcript-motion';
import { messageBoundaryIds, newestTranscriptRowId } from '@/buzz/room-new-message-boundary';
import { useNewMessageControl, useUnreadLineControl } from '@/buzz/use-new-message-control';
import { observeArtifactRows } from '@/buzz/artifact-viewport';
import { arrivalFlashTiming, landingFlashesArrival } from '@/buzz/room-arrival-flash';
import { pinnedTailReadReport } from '@/buzz/read-cursor-advance';
import { useArtifactReturn } from '@/buzz/use-artifact-return';
import { continuedSpeakerIds, ledgerSpeakerKey } from '@/buzz/ledger-attribution';
import { transcriptBylineOpeners } from '@/buzz/message-dates';
import { selectComposerAckPresentation, type ComposerAckPresentation } from '@/buzz/room-indicators';
import type { TurnVerb } from '@/buzz/turn-clock';
import { isAgentTurnActive, nextAgentPresenceTransitionAt } from '@/buzz/agent-presence';
import { resolvePendingAgentDisplay } from '@/buzz/agent-display';
import { resolveCornerViewAgentPubkey } from '@/buzz/corner-session';
import { roomMemberManagementState } from '@/buzz/room-member-management';
import { buildSpeechLexicon } from '@/buzz/speech-lexicon';
import { messageJumpHref } from '@/buzz/corner-navigation';
import { useCornerHeaderItem } from '@/buzz/use-room-corners';
import { findRoomCornerRow, useRoomCornerRecord } from '@/buzz/room-corner-store';
import { useRecordedWorkItem } from '@/buzz/work-board-store';
import {
  sameElementRefs, sameMessageRefMap, sameRecordValueMap, sameSelectedMembers,
  sameStringSet, shallowEqualRecord, useStable,
} from '@/buzz/use-stable';
import { usePhoneTranscriptScroll } from '@/buzz/phone-transcript-scroll';
import { useDesktopTranscriptScroll } from '@/buzz/desktop-transcript-scroll';
import { TranscriptLine } from '@/ui/screens/transcript/TranscriptLine';
import { WorkflowRunCard } from '@/ui/screens/transcript/cards/WorkflowRunCard';
import { LedgerHistoryLine } from '@/components/buzz/Ledger';
import { ThreadTitleBlock } from '@/ui/screens/thread/ThreadHeader';
import { useTitleBlockVisibility } from '@/ui/screens/thread/useTitleBlockVisibility';
import {
  INITIAL_CORNER_MESSAGE_WINDOW, INITIAL_MESSAGE_WINDOW, PHONE_FIRST_RENDER_ROWS,
  TAIL_PIN_THRESHOLD, knownAgentPubkeysFor,
} from './chat-surface-values';
import type { RoomSurfaceSessionBindings } from './useRoomSurfaceSession';
import { useSendConfirmationReceipts, useSendConfirmationState } from './send-confirmation';
import { requestAgentTurnStop } from './stop-agent-turn';
import {
  buildMessageIndexes, buildThreadHeaderData, deriveChatHeader, derivePendingRequests,
  deriveRoomRosterDetails, findSettledTurnLine, projectRoomRosterInputs, resolveThreadActivity,
} from './chat-roster';
import type { ChatRoomOwner } from './useChatRoomOwner';

function useTransientFlashId() {
  const [id, setId] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const raise = useCallback((messageId: string) => {
    clearTimeout(timer.current);
    setId(messageId);
    timer.current = setTimeout(() => setId(null), arrivalFlashTiming(false).totalMs);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  return [id, raise] as const;
}

/**
 * Unidirectional owner 2/3: transcript store, folding, monotonic window,
 * optimistic row state, roster/header/thread-header derivation, turn status,
 * and the single deterministic scroll/landing state machine per platform.
 */
export function useChatWindowOwner({
  room,
  bindingsRef,
}: {
  room: ChatRoomOwner;
  bindingsRef: React.MutableRefObject<RoomSurfaceSessionBindings>;
}) {
  const desktopTranscript = room.desktopExperience;
  const projectorRef = useRef<ReturnType<typeof createRoomMessageProjector> | null>(null);
  const roomMessageProjector = projectorRef.current ?? (projectorRef.current = createRoomMessageProjector());

  const store = useRoomMessageStore({
    roomId: room.decodedId,
    tailMessages: room.roomSurface?.room.id === room.decodedId ? room.roomSurface.messages : undefined,
    roomClient: room.roomClient,
    enabled: Boolean(room.cacheViewerPubkey),
    initialVisibleCount: room.isCorner ? INITIAL_CORNER_MESSAGE_WINDOW : INITIAL_MESSAGE_WINDOW,
  });
  const [tailRows, historyRows] = useRoomMessageRecords(room.messageRecordScope, room.decodedId, [
    room.serverTailRows, store.rows,
  ]);
  const cachedMessages = useMemo(
    () => (room.cacheViewerPubkey ? roomMessageProjector.project(tailRows, room.cacheViewerPubkey) : []),
    [room.cacheViewerPubkey, roomMessageProjector, tailRows],
  );
  const committedMessageIds = useMemo(() => new Set(cachedMessages.map((m) => m.id)), [cachedMessages]);
  const liveMessages = useMemo<ChatDisplayMessage[]>(
    () => room.roomSurface ? liveDraftMessages(room.liveOverlays, [...tailRows, ...historyRows], room.roomSurface.latestAgentTurns) : [],
    [historyRows, room.liveOverlays, room.roomSurface, tailRows],
  );
  const anchoredSegmentActive = !store.attached;
  const olderMessages = useMemo(
    () => (room.cacheViewerPubkey ? displayRoomMessages(historyRows, room.cacheViewerPubkey) : []),
    [room.cacheViewerPubkey, historyRows],
  );
  const durableMessages = useMemo(
    () => (anchoredSegmentActive ? olderMessages : mergeDisplayPages(olderMessages, cachedMessages, liveMessages)),
    [anchoredSegmentActive, cachedMessages, liveMessages, olderMessages],
  );
  const initialOutboxMessages = useMemo(() => {
    const records = room.outbox.current()?.list() ?? [];
    return records.length && room.userPubkey ? records.map((r) => displayRoomMessages([r.row], room.userPubkey)[0]!) : [];
  }, []);
  const { frame: roomSendFrame, append: addMessages, reconcile: reconcileOptimistic, remove: removeOptimistic, clear: clearOptimistic } =
    useRoomSendFrame(durableMessages, committedMessageIds, initialOutboxMessages);

  bindingsRef.current = {
    resetTranscript: () => { roomMessageProjector.reset(); store.reset(); clearOptimistic(); },
    restoreOutboxMessages: addMessages,
    dismissOptimisticMessage: removeOptimistic,
    observeRoomSurface: () => undefined,
  };
  useLayoutEffect(() => {
    const records = room.outbox.current()?.list() ?? [];
    if (records.length && room.userPubkey) addMessages(records.map((r) => displayRoomMessages([r.row], room.userPubkey)[0]!));
  }, [addMessages, room.outbox, room.userPubkey]);

  const combinedMessages = useMemo(
    () => (anchoredSegmentActive ? durableMessages : mergeDisplayPages(durableMessages, roomSendFrame.optimistic)),
    [anchoredSegmentActive, durableMessages, roomSendFrame.optimistic],
  );
  const conversationIdentities = useStable(
    useMemo(() => conversationIdentityByPubkey(room.roomSurface?.members ?? [], combinedMessages), [combinedMessages, room.roomSurface?.members]),
    sameRecordValueMap,
  );
  const unreadLine = useUnreadLineControl({ roomId: room.decodedId, firstUnreadMessageId: room.firstUnreadMessageId });
  const firstNewMessageId = unreadLine.dividerMessageId;
  const foldRoomRows = useMemo(createTranscriptRowFolder, [room.decodedId, room.messageRecordScope]);
  const foldedTranscript = useMemo(() => foldRoomRows(combinedMessages, firstNewMessageId), [combinedMessages, firstNewMessageId, foldRoomRows]);
  const foldedMessages = foldedTranscript.rows;
  const transcriptHostIdsRef = useRef(foldedTranscript.hostIds);
  transcriptHostIdsRef.current = foldedTranscript.hostIds;

  const arrivalMessages = useMemo(
    () => anchoredSegmentActive ? foldTranscriptRows(mergeDisplayPages(cachedMessages, liveMessages, roomSendFrame.optimistic), null).rows : foldedMessages,
    [anchoredSegmentActive, cachedMessages, foldedMessages, liveMessages, roomSendFrame.optimistic],
  );
  const transcriptArrivalStateRef = useRef(EMPTY_TRANSCRIPT_ARRIVAL_STATE);
  const transcriptArrivalObservation = useMemo(
    () => observeTranscriptArrivals(transcriptArrivalStateRef.current, {
      surfaceId: room.decodedId, hydrated: Boolean(room.roomSurface), ids: arrivalMessages.flatMap(messageBoundaryIds),
    }),
    [arrivalMessages, room.decodedId, room.roomSurface],
  );
  useEffect(() => { transcriptArrivalStateRef.current = transcriptArrivalObservation.state; }, [transcriptArrivalObservation.state]);

  const monotonicWindowStateRef = useRef(EMPTY_MONOTONIC_WINDOW_STATE);
  const [compactionEpoch, setCompactionEpoch] = useState(0);
  const monotonicWindow = useMemo(
    () => advanceMonotonicTranscriptWindow(monotonicWindowStateRef.current, {
      roomId: room.decodedId, windowId: store.windowId, rows: foldedMessages, requestedCount: store.visibleMessageCount, compactionEpoch,
    }),
    [compactionEpoch, room.decodedId, foldedMessages, store.windowId, store.visibleMessageCount],
  );
  useLayoutEffect(() => { monotonicWindowStateRef.current = monotonicWindow.state; }, [monotonicWindow.state]);
  useEffect(() => () => { monotonicWindowStateRef.current = EMPTY_MONOTONIC_WINDOW_STATE; }, []);
  const unprojectedMessages = monotonicWindow.rows;

  // Roster & speech lexicon.
  const rosterInputs = useMemo(() => projectRoomRosterInputs(room.roomSurface, conversationIdentities), [conversationIdentities, room.roomSurface]);
  const availableAgents = useStable(rosterInputs.availableAgents, (a, b) => a.length === b.length && a.every((v, i) => shallowEqualRecord(v, b[i]!)));
  const availablePeople = useStable(rosterInputs.availablePeople, sameSelectedMembers);
  const selectedMembers = useStable(rosterInputs.selectedMembers, sameSelectedMembers);
  const personProfiles = useStable(rosterInputs.personProfiles, (a, b) => a.length === b.length && a.every((v, i) => shallowEqualRecord(v, b[i]!)));
  const participantsHydrated = room.roomSurface !== null;
  const roster = useMemo(
    () => deriveRoomRosterDetails({
      userPubkey: room.userPubkey, availablePeople, availableAgents, selectedMembers, personProfiles,
      workspaceRoster: room.workspaceRoster, roomSurface: room.roomSurface, heartbeatPresences: room.heartbeatPresences,
    }),
    [availableAgents, availablePeople, personProfiles, room.heartbeatPresences, room.roomSurface, room.userPubkey, room.workspaceRoster, selectedMembers],
  );
  const agentProfileModelByPubkey = useStable(
    useMemo(() => new Map(
      [...(room.workspaceRoster?.agents ?? []), ...(room.roomSurface?.members ?? [])].flatMap((m) =>
        m.identity.kind === 'agent' && m.model ? [[m.identity.pubkey, m.model] as const] : [],
      ),
    ), [room.workspaceRoster, room.roomSurface?.members]),
    sameMessageRefMap,
  );
  const speechMessageText = useStable(durableMessages.filter((m) => !m.isSystemNotice && !m.deleted).map((m) => m.text), sameElementRefs);
  const speechHints = useCallback(
    () => buildSpeechLexicon({
      roomName: room.resolvedChannelName, parentRoomName: room.roomSurface?.parent?.name,
      repositoryName: room.roomSurface?.repository?.name,
      memberNames: selectedMembers.map((m) => m.identity.displayName),
      memberHandles: selectedMembers.map((m) => m.identity.handle),
      messages: speechMessageText,
    }),
    [room.resolvedChannelName, room.roomSurface?.parent?.name, room.roomSurface?.repository?.name, selectedMembers, speechMessageText],
  );
  const memberManagement = roomMemberManagementState({
    isDirectMessage: room.isDirectMessage, participantsHydrated, pickerRequested: room.participantPickerVisible,
  });

  // Optimistic row mutations & transcript projection.
  const [optimisticReactions, setOptimisticReactions] = useState<Record<string, ChatDisplayMessage['reactions']>>({});
  const optimisticReactionsRef = useRef(optimisticReactions);
  optimisticReactionsRef.current = optimisticReactions;
  const [optimisticDeletes, setOptimisticDeletes] = useState<Record<string, true>>({});
  const agentTurnMarkers = useMemo(() => room.roomSurface?.latestAgentTurns ?? [], [room.roomSurface?.latestAgentTurns]);
  const activeAgentTurns = useStable(useMemo(() => agentTurnMarkers.filter(isAgentTurnActive), [agentTurnMarkers]), sameElementRefs);
  const activeAgentTurn = activeAgentTurns[0];

  const visibleMessages = useMemo(
    () => projectActiveTurnStream(unprojectedMessages, activeAgentTurns, room.isArchived).map((message) => {
      const id = message.relayId ?? message.id;
      if (optimisticDeletes[id]) return { ...message, text: 'Deleting message…', deleted: true, isSystemNotice: true, systemEvent: undefined };
      const reactions = optimisticReactions[id];
      return reactions ? { ...message, reactions } : message;
    }),
    [activeAgentTurns, optimisticDeletes, optimisticReactions, room.isArchived, unprojectedMessages],
  );
  const transcriptMessages = visibleMessages;
  const transcriptMessagesRef = useRef(transcriptMessages);
  transcriptMessagesRef.current = transcriptMessages;
  const chronologicalMessagesRef = useRef(visibleMessages);
  chronologicalMessagesRef.current = visibleMessages;

  const continuedAttributionIds = useStable(
    useMemo(() => new Set(continuedSpeakerIds(visibleMessages.map((m) => ({
      id: m.id, speaker: ledgerSpeakerKey(m, knownAgentPubkeysFor(roster.agentByPubkey)),
      isMachine: m.isAgentActivity, hasReplyReference: Boolean(m.replyToId),
    })))), [roster.agentByPubkey, visibleMessages]),
    sameStringSet,
  );
  const rawIndexes = useMemo(() => buildMessageIndexes(combinedMessages, visibleMessages), [combinedMessages, visibleMessages]);
  const visibleMessageById = useStable(rawIndexes.byId, sameMessageRefMap);
  const answerByMessageId = useStable(rawIndexes.answers, sameRecordValueMap);
  const immediatelyPrecedingVisibleMessageById = useStable(rawIndexes.preceding, sameMessageRefMap);
  const bylineOpeners = useStable(useMemo(() => transcriptBylineOpeners(visibleMessages), [visibleMessages]), sameStringSet);
  const { pendingCornerRequest, pendingTargetBranchProposal } = useMemo(
    () => derivePendingRequests(combinedMessages, room.roomRepository),
    [combinedMessages, room.roomRepository],
  );

  // Header & Thread header (Header B).
  const header = useMemo(
    () => deriveChatHeader(room, roster.personProfileByPubkey, roster.agentByPubkey),
    [roster.agentByPubkey, roster.personProfileByPubkey, room],
  );
  const cornerHeaderSource = useCornerHeaderItem(room.isCorner ? (room.parentChannelId ?? undefined) : undefined, room.decodedId, room.isArchived, room.roomClient);
  const cornerAgentPubkey = useMemo(
    () => resolveCornerViewAgentPubkey(unprojectedMessages, (pk) => roster.agentByPubkey.has(pk), room.roomSurface?.cornerOpenerAgentId),
    [roster.agentByPubkey, room.roomSurface?.cornerOpenerAgentId, unprojectedMessages],
  );
  const cornerOwnerDisplay = cornerAgentPubkey
    ? resolvePendingAgentDisplay(cornerAgentPubkey, roster.agentByPubkey.get(cornerAgentPubkey), participantsHydrated)
    : undefined;
  const cornerObjectiveText = useMemo(
    () => cornerObjectiveItems({ ...(room.cornerTask ? { task: room.cornerTask } : {}), ...(room.resolvedChannelName ? { cornerName: room.resolvedChannelName } : {}) }).join(' '),
    [room.cornerTask, room.resolvedChannelName],
  );
  const hasCornerBrief = Boolean(room.roomSurface?.cornerBrief);
  const openCurrentBrief = useMemo(
    () => (hasCornerBrief ? () => openPlace({ kind: 'brief', roomId: room.decodedId }, room.isDesktop) : undefined),
    [hasCornerBrief, room.decodedId, room.isDesktop],
  );

  const recordedWorkItem = useRecordedWorkItem(room.roomSurface?.room.workspaceId, room.notificationMessageId ?? room.notificationTarget);
  const cornersRecord = useRoomCornerRecord(room.isCorner ? room.parentChannelId : undefined);
  const openingCornerRow = cornersRecord ? findRoomCornerRow(cornersRecord, room.decodedId) : undefined;
  const openingCornerSummary = cornersRecord?.summary?.openCorners.find((c) => c.id === room.decodedId);
  const threadVisibility = useTitleBlockVisibility(room.isCorner, store.positions);
  const cachedThreadState = cornerHeaderSource?.state ?? openingCornerRow?.state ?? openingCornerSummary?.state;
  const threadReason = openingCornerRow?.reason ?? openingCornerSummary?.reason;
  const { activityState, workingAgentName } = useMemo(
    () => resolveThreadActivity({
      roomSurface: room.roomSurface, isArchived: room.isArchived, cachedState: cachedThreadState,
      cachedWorkingAgentName: openingCornerRow?.workingAgentName ?? openingCornerSummary?.workingAgentName,
      threadReason, openingAgentPubkey: openingCornerRow?.agent?.pubkey,
      headerReviewerAgentId: cornersRecord?.header?.room.reviewerAgentId,
      conversationIdentities, agentByPubkey: roster.agentByPubkey,
    }),
    [cachedThreadState, conversationIdentities, cornersRecord?.header?.room.reviewerAgentId, openingCornerRow?.agent?.pubkey, openingCornerRow?.workingAgentName, openingCornerSummary?.workingAgentName, room.isArchived, room.roomSurface, roster.agentByPubkey, threadReason],
  );
  const threadHeaderData = useMemo(
    () => buildThreadHeaderData({
      isCorner: room.isCorner, roomSurface: room.roomSurface, decodedId: room.decodedId,
      resolvedChannelName: room.resolvedChannelName, isArchived: room.isArchived, cornerObjectiveText,
      cachedState: cachedThreadState, threadReason,
      parentName: room.roomSurface?.parent?.name ?? cornersRecord?.header?.room.name ?? null,
      openingName: openingCornerRow?.corner.name ?? openingCornerSummary?.name ?? null,
      recordedWorkItem, activityState, workingAgentName,
    }),
    [activityState, cachedThreadState, cornerObjectiveText, cornersRecord?.header?.room.name, openingCornerRow?.corner.name, openingCornerSummary?.name, recordedWorkItem, room.decodedId, room.isArchived, room.isCorner, room.resolvedChannelName, room.roomSurface, threadReason, workingAgentName],
  );
  const prUrl = room.roomSurface?.cornerLifecycle?.pr?.url;
  const openPr = useMemo(
    () => prUrl ? () => void openExternalUrl(prUrl).catch(() => Modal.alert('Could not open pull request', 'Open the PR from GitHub instead.')) : undefined,
    [prUrl],
  );
  const { blockRef, onBlockLayout } = threadVisibility;
  const threadTitleBlock = useMemo(
    () => threadHeaderData ? <ThreadTitleBlock h={threadHeaderData} openBrief={openCurrentBrief} openPr={openPr} inset={false} blockRef={blockRef} onBlockLayout={onBlockLayout} /> : null,
    [blockRef, onBlockLayout, openCurrentBrief, openPr, threadHeaderData],
  );
  const threadExpandedBlock = useMemo(
    () => threadHeaderData && threadVisibility.expanded ? <ThreadTitleBlock h={threadHeaderData} openBrief={openCurrentBrief} openPr={openPr} /> : null,
    [openCurrentBrief, openPr, threadHeaderData, threadVisibility.expanded],
  );

  // Turn confirmation, stop-turn, settled status, and presence aging timer.
  const { pendingAck, setPendingAck, receivedSteer, setReceivedSteer } = useSendConfirmationState();
  useSendConfirmationReceipts(pendingAck, setPendingAck, receivedSteer, setReceivedSteer, agentTurnMarkers, activeAgentTurn);
  const composerAck = useMemo<ComposerAckPresentation | null>(
    () => selectComposerAckPresentation({
      isCorner: room.isCorner, activeTurns: agentTurnMarkers.filter(isAgentTurnActive),
      viewerCanSend: room.roomSurface?.viewer.permissions.send,
      ...(activeAgentTurn?.agentPubkey ? { activeTurnPubkey: activeAgentTurn.agentPubkey } : {}),
      ...(activeAgentTurn ? {
        activeTurnGenerationId: activeAgentTurn.generationId,
        activeTurnStartedAt: activeAgentTurn.startedAt ?? activeAgentTurn.createdAt,
        activeTurnRequestId: activeAgentTurn.requestId, activeTurnAgentPubkey: activeAgentTurn.agentPubkey,
        ...(activeAgentTurn.requestedBy ? { activeTurnRequestedBy: activeAgentTurn.requestedBy } : {}),
      } : {}),
      ...(room.viewerPubkey ? { viewerPubkey: room.viewerPubkey } : {}),
      ...(pendingAck ? { pendingAckSentAt: pendingAck.sentAt, externalHandles: pendingAck.externalHandles } : {}),
      ...(receivedSteer ? { receivedSteer } : {}),
      now: pendingAck?.sentAt ?? Date.now(), conversationIdentities, agentsByPubkey: roster.agentByPubkey,
    }),
    [activeAgentTurn, agentTurnMarkers, conversationIdentities, pendingAck, receivedSteer, room.isCorner, room.roomSurface?.viewer.permissions.send, room.viewerPubkey, roster.agentByPubkey],
  );
  const [stoppingTurn, setStoppingTurn] = useState<{ agentPubkey: string; requestId: string; confirmed: boolean } | null>(null);
  const handleStopTurn = useCallback(async (stop: { agentPubkey: string; requestId: string }) => {
    setStoppingTurn({ ...stop, confirmed: false });
    const stopped = await requestAgentTurnStop(room.decodedId, stop, room.readRoom);
    if (stopped) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      setStoppingTurn((c) => (c?.requestId === stop.requestId && c.agentPubkey === stop.agentPubkey ? { ...c, confirmed: true } : c));
      return true;
    }
    setStoppingTurn((c) => (c?.requestId === stop.requestId && c.agentPubkey === stop.agentPubkey ? null : c));
    return false;
  }, [room.decodedId, room.readRoom]);
  const stoppingTurnStillActive = Boolean(stoppingTurn && (
    (activeAgentTurn?.requestId === stoppingTurn.requestId && activeAgentTurn.agentPubkey === stoppingTurn.agentPubkey) ||
    agentTurnMarkers.some((t) => isAgentTurnActive(t) && t.requestId === stoppingTurn.requestId && t.agentPubkey === stoppingTurn.agentPubkey)
  ));
  useEffect(() => { if (stoppingTurn && !stoppingTurnStillActive) setStoppingTurn(null); }, [stoppingTurn, stoppingTurnStillActive]);
  useEffect(() => {
    if (!stoppingTurn?.confirmed || !stoppingTurnStillActive) return;
    let cancelled = false;
    const target = { agentPubkey: stoppingTurn.agentPubkey, requestId: stoppingTurn.requestId };
    const timer = setTimeout(() => {
      void Promise.resolve().then(() => room.readRoom()).catch(() => undefined).finally(() => {
        if (!cancelled) setStoppingTurn((c) => (c?.requestId === target.requestId && c.agentPubkey === target.agentPubkey ? null : c));
      });
    }, 2_000);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [stoppingTurn, stoppingTurnStillActive, room.readRoom]);
  const stoppingThisTurn = Boolean(stoppingTurn && composerAck?.stop && stoppingTurn.requestId === composerAck.stop.requestId && stoppingTurn.agentPubkey === composerAck.stop.agentPubkey);

  const [settledTurn, setSettledTurn] = useState<{ line: string } | null>(null);
  const lastActiveTurnRef = useRef<{ requestId: string; agentPubkey: string; startedAt: number; verb: TurnVerb } | null>(null);
  useEffect(() => {
    if (activeAgentTurn) {
      if (composerAck?.verb) {
        lastActiveTurnRef.current = {
          requestId: activeAgentTurn.requestId, agentPubkey: activeAgentTurn.agentPubkey,
          startedAt: (activeAgentTurn.startedAt ?? activeAgentTurn.createdAt) * 1_000, verb: composerAck.verb,
        };
      }
      setSettledTurn(null);
      return;
    }
    const last = lastActiveTurnRef.current;
    if (!last) return;
    const line = findSettledTurnLine(last, agentTurnMarkers);
    if (!line) return;
    lastActiveTurnRef.current = null;
    setSettledTurn({ line });
  }, [activeAgentTurn, agentTurnMarkers, composerAck]);
  useEffect(() => {
    if (!settledTurn) return;
    const timer = setTimeout(() => setSettledTurn(null), 6_000);
    return () => clearTimeout(timer);
  }, [settledTurn]);
  useEffect(() => {
    const now = Date.now();
    const deadline = nextAgentPresenceTransitionAt(roster.agentPresences, now);
    if (deadline === undefined) return;
    const timer = setTimeout(() => room.setPresenceNow(Date.now()), Math.max(1, deadline - now + 1));
    return () => clearTimeout(timer);
  }, [roster.agentPresences, agentTurnMarkers, room.presenceNow, room.setPresenceNow]);

  // History paging & status chrome.
  const loadOlderTranscriptMessages = useCallback(
    () => store.loadOlder(visibleTranscriptWindow(foldedMessages, Number.MAX_SAFE_INTEGER).length),
    [foldedMessages, store.loadOlder],
  );
  const loadOlderTranscriptIfReaderAsked = useCallback(() => {
    if (room.allowOlderHistoryRef.current) loadOlderTranscriptMessages();
  }, [loadOlderTranscriptMessages, room.allowOlderHistoryRef]);
  const forwardStatusLine =
    store.jump?.status === 'missing' ? <LedgerHistoryLine text="That message is no longer available" />
    : store.newerStatus === 'loading' ? <LedgerHistoryLine text="Loading later messages…" /> : null;
  const transcriptForwardLine = room.isCorner
    ? <><TranscriptLine><WorkflowRunCard roomId={room.decodedId} /></TranscriptLine>{forwardStatusLine}</>
    : forwardStatusLine;
  const transcriptHistoryLine = store.status === 'loading' ? <LedgerHistoryLine text="Loading earlier messages…" /> : null;

  // Platform scroll & landing state machines (ONE phone, ONE desktop/web).
  const [arrivalFlashMessageId, raiseArrivalFlash] = useTransientFlashId();
  const [sourceLandingFlashMessageId, raiseSourceLandingFlash] = useTransientFlashId();
  const sourceJumpSequenceRef = useRef(0);
  const handleOpenMessageSource = useCallback((roomId: string, messageId: string) => {
    sourceJumpSequenceRef.current += 1;
    router.navigate(messageJumpHref(roomId, messageId, `message-source:${sourceJumpSequenceRef.current}`));
  }, []);

  const transcriptWindowIdRef = useRef(store.windowId);
  transcriptWindowIdRef.current = store.windowId;
  const sendPreviewRef = useRef(room.sendPreview);
  sendPreviewRef.current = room.sendPreview;
  const phoneRowKey = useCallback((rowId: string) => `${transcriptWindowIdRef.current}:${sendPreviewRef.current.key(rowId)}`, []);

  const activeControllerRef = useRef<ReturnType<typeof useDesktopTranscriptScroll>['controller'] | null>(null);
  const newestTranscriptMessageId = newestTranscriptRowId(visibleMessages);
  const newestArrivalMessageId = anchoredSegmentActive ? newestTranscriptRowId(arrivalMessages) : newestTranscriptMessageId;
  const {
    discVisible: newestJumpDiscShown, badgeCount: newMessageBadgeCount,
    hasObservedVisibility: newMessageHasObservedVisibility, observeVisibleMessages, observeTailPinned,
  } = useNewMessageControl({
    unreadLine, roomId: room.decodedId, queueableMessages: arrivalMessages,
    arrivingIds: transcriptArrivalObservation.arrivingIds, newestMessageId: newestArrivalMessageId,
    isPinnedToTail: () => !anchoredSegmentActive && Boolean(activeControllerRef.current?.isPinnedToTail()),
  });

  const messageAnchorIdRef = useRef(room.messageAnchorId);
  messageAnchorIdRef.current = room.messageAnchorId;
  const observeVisibleTranscriptMessages = useCallback(
    ({ viewableItems }: { viewableItems: ViewToken<ChatDisplayMessage>[] }) => {
      const visibleRows = viewableItems.filter((t) => t.isViewable).map((t) => t.item);
      const sourceId = messageAnchorIdRef.current;
      if (sourceId && visibleRows.some((r) => messageBoundaryIds(r).includes(sourceId))) {
        console.info(`[TRANSCRIPT TARGET VISIBLE] ${sourceId}`);
      }
      observeArtifactRows(room.decodedId, visibleRows.flatMap(messageBoundaryIds));
      store.positions.observeVisibleRows(visibleRows);
      observeVisibleMessages(visibleRows);
      room.advanceReadCursor(chronologicalMessagesRef.current, visibleRows);
      activeControllerRef.current?.observeVisibleRows(visibleRows);
    },
    [observeVisibleMessages, room.advanceReadCursor, room.decodedId, store.positions],
  );

  const sharedScrollProps = {
    decodedId: room.decodedId, firstUnreadMessageId: room.firstUnreadMessageId, messageAnchorId: room.messageAnchorId,
    notificationMessageId: room.notificationMessageId, notificationResponseId: room.notificationResponseId,
    notificationTarget: room.notificationTarget, transcriptMessages, transcriptMessagesRef, foldedMessages,
    transcriptHostIdsRef, transcriptJump: store.jump, transcriptFillStatus: store.fillStatus,
    visibleMessageCount: store.visibleMessageCount, anchoredSegmentActive, roomClient: room.roomClient,
    cacheViewerPubkey: room.cacheViewerPubkey, roomSurface: room.roomSurface, jumpToTranscriptMessage: store.jumpTo,
    loadLatestTranscriptMessages: store.loadLatest, loadOlderTranscriptMessages, revealTranscriptThrough: store.revealThrough,
    endTranscriptJump: store.endJump, fillTranscript: store.fill, liveDraftStore: room.liveDraftStore,
    voiceCallId: room.voice.call?.id ?? null, observeTailPinned, raiseSourceLandingFlash, raiseArrivalFlash,
    tailPinThreshold: TAIL_PIN_THRESHOLD,
  };
  const phoneScroll = usePhoneTranscriptScroll({
    ...sharedScrollProps, enabled: !desktopTranscript, transcriptHistoryStatus: store.status, firstRenderRows: PHONE_FIRST_RENDER_ROWS,
  });
  const desktopScroll = useDesktopTranscriptScroll({
    ...sharedScrollProps, enabled: desktopTranscript, transcriptNewerStatus: store.newerStatus,
    newMessageHasObservedVisibility, loadNewerTranscriptMessages: store.loadNewer,
    observeVisibleTranscriptMessages, landingFlashesArrival,
  });
  const scrollController = desktopTranscript ? desktopScroll.controller : phoneScroll.controller;
  activeControllerRef.current = scrollController;

  // High-water idle compaction (200 -> 60 rows once idle at tail).
  useEffect(() => {
    if (anchoredSegmentActive || unprojectedMessages.length < TRANSCRIPT_WINDOW_HIGH_WATER) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const isIdleAtTail = () =>
      scrollController.isIdleAtTail ? scrollController.isIdleAtTail()
        : Boolean(scrollController.isPinnedToTail?.()) && !scrollController.isUserDragging?.() &&
          !scrollController.isLanding?.() && !scrollController.isHoldingLanding?.();
    const syncTimer = () => {
      if (timer !== null) { clearTimeout(timer); timer = null; }
      if (!isIdleAtTail()) return;
      timer = setTimeout(() => {
        timer = null;
        if (!isIdleAtTail()) return;
        store.compactVisibleCount?.(TRANSCRIPT_WINDOW_COMPACT_TARGET);
        setCompactionEpoch((e) => e + 1);
      }, TRANSCRIPT_COMPACT_IDLE_MS);
    };
    syncTimer();
    const unsubscribe = scrollController.subscribeState?.(syncTimer);
    return () => { unsubscribe?.(); if (timer !== null) clearTimeout(timer); };
  }, [anchoredSegmentActive, foldedMessages, room.decodedId, scrollController, store.compactVisibleCount, store.windowId, unprojectedMessages.length]);

  useFocusEffect(
    useCallback(() => {
      if (anchoredSegmentActive || !room.isFocused()) return;
      const chronological = chronologicalMessagesRef.current;
      const report = pinnedTailReadReport(chronological, {
        pinnedToTail: scrollController.isPinnedToTail(), landing: scrollController.isLanding(),
        hasObservedVisibility: newMessageHasObservedVisibility,
      });
      if (report.length) room.advanceReadCursor(chronological, report);
    }, [anchoredSegmentActive, newMessageHasObservedVisibility, newestTranscriptMessageId, room.advanceReadCursor, room.isFocused, scrollController, visibleMessages]),
  );

  const handleOpenCode = useArtifactReturn({
    transcriptMessages, residentMessages: combinedMessages, onReveal: store.revealThrough,
    onScroll: useCallback((index: number) => {
      const messageId = transcriptMessagesRef.current[index]?.id;
      if (messageId) scrollController.request({ kind: 'message', messageId, align: 'center', jump: false });
    }, [scrollController]),
  });
  const landAtNewestMessage = useCallback(() => { store.loadLatest(); scrollController.request({ kind: 'newest' }); }, [scrollController, store.loadLatest]);
  const landAtOwnSend = useCallback((messageId: string) => {
    store.loadLatest();
    scrollController.request(desktopTranscript ? { kind: 'newest', untilRowId: messageId } : { kind: 'newest' });
  }, [desktopTranscript, scrollController, store.loadLatest]);
  const dismissComposerKeyboard = useCallback(() => Keyboard.dismiss(), []);

  return {
    desktopTranscript, transcriptMessages, visibleMessages, combinedMessages, unprojectedMessages,
    chronologicalMessagesRef, transcriptPositions: store.positions, anchoredSegmentActive,
    firstNewMessageId, continuedAttributionIds, bylineOpeners, answerByMessageId,
    visibleMessageById, immediatelyPrecedingVisibleMessageById, pendingCornerRequest,
    pendingTargetBranchProposal, openCurrentBrief, transcriptHistoryLine, transcriptForwardLine,
    loadOlderTranscriptMessages, loadOlderTranscriptIfReaderAsked,
    loadNewerTranscriptMessages: store.loadNewer, addMessages, reconcileOptimistic,
    removeOptimistic, optimisticReactionsRef, setOptimisticReactions, setOptimisticDeletes,
    ...roster, agentProfileModelByPubkey, speechHints, participantsHydrated, memberManagement,
    cornerOwnerDisplay, ...header,
    threadHeader: {
      thread: threadHeaderData, collapsed: threadVisibility.collapsed, expandedBlock: threadExpandedBlock,
      expand: threadVisibility.expand, barRef: threadVisibility.barRef,
      onBarLayout: threadVisibility.onBarLayout, titleBlock: threadTitleBlock,
    },
    setPendingAck, setReceivedSteer, activeAgentTurn, composerAck, settledTurn, stoppingThisTurn,
    handleStopTurn, scrollController, phoneOpeningLanding: phoneScroll.opening,
    landing: phoneScroll.landing, observePhoneTailOffset: phoneScroll.observePhoneTailOffset,
    flatListRef: phoneScroll.flatListRef, phoneRowKey,
    phoneContentHeightRef: phoneScroll.phoneContentHeightRef,
    phoneScrollOffsetRef: phoneScroll.phoneScrollOffsetRef,
    phoneListHeightRef: phoneScroll.phoneListHeightRef,
    phoneUnderfill: phoneScroll.phoneUnderfill,
    detachedFillMeasuredRef: phoneScroll.detachedFillMeasuredRef,
    newMessageBadgeCount, newestJumpDiscShown,
    setDesktopScrollNode: desktopScroll.setScrollNode,
    setDesktopContentNode: desktopScroll.setContentNode,
    getDesktopRowRefCallback: desktopScroll.getRowRefCallback,
    handleDesktopScroll: desktopScroll.handleScroll,
    observeVisibleTranscriptMessages, handleOpenCode, handleOpenMessageSource,
    arrivalFlashMessageId, sourceLandingFlashMessageId, landAtNewestMessage, landAtOwnSend,
    dismissComposerKeyboard,
  };
}

export type ChatWindowOwner = ReturnType<typeof useChatWindowOwner>;
