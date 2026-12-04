import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type SetStateAction } from 'react';
import { Platform, type TextInput } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { router } from 'expo-router';
import * as Haptics from 'expo-haptics';
import type { MessageReactionEmoji } from '@beeline/api-contract/phone';
import { useKeyboardState, useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import { useAnimatedStyle } from 'react-native-reanimated';
import { chatKeyboardPlatform } from '@/ui/grammar-chat-keyboard';
import { composerBottomPadding } from '@/buzz/composer-keyboard';
import { scheduleAnimationFrame } from '@/buzz/host-scheduler';
import { useTextDraftHandle } from '@/buzz/use-text-draft';
import {
  getPendingCornerAttempt,
  parsePendingCornerAttemptId,
  setPendingCornerAttemptDraft,
} from '@/buzz/pending-corner-attempt';
import { desktopDraftKey } from '@/buzz/desktop-workbench-state';
import { createChatAttachmentUploader, type PickedChatAttachment } from '@/buzz/chat-attachment';
import type { MessageReplyTarget, ReplyPrefill, ReplyPrefillPlan } from '@/buzz/message-reply';
import { focusComposerSelection } from '@/buzz/composer-selection';
import { subscribeCornerComposerDraft, takeCornerComposerDraft } from '@/buzz/message-corner-forward';
import { activeMentionAtCursor } from '@/buzz/room-participants';
import { useNewThread } from '@/ui/screens/chats/use-new-thread';
import { publishViewerConversation, removeViewerConversation } from '@/buzz/viewer-conversation';
import { useCopiedToast } from '@/components/buzz/CopiedToast';
import type { ForwardTarget } from '@/buzz/message-forward';
import type { ComposerInputRevision, DictatedSend } from '@/components/buzz/ConversationComposer';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { sameRecordValueMap, shallowEqualRecord, useScopedCallbacks, useStable } from '@/buzz/use-stable';
import { messageFailureGroups, useRoomMessageRenderItem } from '@/buzz/room-message-cell';
import { roomStarterIntro, roomStarterPrompts } from '@/buzz/starter-prompts';
import {
  createComposerInput,
  useChannelRooms,
  useComposerRoom,
  type InputSelection,
} from './ChatComposerPane';
import { knownAgentPubkeysFor, type MessageShortcut } from './chat-surface-values';
import { createChatComposerActions, type ChatComposerActionState } from './chat-composer-actions';
import { sendChatMessage, type SendChatMessageInput } from './chat-send';
import {
  deleteChatMessage,
  forwardChatMessage,
  loadForwardTargets,
  reactToChatMessage,
  reportChatMessage,
} from './chat-message-actions';
import {
  buildMessagePresentation,
  buildPendingMessageContext,
  renderChatEmptyLedger,
  resolvePillIdentityFor,
} from './ChatTranscriptPresentation';
import { renderTranscriptMessage } from './ChatTranscriptRow';
import type { ChatRoomOwner } from './useChatRoomOwner';
import type { ChatWindowOwner } from './useChatWindowOwner';

/**
 * Unidirectional owner 3/3: composer refs/draft/keystroke store, attachments,
 * keyboard animation, send pipeline, slash/mention commands, message actions,
 * empty-ledger starters, and transcript row rendering.
 */
export function useChatComposerOwner({
  room,
  window: win,
}: {
  room: ChatRoomOwner;
  window: ChatWindowOwner;
}) {
  const {
    decodedId, activeCommunityId, cacheViewerPubkey, userPubkey, viewerIsAgent,
    canManageWorkspace, isCorner, isDirectMessage, isArchived, desktopExperience, chatListKey,
    githubScope, roomSurface, roomClient, transport, setSessionTransport, outbox,
    messageRecordScope, workspaceChatList, roomRepository, roomRepositoryResolved,
    roomRepoAccessIssue, roomRepoCandidates, starPrompt, isFocused,
    captureUntaggedSend, applyRoomMessageResult, applyPendingAgentCommands, acknowledgeReadMark,
    openWorkspaceRoster, setMembershipError, setParticipantPickerKind, setParticipantPickerVisible,
    setCornerOpenRepoPrompt, startRenameFromTitle, handleConnectAgent,
    handleCloseCorner, handleWritePermission, handleConfirmTargetBranch, handleChoiceAnswer,
  } = room;
  const {
    displayRoomName, chronologicalMessagesRef, roomParticipants, roomAgents,
    firstRoomAgent, agentByPubkey, personProfileByPubkey, activeAgentTurn,
    pendingCornerRequest, pendingTargetBranchProposal, landAtOwnSend, addMessages,
    removeOptimistic, optimisticReactionsRef, setOptimisticReactions,
    setOptimisticDeletes, setPendingAck, setReceivedSteer, visibleMessages,
  } = win;
  const composerRef = useRef<TextInput>(null);
  const focusComposer = useCallback(() => {
    scheduleAnimationFrame(() => composerRef.current?.focus());
  }, []);
  const inputTextRef = useRef('');
  const composerInputRevisionRef = useRef<ComposerInputRevision>({ current: 0 }).current;
  const selectedAgentMentionsRef = useRef(new Map<string, string>());
  const selectedMentionsRef = useRef(new Map<string, string>());
  const sendInFlightRef = useRef(false);
  const [composerFocused, setComposerFocused] = useState(false);

  // Draft storage + pending corner carry-over.
  const pendingAttemptId = parsePendingCornerAttemptId(decodedId);
  const lastPendingAttemptIdRef = useRef<string | undefined>(pendingAttemptId);
  if (pendingAttemptId) lastPendingAttemptIdRef.current = pendingAttemptId;
  const carriedPendingDraft = pendingAttemptId
    ? (getPendingCornerAttempt(pendingAttemptId)?.draft ?? '')
    : lastPendingAttemptIdRef.current &&
        getPendingCornerAttempt(lastPendingAttemptIdRef.current)?.authoritativeCornerId === decodedId
      ? (getPendingCornerAttempt(lastPendingAttemptIdRef.current)?.draft ?? '')
      : '';

  const [rawSetInputText, composerDraft] = useTextDraftHandle(
    `composer:${decodedId}`,
    carriedPendingDraft,
    userPubkey || null,
    desktopExperience && !pendingAttemptId ? desktopDraftKey(decodedId) : undefined,
  );
  const insertedStarterRef = useRef<string | null>(null);
  const setInputText = useCallback(
    (update: string | ((previous: string) => string)) => {
      insertedStarterRef.current = null;
      rawSetInputText((previous) => {
        const next = typeof update === 'function' ? update(previous) : update;
        if (pendingAttemptId) setPendingCornerAttemptDraft(pendingAttemptId, next);
        return next;
      });
    },
    [pendingAttemptId, rawSetInputText],
  );
  const activeComposerDraftRef = useRef<typeof composerDraft | null>(null);
  useLayoutEffect(() => {
    activeComposerDraftRef.current = composerDraft;
    const sync = () => {
      inputTextRef.current = composerDraft.value;
      if (pendingAttemptId) setPendingCornerAttemptDraft(pendingAttemptId, composerDraft.value);
    };
    sync();
    const unsubscribe = composerDraft.subscribe(sync);
    return () => {
      activeComposerDraftRef.current = null;
      unsubscribe();
    };
  }, [composerDraft, pendingAttemptId]);
  useEffect(() => {
    if (!pendingAttemptId && carriedPendingDraft && !composerDraft.hasEdits) {
      composerDraft.set(carriedPendingDraft);
      lastPendingAttemptIdRef.current = undefined;
    }
  }, [pendingAttemptId, carriedPendingDraft, composerDraft]);

  const [composerInput] = useState(createComposerInput);
  const {
    setInputSelection,
    setComposerHeight,
    setHighlightedMentionIndex,
    setDismissedMentionKey,
    setHighlightedSlashVerbIndex,
  } = composerInput;

  const replaceInputText = useCallback(
    (
      text: string,
      selection: SetStateAction<InputSelection> = { start: text.length, end: text.length },
    ) => {
      inputTextRef.current = text;
      setInputText(text);
      setInputSelection(selection);
    },
    [setInputSelection, setInputText],
  );

  const extras = useSyncExternalStore(composerDraft.subscribe, () => composerDraft.extras, () => composerDraft.extras);
  const { replyTarget, attachments: pendingAttachments } = extras;
  const setReplyTarget = useCallback((update: SetStateAction<MessageReplyTarget | null>) => {
    const current = composerDraft.extras;
    const next = typeof update === 'function' ? update(current.replyTarget) : update;
    if (next !== current.replyTarget) composerDraft.setExtras({ ...current, replyTarget: next });
  }, [composerDraft]);
  const [sending, setSending] = useState(false);
  const [cornerProposalAction, setCornerProposalAction] = useState<{
    messageId: string;
    decision: 'open' | 'cancel';
  } | null>(null);

  // Attachments.
  const pendingAttachmentsRef = useRef(pendingAttachments);
  pendingAttachmentsRef.current = pendingAttachments;
  const replacePendingAttachments = useCallback(
    (
      update: PickedChatAttachment[] | ((current: PickedChatAttachment[]) => PickedChatAttachment[]),
    ) => {
      const next = typeof update === 'function' ? update(pendingAttachmentsRef.current) : update;
      if (next.length === pendingAttachmentsRef.current.length && next.every((file, index) => file === pendingAttachmentsRef.current[index])) return;
      pendingAttachmentsRef.current = next;
      composerDraft.setExtras({ ...composerDraft.extras, attachments: next });
    },
    [composerDraft],
  );
  const [attachmentUploader] = useState(createChatAttachmentUploader);
  const [, setAttachmentUploadRevision] = useState(0);
  useEffect(
    () => attachmentUploader.subscribe(() => setAttachmentUploadRevision((r) => r + 1)),
    [attachmentUploader],
  );
  useEffect(() => {
    attachmentUploader.retain(pendingAttachments);
    if (!transport || pendingAttachments.length === 0) return;
    attachmentUploader.start(
      transport,
      pendingAttachments.filter((a) => pendingAttachmentsRef.current.includes(a)),
    );
  }, [attachmentUploader, pendingAttachments, transport]);
  const [attachmentPickerVisible, setAttachmentPickerVisible] = useState(false);

  // Staged corner forward draft.
  const stagedComposerFocusRef = useRef<{ start: number; end: number } | null>(null);
  useEffect(() => {
    const consume = () => {
      const staged = takeCornerComposerDraft(decodedId);
      if (staged === undefined) return;
      const existing = inputTextRef.current;
      const merged = existing && existing !== staged ? `${existing}\n${staged}` : staged;
      const selection = { start: merged.length, end: merged.length };
      replaceInputText(merged, selection);
      const mention = activeMentionAtCursor(merged, merged.length);
      setDismissedMentionKey(mention ? `${merged}:${mention.start}:${mention.end}` : null);
      stagedComposerFocusRef.current = selection;
    };
    consume();
    if (!decodedId || typeof subscribeCornerComposerDraft !== 'function') return;
    return subscribeCornerComposerDraft(decodedId, consume);
  }, [replaceInputText, decodedId, setDismissedMentionKey]);

  const composerMounted = Boolean(roomSurface);
  useEffect(() => {
    const selection = stagedComposerFocusRef.current;
    if (!composerMounted || !selection) return;
    stagedComposerFocusRef.current = null;
    scheduleAnimationFrame(() => focusComposerSelection(composerRef.current, selection, Platform.OS));
  }, [composerMounted, decodedId]);

  // Reply prefill: a reply starts the composer with the author's tag.
  const composerPrefillRef = useRef<ReplyPrefill | null>(null);
  const applyComposerPrefill = useCallback(
    (plan: ReplyPrefillPlan, author: { handle: string; pubkey: string; isAgent: boolean }) => {
      if (plan.kind === 'keep') return;
      composerPrefillRef.current = plan.prefill;
      const handle = author.handle.replace(/^@/, '');
      if (author.isAgent) selectedAgentMentionsRef.current.set(handle, author.pubkey);
      selectedMentionsRef.current.set(handle, author.pubkey);
      replaceInputText(plan.text, { start: plan.text.length, end: plan.text.length });
    },
    [replaceInputText],
  );

  // Keyboard lift & desktop shortcuts.
  const { os, native, interactiveDismiss } = chatKeyboardPlatform();
  const insetsBottom = room.insets.bottom;
  const closedPadding = composerBottomPadding(os, insetsBottom, 0);
  const keyboardOffset =
    isArchived || room.isReadOnlyDirectMessage
      ? 0
      : closedPadding - composerBottomPadding(os, insetsBottom, 1);
  const keyboardOpen = useKeyboardState((state) => state.height > 0);
  const { progress: keyboardProgress } = useReanimatedKeyboardAnimation();
  const composerBottomInset = useAnimatedStyle(
    () => ({
      height: !native ? composerBottomPadding('web', insetsBottom, keyboardProgress.value) : closedPadding,
    }),
    [closedPadding, insetsBottom, native],
  );
  useEffect(() => {
    if (!desktopExperience || Platform.OS !== 'web' || typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'm') {
        event.preventDefault();
        focusComposer();
      } else if (event.key === 'Escape' && room.inspectorRoomId) {
        event.preventDefault();
        room.closeDesktopWorkPane();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [focusComposer, room.closeDesktopWorkPane, desktopExperience, room.inspectorRoomId]);

  // Message action & forward sheet state + stable imperative actions factory.
  const [messageActionsTarget, setMessageActionsTarget] = useState<ChatDisplayMessage | null>(null);
  const reactingRef = useRef(new Set<string>());
  const { showCopied: showReportToast, toast: reportToast } = useCopiedToast('message-report-toast');
  const [forwardTarget, setForwardTarget] = useState<ChatDisplayMessage | null>(null);
  const [forwardRooms, setForwardRooms] = useState<readonly ForwardTarget[] | null>(null);
  const [forwardBusyRoomId, setForwardBusyRoomId] = useState<string | null>(null);
  const [forwardError, setForwardError] = useState<string | null>(null);
  const openNewThread = useNewThread(() => transport);

  const sendInputRef = useRef<SendChatMessageInput>(null as unknown as SendChatMessageInput);
  sendInputRef.current = {
    composerDraft, activeComposerDraftRef, composerRef, inputTextRef, composerInputRevisionRef,
    composerInput, selectedAgentMentionsRef, selectedMentionsRef, sendInFlightRef,
    pendingAttachmentsRef, attachmentUploader, replyTarget, replacePendingAttachments,
    setReplyTarget, setSending,
    room: {
      acknowledgeReadMark, activeCommunityId, applyPendingAgentCommands, applyRoomMessageResult,
      captureUntaggedSend, decodedId, desktopExperience, githubScope, isArchived, isCorner,
      isDirectMessage, isFocused, outbox, roomRepoAccessIssue, roomRepoCandidates, roomRepository,
      roomRepositoryResolved, roomSurface, setCornerOpenRepoPrompt,
      setSessionTransport, transport, userPubkey,
    },
    win: {
      activeAgentTurn, addMessages, landAtOwnSend, removeOptimistic, roomAgents, roomParticipants, setPendingAck,
      setReceivedSteer,
    },
  };
  const handleSend = useCallback(
    (shortcut?: MessageShortcut, dictated?: DictatedSend) =>
      sendChatMessage(sendInputRef.current, shortcut, dictated),
    [],
  );

  const actionStateRef = useRef<ChatComposerActionState>(null as unknown as ChatComposerActionState);
  actionStateRef.current = {
    room: {
      decodedId, activeCommunityId, canManageWorkspace, desktopExperience, openWorkspaceRoster,
      setMembershipError, setParticipantPickerKind, setParticipantPickerVisible,
      startRenameFromTitle, handleConnectAgent, handleCloseCorner,
      handleWritePermission, handleConfirmTargetBranch, handleChoiceAnswer,
    },
    win: {
      chronologicalMessagesRef, firstRoomAgent, agentByPubkey, personProfileByPubkey,
      pendingCornerRequest, pendingTargetBranchProposal,
    },
    composerRef, inputTextRef, composerInput, selectedAgentMentionsRef, selectedMentionsRef,
    sendInFlightRef, pendingAttachmentsLength: pendingAttachments.length, composerPrefillRef,
    sending, openNewThread, focusComposer, replaceInputText, applyComposerPrefill,
    replacePendingAttachments, handleSend, setReplyTarget, setAttachmentPickerVisible,
    setCornerProposalAction,
  };
  const actions = useMemo(() => createChatComposerActions(actionStateRef), []);

  const handleReactToMessage = useCallback(
    (message: ChatDisplayMessage, emoji: MessageReactionEmoji) =>
      reactToChatMessage({
        decodedId, reactingRef, optimisticReactionsRef, setOptimisticReactions,
        applyRoomMessageResult, starPrompt,
      }, message, emoji),
    [applyRoomMessageResult, decodedId, optimisticReactionsRef, setOptimisticReactions, starPrompt],
  );
  const handleReportMessage = useCallback(
    (message: ChatDisplayMessage) =>
      reportChatMessage({ decodedId, messageRecordScope, applyRoomMessageResult, showReportToast }, message),
    [applyRoomMessageResult, decodedId, messageRecordScope, showReportToast],
  );
  const handleDeleteMessage = useCallback(
    (message: ChatDisplayMessage) =>
      deleteChatMessage(
        { decodedId, outbox, setOptimisticDeletes, applyRoomMessageResult },
        message,
        actions.canDeleteMessage(message),
      ),
    [actions, applyRoomMessageResult, decodedId, outbox, setOptimisticDeletes],
  );
  const openMessageActions = useCallback((message: ChatDisplayMessage) => {
    if (message.isAgentDraft || message.deleted) return;
    void Haptics.selectionAsync();
    setMessageActionsTarget(message);
  }, []);
  const beginForward = useCallback(
    (message: ChatDisplayMessage) =>
      loadForwardTargets({
        decodedId, activeCommunityId, roomClient, workspaceChatList, chatListKey,
        setForwardTarget, setForwardRooms, setForwardError,
      }, message),
    [activeCommunityId, chatListKey, decodedId, roomClient, workspaceChatList],
  );
  const forwardToRoom = useCallback(
    (target: ForwardTarget) =>
      forwardChatMessage({
        decodedId, activeCommunityId, transport, displayRoomName, forwardTarget,
        forwardBusyRoomId, setForwardBusyRoomId, setForwardError,
      }, target),
    [activeCommunityId, decodedId, displayRoomName, forwardBusyRoomId, forwardTarget, transport],
  );

  useFocusEffect(
    useCallback(() => {
      if (!roomSurface || !isFocused()) return;
      publishViewerConversation({
        roomId: decodedId,
        messages: roomSurface.messages,
        send: (m, dictated) => handleSend({ text: m.text, viewer: m }, dictated).then(Boolean),
      });
      return () => removeViewerConversation(decodedId);
    }, [decodedId, handleSend, isFocused, roomSurface]),
  );

  // Starter prompts & empty ledger.
  const starterPromptDefs = useMemo(() => {
    if (win.emptyLedgerVariant !== 'room' || viewerIsAgent) return undefined;
    if (!roomSurface) return null;
    if (!roomSurface.viewer.permissions.send) return undefined;
    if (!room.workspaceRoster) return null;
    return roomStarterPrompts({
      roomAgent: firstRoomAgent,
      workspaceAgentCount: room.workspaceRoster.agents.length,
      canManageWorkspace,
      workspaceName: room.workspaceRoster.workspace.name,
    });
  }, [canManageWorkspace, roomSurface, viewerIsAgent, room.workspaceRoster, win.emptyLedgerVariant, firstRoomAgent]);
  const starterPrompts = useMemo(() => {
    if (!starterPromptDefs) return starterPromptDefs;
    return starterPromptDefs.map((prompt) => ({
      lead: prompt.lead, detail: prompt.detail, testID: prompt.testID,
      onPress: () => {
        if (prompt.action.kind === 'fill') {
          if (actions.fillComposer(prompt.action.text, { mention: prompt.action.mention, focusOnRefusal: true })) {
            insertedStarterRef.current = prompt.action.text;
          }
        } else if (prompt.action.kind === 'add-room-agent') {
          setMembershipError(null);
          setParticipantPickerKind('agent');
          openWorkspaceRoster();
          setParticipantPickerVisible(true);
        } else if (prompt.action.kind === 'connect-agent') {
          if (activeCommunityId && !viewerIsAgent) room.setAgentConnectVisible(true);
        } else {
          router.push({
            pathname: '/beeline/members',
            params: { ...(activeCommunityId ? { communityId: activeCommunityId } : {}), action: 'invite' },
          } as never);
        }
      },
    }));
  }, [actions, activeCommunityId, openWorkspaceRoster, room.setAgentConnectVisible, setMembershipError, setParticipantPickerKind, setParticipantPickerVisible, starterPromptDefs, viewerIsAgent]);
  const starterIntro = starterPromptDefs ? roomStarterIntro(starterPromptDefs) : undefined;
  const emptyLedger = renderChatEmptyLedger(room, win, {
    onStartCornerMessage: actions.startCornerMessage,
    onFocusComposer: focusComposer,
    starterPrompts,
    starterIntro,
  });

  // Row renderer.
  const rowActions = useScopedCallbacks(
    {
      handleWritePermission,
      beginForward,
      handleForwardToNewCorner: room.handleForwardToNewCorner,
      handleConfirmTargetBranch,
      handleOpenChannelReference: room.handleOpenChannelReference,
      handleOpenMention: room.handleOpenMention,
    },
    `${decodedId}\0${cacheViewerPubkey}`,
  );
  const knownAgentPubkeys = useMemo(() => knownAgentPubkeysFor(agentByPubkey), [agentByPubkey]);
  const resolvePillIdentity = useCallback(
    (id: string, name: string, kind?: 'human' | 'agent') =>
      resolvePillIdentityFor(id, name, kind, agentByPubkey, personProfileByPubkey),
    [agentByPubkey, personProfileByPubkey],
  );
  const renderMessage = useCallback(
    (item: ChatDisplayMessage, context: Parameters<typeof renderTranscriptMessage>[1]) =>
      renderTranscriptMessage(item, context, room, win, {
        resolvePillIdentity,
        rowActions,
        handleChoiceAnswer: actions.handleChoiceAnswerWithFocus,
        replyTargetForMessage: actions.replyTargetForMessage,
        beginReply: actions.beginReply,
        openMessageActions,
        handleReactToMessage,
        handleReportMessage,
        handleCornerProposalDecision: actions.handleCornerProposalDecision,
      }),
    [actions, handleReactToMessage, handleReportMessage, openMessageActions, resolvePillIdentity, room, rowActions, win],
  );
  const failureGroups = useStable(
    useMemo(() => messageFailureGroups(visibleMessages, outbox.states), [outbox.states, visibleMessages]),
    sameRecordValueMap,
  );
  const presentationForMessage = useCallback(
    (item: ChatDisplayMessage) => buildMessagePresentation(item, room, win, failureGroups, cornerProposalAction),
    // Only fields consumed by buildMessagePresentation invalidate mounted cells.
    [cornerProposalAction, failureGroups, room.roomRepository?.targetBranch, room.outbox.failedIds, room.outbox.states,
      room.isDesktop, room.isArchived, room.isDirectMessage, room.isCorner,
      room.isReadOnlyDirectMessage, room.viewerIsAgent, room.canManageWorkspace, room.hintMessageIds,
      room.permissionActionId, room.grantActionId, room.choiceActionId, room.connectorOfferActionId,
      room.appSignInActionId, room.targetBranchActionId, room.targetBranchNotice, room.channelReferenceKey,
      win.bylineOpeners, win.answerByMessageId, win.participantsHydrated, win.personProfileByPubkey,
      win.agentByPubkey, win.agentProfileModelByPubkey, win.speakerRoleByPubkey, win.roomParticipants,
      win.visibleMessageById,
    ],
  );
  const pendingMessageContext = useCallback(
    (item: ChatDisplayMessage) => buildPendingMessageContext(item, visibleMessages, knownAgentPubkeys),
    [knownAgentPubkeys, visibleMessages],
  );
  const renderItem = useRoomMessageRenderItem({
    store: win.transcriptStore,
    render: renderMessage,
    presentationForMessage,
    pendingContext: pendingMessageContext,
    continuedIds: win.continuedAttributionIds,
    precedingMessageById: win.immediatelyPrecedingVisibleMessageById,
    messageById: win.visibleMessageById,
    sourceLandingFlashMessageId: win.sourceLandingFlashMessageId,
  });

  const composerRoom = useComposerRoom(roomSurface);
  const channelRooms = useChannelRooms(room.workspaceChats);
  const composerActions = useScopedCallbacks(
    {
      runSlashVerb: actions.runSlashVerb,
      handleSend,
      speechHints: win.speechHints,
      handleReconnectRoomRepository: room.handleReconnectRoomRepository,
      handleAddGitHubAccount: room.handleAddGitHubAccount,
      handleAskOwnerGrant: room.handleAskOwnerGrant,
      handleCreateGitHubRepository: room.handleCreateGitHubRepository,
      handleManageGitHubInstallation: room.handleManageGitHubInstallation,
      handleSelectRoomRepoCandidate: room.handleSelectRoomRepoCandidate,
    },
    decodedId,
  );

  // Everything the composer pane reads, as one object that keeps its identity
  // while no field changes, so the memoized pane skips unrelated surface renders.
  const pane = useStable({
    composerInput, composerDraft, composerRef, inputTextRef, composerInputRevisionRef,
    composerFocused, setComposerFocused, setInputText, replaceInputText, insertedStarterRef,
    setInputSelection, setComposerHeight, setHighlightedMentionIndex, setDismissedMentionKey,
    setHighlightedSlashVerbIndex, replyTarget, setReplyTarget, sending, pendingAttachments,
    pendingAttachmentsRef, replacePendingAttachments, attachmentUploader, keyboardOpen,
    composerBottomInset, composerRoom, channelRooms, selectMention: actions.selectMention,
    selectChannel: actions.selectChannel, dismissSlashMenu: actions.dismissSlashMenu,
    chooseAttachment: actions.chooseAttachment, handleDesktopDrop: actions.handleDesktopDrop,
    handleDesktopPaste: actions.handleDesktopPaste, ...composerActions,
    describedRoomParticipants: win.describedRoomParticipants, roomParticipants,
    pendingCornerRequest, pendingTargetBranchProposal, composerAck: win.composerAck,
    stoppingThisTurn: win.stoppingThisTurn, handleStopTurn: win.handleStopTurn, agentByPubkey,
    personProfileByPubkey, composerTagHandles: win.composerTagHandles,
    parentChannelId: room.parentChannelId, roomClient, viewerPubkey: room.viewerPubkey,
    viewerIsAgent, setSessionTransport, activeCommunityId,
    targetBranchActionId: room.targetBranchActionId, desktopExperience,
    transcriptHydrationFailed: room.transcriptHydrationFailed,
    transcriptHydrationError: room.transcriptHydrationError, retryHydration: room.retryHydration,
    isReadOnlyDirectMessage: room.isReadOnlyDirectMessage,
    readOnlyFooterInset: room.readOnlyFooterInset, cornerOpenRepoPrompt: room.cornerOpenRepoPrompt,
    roomRepoAccessIssue, setCornerOpenRepoPrompt, canManageWorkspace, decodedId,
    roomRepoBusy: room.roomRepoBusy, roomRepoCandidates, githubInstallations: room.githubInstallations,
    roomRepoError: room.roomRepoError, roomRepoNotice: room.roomRepoNotice,
    ownerGrant: room.ownerGrant, isDirectMessage, isCorner, voice: room.voice, transport,
  }, shallowEqualRecord);

  return {
    pane, composerRef, inputTextRef, composerInputRevisionRef, composerFocused, setComposerFocused,
    composerInput, composerDraft, setInputText, replaceInputText, insertedStarterRef,
    setInputSelection, setComposerHeight, setHighlightedMentionIndex, setDismissedMentionKey,
    setHighlightedSlashVerbIndex, replyTarget, setReplyTarget,
    sending, pendingAttachments, pendingAttachmentsRef,
    replacePendingAttachments, attachmentUploader, attachmentPickerVisible,
    setAttachmentPickerVisible, native, interactiveDismiss, keyboardOffset, keyboardOpen,
    composerBottomInset, messageActionsTarget, setMessageActionsTarget, reportToast,
    showReportToast, forwardTarget, setForwardTarget, forwardRooms, setForwardRooms,
    forwardBusyRoomId, forwardError, setForwardError, emptyLedger, starterPrompts, starterIntro,
    renderItem, composerRoom, channelRooms, composerActions, handleSend, handleReactToMessage,
    handleReportMessage, handleDeleteMessage, openMessageActions, beginForward, forwardToRoom,
    ...actions,
  };
}
