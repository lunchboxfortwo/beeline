import { useTextDraft } from '@/buzz/use-text-draft';
import {
  getPendingCornerAttempt,
  parsePendingCornerAttemptId,
  setPendingCornerAttemptDraft,
} from '@/buzz/pending-corner-attempt';
import { useEffect, useState, useRef, useCallback, type SetStateAction } from 'react';
import { type ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { desktopDraftKey } from '@/buzz/desktop-workbench-state';
import { createChatAttachmentUploader, type PickedChatAttachment } from '@/buzz/chat-attachment';
import { type MessageReplyTarget } from '@/buzz/message-reply';
import { useCopiedToast } from '@/components/buzz/CopiedToast';
import { type ForwardTarget } from '@/buzz/message-forward';
import { COMPOSER_MIN_HEIGHT } from './chat-surface-values';
import type { useChatRoute } from './useChatRoute';
import type { useChatRoomSession } from './useChatRoomSession';
import type { useChatComposerRefs } from './useChatComposerRefs';

type Props = Pick<ReturnType<typeof useChatRoute>, 'decodedId' | 'desktopExperience'> &
  Pick<ReturnType<typeof useChatRoomSession>, 'userPubkey' | 'outbox' | 'transport'> &
  Pick<ReturnType<typeof useChatComposerRefs>, 'inputTextRef'>;

type InputSelection = { start: number; end: number };

export function useChatComposerDraft({
  decodedId, userPubkey, desktopExperience, outbox, transport, inputTextRef,
}: Props) {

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

  // The starter template the composer was last filled with; any later edit
  // through `setInputText` clears it.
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

  const [inputSelection, setInputSelection] = useState<InputSelection>({ start: 0, end: 0 });

  // Replace the whole draft: the ref first (so a same-tick send reads it),
  // then the state, then the caret (default: end of the new text).
  const replaceInputText = useCallback(
    (text: string, selection: SetStateAction<InputSelection> = { start: text.length, end: text.length }) => {
      inputTextRef.current = text;
      setInputText(text);
      setInputSelection(selection);
    },
    [inputTextRef, setInputText],
  );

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
  return {
    inputText, setDesktopDeliveryState, setInputText, replaceInputText, insertedStarterRef, setInputSelection, setDismissedMentionKey, inputSelection, dismissedMentionKey, optimisticDeletes, optimisticReactions, dismissedSlashText, setHighlightedSlashVerbIndex, composerHeight, setReplyTarget, reactingRef, optimisticReactionsRef, setOptimisticReactions, showReportToast, setOptimisticDeletes, setMessageActionsTarget, setForwardTarget, setForwardRooms, setForwardError, forwardTarget, forwardBusyRoomId, setForwardBusyRoomId, composerDraft, replyTarget, pendingAttachmentsRef, setSending, attachmentUploader, activeComposerDraftRef, setComposerInputRevision, setComposerHeight, replacePendingAttachments, setCornerProposalAction, pendingAttachments, setAttachmentPickerVisible, setHighlightedMentionIndex, setRoomRepoListLoading, setRoomRepoError, setShowRoomRepoPicker, setRoomRepoNotice, roomRepoBusy, setRoomRepoBusy, roomRepoListLoading, roomRepoError, roomRepoNotice, showRoomRepoPicker, sending, setDismissedSlashText, highlightedSlashVerbIndex, failedOutboxIds, cornerProposalAction, turnChromeTopInset, setTurnChromeTopInset, highlightedMentionIndex, desktopDeliveryState, composerInputRevision, reportToast, attachmentPickerVisible, messageActionsTarget, forwardError, forwardRooms,
  };
}
