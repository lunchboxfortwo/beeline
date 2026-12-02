import type React from 'react';
import { Platform, type TextInput } from 'react-native';
import { router, type Href } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import * as DocumentPicker from 'expo-document-picker';
import * as Haptics from 'expo-haptics';
import * as ImagePicker from 'expo-image-picker';
import type { MessageReactionEmoji } from '@beeline/api-contract/phone';
import { Modal } from '@/modal';
import { scheduleAnimationFrame } from '@/buzz/host-scheduler';
import {
  createChatAttachmentUploader,
  MAX_MESSAGE_ATTACHMENTS,
  pastedImageAttachment,
  pickedPhotoAttachments,
  type PickedChatAttachment,
} from '@/buzz/chat-attachment';
import { beginReplyTarget, type MessageReplyTarget } from '@/buzz/message-reply';
import { planReplyPrefill, type ComposerPrefill, type ComposerPrefillPlan } from '@/buzz/composer-prefill';
import { planComposerFill, type ComposerMention } from '@/buzz/composer-fill';
import { focusComposerSelection } from '@/buzz/composer-selection';
import {
  activeMentionAtCursor,
  recordMentionPick,
  replaceActiveMention,
} from '@/buzz/room-participants';
import {
  activeChannelAtCursor,
  channelSuggestionText,
  replaceActiveChannel,
  type ChannelSuggestion,
} from '@/buzz/channel-suggestions';
import type { BuiltInSlashVerbId } from '@/buzz/slash-verbs';
import type { ForwardTarget } from '@/buzz/message-forward';
import type { ComposerInputRevision, DictatedSend } from '@/components/buzz/ConversationComposer';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import type { TextDraft } from '@/buzz/text-draft-store';
import type { ComposerInput, InputSelection } from './ChatComposerPane';
import {
  COMPOSER_MIN_HEIGHT,
  type MessageShortcut,
  type RoomMemberOption,
} from './chat-surface-values';
import {
  deleteChatMessage,
  forwardChatMessage,
  loadForwardTargets,
  reactToChatMessage,
  replyTargetForMessage as buildReplyTargetForMessage,
  reportChatMessage,
  sendChatMessage,
} from './chat-send';
import type { ChatRoomOwner } from './useChatRoomOwner';
import type { ChatWindowOwner } from './useChatWindowOwner';

export type ReplacePendingAttachments = (
  update: PickedChatAttachment[] | ((current: PickedChatAttachment[]) => PickedChatAttachment[]),
) => void;

type Setter<T> = React.Dispatch<React.SetStateAction<T>>;

export type ChatComposerRoomSlice = Pick<
  ChatRoomOwner,
  | 'decodedId'
  | 'parentChannelId'
  | 'activeCommunityId'
  | 'cacheViewerPubkey'
  | 'userPubkey'
  | 'canManageWorkspace'
  | 'isCorner'
  | 'isDirectMessage'
  | 'isArchived'
  | 'desktopExperience'
  | 'chatListKey'
  | 'githubScope'
  | 'roomSurface'
  | 'roomClient'
  | 'transport'
  | 'setSessionTransport'
  | 'outbox'
  | 'sendPreview'
  | 'messageRecordScope'
  | 'workspaceChatList'
  | 'roomRepository'
  | 'roomRepositoryResolved'
  | 'roomRepoAccessIssue'
  | 'roomRepoCandidates'
  | 'starPrompt'
  | 'presenceNow'
  | 'isFocused'
  | 'captureUntaggedSend'
  | 'applyRoomMessageResult'
  | 'applyPendingAgentCommands'
  | 'acknowledgeReadMark'
  | 'openWorkspaceRoster'
  | 'setMembershipError'
  | 'setParticipantPickerKind'
  | 'setParticipantPickerVisible'
  | 'setCreatePollVisible'
  | 'setCornerOpenRepoPrompt'
  | 'startRenameFromTitle'
  | 'handleConnectAgent'
  | 'handleCloseCorner'
  | 'handleWritePermission'
  | 'handleConfirmTargetBranch'
  | 'handleChoiceAnswer'
>;

export type ChatComposerWindowSlice = Pick<
  ChatWindowOwner,
  | 'desktopTranscript'
  | 'displayRoomName'
  | 'chronologicalMessagesRef'
  | 'roomParticipants'
  | 'roomAgents'
  | 'firstRoomAgent'
  | 'agentByPubkey'
  | 'personProfileByPubkey'
  | 'agentPresences'
  | 'activeAgentTurn'
  | 'pendingCornerRequest'
  | 'pendingTargetBranchProposal'
  | 'scrollController'
  | 'landAtOwnSend'
  | 'addMessages'
  | 'reconcileOptimistic'
  | 'removeOptimistic'
  | 'optimisticReactionsRef'
  | 'setOptimisticReactions'
  | 'setOptimisticDeletes'
  | 'setPendingAck'
  | 'setReceivedSteer'
>;

export interface ChatComposerActionState {
  room: ChatComposerRoomSlice;
  win: ChatComposerWindowSlice;
  composerDraft: TextDraft<string>;
  activeComposerDraftRef: React.MutableRefObject<TextDraft<string>>;
  composerRef: React.RefObject<TextInput | null>;
  inputTextRef: React.MutableRefObject<string>;
  composerInputRevisionRef: ComposerInputRevision;
  composerInput: ComposerInput;
  selectedAgentMentionsRef: React.MutableRefObject<Map<string, string>>;
  selectedMentionsRef: React.MutableRefObject<Map<string, string>>;
  sendInFlightRef: React.MutableRefObject<boolean>;
  pendingAttachmentsRef: React.MutableRefObject<PickedChatAttachment[]>;
  pendingAttachmentsLength: number;
  attachmentUploader: ReturnType<typeof createChatAttachmentUploader>;
  composerPrefillRef: React.MutableRefObject<ComposerPrefill | null>;
  reactingRef: React.MutableRefObject<Set<string>>;
  replyTarget: MessageReplyTarget | null;
  sending: boolean;
  forwardTarget: ChatDisplayMessage | null;
  forwardBusyRoomId: string | null;
  openNewThread: (roomId: string) => Promise<unknown>;
  focusComposer: () => void;
  replaceInputText: (text: string, selection?: React.SetStateAction<InputSelection>) => void;
  applyComposerPrefill: (plan: ComposerPrefillPlan, agent?: { handle: string; pubkey: string }) => void;
  replacePendingAttachments: ReplacePendingAttachments;
  showReportToast: (message: string) => void;
  setReplyTarget: Setter<MessageReplyTarget | null>;
  setSending: Setter<boolean>;
  setDesktopDeliveryState: Setter<'sending' | 'delivered' | 'failed' | null>;
  setAttachmentPickerVisible: Setter<boolean>;
  setMessageActionsTarget: Setter<ChatDisplayMessage | null>;
  setForwardTarget: Setter<ChatDisplayMessage | null>;
  setForwardRooms: Setter<readonly ForwardTarget[] | null>;
  setForwardBusyRoomId: Setter<string | null>;
  setForwardError: Setter<string | null>;
  setCornerProposalAction: Setter<{ messageId: string; decision: 'open' | 'cancel' } | null>;
}

function stageBrowserFilesInto(
  files: File[],
  prefix: string,
  currentCount: number,
  replacePendingAttachments: ReplacePendingAttachments,
) {
  const picked = files.slice(0, MAX_MESSAGE_ATTACHMENTS - currentCount);
  if (!picked.length) return;
  replacePendingAttachments((current) => [
    ...current,
    ...picked.map((file) => ({
      uri: URL.createObjectURL(file),
      name: file.name || `${prefix}-${Date.now()}`,
      mimeType: file.type || 'application/octet-stream',
      size: file.size,
      source: 'file' as const,
    })),
  ]);
}

async function pickPhotoInto(
  currentCount: number,
  replacePendingAttachments: ReplacePendingAttachments,
) {
  const remaining = MAX_MESSAGE_ATTACHMENTS - currentCount;
  if (remaining <= 0) {
    Modal.alert(
      'Attachment limit reached',
      `A message can include up to ${MAX_MESSAGE_ATTACHMENTS} attachments.`,
    );
    return;
  }
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'],
    allowsMultipleSelection: true,
    selectionLimit: remaining,
    quality: 1,
    exif: false,
  });
  if (result.canceled || result.assets.length === 0) return;
  replacePendingAttachments((current) => [
    ...current,
    ...pickedPhotoAttachments(result.assets).slice(0, MAX_MESSAGE_ATTACHMENTS - current.length),
  ]);
}

async function pickDocumentInto(
  currentCount: number,
  replacePendingAttachments: ReplacePendingAttachments,
) {
  if (currentCount >= MAX_MESSAGE_ATTACHMENTS) {
    Modal.alert(
      'Attachment limit reached',
      `A message can include up to ${MAX_MESSAGE_ATTACHMENTS} attachments.`,
    );
    return;
  }
  const result = await DocumentPicker.getDocumentAsync({
    copyToCacheDirectory: true,
    multiple: false,
    type: '*/*',
  });
  const asset = result.canceled ? undefined : result.assets[0];
  if (!asset) return;
  replacePendingAttachments((current) => [
    ...current,
    {
      uri: asset.uri,
      name: asset.name?.trim() || `file-${Date.now()}`,
      mimeType: asset.mimeType ?? 'application/octet-stream',
      size: asset.size ?? 0,
      source: 'file',
    },
  ]);
}

async function pasteImageInto(
  currentCount: number,
  replacePendingAttachments: ReplacePendingAttachments,
) {
  if (currentCount >= MAX_MESSAGE_ATTACHMENTS) {
    Modal.alert(
      'Attachment limit reached',
      `A message can include up to ${MAX_MESSAGE_ATTACHMENTS} attachments.`,
    );
    return;
  }
  if (!(await Clipboard.hasImageAsync())) {
    Modal.alert('Nothing to paste', 'Copy an image first, then try again.');
    return;
  }
  const image = await Clipboard.getImageAsync({ format: 'png' });
  if (!image) return;
  const attachment = await pastedImageAttachment(image);
  replacePendingAttachments((current) => [...current, attachment]);
}

export function createChatComposerActions(
  ref: React.MutableRefObject<ChatComposerActionState>,
) {
  const caretToken = <Token,>(at: (text: string, cursor: number) => Token | null) => {
    const s = ref.current;
    const { selection } = s.composerInput.get();
    return selection.start === selection.end ? at(s.inputTextRef.current, selection.start) : null;
  };

  const replyTargetForMessage = (message: ChatDisplayMessage) => {
    const { win } = ref.current;
    return buildReplyTargetForMessage(message, win.agentByPubkey, win.personProfileByPubkey);
  };

  const canDeleteMessage = (m: ChatDisplayMessage) =>
    !m.deleted &&
    !m.isAgentActivity &&
    !m.isAgentDraft &&
    (m.isUser || ref.current.room.canManageWorkspace);

  const clearSlashComposer = () => {
    const s = ref.current;
    s.replaceInputText('', { start: 0, end: 0 });
    s.composerInput.setComposerHeight(COMPOSER_MIN_HEIGHT);
    s.composerInput.setDismissedSlashText(null);
    s.composerInput.setHighlightedSlashVerbIndex(0);
    s.focusComposer();
  };

  const fillComposer = (
    text: string,
    options: { mention?: ComposerMention; focusOnRefusal?: boolean } = {},
  ) => {
    const s = ref.current;
    const plan = planComposerFill({ draft: s.inputTextRef.current, text, ...options });
    if (plan.focus) s.focusComposer();
    if (!plan.fill) return false;
    if (plan.fill.mention) {
      s.selectedAgentMentionsRef.current.set(plan.fill.mention.handle, plan.fill.mention.pubkey);
      s.selectedMentionsRef.current.set(plan.fill.mention.handle, plan.fill.mention.pubkey);
    }
    s.replaceInputText(plan.fill.text, plan.fill.selection);
    return true;
  };

  const handleSend = (shortcut?: MessageShortcut, dictated?: DictatedSend) =>
    sendChatMessage(ref.current, shortcut, dictated);

  return {
    replyTargetForMessage,
    canDeleteMessage,
    fillComposer,
    handleSend,
    chooseAttachment: () => ref.current.setAttachmentPickerVisible(true),
    pickPhoto: () =>
      pickPhotoInto(ref.current.pendingAttachmentsLength, ref.current.replacePendingAttachments),
    pickDocument: () =>
      pickDocumentInto(ref.current.pendingAttachmentsLength, ref.current.replacePendingAttachments),
    pasteImage: () =>
      pasteImageInto(ref.current.pendingAttachmentsLength, ref.current.replacePendingAttachments),
    handleDesktopDrop: (event: React.DragEvent<HTMLElement>) => {
      const s = ref.current;
      if (!s.room.desktopExperience || s.sending) return;
      event.preventDefault();
      stageBrowserFilesInto(
        Array.from(event.dataTransfer.files),
        'file',
        s.pendingAttachmentsLength,
        s.replacePendingAttachments,
      );
    },
    handleDesktopPaste: (event: ClipboardEvent) => {
      const s = ref.current;
      if (!s.room.desktopExperience || s.sending) return;
      const files = Array.from(event.clipboardData?.files ?? []);
      if (!files.length) return;
      event.preventDefault();
      stageBrowserFilesInto(
        files,
        'clipboard',
        s.pendingAttachmentsLength,
        s.replacePendingAttachments,
      );
    },
    selectMention: (participant: RoomMemberOption) => {
      const s = ref.current;
      const activeMention = caretToken(activeMentionAtCursor);
      if (!activeMention) return;
      const inserted = replaceActiveMention(s.inputTextRef.current, activeMention, participant.handle);
      if (participant.kind === 'agent') {
        s.selectedAgentMentionsRef.current.set(participant.handle, participant.pubkey);
      }
      recordMentionPick(s.selectedMentionsRef.current, participant);
      const nextSelection = { start: inserted.cursor, end: inserted.cursor };
      const completed = activeMentionAtCursor(inserted.text, inserted.cursor);
      s.replaceInputText(inserted.text, (cur) =>
        cur.start === nextSelection.start && cur.end === nextSelection.end ? cur : nextSelection,
      );
      s.composerInput.setDismissedMentionKey(
        completed ? `${inserted.text}:${completed.start}:${completed.end}` : null,
      );
      s.composerInput.setHighlightedMentionIndex(0);
      scheduleAnimationFrame(() =>
        focusComposerSelection(s.composerRef.current, nextSelection, Platform.OS),
      );
      void Haptics.selectionAsync();
    },
    selectChannel: (suggestion: ChannelSuggestion) => {
      const s = ref.current;
      const activeChannel = caretToken(activeChannelAtCursor);
      if (!activeChannel) return;
      const inserted = replaceActiveChannel(
        s.inputTextRef.current,
        activeChannel,
        channelSuggestionText(suggestion),
      );
      const nextSelection = { start: inserted.cursor, end: inserted.cursor };
      s.replaceInputText(inserted.text, nextSelection);
      s.composerInput.setHighlightedMentionIndex(0);
      scheduleAnimationFrame(() =>
        focusComposerSelection(s.composerRef.current, nextSelection, Platform.OS),
      );
      void Haptics.selectionAsync();
    },
    dismissSlashMenu: () => {
      clearSlashComposer();
      void Haptics.selectionAsync();
    },
    runSlashVerb: (verb: BuiltInSlashVerbId) => {
      clearSlashComposer();
      void Haptics.selectionAsync();
      const { room: r, win: w, openNewThread } = ref.current;
      switch (verb) {
        case 'build':
          void openNewThread(r.decodedId);
          return;
        case 'poll':
          r.setCreatePollVisible(true);
          return;
        case 'schedule':
          if (!r.canManageWorkspace || !r.activeCommunityId) return;
          router.push({
            pathname: '/beeline/settings/schedules',
            params: { roomId: r.decodedId, workspaceId: r.activeCommunityId },
          } as unknown as Href);
          return;
        case 'workflow':
          if (!r.canManageWorkspace) return;
          router.push({
            pathname: '/beeline/settings/workflows',
            params: { roomId: r.decodedId },
          } as unknown as Href);
          return;
        case 'open-corner':
          if (w.pendingCornerRequest) void r.handleWritePermission(w.pendingCornerRequest, 'allow');
          return;
        case 'rename':
          r.startRenameFromTitle();
          return;
        case 'close-corner':
          void r.handleCloseCorner();
          return;
        case 'change-target-branch':
          if (w.pendingTargetBranchProposal) {
            void r.handleConfirmTargetBranch(w.pendingTargetBranchProposal);
          }
          return;
        case 'add-agent':
          if (!r.canManageWorkspace) {
            r.handleConnectAgent();
            return;
          }
          r.setMembershipError(null);
          r.setParticipantPickerKind('agent');
          r.openWorkspaceRoster();
          r.setParticipantPickerVisible(true);
          return;
        case 'invite':
          if (!r.canManageWorkspace) return;
          r.setMembershipError(null);
          r.setParticipantPickerKind('person');
          r.openWorkspaceRoster();
          r.setParticipantPickerVisible(true);
      }
    },
    beginReply: (message: ChatDisplayMessage) => {
      const s = ref.current;
      const target = beginReplyTarget(
        message,
        s.win.chronologicalMessagesRef.current,
        replyTargetForMessage(message),
        s.room.decodedId,
      );
      if (!target) return;
      s.setReplyTarget(target);
      if (target.isAgent && target.authorHandle && target.authorPubkey) {
        s.applyComposerPrefill(
          planReplyPrefill({
            draft: s.inputTextRef.current,
            prefill: s.composerPrefillRef.current,
            handle: target.authorHandle,
            pubkey: target.authorPubkey,
            sourceMessageId: target.messageId,
          }),
          { handle: target.authorHandle, pubkey: target.authorPubkey },
        );
      }
      s.composerInput.setDismissedMentionKey(null);
      void Haptics.selectionAsync();
      s.focusComposer();
    },
    handleReactToMessage: (message: ChatDisplayMessage, emoji: MessageReactionEmoji) =>
      reactToChatMessage(ref.current, message, emoji),
    handleReportMessage: (message: ChatDisplayMessage) => reportChatMessage(ref.current, message),
    handleDeleteMessage: (message: ChatDisplayMessage) =>
      deleteChatMessage(ref.current, message, canDeleteMessage(message)),
    openMessageActions: (message: ChatDisplayMessage) => {
      if (message.isAgentDraft || message.deleted) return;
      void Haptics.selectionAsync();
      ref.current.setMessageActionsTarget(message);
    },
    beginForward: (message: ChatDisplayMessage) => loadForwardTargets(ref.current, message),
    forwardToRoom: (target: ForwardTarget) => forwardChatMessage(ref.current, target),
    handleCornerProposalDecision: (message: ChatDisplayMessage, decision: 'open' | 'cancel') => {
      const s = ref.current;
      if (s.sendInFlightRef.current) return;
      const proposalReplyTarget = {
        ...replyTargetForMessage(message),
        ...(message.reference ? { reference: message.reference } : {}),
      };
      s.setCornerProposalAction({ messageId: message.id, decision });
      void handleSend({
        text: decision === 'open' ? 'go' : 'cancel',
        replyTarget: proposalReplyTarget,
      }).finally(() =>
        s.setCornerProposalAction((c) =>
          c?.messageId === message.id && c.decision === decision ? null : c,
        ),
      );
    },
    handleChoiceAnswerWithFocus: async (choiceId: string, optionId: string) => {
      if (await ref.current.room.handleChoiceAnswer(choiceId, optionId)) {
        ref.current.focusComposer();
      }
    },
    startCornerMessage: () => {
      const s = ref.current;
      const agent = s.win.firstRoomAgent;
      const handle = agent?.handle?.replace(/^@/, '');
      if (!handle || !agent) return s.focusComposer();
      fillComposer(`@${handle} `, {
        mention: { handle, pubkey: agent.pubkey },
        focusOnRefusal: true,
      });
    },
  };
}
