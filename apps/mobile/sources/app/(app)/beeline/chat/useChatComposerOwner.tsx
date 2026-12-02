import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react';
import { Platform, type TextInput } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { router } from 'expo-router';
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
import type { MessageReplyTarget } from '@/buzz/message-reply';
import {
  answerPrefillCandidate,
  planAnswerPrefill,
  type ComposerPrefill,
  type ComposerPrefillPlan,
} from '@/buzz/composer-prefill';
import { focusComposerSelection } from '@/buzz/composer-selection';
import { subscribeCornerComposerDraft, takeCornerComposerDraft } from '@/buzz/message-corner-forward';
import { activeMentionAtCursor } from '@/buzz/room-participants';
import { useNewThread } from '@/ui/screens/chats/use-new-thread';
import { publishViewerConversation, removeViewerConversation } from '@/buzz/viewer-conversation';
import { useCopiedToast } from '@/components/buzz/CopiedToast';
import type { ForwardTarget } from '@/buzz/message-forward';
import type { ComposerInputRevision } from '@/components/buzz/ConversationComposer';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { useScopedCallbacks } from '@/buzz/use-stable';
import { messageFailureGroups, useRoomMessageRenderItem } from '@/buzz/room-message-cell';
import { roomStarterIntro, roomStarterPrompts } from '@/buzz/starter-prompts';
import {
  createComposerInput,
  useChannelRooms,
  useComposerRoom,
  type InputSelection,
} from './ChatComposerPane';
import { knownAgentPubkeysFor } from './chat-surface-values';
import { createChatComposerActions, type ChatComposerActionState } from './chat-composer-actions';
import {
  buildMessagePresentation,
  buildPendingMessageContext,
  renderChatEmptyLedger,
  renderTranscriptMessage,
  resolvePillIdentityFor,
} from './ChatTranscriptRow';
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
  const pendingAttemptId = parsePendingCornerAttemptId(room.decodedId);
  const lastPendingAttemptIdRef = useRef<string | undefined>(pendingAttemptId);
  if (pendingAttemptId) lastPendingAttemptIdRef.current = pendingAttemptId;
  const carriedPendingDraft = pendingAttemptId
    ? (getPendingCornerAttempt(pendingAttemptId)?.draft ?? '')
    : lastPendingAttemptIdRef.current &&
        getPendingCornerAttempt(lastPendingAttemptIdRef.current)?.authoritativeCornerId ===
          room.decodedId
      ? (getPendingCornerAttempt(lastPendingAttemptIdRef.current)?.draft ?? '')
      : '';

  const [rawSetInputText, composerDraft] = useTextDraftHandle(
    `composer:${room.decodedId}`,
    carriedPendingDraft,
    room.userPubkey || null,
    room.desktopExperience && !pendingAttemptId ? desktopDraftKey(room.decodedId) : undefined,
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
  const activeComposerDraftRef = useRef(composerDraft);
  activeComposerDraftRef.current = composerDraft;
  useEffect(() => {
    const sync = () => {
      inputTextRef.current = composerDraft.value;
      if (pendingAttemptId) setPendingCornerAttemptDraft(pendingAttemptId, composerDraft.value);
    };
    sync();
    return composerDraft.subscribe(sync);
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

  const [desktopDeliveryState, setDesktopDeliveryState] = useState<
    'sending' | 'delivered' | 'failed' | null
  >(null);
  useEffect(() => setDesktopDeliveryState(null), [room.decodedId, room.userPubkey]);
  useEffect(() => {
    if (!room.desktopExperience || (!win.composerAck && !win.settledTurn)) return;
    setDesktopDeliveryState((state) => (state === 'delivered' ? null : state));
  }, [room.desktopExperience, win.composerAck, win.settledTurn]);

  const [replyTarget, setReplyTarget] = useState<MessageReplyTarget | null>(null);
  const [turnChromeTopInset, setTurnChromeTopInset] = useState(0);
  const [sending, setSending] = useState(false);
  const [cornerProposalAction, setCornerProposalAction] = useState<{
    messageId: string;
    decision: 'open' | 'cancel';
  } | null>(null);

  // Attachments.
  const [pendingAttachments, setPendingAttachments] = useState<PickedChatAttachment[]>([]);
  const pendingAttachmentsRef = useRef<PickedChatAttachment[]>([]);
  const replacePendingAttachments = useCallback(
    (
      update: PickedChatAttachment[] | ((current: PickedChatAttachment[]) => PickedChatAttachment[]),
    ) => {
      const next = typeof update === 'function' ? update(pendingAttachmentsRef.current) : update;
      pendingAttachmentsRef.current = next;
      setPendingAttachments(next);
    },
    [],
  );
  const [attachmentUploader] = useState(createChatAttachmentUploader);
  const [, setAttachmentUploadRevision] = useState(0);
  useEffect(
    () => attachmentUploader.subscribe(() => setAttachmentUploadRevision((r) => r + 1)),
    [attachmentUploader],
  );
  useEffect(() => {
    attachmentUploader.retain(pendingAttachments);
    if (!room.transport || pendingAttachments.length === 0) return;
    attachmentUploader.start(
      room.transport,
      pendingAttachments.filter((a) => pendingAttachmentsRef.current.includes(a)),
    );
  }, [attachmentUploader, pendingAttachments, room.transport]);
  const [attachmentPickerVisible, setAttachmentPickerVisible] = useState(false);

  // Staged corner forward draft & answer prefill.
  const stagedComposerFocusRef = useRef<{ start: number; end: number } | null>(null);
  useEffect(() => {
    const consume = () => {
      const staged = takeCornerComposerDraft(room.decodedId);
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
    if (!room.decodedId || typeof subscribeCornerComposerDraft !== 'function') return;
    return subscribeCornerComposerDraft(room.decodedId, consume);
  }, [replaceInputText, room.decodedId, setDismissedMentionKey]);

  const composerMounted = Boolean(room.roomSurface);
  useEffect(() => {
    const selection = stagedComposerFocusRef.current;
    if (!composerMounted || !selection) return;
    stagedComposerFocusRef.current = null;
    scheduleAnimationFrame(() => focusComposerSelection(composerRef.current, selection, Platform.OS));
  }, [composerMounted, room.decodedId]);

  const composerPrefillRef = useRef<ComposerPrefill | null>(null);
  const offeredPrefillsRef = useRef(new Set<string>());
  const answerPrefill = useMemo(
    () =>
      room.viewerIsAgent || win.anchoredSegmentActive
        ? undefined
        : answerPrefillCandidate(
            win.visibleMessages,
            room.userPubkey,
            (m) =>
              m.authorIdentity?.handle ?? (m.pubkey ? win.agentByPubkey.get(m.pubkey)?.handle : undefined),
            room.isDirectMessage
              ? undefined
              : {
                  roomId: room.decodedId,
                  agents:
                    room.roomSurface?.members
                      .filter((m) => m.identity.kind === 'agent')
                      .map((m) => m.identity) ?? [],
                  viewerIsAgent: room.viewerIsAgent,
                  humanCount:
                    room.roomSurface?.members.filter((m) => m.identity.kind === 'human').length ?? 0,
                },
          ),
    [
      room.decodedId,
      room.isDirectMessage,
      room.roomSurface?.members,
      room.userPubkey,
      room.viewerIsAgent,
      win.agentByPubkey,
      win.anchoredSegmentActive,
      win.visibleMessages,
    ],
  );
  const answerPrefillRef = useRef(answerPrefill);
  answerPrefillRef.current = answerPrefill;
  const applyComposerPrefill = useCallback(
    (plan: ComposerPrefillPlan, agent?: { handle: string; pubkey: string }) => {
      if (plan.kind === 'keep') return;
      const text = plan.kind === 'fill' ? plan.text : '';
      composerPrefillRef.current = plan.kind === 'fill' ? plan.prefill : null;
      if (plan.kind === 'fill' && agent) {
        const handle = agent.handle.replace(/^@/, '');
        selectedAgentMentionsRef.current.set(handle, agent.pubkey);
        selectedMentionsRef.current.set(handle, agent.pubkey);
      }
      replaceInputText(text, { start: text.length, end: text.length });
    },
    [replaceInputText],
  );
  useEffect(() => {
    const candidate = answerPrefillRef.current;
    const plan = planAnswerPrefill({
      draft: inputTextRef.current,
      prefill: composerPrefillRef.current,
      candidate,
      offered: offeredPrefillsRef.current,
    });
    if (plan.kind === 'fill' && candidate) offeredPrefillsRef.current.add(candidate.sourceMessageId);
    applyComposerPrefill(plan, candidate);
  }, [answerPrefill?.sourceMessageId, applyComposerPrefill]);

  // Keyboard lift & desktop shortcuts.
  const { os, native, interactiveDismiss } = chatKeyboardPlatform();
  const closedPadding = composerBottomPadding(os, room.insets.bottom, 0);
  const keyboardOffset =
    room.isArchived || room.isReadOnlyDirectMessage
      ? 0
      : closedPadding - composerBottomPadding(os, room.insets.bottom, 1);
  const keyboardOpen = useKeyboardState((state) => state.height > 0);
  const { progress: keyboardProgress } = useReanimatedKeyboardAnimation();
  const insetsBottom = room.insets.bottom;
  const composerBottomInset = useAnimatedStyle(
    () => ({
      height: !native ? composerBottomPadding('web', insetsBottom, keyboardProgress.value) : closedPadding,
    }),
    [closedPadding, insetsBottom, native],
  );
  useEffect(() => {
    if (!room.desktopExperience || Platform.OS !== 'web' || typeof window === 'undefined') return;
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
  }, [focusComposer, room.closeDesktopWorkPane, room.desktopExperience, room.inspectorRoomId]);

  // Message action & forward sheet state + stable imperative actions factory.
  const [messageActionsTarget, setMessageActionsTarget] = useState<ChatDisplayMessage | null>(null);
  const reactingRef = useRef(new Set<string>());
  const { showCopied: showReportToast, toast: reportToast } = useCopiedToast('message-report-toast');
  const [forwardTarget, setForwardTarget] = useState<ChatDisplayMessage | null>(null);
  const [forwardRooms, setForwardRooms] = useState<readonly ForwardTarget[] | null>(null);
  const [forwardBusyRoomId, setForwardBusyRoomId] = useState<string | null>(null);
  const [forwardError, setForwardError] = useState<string | null>(null);
  const openNewThread = useNewThread(() => room.transport);

  const actionState: ChatComposerActionState = {
    room,
    win,
    composerDraft,
    activeComposerDraftRef,
    composerRef,
    inputTextRef,
    composerInputRevisionRef,
    composerInput,
    selectedAgentMentionsRef,
    selectedMentionsRef,
    sendInFlightRef,
    pendingAttachmentsRef,
    pendingAttachmentsLength: pendingAttachments.length,
    attachmentUploader,
    composerPrefillRef,
    reactingRef,
    replyTarget,
    sending,
    forwardTarget,
    forwardBusyRoomId,
    openNewThread,
    focusComposer,
    replaceInputText,
    applyComposerPrefill,
    replacePendingAttachments,
    showReportToast,
    setReplyTarget,
    setSending,
    setDesktopDeliveryState,
    setAttachmentPickerVisible,
    setMessageActionsTarget,
    setForwardTarget,
    setForwardRooms,
    setForwardBusyRoomId,
    setForwardError,
    setCornerProposalAction,
  };
  const actionStateRef = useRef(actionState);
  actionStateRef.current = actionState;
  const actions = useMemo(() => createChatComposerActions(actionStateRef), []);

  useFocusEffect(
    useCallback(() => {
      if (!room.roomSurface || !room.isFocused()) return;
      publishViewerConversation({
        roomId: room.decodedId,
        messages: room.roomSurface.messages,
        send: (m, dictated) => actions.handleSend({ text: m.text, viewer: m }, dictated).then(Boolean),
      });
      return () => removeViewerConversation(room.decodedId);
    }, [actions, room.decodedId, room.isFocused, room.roomSurface]),
  );

  // Starter prompts & empty ledger.
  const starterPromptDefs = useMemo(() => {
    if (win.emptyLedgerVariant !== 'room' || room.viewerIsAgent) return undefined;
    if (!room.roomSurface) return null;
    if (!room.roomSurface.viewer.permissions.send) return undefined;
    if (!room.workspaceRoster) return null;
    return roomStarterPrompts({
      roomAgent: win.firstRoomAgent,
      workspaceAgentCount: room.workspaceRoster.agents.length,
      canManageWorkspace: room.canManageWorkspace,
      workspaceName: room.workspaceRoster.workspace.name,
    });
  }, [
    room.canManageWorkspace, room.roomSurface, room.viewerIsAgent, room.workspaceRoster,
    win.emptyLedgerVariant, win.firstRoomAgent,
  ]);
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
          room.setMembershipError(null);
          room.setParticipantPickerKind('agent');
          room.openWorkspaceRoster();
          room.setParticipantPickerVisible(true);
        } else if (prompt.action.kind === 'connect-agent') {
          if (room.activeCommunityId && !room.viewerIsAgent) room.setAgentConnectVisible(true);
        } else {
          router.push({
            pathname: '/beeline/members',
            params: { ...(room.activeCommunityId ? { communityId: room.activeCommunityId } : {}), action: 'invite' },
          } as never);
        }
      },
    }));
  }, [actions, room, starterPromptDefs]);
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
      handleWritePermission: room.handleWritePermission,
      beginForward: actions.beginForward,
      handleForwardToNewCorner: room.handleForwardToNewCorner,
      handleConfirmTargetBranch: room.handleConfirmTargetBranch,
      handleOpenChannelReference: room.handleOpenChannelReference,
      handleOpenMention: room.handleOpenMention,
    },
    `${room.decodedId}\0${room.cacheViewerPubkey}`,
  );
  const knownAgentPubkeys = useMemo(() => knownAgentPubkeysFor(win.agentByPubkey), [win.agentByPubkey]);
  const resolvePillIdentity = useCallback(
    (id: string, name: string, kind?: 'human' | 'agent') =>
      resolvePillIdentityFor(id, name, kind, win.agentByPubkey, win.personProfileByPubkey),
    [win.agentByPubkey, win.personProfileByPubkey],
  );
  const renderMessage = useCallback(
    (item: ChatDisplayMessage, context: Parameters<typeof renderTranscriptMessage>[1]) =>
      renderTranscriptMessage(item, context, room, win, {
        resolvePillIdentity,
        rowActions,
        handleChoiceAnswer: actions.handleChoiceAnswerWithFocus,
        replyTargetForMessage: actions.replyTargetForMessage,
        beginReply: actions.beginReply,
        openMessageActions: actions.openMessageActions,
        handleReactToMessage: actions.handleReactToMessage,
        handleReportMessage: actions.handleReportMessage,
        handleCornerProposalDecision: actions.handleCornerProposalDecision,
      }),
    [actions, resolvePillIdentity, room, rowActions, win],
  );
  const failureGroups = useMemo(
    () => messageFailureGroups(win.visibleMessages, room.outbox.states),
    [room.outbox.states, win.visibleMessages],
  );
  const presentationForMessage = useCallback(
    (item: ChatDisplayMessage) =>
      buildMessagePresentation(item, room, win, failureGroups, cornerProposalAction),
    [cornerProposalAction, failureGroups, room, win],
  );
  const pendingMessageContext = useCallback(
    (item: ChatDisplayMessage) => buildPendingMessageContext(item, win.visibleMessages, knownAgentPubkeys),
    [knownAgentPubkeys, win.visibleMessages],
  );
  const renderItem = useRoomMessageRenderItem({
    render: renderMessage,
    presentationForMessage,
    pendingContext: pendingMessageContext,
    continuedIds: win.continuedAttributionIds,
    precedingMessageById: win.immediatelyPrecedingVisibleMessageById,
    messageById: win.visibleMessageById,
    firstNewMessageId: win.firstNewMessageId,
    arrivalFlashMessageId: win.arrivalFlashMessageId,
    sourceLandingFlashMessageId: win.sourceLandingFlashMessageId,
  });

  const composerRoom = useComposerRoom(room.roomSurface);
  const channelRooms = useChannelRooms(room.workspaceChats);
  const composerActions = useScopedCallbacks(
    {
      runSlashVerb: actions.runSlashVerb,
      handleSend: actions.handleSend,
      speechHints: win.speechHints,
      handleReconnectRoomRepository: room.handleReconnectRoomRepository,
      handleAddGitHubAccount: room.handleAddGitHubAccount,
      handleAskOwnerGrant: room.handleAskOwnerGrant,
      handleCreateGitHubRepository: room.handleCreateGitHubRepository,
      handleManageGitHubInstallation: room.handleManageGitHubInstallation,
      handleSelectRoomRepoCandidate: room.handleSelectRoomRepoCandidate,
    },
    room.decodedId,
  );

  return {
    composerRef, inputTextRef, composerInputRevisionRef, composerFocused, setComposerFocused,
    composerInput, composerDraft, setInputText, replaceInputText, insertedStarterRef,
    setInputSelection, setComposerHeight, setHighlightedMentionIndex, setDismissedMentionKey,
    setHighlightedSlashVerbIndex, desktopDeliveryState, replyTarget, setReplyTarget,
    turnChromeTopInset, setTurnChromeTopInset, sending, pendingAttachments, pendingAttachmentsRef,
    replacePendingAttachments, attachmentUploader, attachmentPickerVisible,
    setAttachmentPickerVisible, native, interactiveDismiss, keyboardOffset, keyboardOpen,
    composerBottomInset, messageActionsTarget, setMessageActionsTarget, reportToast,
    showReportToast, forwardTarget, setForwardTarget, forwardRooms, setForwardRooms,
    forwardBusyRoomId, forwardError, setForwardError, emptyLedger, starterPrompts, starterIntro,
    renderItem, composerRoom, channelRooms, composerActions, ...actions,
  };
}
