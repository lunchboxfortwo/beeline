import { ROOM_VIEW_MESSAGE_LIMIT } from '@beeline/api-contract/phone';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Keyboard, Platform, type ViewToken } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { router } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { Modal } from '@/modal';
import { openExternalUrl } from '@/utils/open-external-url';
import { openPlace } from '@/ui/shell/panel';
import {
  conversationIdentityByPubkey,
  mergeDisplayPages, type ChatDisplayMessage,
} from '@/buzz/room-view-presentation';
import { cornerObjectiveItems } from '@/buzz/corner-context';
import { useStore } from 'zustand';
import { createRoomTranscriptStore, displayOutboxMessages } from '@/buzz/room-transcript-store';
import { draftReceiptsFor, indexDraftReceipts, liveDraftMessages, projectActiveTurnStream, sameDraftSlots, sameStreamTurns } from '@/buzz/live-turn-stream';
import { createTranscriptRowFolder, useRoomMessageStore } from '@/buzz/room-message-store';
import { useTranscriptContentEdits } from '@/buzz/transcript-content-edits';
import type { RoomPageEdits } from '@/buzz/room-message-pages';
import { useRoomMessageRecords } from '@/buzz/room-store';
import { rendersTranscriptRow } from '@/buzz/transcript-presentation';
import { EMPTY_TRANSCRIPT_ARRIVAL_STATE, observeTranscriptArrivals } from '@/buzz/transcript-motion';
import { messageBoundaryIds, newestTranscriptRowId } from '@/buzz/room-new-message-boundary';
import { useNewMessageControl } from '@/buzz/use-new-message-control';
import { observeArtifactRows } from '@/buzz/artifact-viewport';
import { arrivalFlashTiming } from '@/buzz/room-arrival-flash';
import { newestCountableMessage, pinnedTailReadReport } from '@/buzz/read-cursor-advance';
import { useArtifactReturn } from '@/buzz/use-artifact-return';
import { continuedSpeakerIds, ledgerSpeakerKey } from '@/buzz/ledger-attribution';
import { transcriptBylineOpeners } from '@/buzz/message-dates';
import { selectComposerAckPresentation, type ComposerAckPresentation } from '@/buzz/room-indicators';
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
import { usePhoneTranscriptScroll } from '@/buzz/use-transcript-navigation';
import { useDesktopTranscriptScroll } from '@/buzz/desktop-transcript-scroll';
import { TranscriptLine } from '@/ui/screens/transcript/TranscriptLine';
import { WorkflowRunCard } from '@/ui/screens/transcript/cards/WorkflowRunCard';
import { LedgerHistoryLine } from '@/components/buzz/Ledger';
import { ThreadTitleBlock } from '@/ui/screens/thread/ThreadHeader';
import { useTitleBlockVisibility } from '@/ui/screens/thread/useTitleBlockVisibility';
import {
  TAIL_PIN_THRESHOLD, knownAgentPubkeysFor,
} from './chat-surface-values';
import type { RoomSurfaceSessionBindings } from './useRoomSurfaceSession';
import { useSendConfirmationReceipts, useSendConfirmationState } from './send-confirmation';
import { requestAgentTurnStop } from './stop-agent-turn';
import {
  buildMessageIndexes, buildThreadHeaderData, deriveChatHeader, derivePendingRequests,
  deriveRoomRosterDetails, projectRoomRosterInputs, resolveThreadActivity,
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

const noLiveMessages: ChatDisplayMessage[] = [];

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
  const {
    decodedId, isCorner, isArchived, isDirectMessage, isDesktop,
    roomSurface, roomClient, cacheViewerPubkey, userPubkey, viewerPubkey, parentChannelId,
    roomRepository, outbox, readRoom, resolvedChannelName,
    messageAnchorId, notificationMessageId, notificationResponseId,
    advanceReadCursor, isFocused,
  } = room;
  const desktopTranscript = Platform.OS === 'web';
  const store = useRoomMessageStore({
    roomId: decodedId,
    tailMessages: roomSurface?.room.id === decodedId ? roomSurface.messages : undefined,
    roomClient,
    enabled: Boolean(cacheViewerPubkey),
  });
  const contentEdits = useRef<RoomPageEdits | null>(null);
  const [tailRows, historyRows] = useRoomMessageRecords(room.messageRecordScope, decodedId, [
    room.serverTailRows, store.rows,
  ], contentEdits);
  const receipts = useMemo(() => indexDraftReceipts([tailRows, historyRows]), [tailRows, historyRows]);
  const hydrated = Boolean(roomSurface);
  const turns = roomSurface?.latestAgentTurns;
  const currentDrafts = useMemo<ChatDisplayMessage[]>(
    () => turns && room.liveOverlays?.length ? liveDraftMessages(room.liveOverlays, draftReceiptsFor(room.liveOverlays, receipts), turns) : noLiveMessages,
    [receipts, room.liveOverlays, turns],
  );
  const liveMessages = useStable(currentDrafts, sameDraftSlots);
  const scope = useMemo(() => ({ store: createRoomTranscriptStore(), mounted: false }), [
    room.messageRecordScope, cacheViewerPubkey, decodedId,
  ]);
  const transcriptStore = scope.store;
  const source = useMemo(() => transcriptStore.prepareMessages([historyRows, tailRows], cacheViewerPubkey),
    [transcriptStore, historyRows, tailRows, cacheViewerPubkey]);
  const durableRows = source.durableMessages;
  const durableMessages = useMemo(() => mergeDisplayPages(durableRows, liveMessages), [durableRows, liveMessages]);
  const pendingById = useStore(transcriptStore, state => state.pendingById);
  const { append: addMessages, remove: removeOptimistic, reconcile: reconcileOptimistic, clear: clearOptimistic } = transcriptStore;

  bindingsRef.current = {
    resetTranscript: () => { store.reset(); clearOptimistic(); },
    restoreOutboxMessages: addMessages,
    dismissOptimisticMessage: removeOptimistic,
    observeRoomSurface: () => undefined,
  };
  useLayoutEffect(() => {
    const records = outbox.current()?.list() ?? [];
    if (records.length && userPubkey) addMessages(displayOutboxMessages(records, userPubkey));
  }, [addMessages, outbox, userPubkey]);

  const combinedMessages = useMemo(
    () => pendingById.size ? mergeDisplayPages([...pendingById.values()], durableMessages) : durableMessages,
    [durableMessages, pendingById],
  );
  const conversationIdentities = useStable(
    useMemo(() => conversationIdentityByPubkey(roomSurface?.members ?? [], combinedMessages), [combinedMessages, roomSurface?.members]),
    sameRecordValueMap,
  );
  const foldRoomRows = useMemo(createTranscriptRowFolder, [decodedId, room.messageRecordScope]);
  const foldedTranscript = useMemo(() => foldRoomRows(combinedMessages), [combinedMessages, foldRoomRows]);
  const foldedMessages = foldedTranscript.rows;
  const transcriptHostIdsRef = useRef(foldedTranscript.hostIds);
  transcriptHostIdsRef.current = foldedTranscript.hostIds;

  const arrivalMessages = foldedMessages;
  const transcriptArrivalStateRef = useRef(EMPTY_TRANSCRIPT_ARRIVAL_STATE);
  const transcriptArrivalObservation = useMemo(
    () => observeTranscriptArrivals(transcriptArrivalStateRef.current, {
      surfaceId: decodedId, hydrated, ids: arrivalMessages.flatMap(messageBoundaryIds),
    }),
    [arrivalMessages, decodedId, hydrated],
  );
  useEffect(() => { transcriptArrivalStateRef.current = transcriptArrivalObservation.state; }, [transcriptArrivalObservation.state]);

  const unprojectedMessages = useMemo(() => foldedMessages.filter(rendersTranscriptRow), [foldedMessages]);

  // Roster & speech lexicon.
  const rosterInputs = useMemo(() => projectRoomRosterInputs(roomSurface, conversationIdentities), [conversationIdentities, roomSurface]);
  const availableAgents = useStable(rosterInputs.availableAgents, (a, b) => a.length === b.length && a.every((v, i) => shallowEqualRecord(v, b[i]!)));
  const availablePeople = useStable(rosterInputs.availablePeople, sameSelectedMembers);
  const selectedMembers = useStable(rosterInputs.selectedMembers, sameSelectedMembers);
  const personProfiles = useStable(rosterInputs.personProfiles, (a, b) => a.length === b.length && a.every((v, i) => shallowEqualRecord(v, b[i]!)));
  const participantsHydrated = roomSurface !== null;
  const roster = useMemo(
    () => deriveRoomRosterDetails({
      userPubkey, availablePeople, availableAgents, selectedMembers, personProfiles,
      workspaceRoster: room.workspaceRoster, roomSurface, heartbeatPresences: room.heartbeatPresences,
    }),
    [availableAgents, availablePeople, personProfiles, room.heartbeatPresences, roomSurface, userPubkey, room.workspaceRoster, selectedMembers],
  );
  const agentProfileModelByPubkey = useStable(
    useMemo(() => new Map(
      [...(room.workspaceRoster?.agents ?? []), ...(roomSurface?.members ?? [])].flatMap((m) =>
        m.identity.kind === 'agent' && m.model ? [[m.identity.pubkey, m.model] as const] : [],
      ),
    ), [room.workspaceRoster, roomSurface?.members]),
    sameMessageRefMap,
  );
  const speechHints = useCallback(
    () => buildSpeechLexicon({
      roomName: resolvedChannelName, parentRoomName: roomSurface?.parent?.name,
      repositoryName: roomSurface?.repository?.name,
      memberNames: selectedMembers.map((m) => m.identity.displayName),
      memberHandles: selectedMembers.map((m) => m.identity.handle),
      messages: durableMessages.filter(message => !message.isSystemNotice && !message.deleted).map(message => message.text),
    }),
    [resolvedChannelName, roomSurface?.parent?.name, roomSurface?.repository?.name, selectedMembers, durableMessages],
  );
  const memberManagement = roomMemberManagementState({
    isDirectMessage, participantsHydrated, pickerRequested: room.participantPickerVisible,
  });

  // Optimistic row mutations & transcript projection.
  const [optimisticReactions, setOptimisticReactions] = useState<Record<string, ChatDisplayMessage['reactions']>>({});
  const optimisticReactionsRef = useRef(optimisticReactions);
  optimisticReactionsRef.current = optimisticReactions;
  const [optimisticDeletes, setOptimisticDeletes] = useState<Record<string, true>>({});
  const agentTurnMarkers = useMemo(() => roomSurface?.latestAgentTurns ?? [], [roomSurface?.latestAgentTurns]);
  const activeAgentTurns = useStable(useMemo(() => agentTurnMarkers.filter(isAgentTurnActive), [agentTurnMarkers]), sameElementRefs);
  const activeAgentTurn = activeAgentTurns[0];
  const streamTurns = useStable(activeAgentTurns, sameStreamTurns);

  const visibleMessages = useMemo(
    () => projectActiveTurnStream(unprojectedMessages, streamTurns, isArchived).map((message) => {
      const id = message.relayId ?? message.id;
      if (optimisticDeletes[id]) return { ...message, text: 'Deleting message…', deleted: true, isSystemNotice: true, systemEvent: undefined };
      const reactions = optimisticReactions[id];
      return reactions ? { ...message, reactions } : message;
    }),
    [streamTurns, optimisticDeletes, optimisticReactions, isArchived, unprojectedMessages],
  );
  const transcriptMessages = visibleMessages;
  const transcriptMessagesRef = useRef(transcriptMessages);
  transcriptMessagesRef.current = transcriptMessages;
  const chronologicalMessagesRef = useRef(visibleMessages);
  chronologicalMessagesRef.current = visibleMessages;

  const knownAgents = useStable(useMemo(() => knownAgentPubkeysFor(roster.agentByPubkey), [roster.agentByPubkey]), sameStringSet);
  const continuedAttributionIds = useStable(
    useMemo(() => new Set(continuedSpeakerIds(visibleMessages.map((m) => ({
      id: m.id, speaker: ledgerSpeakerKey(m, knownAgents),
      isMachine: m.isAgentActivity, hasReplyReference: Boolean(m.replyToId),
    })))), [knownAgents, visibleMessages]),
    sameStringSet,
  );
  // An agent reply first shown at a page seam keeps its reference when the
  // previous page arrives. Dropping the line then would move the reading row.
  const seamReplies = useMemo(() => new Set<string>(), [decodedId]);
  const rawIndexes = useMemo(() => {
    const indexes = buildMessageIndexes(combinedMessages, visibleMessages);
    const first = visibleMessages.find(row => !row.isAgentActivity && !row.isAgentDraft && !row.isAgentLiveTurn);
    if (first?.replyToId && !indexes.preceding.has(first.id) && store.status !== 'complete') seamReplies.add(first.id);
    for (const id of seamReplies) indexes.preceding.delete(id);
    return indexes;
  }, [combinedMessages, visibleMessages, seamReplies, store.status]);
  const visibleMessageById = rawIndexes.byId;
  const answerByMessageId = rawIndexes.answers;
  const immediatelyPrecedingVisibleMessageById = rawIndexes.preceding;
  const contentLists = useMemo(() => [durableRows, durableMessages, combinedMessages, foldedMessages, unprojectedMessages, visibleMessages],
    [durableRows, durableMessages, combinedMessages, foldedMessages, unprojectedMessages, visibleMessages]);
  useTranscriptContentEdits(contentEdits, transcriptStore, cacheViewerPubkey, contentLists, liveMessages, currentDrafts,
    rawIndexes);
  const bylineOpeners = useStable(useMemo(() => transcriptBylineOpeners(visibleMessages), [visibleMessages]), sameStringSet);
  const { pendingCornerRequest, pendingTargetBranchProposal } = useMemo(
    () => derivePendingRequests(combinedMessages, roomRepository),
    [combinedMessages, roomRepository],
  );

  // Header & Thread header (Header B).
  const header = useMemo(
    () => deriveChatHeader(room, roster.personProfileByPubkey, roster.agentByPubkey),
    [roster.agentByPubkey, roster.personProfileByPubkey, room],
  );
  const cornerHeaderSource = useCornerHeaderItem(isCorner ? (parentChannelId ?? undefined) : undefined, decodedId, isArchived, roomClient);
  const cornerAgentPubkey = useMemo(
    () => resolveCornerViewAgentPubkey(unprojectedMessages, (pk) => knownAgents.has(pk), roomSurface?.cornerOpenerAgentId),
    [knownAgents, roomSurface?.cornerOpenerAgentId, unprojectedMessages],
  );
  const cornerOwnerDisplay = cornerAgentPubkey
    ? resolvePendingAgentDisplay(cornerAgentPubkey, roster.agentByPubkey.get(cornerAgentPubkey), participantsHydrated)
    : undefined;
  const cornerObjectiveText = useMemo(
    () => cornerObjectiveItems({ ...(room.cornerTask ? { task: room.cornerTask } : {}), ...(resolvedChannelName ? { cornerName: resolvedChannelName } : {}) }).join(' '),
    [room.cornerTask, resolvedChannelName],
  );
  const hasCornerBrief = Boolean(roomSurface?.hasCornerBrief || roomSurface?.cornerBrief);
  const openCurrentBrief = useMemo(
    () => (hasCornerBrief ? () => openPlace({ kind: 'brief', roomId: decodedId }, isDesktop) : undefined),
    [hasCornerBrief, decodedId, isDesktop],
  );

  const recordedWorkItem = useRecordedWorkItem(roomSurface?.room.workspaceId, notificationMessageId);
  const cornersRecord = useRoomCornerRecord(isCorner ? parentChannelId : undefined);
  const openingCornerRow = cornersRecord ? findRoomCornerRow(cornersRecord, decodedId) : undefined;
  const openingCornerSummary = cornersRecord?.summary?.openCorners.find((c) => c.id === decodedId);
  const cachedThreadState = cornerHeaderSource?.state ?? openingCornerRow?.state ?? openingCornerSummary?.state;
  const threadReason = openingCornerRow?.reason ?? openingCornerSummary?.reason;
  const { activityState, workingAgentName } = useMemo(
    () => resolveThreadActivity({
      roomSurface, isArchived, cachedState: cachedThreadState,
      cachedWorkingAgentName: openingCornerRow?.workingAgentName ?? openingCornerSummary?.workingAgentName,
      threadReason, openingAgentPubkey: openingCornerRow?.agent?.pubkey,
      headerReviewerAgentId: cornersRecord?.header?.room.reviewerAgentId,
      conversationIdentities, agentByPubkey: roster.agentByPubkey,
    }),
    [cachedThreadState, conversationIdentities, cornersRecord?.header?.room.reviewerAgentId, openingCornerRow?.agent?.pubkey, openingCornerRow?.workingAgentName, openingCornerSummary?.workingAgentName, isArchived, roomSurface, roster.agentByPubkey, threadReason],
  );
  const threadHeaderData = useMemo(
    () => buildThreadHeaderData({
      isCorner, roomSurface, decodedId, resolvedChannelName, isArchived, cornerObjectiveText,
      cachedState: cachedThreadState, threadReason,
      parentName: roomSurface?.parent?.name ?? cornersRecord?.header?.room.name ?? null,
      openingName: openingCornerRow?.corner.name ?? openingCornerSummary?.name ?? null,
      recordedWorkItem, activityState, workingAgentName,
    }),
    [activityState, cachedThreadState, cornerObjectiveText, cornersRecord?.header?.room.name, openingCornerRow?.corner.name, openingCornerSummary?.name, recordedWorkItem, decodedId, isArchived, isCorner, resolvedChannelName, roomSurface, threadReason, workingAgentName],
  );
  const prUrl = roomSurface?.cornerLifecycle?.pr?.url;
  const openPr = useMemo(
    () => prUrl ? () => void openExternalUrl(prUrl).catch(() => Modal.alert('Could not open pull request', 'Open the PR from GitHub instead.')) : undefined,
    [prUrl],
  );

  // Turn confirmation, stop-turn, settled status, and presence aging timer.
  const { pendingAck, setPendingAck, receivedSteer, setReceivedSteer } = useSendConfirmationState();
  useSendConfirmationReceipts(pendingAck, setPendingAck, receivedSteer, setReceivedSteer, agentTurnMarkers, activeAgentTurn);
  const composerAck = useMemo<ComposerAckPresentation | null>(
    () => selectComposerAckPresentation({
      isCorner, activeTurns: activeAgentTurns, viewerCanSend: roomSurface?.viewer.permissions.send,
      ...(activeAgentTurn?.agentPubkey ? { activeTurnPubkey: activeAgentTurn.agentPubkey } : {}),
      ...(activeAgentTurn ? {
        activeTurnGenerationId: activeAgentTurn.generationId,
        activeTurnStartedAt: activeAgentTurn.startedAt ?? activeAgentTurn.createdAt,
        activeTurnRequestId: activeAgentTurn.requestId, activeTurnAgentPubkey: activeAgentTurn.agentPubkey,
        ...(activeAgentTurn.requestedBy ? { activeTurnRequestedBy: activeAgentTurn.requestedBy } : {}),
      } : {}),
      ...(viewerPubkey ? { viewerPubkey } : {}),
      ...(pendingAck ? { pendingAckSentAt: pendingAck.sentAt, externalHandles: pendingAck.externalHandles } : {}),
      ...(receivedSteer ? { receivedSteer } : {}),
      now: pendingAck?.sentAt ?? Date.now(), conversationIdentities, agentsByPubkey: roster.agentByPubkey,
    }),
    [activeAgentTurn, activeAgentTurns, conversationIdentities, pendingAck, receivedSteer, isCorner, roomSurface?.viewer.permissions.send, viewerPubkey, roster.agentByPubkey],
  );
  const [stoppingTurn, setStoppingTurn] = useState<{ agentPubkey: string; requestId: string; confirmed: boolean } | null>(null);
  const handleStopTurn = useCallback(async (stop: { agentPubkey: string; requestId: string }) => {
    setStoppingTurn({ ...stop, confirmed: false });
    const stopped = await requestAgentTurnStop(decodedId, stop, readRoom);
    if (stopped) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      setStoppingTurn((c) => (c?.requestId === stop.requestId && c.agentPubkey === stop.agentPubkey ? { ...c, confirmed: true } : c));
      return true;
    }
    setStoppingTurn((c) => (c?.requestId === stop.requestId && c.agentPubkey === stop.agentPubkey ? null : c));
    return false;
  }, [decodedId, readRoom]);
  const stoppingTurnStillActive = Boolean(stoppingTurn && (
    (activeAgentTurn?.requestId === stoppingTurn.requestId && activeAgentTurn.agentPubkey === stoppingTurn.agentPubkey) ||
    activeAgentTurns.some((t) => t.requestId === stoppingTurn.requestId && t.agentPubkey === stoppingTurn.agentPubkey)
  ));
  useEffect(() => { if (stoppingTurn && !stoppingTurnStillActive) setStoppingTurn(null); }, [stoppingTurn, stoppingTurnStillActive]);
  useEffect(() => {
    if (!stoppingTurn?.confirmed || !stoppingTurnStillActive) return;
    let cancelled = false;
    const target = { agentPubkey: stoppingTurn.agentPubkey, requestId: stoppingTurn.requestId };
    const timer = setTimeout(() => {
      void Promise.resolve().then(() => readRoom()).catch(() => undefined).finally(() => {
        if (!cancelled) setStoppingTurn((c) => (c?.requestId === target.requestId && c.agentPubkey === target.agentPubkey ? null : c));
      });
    }, 2_000);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [stoppingTurn, stoppingTurnStillActive, readRoom]);
  const stoppingThisTurn = Boolean(stoppingTurn && composerAck?.stop && stoppingTurn.requestId === composerAck.stop.requestId && stoppingTurn.agentPubkey === composerAck.stop.agentPubkey);

  useEffect(() => {
    const now = Date.now();
    const deadline = nextAgentPresenceTransitionAt(roster.agentPresences, now);
    if (deadline === undefined) return;
    const timer = setTimeout(() => room.setPresenceNow(Date.now()), Math.max(1, deadline - now + 1));
    return () => clearTimeout(timer);
  }, [roster.agentPresences, agentTurnMarkers, room.presenceNow, room.setPresenceNow]);

  // History paging & status chrome.
  const loadOlderTranscriptMessages = store.loadOlder;
  const loadOlderTranscriptIfReaderAsked = useCallback(() => {
    if (room.allowOlderHistoryRef.current) loadOlderTranscriptMessages();
  }, [loadOlderTranscriptMessages, room.allowOlderHistoryRef]);
  const transcriptForwardLine = isCorner ? <TranscriptLine><WorkflowRunCard roomId={decodedId} /></TranscriptLine> : null;
  const transcriptHistoryLine = store.status === 'loading' ? <LedgerHistoryLine text="Loading earlier messages…" /> : null;

  // Platform scroll & landing state machines (ONE phone, ONE desktop/web).
  const [sourceLandingFlashMessageId, flashSource] = useTransientFlashId();
  const { finishTargetJump } = room;
  const raiseSourceLandingFlash = useCallback((id: string) => {
    flashSource(id);
    finishTargetJump();
  }, [flashSource, finishTargetJump]);
  const closeMessageContext = useCallback(() => {
    store.endJump();
    finishTargetJump();
  }, [store.endJump, finishTargetJump]);
  const sourceJumpSequenceRef = useRef(0);
  const handleOpenMessageSource = useCallback((roomId: string, messageId: string) => {
    sourceJumpSequenceRef.current += 1;
    router.navigate(messageJumpHref(roomId, messageId, `message-source:${sourceJumpSequenceRef.current}`));
  }, []);

  // The new scope is private until its children mount. Seed it before their
  // first render, then publish subsequent page and visible-row changes together.
  if (!scope.mounted) transcriptStore.projectTranscriptRows(visibleMessages, source);
  useLayoutEffect(() => {
    scope.mounted = true;
    transcriptStore.activate();
    return () => { scope.mounted = false; transcriptStore.dispose(); };
  }, [scope, transcriptStore]);
  useLayoutEffect(() => {
    transcriptStore.projectTranscriptRows(visibleMessages, source);
  }, [transcriptStore, visibleMessages, source]);

  const activeControllerRef = useRef<ReturnType<typeof useDesktopTranscriptScroll>['controller'] | null>(null);
  const newestTranscriptMessageId = newestTranscriptRowId(visibleMessages);
  const {
    discVisible: newestJumpDiscShown, badgeCount: newMessageBadgeCount,
    hasObservedVisibility: newMessageHasObservedVisibility, observeVisibleMessages, observeTailPinned,
  } = useNewMessageControl({
    roomId: decodedId, queueableMessages: arrivalMessages,
    arrivingIds: transcriptArrivalObservation.arrivingIds, newestMessageId: newestTranscriptMessageId,
    isPinnedToTail: () => Boolean(activeControllerRef.current?.isPinnedToTail()),
  });

  const messageAnchorIdRef = useRef(messageAnchorId);
  messageAnchorIdRef.current = messageAnchorId;
  const observeVisibleTranscriptMessages = useCallback(
    ({ viewableItems }: { viewableItems: ViewToken<ChatDisplayMessage>[] }) => {
      const visibleRows = viewableItems.filter((t) => t.isViewable).map((t) => t.item);
      const sourceId = messageAnchorIdRef.current;
      if (sourceId && visibleRows.some((r) => messageBoundaryIds(r).includes(sourceId))) {
        console.info(`[TRANSCRIPT TARGET VISIBLE] ${sourceId}`);
      }
      observeArtifactRows(decodedId, visibleRows.flatMap(messageBoundaryIds));
      observeVisibleMessages(visibleRows);
      advanceReadCursor(chronologicalMessagesRef.current, visibleRows);
      activeControllerRef.current?.observeVisibleRows(visibleRows);
    },
    [observeVisibleMessages, advanceReadCursor, decodedId, store.positions],
  );

  const readCaughtUpTail = useCallback(() => {
    const rows = chronologicalMessagesRef.current;
    const tail = newestCountableMessage(rows);
    if (tail) advanceReadCursor(rows, [tail], true);
  }, [advanceReadCursor]);
  const observeReaderTail = useCallback((pinned: boolean, caughtUp: boolean) => {
    observeTailPinned(pinned);
    if (caughtUp) readCaughtUpTail();
  }, [observeTailPinned, readCaughtUpTail]);
  const sharedScrollProps = {
    decodedId,
    transcriptMessages,
    transcriptMessagesRef,
    transcriptHostIdsRef,
    voiceCallId: room.voice.call?.id ?? null,
    observeTailPinned: observeReaderTail,
    tailPinThreshold: TAIL_PIN_THRESHOLD,
    notification: {
      messageAnchorId,
      notificationMessageId,
      notificationResponseId,
      jumpToTranscriptMessage: store.jumpTo,
      finishTargetJump,
      endTranscriptJump: store.endJump,
      raiseSourceLandingFlash,
    },
    history: {
      hasAuthoritativeRead: room.hasAuthoritativeRead,
      openingReadSettled: room.openingReadSettled,
      roomClient,
      cacheViewerPubkey,
      roomSurface,
      loadLatestTranscriptMessages: store.loadLatest,
      loadOlderTranscriptMessages,
    },
  };
  const phoneScroll = usePhoneTranscriptScroll({
    ...sharedScrollProps, enabled: !desktopTranscript,
  });
  const desktopScroll = useDesktopTranscriptScroll({
    ...sharedScrollProps, enabled: desktopTranscript,
    rowForKey: key => transcriptStore.getState().rowsById.get(key),
    observeVisibleTranscriptMessages,
  });
  const scrollController = desktopTranscript ? desktopScroll.controller : phoneScroll.controller;
  activeControllerRef.current = scrollController;

  const threadLoaded = Boolean(roomSurface && threadHeaderData);
  const { phoneContentHeightRef, phoneListHeightRef, phoneScrollOffsetRef } = phoneScroll;
  const canShowInitialPhoneBlock = useCallback(() => {
    if (scrollController.isUserDragging() || phoneScroll.landing?.kind !== 'tail') return true;
    // FlashList can report its loaded rows before the initial native offset arrives.
    const remaining = phoneContentHeightRef.current - phoneListHeightRef.current - phoneScrollOffsetRef.current;
    return phoneListHeightRef.current > 0 && remaining <= TAIL_PIN_THRESHOLD;
  }, [phoneContentHeightRef, phoneListHeightRef, phoneScroll.landing, phoneScrollOffsetRef, scrollController]);
  const threadVisibility = useTitleBlockVisibility(threadLoaded, store.positions, {
    deferInitialLayout: transcriptMessages.length > 0,
    canShowInitialBlock: desktopTranscript ? undefined : canShowInitialPhoneBlock,
    desktopViewport: desktopTranscript ? desktopScroll.viewport : undefined,
    isWebReaderScrolling: scrollController.isUserScrolling,
  });
  const { blockRef, onBlockLayout, collapsed } = threadVisibility;
  const threadTitleBlock = useMemo(
    () => threadLoaded && threadHeaderData ? (
      <ThreadTitleBlock h={threadHeaderData} openBrief={openCurrentBrief} openPr={openPr} inset={false}
        blockRef={blockRef} onBlockLayout={onBlockLayout} hidden={collapsed} />
    ) : null,
    [blockRef, collapsed, onBlockLayout, openCurrentBrief, openPr, threadHeaderData, threadLoaded],
  );
  const threadExpandedBlock = useMemo(
    () => threadHeaderData && threadVisibility.expanded ? <ThreadTitleBlock h={threadHeaderData} openBrief={openCurrentBrief} openPr={openPr} /> : null,
    [openCurrentBrief, openPr, threadHeaderData, threadVisibility.expanded],
  );

  const previousOpenToken = useRef(room.openToken);
  useLayoutEffect(() => {
    if (previousOpenToken.current === room.openToken) return;
    previousOpenToken.current = room.openToken;
    if (!room.openToken || messageAnchorId) return;
    store.endJump();
    scrollController.request({ kind: 'newest' });
  }, [room.openToken, messageAnchorId, scrollController, store.endJump]);

  useFocusEffect(
    useCallback(() => {
      if (!isFocused()) return;
      const chronological = chronologicalMessagesRef.current;
      const report = pinnedTailReadReport(chronological, {
        pinnedToTail: scrollController.isPinnedToTail(), landing: scrollController.isLanding(),
        hasObservedVisibility: newMessageHasObservedVisibility,
      });
      if (report.length) advanceReadCursor(chronological, report);
    }, [newMessageHasObservedVisibility, newestTranscriptMessageId, advanceReadCursor, isFocused, scrollController, visibleMessages]),
  );

  const handleOpenCode = useArtifactReturn({
    transcriptMessages, hostIds: foldedTranscript.hostIds,
    onScroll: useCallback((index: number) => {
      const messageId = transcriptMessagesRef.current[index]?.id;
      if (messageId) scrollController.request({ kind: 'message', messageId, align: 'center', jump: false });
    }, [scrollController]),
  });
  const landAtNewestMessage = useCallback(() => {
    closeMessageContext();
    scrollController.request({ kind: 'newest' });
    readCaughtUpTail();
  }, [closeMessageContext, scrollController, readCaughtUpTail]);
  const landAtOwnSend = useCallback((messageId: string) => {
    closeMessageContext();
    scrollController.request({ kind: 'newest', untilRowId: messageId });
  }, [scrollController, closeMessageContext]);
  const dismissComposerKeyboard = useCallback(() => Keyboard.dismiss(), []);

  return {
    messageContext: store.jump, closeMessageContext,
    transcriptStore, desktopTranscript, transcriptMessages, visibleMessages, combinedMessages, unprojectedMessages,
    chronologicalMessagesRef, transcriptPositions: store.positions,
    continuedAttributionIds, bylineOpeners, answerByMessageId,
    visibleMessageById, immediatelyPrecedingVisibleMessageById, pendingCornerRequest,
    pendingTargetBranchProposal, openCurrentBrief, transcriptHistoryLine, transcriptForwardLine,
    loadOlderTranscriptMessages, loadOlderTranscriptIfReaderAsked,
    addMessages, reconcileOptimistic,
    removeOptimistic, optimisticReactionsRef, setOptimisticReactions, setOptimisticDeletes,
    ...roster, agentProfileModelByPubkey, speechHints, participantsHydrated, memberManagement,
    cornerOwnerDisplay, ...header,
    threadHeader: {
      thread: threadHeaderData, collapsed: threadVisibility.collapsed, expandedBlock: threadExpandedBlock,
      expand: threadVisibility.expand, barRef: threadVisibility.barRef,
      onBarLayout: threadVisibility.onBarLayout, titleBlock: threadTitleBlock,
      onTranscriptLayout: threadLoaded ? threadVisibility.onTranscriptLayout : undefined,
    },
    setPendingAck, setReceivedSteer, activeAgentTurn, composerAck, stoppingThisTurn,
    handleStopTurn, scrollController,
    landing: phoneScroll.landing, observePhoneTailOffset: phoneScroll.observePhoneTailOffset,
    flatListRef: phoneScroll.flatListRef,
    phoneContentHeightRef: phoneScroll.phoneContentHeightRef,
    phoneScrollOffsetRef: phoneScroll.phoneScrollOffsetRef,
    phoneListHeightRef: phoneScroll.phoneListHeightRef,
    loadEarlier: roomClient && store.status !== 'complete' && store.status !== 'loading' &&
      (store.rows.length > 0 || (roomSurface?.messages.length ?? 0) >= ROOM_VIEW_MESSAGE_LIMIT)
      ? store.retryOlder : undefined,
    newMessageBadgeCount, newestJumpDiscShown,
    followDesktopTail: desktopTranscript ? desktopScroll.followTail : undefined,
    desktopWindow: desktopScroll.windowBindings,
    desktopViewport: desktopScroll.viewport,
    handleDesktopScroll: desktopScroll.handleScroll,
    observeVisibleTranscriptMessages, handleOpenCode, handleOpenMessageSource,
    sourceLandingFlashMessageId, landAtNewestMessage, landAtOwnSend,
    dismissComposerKeyboard,
  };
}

export type ChatWindowOwner = ReturnType<typeof useChatWindowOwner>;
