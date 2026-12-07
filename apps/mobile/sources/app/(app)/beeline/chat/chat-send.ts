import type React from 'react';
import type { TextInput } from 'react-native';
import { Buffer } from 'buffer';
import { Modal } from '@/modal';
import { appErrorCopy } from '@/buzz/app-error-copy';
import { trackDictatedMessage } from '@/buzz/dictation-timing';
import { loadBuzzIdentity, peekBuzzViewerContext } from '@/auth/buzz-identity-storage';
import { peekPreparedRoomOutbox, restorePreparedMessageOutboxSync } from '@/buzz/room-corner-storage';
import { clientResetGeneration } from '@/sync/client-reset';
import { readGitHubAccess } from '@/buzz/github-access-surface';
import { MonolithRigTransport } from '@/sync/transport';
import {
  getPendingCornerAttempt,
  holdPendingCornerDraft,
  parsePendingCornerAttemptId,
  setPendingCornerAttemptDraft,
  waitForPendingCornerAttempt,
} from '@/buzz/pending-corner-attempt';
import type { AgentPresentation, ChatDisplayMessage } from '@/buzz/room-view-presentation';
import {
  mentionedAgentPubkey,
  resolveComposerMentions,
  selectedMentionAgentPubkey,
} from '@/buzz/room-participants';
import { fallbackMemberHandle, fallbackMemberName } from '@/buzz/member-display';
import { resolveAgentDisplayIdentity } from '@/buzz/agent-display';
import { looksLikeCornerOpenIntent } from '@/buzz/room-repo-picker';
import { prepareMessageReply, type MessageReplyDisplayTarget, type MessageReplyTarget } from '@/buzz/message-reply';
import type { createChatAttachmentUploader, PickedChatAttachment } from '@/buzz/chat-attachment';
import type { TextDraft } from '@/buzz/text-draft-store';
import type { ComposerInputRevision, DictatedSend } from '@/components/buzz/ConversationComposer';
import type { ComposerInput } from './ChatComposerPane';
import { COMPOSER_MIN_HEIGHT, NO_SELECTED_MENTIONS, type MessageShortcut } from './chat-surface-values';
import { createSendConfirmation } from './send-confirmation';
import type { ChatPersonProfile } from './chat-roster';
import type { ChatRoomOwner } from './useChatRoomOwner';
import type { ChatWindowOwner } from './useChatWindowOwner';

type Setter<T> = React.Dispatch<React.SetStateAction<T>>;

export type SendChatMessageInput = {
  composerDraft: TextDraft<string>;
  activeComposerDraftRef: React.MutableRefObject<TextDraft<string> | null>;
  composerRef: React.RefObject<TextInput | null>;
  inputTextRef: React.MutableRefObject<string>;
  composerInputRevisionRef: ComposerInputRevision;
  composerInput: ComposerInput;
  selectedAgentMentionsRef: React.MutableRefObject<Map<string, string>>;
  selectedMentionsRef: React.MutableRefObject<Map<string, string>>;
  sendInFlightRef: React.MutableRefObject<boolean>;
  pendingAttachmentsRef: React.MutableRefObject<PickedChatAttachment[]>;
  attachmentUploader: ReturnType<typeof createChatAttachmentUploader>;
  replyTarget: MessageReplyTarget | null;
  replacePendingAttachments: (
    update: PickedChatAttachment[] | ((current: PickedChatAttachment[]) => PickedChatAttachment[]),
  ) => void;
  setReplyTarget: Setter<MessageReplyTarget | null>;
  setSending: Setter<boolean>;
  room: Pick<
    ChatRoomOwner,
    | 'acknowledgeReadMark' | 'activeCommunityId' | 'applyPendingAgentCommands'
    | 'applyRoomMessageResult' | 'captureUntaggedSend' | 'decodedId' | 'desktopExperience'
    | 'githubScope' | 'isArchived' | 'isCorner' | 'isDirectMessage' | 'isFocused' | 'outbox'
    | 'roomRepoAccessIssue' | 'roomRepoCandidates' | 'roomRepository' | 'roomRepositoryResolved'
    | 'roomSurface' | 'setCornerOpenRepoPrompt' | 'setSessionTransport'
    | 'transport' | 'userPubkey'
  >;
  win: Pick<
    ChatWindowOwner,
    | 'activeAgentTurn' | 'addMessages' | 'landAtOwnSend'
    | 'removeOptimistic' | 'roomAgents' | 'roomParticipants'
    | 'setPendingAck' | 'setReceivedSteer'
  >;
};

export function replyTargetForMessage(
  message: ChatDisplayMessage,
  agentByPubkey: ReadonlyMap<string, AgentPresentation>,
  personProfileByPubkey: ReadonlyMap<string, ChatPersonProfile>,
): MessageReplyDisplayTarget {
  const knownAgent = message.pubkey ? agentByPubkey.get(message.pubkey) : undefined;
  const isAgent = Boolean(
    message.pubkey && (message.isAgentAuthor || message.isAgentActivity || knownAgent),
  );
  const agentDisplay = isAgent
    ? resolveAgentDisplayIdentity(message.pubkey ?? message.id, knownAgent)
    : undefined;
  const personProfile = message.pubkey ? personProfileByPubkey.get(message.pubkey) : undefined;
  const canonicalAuthorHandle =
    message.authorIdentity?.handle ??
    (isAgent
      ? knownAgent?.handle
      : (personProfile?.handle ??
        (message.pubkey ? fallbackMemberHandle(message.pubkey) : undefined)));
  const attachmentPreview = message.attachments?.[0]?.name;
  return {
    messageId: message.relayId ?? message.id,
    authorName:
      message.authorIdentity?.name ??
      agentDisplay?.name ??
      personProfile?.name ??
      fallbackMemberName(message.pubkey ?? ''),
    ...(canonicalAuthorHandle ? { authorHandle: canonicalAuthorHandle } : {}),
    ...(message.pubkey ? { authorPubkey: message.pubkey } : {}),
    isAgent,
    preview: (message.text.trim() || attachmentPreview || 'Attachment').replace(/\s+/g, ' ').slice(0, 240),
  };
}

/**
 * Sends the composer's message. The outbox row is the message's only
 * optimistic copy once the message has its wire payload. While preparing
 * an attachment or opening a thread, show the submitted row and free the
 * composer immediately. The prepared outbox row keeps the same list key.
 */
export async function sendChatMessage(
  s: SendChatMessageInput,
  shortcut?: MessageShortcut,
  dictated?: DictatedSend,
): Promise<boolean | undefined> {
  const { room: r, win: w } = s;
  const confirmation = createSendConfirmation({
    setPendingAck: w.setPendingAck,
    setReceivedSteer: w.setReceivedSteer,
    setSending: s.setSending,
  });
  const sendShortcut = shortcut && typeof shortcut.text === 'string' ? shortcut : undefined;
  const clearSubmittedDraft = s.composerDraft.captureMessage();
  const viewer = sendShortcut?.viewer;
  const spoken = (sendShortcut?.text ?? s.inputTextRef.current).trim();
  const addressed =
    viewer?.agentHandle && !spoken.includes(`@${viewer.agentHandle}`)
      ? `@${viewer.agentHandle} ${spoken}`
      : spoken;
  const rawText = viewer ? `${addressed}\n\n[${viewer.context}]` : addressed;
  const activeReplyTarget = sendShortcut ? sendShortcut.replyTarget : s.replyTarget;
  const activePendingAttachments =
    viewer?.pickedAttachments ?? (sendShortcut ? [] : s.pendingAttachmentsRef.current);
  if (s.sendInFlightRef.current || (!spoken && activePendingAttachments.length === 0) || r.isArchived) {
    return;
  }
  const preparedReply = activeReplyTarget
    ? prepareMessageReply(rawText, activeReplyTarget)
    : undefined;
  const text = preparedReply?.text ?? rawText;
  const mentionedPubkeys = resolveComposerMentions(
    text,
    w.roomParticipants,
    sendShortcut ? NO_SELECTED_MENTIONS : s.selectedMentionsRef.current,
  ).pubkeys;
  const recordUntaggedSend = r.captureUntaggedSend(mentionedPubkeys.length > 0);
  const selectedMentionedAgent = sendShortcut
    ? undefined
    : selectedMentionAgentPubkey(text, s.selectedAgentMentionsRef.current);
  const mentionedAgent =
    selectedMentionedAgent ??
    preparedReply?.agentPubkey ??
    mentionedPubkeys.find((pubkey) => w.roomAgents.some((agent) => agent.pubkey === pubkey)) ??
    mentionedAgentPubkey(text, [...w.roomAgents]);
  const addressesAgent =
    r.isCorner ||
    Boolean(mentionedAgent) ||
    (w.roomAgents.length === 1 && w.roomParticipants.length <= 2);
  const pendingAttemptId = parsePendingCornerAttemptId(r.decodedId);
  const generation = clientResetGeneration();
  const isCurrentAccount = () => generation === clientResetGeneration();
  let activeOutbox = r.outbox.current();
  const currentViewer = !r.transport || !activeOutbox ? peekBuzzViewerContext() : null;
  if (r.userPubkey && currentViewer && r.userPubkey !== currentViewer.viewerPubkey) return;
  const knownPubkey = r.userPubkey || currentViewer?.viewerPubkey;
  s.sendInFlightRef.current = true;

  const submittedDraft = s.composerDraft.value;
  let composerCleared = false;
  let draftCleared = false;
  /** The thread a pending send resolved to, once it exists. */
  let threadRoomId: string | undefined;
  /** The composer draft of that thread, when it is the one on screen now. */
  const threadDraft = () => {
    const active = s.activeComposerDraftRef.current;
    if (!pendingAttemptId || !threadRoomId || !active || active === s.composerDraft) return null;
    return active.key?.endsWith(`:${encodeURIComponent(`composer:${threadRoomId}`)}`) ? active : null;
  };
  const refreshComposer = (draft: TextDraft<string>) => {
    const nextRev = s.composerInputRevisionRef.current + 1;
    s.composerInputRevisionRef.current = nextRev;
    if (s.composerInputRevisionRef.replaceNativeText) {
      s.composerInputRevisionRef.replaceNativeText(draft.value);
    } else if (!draft.value) {
      s.composerRef.current?.clear?.();
    }
    s.inputTextRef.current = draft.value;
    s.composerInput.setComposerInputRevision(nextRev);
    if (!draft.value) s.composerInput.setComposerHeight(COMPOSER_MIN_HEIGHT);
    const end = draft.value.length;
    s.composerInput.setInputSelection({ start: end, end });
  };
  const clearComposer = () => {
    if (sendShortcut || composerCleared) return;
    composerCleared = true;
    draftCleared = clearSubmittedDraft();
    if (pendingAttemptId) setPendingCornerAttemptDraft(pendingAttemptId, s.composerDraft.value);
    if (s.activeComposerDraftRef.current !== s.composerDraft) return;
    if (draftCleared) refreshComposer(s.composerDraft);
    s.replacePendingAttachments((current) =>
      current.filter((a) => !activePendingAttachments.includes(a)),
    );
    s.setReplyTarget((current) => (current === activeReplyTarget ? null : current));
  };

  const uploads =
    Boolean(viewer?.screenshotBase64 || viewer?.captureScreen) ||
    activePendingAttachments.some((a) => s.attachmentUploader.state(a) !== 'uploaded');
  const provisionalId = uploads || pendingAttemptId || !activeOutbox || (!r.transport && !knownPubkey)
    ? `pending:${Date.now()}:${Math.random()}` : null;
  const releaseUploads = activePendingAttachments.length && !sendShortcut
    ? s.attachmentUploader.hold(activePendingAttachments)
    : undefined;
  let preparedEvent: Awaited<ReturnType<MonolithRigTransport['composeMessage']>> | undefined;
  let composerRestored = false;
  const releaseCornerDraft = pendingAttemptId
    ? holdPendingCornerDraft(pendingAttemptId, submittedDraft)
    : undefined;

  /**
   * The one way a send gives up: the provisional row goes, and the text,
   * attachments and reply return to the composer ahead of anything typed since.
   * A message the outbox still holds for a later attempt (offline, Sending)
   * keeps its draft cleared; one the server refused shows Not sent on its row
   * and also returns to the composer.
   */
  const abandon = (restorable = submittedDraft) => {
    const held = preparedEvent && activeOutbox?.get(preparedEvent.id);
    if (held && activeOutbox?.state(preparedEvent!.id)?.kind !== 'refused') return false;
    confirmation.failed();
    if (provisionalId) w.removeOptimistic(provisionalId);
    if (pendingAttemptId && getPendingCornerAttempt(pendingAttemptId)?.status === 'failed') return false;
    // A thread that opened after the composer cleared holds the newer typing now.
    const thread = threadDraft();
    const target = thread ?? s.composerDraft;
    if (!composerCleared || s.activeComposerDraftRef.current !== target) return false;
    composerRestored = true;
    if ((draftCleared || thread) && restorable) {
      const nextDraft = target.value;
      target.set(nextDraft ? `${restorable}\n${nextDraft}` : restorable);
      if (pendingAttemptId) setPendingCornerAttemptDraft(pendingAttemptId, target.value);
      refreshComposer(target);
    }
    if (thread) return true;
    s.replacePendingAttachments((current) => [
      ...activePendingAttachments.filter((a) => !current.includes(a)),
      ...current,
    ]);
    if (activeReplyTarget) s.setReplyTarget((current) => current ?? activeReplyTarget);
    return true;
  };
  const dictationCancelled = () => {
    if (!dictated?.cancelled) return false;
    abandon(dictated.removeDictation?.(submittedDraft) ?? submittedDraft);
    return true;
  };

  try {
    confirmation.begin(addressesAgent);
    const fallbackAuthor = r.roomSurface?.viewer.identity ?? {
      pubkey: r.userPubkey,
      kind: 'human' as const,
      name: fallbackMemberName(r.userPubkey),
    };
    if (provisionalId) {
      clearComposer();
      confirmation.finished();
      s.sendInFlightRef.current = false;
      w.addMessages([{
        id: provisionalId,
        ...(activePendingAttachments.length
          ? {
              attachmentUploadPending: true,
              attachments: activePendingAttachments.map(({ uri, name, mimeType, size }) => ({
                url: uri,
                name,
                mimeType,
                size,
              })),
            }
          : {}),
        text,
        isUser: true,
        timestamp: Math.floor(Date.now() / 1_000),
        authorIdentity: fallbackAuthor,
        pubkey: r.userPubkey,
        ...(mentionedPubkeys.length ? { mentionPubkeys: mentionedPubkeys } : {}),
        ...(preparedReply?.reference ? { replyToId: preparedReply.reference.eventId } : {}),
      }]);
      w.landAtOwnSend(provisionalId);
    }
    if (
      !r.isDirectMessage &&
      !r.isCorner &&
      ((!r.roomRepository && r.roomRepositoryResolved) || r.roomRepoAccessIssue) &&
      looksLikeCornerOpenIntent(rawText)
    ) {
      r.setCornerOpenRepoPrompt(true);
      if (r.activeCommunityId && r.roomRepoCandidates.length === 0 && r.transport && r.githubScope) {
        void readGitHubAccess(r.transport, r.githubScope, true).catch(() => undefined);
      }
    }
    let sendTransport = r.transport;
    if (!sendTransport) {
      const identity = knownPubkey
        ? { publicKey: knownPubkey, secretKey: new Uint8Array() }
        : await loadBuzzIdentity();
      if (!isCurrentAccount()) return;
      if (!identity) throw new Error('Beeline identity is unavailable');
      sendTransport = new MonolithRigTransport(identity);
    }
    if (!r.transport) r.setSessionTransport(sendTransport);
    if (dictationCancelled()) return;

    const snapshotUpload = viewer?.screenshotBase64 || viewer?.captureScreen
      ? (async () => {
          const screenshot = viewer.screenshotBase64 ?? await viewer.captureScreen?.();
          if (!isCurrentAccount()) return;
          if (!screenshot) throw new Error('The browser screen is not ready to capture. Try again.');
          const bytes = Uint8Array.from(Buffer.from(screenshot, 'base64'));
          const uploaded = await sendTransport.uploadMedia(bytes, 'image/jpeg');
          return {
            url: uploaded.url,
            name: 'browser-screen.jpg',
            mimeType: 'image/jpeg',
            size: uploaded.size,
            sha256: uploaded.sha256,
            ...(uploaded.thumb ? { thumbnailUrl: uploaded.thumb } : {}),
          };
        })()
      : undefined;
    const attachmentsUpload = activePendingAttachments.length
      ? s.attachmentUploader.uploadAll(sendTransport, activePendingAttachments)
      : undefined;
    const corner = pendingAttemptId ? waitForPendingCornerAttempt(pendingAttemptId) : undefined;
    const [uploadedSnapshot, selectedAttachments, openedRoom] =
      snapshotUpload || attachmentsUpload || corner
        ? await Promise.all([snapshotUpload, attachmentsUpload, corner])
        : [];
    const attachments = [
      ...(viewer?.artifact ? [viewer.artifact] : []),
      ...(uploadedSnapshot ? [uploadedSnapshot] : []),
      ...(selectedAttachments ?? []),
    ];
    if (!isCurrentAccount()) return;
    if (dictationCancelled()) return;
    const targetRoomId = openedRoom ?? r.decodedId;
    if (openedRoom) threadRoomId = openedRoom;

    preparedEvent = preparedReply?.reference
      ? sendTransport.composeReplyMessage(
          text,
          preparedReply.reference,
          mentionedAgent,
          attachments,
          mentionedPubkeys,
        )
      : sendTransport.composeMessage(
          { sessionId: targetRoomId, text, attachments },
          mentionedAgent || mentionedPubkeys.length
            ? {
                ...(mentionedAgent ? { mentionAgent: mentionedAgent } : {}),
                ...(mentionedPubkeys.length ? { mentionPubkeys: mentionedPubkeys } : {}),
              }
            : undefined,
        );
    activeOutbox ??= r.outbox.current();
    if (!activeOutbox) {
      const viewerCtx = peekBuzzViewerContext();
      const relayUrl = viewerCtx?.relayUrl;
      if (relayUrl && viewerCtx.viewerPubkey === preparedEvent.pubkey) {
        restorePreparedMessageOutboxSync(relayUrl, preparedEvent.pubkey);
        activeOutbox = peekPreparedRoomOutbox(relayUrl, preparedEvent.pubkey, targetRoomId);
      }
    }
    if (!activeOutbox) throw new Error('Message outbox is unavailable');
    if (dictationCancelled()) return;
    viewer?.onPrepared?.(preparedEvent.id);
    if (dictated) {
      trackDictatedMessage(preparedEvent.id, dictated.timing);
      dictated.committed = true;
    }
    // The outbox row takes over the provisional row's list key in the same tick.
    if (provisionalId) w.removeOptimistic(provisionalId);
    const receipt = activeOutbox.enqueueAndSend(preparedEvent, {
      id: preparedEvent.id,
      text,
      createdAt: preparedEvent.created_at,
      author: fallbackAuthor,
      presentation: 'message',
      ...(preparedReply?.reference ? { reply: preparedReply.reference } : {}),
      ...(mentionedPubkeys.length ? { mentionPubkeys: mentionedPubkeys } : {}),
      ...(attachments.length ? { attachments } : {}),
    }, provisionalId ?? undefined);
    w.landAtOwnSend(preparedEvent.id);
    // The cleared composer, the outbox row and the turn line arrive in one
    // render. An upload send began its feedback with the provisional row.
    confirmation.signed(preparedEvent.id, addressesAgent);
    clearComposer();
    if (!provisionalId) confirmation.finished();
    s.sendInFlightRef.current = false;
    const writeResult = await receipt;
    if (!isCurrentAccount()) return;
    if (!writeResult) {
      // No receipt: the outbox keeps the message for a later attempt, or the
      // server refused it, and then the draft goes back to the composer.
      const refused = activeOutbox.state(preparedEvent.id)?.kind === 'refused';
      if (refused) abandon();
      return !refused;
    }
    recordUntaggedSend(preparedEvent.id);
    if (writeResult.message) r.applyRoomMessageResult(writeResult.message);
    if (writeResult.pendingAgentCommands) r.applyPendingAgentCommands(writeResult.pendingAgentCommands);
    confirmation.accepted(preparedEvent.id, writeResult, r.isCorner, w.activeAgentTurn ?? null);
    r.acknowledgeReadMark(preparedEvent.id);
    return true;
  } catch (err) {
    if (!isCurrentAccount()) return;
    console.warn('Send failed:', err);
    const outboxOwnsIt = Boolean(preparedEvent && activeOutbox?.get(preparedEvent.id));
    abandon();
    if (viewer?.captureScreen && !outboxOwnsIt) throw err;
    if (r.isFocused() && !outboxOwnsIt &&
        !(pendingAttemptId && getPendingCornerAttempt(pendingAttemptId)?.status === 'failed')) {
      Modal.alert('Could not prepare message', appErrorCopy(err));
    }
    return false;
  } finally {
    if (s.sendInFlightRef.current) confirmation.finished();
    releaseCornerDraft?.();
    releaseUploads?.(composerRestored);
    s.sendInFlightRef.current = false;
  }
}
