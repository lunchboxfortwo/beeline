import { useTextDraft } from '@/buzz/use-text-draft';
import {
  getPendingCornerAttempt,
  parsePendingCornerAttemptId,
  setPendingCornerAttemptDraft,
} from '@/buzz/pending-corner-attempt';
import React, { useEffect, useState, useRef, useCallback } from 'react';
import { BuzzRigTransport } from '@/sync/transport';
import { type ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { desktopDraftKey } from '@/buzz/desktop-workbench-state';
import { createChatAttachmentUploader, type PickedChatAttachment } from '@/buzz/chat-attachment';
import { type MessageReplyTarget } from '@/buzz/message-reply';
import { useCopiedToast } from '@/components/buzz/CopiedToast';
import { type ForwardTarget } from '@/buzz/message-forward';
import { COMPOSER_MIN_HEIGHT } from './chat-surface-values';

type Props = [
  decodedId: string,
  userPubkey: string,
  desktopExperience: boolean,
  outbox: import("@/app/(app)/beeline/chat/useRoomSurfaceSession").RoomSurfaceOutboxHandle,
  transport: BuzzRigTransport | null,
];

export function useChatComposerDraft([
  decodedId, userPubkey, desktopExperience, outbox, transport,
]: Props): [
  inputText: string,
  setDesktopDeliveryState: React.Dispatch<React.SetStateAction<"failed" | "sending" | "delivered" | null>>,
  setInputText: (update: string | ((previous: string) => string)) => void,
  setInputSelection: React.Dispatch<React.SetStateAction<{ start: number; end: number; }>>,
  setDismissedMentionKey: React.Dispatch<React.SetStateAction<string | null>>,
  inputSelection: { start: number; end: number; },
  dismissedMentionKey: string | null,
  optimisticDeletes: Record<string, true>,
  optimisticReactions: Record<string, readonly import("@beeline/api-contract/phone").MessageReactionView[] | undefined>,
  dismissedSlashText: string | null,
  setHighlightedSlashVerbIndex: React.Dispatch<React.SetStateAction<number>>,
  composerHeight: number,
  setReplyTarget: React.Dispatch<React.SetStateAction<MessageReplyTarget | null>>,
  reactingRef: React.RefObject<Set<string>>,
  optimisticReactionsRef: React.RefObject<Record<string, readonly import("@beeline/api-contract/phone").MessageReactionView[] | undefined>>,
  setOptimisticReactions: React.Dispatch<React.SetStateAction<Record<string, readonly import("@beeline/api-contract/phone").MessageReactionView[] | undefined>>>,
  showReportToast: (message: string) => void,
  setOptimisticDeletes: React.Dispatch<React.SetStateAction<Record<string, true>>>,
  setMessageActionsTarget: React.Dispatch<React.SetStateAction<ChatDisplayMessage | null>>,
  setForwardTarget: React.Dispatch<React.SetStateAction<ChatDisplayMessage | null>>,
  setForwardRooms: React.Dispatch<React.SetStateAction<readonly ForwardTarget[] | null>>,
  setForwardError: React.Dispatch<React.SetStateAction<string | null>>,
  forwardTarget: ChatDisplayMessage | null,
  forwardBusyRoomId: string | null,
  setForwardBusyRoomId: React.Dispatch<React.SetStateAction<string | null>>,
  composerDraft: import("@/buzz/text-draft-store").TextDraft<string>,
  replyTarget: MessageReplyTarget | null,
  pendingAttachmentsRef: React.RefObject<PickedChatAttachment[]>,
  setSending: React.Dispatch<React.SetStateAction<boolean>>,
  attachmentUploader: { state(attachment: PickedChatAttachment): import("@/buzz/chat-attachment").ChatAttachmentUploadState | undefined; subscribe(listener: () => void): () => void; start(client: import("@beeline/buzz-client").BuzzClient, attachments: readonly PickedChatAttachment[]): void; retain(attachments: readonly PickedChatAttachment[]): void; hold(attachments: readonly PickedChatAttachment[]): (keep: boolean) => void; uploadAll(client: import("@beeline/buzz-client").BuzzClient, attachments: readonly PickedChatAttachment[]): Promise<import("@beeline/buzz-client").AttachmentReference[]>; },
  activeComposerDraftRef: React.RefObject<import("@/buzz/text-draft-store").TextDraft<string>>,
  setComposerInputRevision: React.Dispatch<React.SetStateAction<number>>,
  setComposerHeight: React.Dispatch<React.SetStateAction<number>>,
  replacePendingAttachments: (update: PickedChatAttachment[] | ((current: PickedChatAttachment[]) => PickedChatAttachment[])) => void,
  setCornerProposalAction: React.Dispatch<React.SetStateAction<{ messageId: string; decision: "open" | "cancel"; } | null>>,
  pendingAttachments: PickedChatAttachment[],
  setAttachmentPickerVisible: React.Dispatch<React.SetStateAction<boolean>>,
  setHighlightedMentionIndex: React.Dispatch<React.SetStateAction<number>>,
  setRoomRepoListLoading: React.Dispatch<React.SetStateAction<boolean>>,
  setRoomRepoError: React.Dispatch<React.SetStateAction<string | null>>,
  setShowRoomRepoPicker: React.Dispatch<React.SetStateAction<boolean>>,
  setRoomRepoNotice: React.Dispatch<React.SetStateAction<string | null>>,
  roomRepoBusy: boolean,
  setRoomRepoBusy: React.Dispatch<React.SetStateAction<boolean>>,
  roomRepoListLoading: boolean,
  roomRepoError: string | null,
  roomRepoNotice: string | null,
  showRoomRepoPicker: boolean,
  sending: boolean,
  setDismissedSlashText: React.Dispatch<React.SetStateAction<string | null>>,
  highlightedSlashVerbIndex: number,
  failedOutboxIds: ReadonlySet<string>,
  cornerProposalAction: { messageId: string; decision: "open" | "cancel"; } | null,
  turnChromeTopInset: number,
  setTurnChromeTopInset: React.Dispatch<React.SetStateAction<number>>,
  highlightedMentionIndex: number,
  desktopDeliveryState: "failed" | "sending" | "delivered" | null,
  composerInputRevision: number,
  reportToast: React.ReactNode,
  attachmentPickerVisible: boolean,
  messageActionsTarget: ChatDisplayMessage | null,
  forwardError: string | null,
  forwardRooms: readonly ForwardTarget[] | null,
] {

  const pendingAttemptId = parsePendingCornerAttemptId(decodedId);
  const lastPendingAttemptIdRef = useRef<string | undefined>(pendingAttemptId);
  if (pendingAttemptId) lastPendingAttemptIdRef.current = pendingAttemptId;
  const carriedPendingDraft =
    pendingAttemptId
      ? (getPendingCornerAttempt(pendingAttemptId)?.draft ?? '')
      : lastPendingAttemptIdRef.current
        ? (getPendingCornerAttempt(lastPendingAttemptIdRef.current)?.authoritativeCornerId === decodedId
            ? (getPendingCornerAttempt(lastPendingAttemptIdRef.current)?.draft ?? '')
            : '')
        : '';

  const [inputText, rawSetInputText, composerDraft] = useTextDraft(
    `composer:${decodedId}`,
    carriedPendingDraft,
    userPubkey || null,
    desktopExperience && !pendingAttemptId ? desktopDraftKey(decodedId) : undefined,
  );

  const setInputText = useCallback(
    (update: string | ((previous: string) => string)) => {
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

  // Keep the pending attempt's draft mirror current during createCorner flight so
  // both authoritative binding and terminal rollback retain every typed character.
  useEffect(() => {
    if (pendingAttemptId) {
      setPendingCornerAttemptDraft(pendingAttemptId, inputText);
    }
  }, [pendingAttemptId, inputText]);

  // Persist a draft carried across pending -> authoritative cornerId binding.
  useEffect(() => {
    if (!pendingAttemptId && carriedPendingDraft && !composerDraft.hasEdits) {
      composerDraft.set(carriedPendingDraft);
      lastPendingAttemptIdRef.current = undefined;
    }
  }, [pendingAttemptId, carriedPendingDraft, composerDraft]);

  const [composerInputRevision, setComposerInputRevision] = useState(0);

  const [desktopDeliveryState, setDesktopDeliveryState] = useState<
    'sending' | 'delivered' | 'failed' | null
  >(null);

  const [replyTarget, setReplyTarget] = useState<MessageReplyTarget | null>(null);

  const [turnChromeTopInset, setTurnChromeTopInset] = useState(0);

  const [composerHeight, setComposerHeight] = useState(COMPOSER_MIN_HEIGHT);

  const [inputSelection, setInputSelection] = useState({ start: 0, end: 0 });

  const [highlightedMentionIndex, setHighlightedMentionIndex] = useState(0);

  const [dismissedMentionKey, setDismissedMentionKey] = useState<string | null>(null);

  const [highlightedSlashVerbIndex, setHighlightedSlashVerbIndex] = useState(0);

  const [dismissedSlashText, setDismissedSlashText] = useState<string | null>(null);

  const [sending, setSending] = useState(false);

  const [cornerProposalAction, setCornerProposalAction] = useState<{
    messageId: string;
    decision: 'open' | 'cancel';
  } | null>(null);

  const failedOutboxIds = outbox.failedIds;

  const [pendingAttachments, setPendingAttachments] = useState<PickedChatAttachment[]>([]);

  // Paste/drop and Enter can land in one browser event batch. Keep the staged
  // files current synchronously so dispatch does not read the previous render
  // and then clear a screenshot it never uploaded.
  const pendingAttachmentsRef = useRef<PickedChatAttachment[]>([]);

  const replacePendingAttachments = useCallback(
    (
      update:
        PickedChatAttachment[] | ((current: PickedChatAttachment[]) => PickedChatAttachment[]),
    ) => {
      const next = typeof update === 'function' ? update(pendingAttachmentsRef.current) : update;
      pendingAttachmentsRef.current = next;
      setPendingAttachments(next);
    },
    [],
  );

  // Staged photos and files start uploading as soon as they land in the
  // composer, so send only waits for whatever is still in flight.
  const [attachmentUploader] = useState(createChatAttachmentUploader);

  // Each row shows its own upload state, so redraw whenever one changes.
  const [, setAttachmentUploadRevision] = useState(0);

  useEffect(
    () =>
      attachmentUploader.subscribe(() => setAttachmentUploadRevision((revision) => revision + 1)),
    [attachmentUploader],
  );

  useEffect(() => {
    attachmentUploader.retain(pendingAttachments);
    if (!transport || pendingAttachments.length === 0) return;
    void transport
      .ensureClient()
      .then((client) =>
        attachmentUploader.start(
          client,
          pendingAttachments.filter((attachment) =>
            pendingAttachmentsRef.current.includes(attachment),
          ),
        ),
      )
      .catch(() => undefined);
  }, [attachmentUploader, pendingAttachments, transport]);

  const [attachmentPickerVisible, setAttachmentPickerVisible] = useState(false);

  const [messageActionsTarget, setMessageActionsTarget] = useState<ChatDisplayMessage | null>(null);

  const [optimisticReactions, setOptimisticReactions] = useState<Record<string, ChatDisplayMessage['reactions']>>({});

  const optimisticReactionsRef = useRef(optimisticReactions);

  optimisticReactionsRef.current = optimisticReactions;

  const [optimisticDeletes, setOptimisticDeletes] = useState<Record<string, true>>({});

  const reactingRef = useRef(new Set<string>());

  const { showCopied: showReportToast, toast: reportToast } =
    useCopiedToast('message-report-toast');

  const [forwardTarget, setForwardTarget] = useState<ChatDisplayMessage | null>(null);

  const [forwardRooms, setForwardRooms] = useState<readonly ForwardTarget[] | null>(null);

  const [forwardBusyRoomId, setForwardBusyRoomId] = useState<string | null>(null);

  const [forwardError, setForwardError] = useState<string | null>(null);

  // What this corner inherited from the Room it was opened out of: the task
  // the daemon recorded on its create event, and the bounded window of Room
  // conversation that preceded it. Corner-only; a Room never reads it.

  // The repo this Room owns, or `null` for a chat-only Room. Corners never
  // read this — a corner has no room-repository binding of its own; the
  // daemon resolves its working repo from its parent Room instead.
  const [showRoomRepoPicker, setShowRoomRepoPicker] = useState(false);

  const [roomRepoBusy, setRoomRepoBusy] = useState(false);

  const [roomRepoListLoading, setRoomRepoListLoading] = useState(false);

  const [roomRepoError, setRoomRepoError] = useState<string | null>(null);

  const [roomRepoNotice, setRoomRepoNotice] = useState<string | null>(null);
  return [
    inputText, setDesktopDeliveryState, setInputText, setInputSelection, setDismissedMentionKey,
    inputSelection,
    dismissedMentionKey, optimisticDeletes,
    optimisticReactions, dismissedSlashText, setHighlightedSlashVerbIndex, composerHeight,
    setReplyTarget, reactingRef, optimisticReactionsRef, setOptimisticReactions, showReportToast,
    setOptimisticDeletes, setMessageActionsTarget, setForwardTarget, setForwardRooms,
    setForwardError, forwardTarget, forwardBusyRoomId, setForwardBusyRoomId, composerDraft,
    replyTarget, pendingAttachmentsRef, setSending, attachmentUploader, activeComposerDraftRef,
    setComposerInputRevision, setComposerHeight, replacePendingAttachments, setCornerProposalAction,
    pendingAttachments, setAttachmentPickerVisible, setHighlightedMentionIndex, setRoomRepoListLoading, setRoomRepoError, setShowRoomRepoPicker,
    setRoomRepoNotice, roomRepoBusy, setRoomRepoBusy, roomRepoListLoading, roomRepoError,
    roomRepoNotice, showRoomRepoPicker, sending, setDismissedSlashText, highlightedSlashVerbIndex,
    failedOutboxIds, cornerProposalAction, turnChromeTopInset, setTurnChromeTopInset,
    highlightedMentionIndex, desktopDeliveryState, composerInputRevision, reportToast,
    attachmentPickerVisible, messageActionsTarget, forwardError, forwardRooms,
  ];
}
