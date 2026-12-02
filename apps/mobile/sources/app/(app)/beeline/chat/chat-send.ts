import { AccessibilityInfo } from 'react-native';
import { Buffer } from 'buffer';
import * as Haptics from 'expo-haptics';
import { Modal } from '@/modal';
import { appErrorCopy } from '@/buzz/app-error-copy';
import { trackDictatedMessage } from '@/buzz/dictation-timing';
import { loadBuzzIdentity, peekBuzzViewerContext } from '@/auth/buzz-identity-storage';
import { readGitHubAccess } from '@/buzz/github-access-surface';
import { MonolithRigTransport } from '@/sync/transport';
import {
  parsePendingCornerAttemptId,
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
import { prepareMessageReply, type MessageReplyDisplayTarget } from '@/buzz/message-reply';
import type { DictatedSend } from '@/components/buzz/ConversationComposer';
import type { MessageReactionEmoji } from '@beeline/api-contract/phone';
import { readChatList } from '@/buzz/chat-list-store';
import { roomMessageRecord } from '@/buzz/room-store';
import { monolithPhoneOperation, phoneOperationFailureReason } from '@/sync/transport/monolith-operation';
import { promptAndReportMessageIssue, reportIssueToastCopy } from '@/buzz/report-message-issue';
import {
  forwardMessageToRoom,
  forwardTargets,
  resolveForwardTargetRoom,
  type ForwardTarget,
} from '@/buzz/message-forward';
import { COMPOSER_MIN_HEIGHT, NO_SELECTED_MENTIONS, type MessageShortcut } from './chat-surface-values';
import { createSendConfirmation } from './send-confirmation';
import type { ChatPersonProfile } from './chat-roster';
import type { ChatComposerActionState } from './chat-composer-actions';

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
    preview: message.text.trim() || attachmentPreview || 'Attachment',
  };
}

export async function sendChatMessage(
  s: ChatComposerActionState,
  shortcut?: MessageShortcut,
  dictated?: DictatedSend,
): Promise<boolean | undefined> {
  const { room: r, win: w } = s;
  const confirmation = createSendConfirmation({
    setPendingAck: w.setPendingAck,
    setReceivedSteer: w.setReceivedSteer,
    setSending: s.setSending,
    desktopExperience: r.desktopExperience,
    setDesktopDeliveryState: s.setDesktopDeliveryState,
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
  let activeOutbox = r.outbox.current();
  s.sendInFlightRef.current = true;
  const listPreview = !w.desktopTranscript && activePendingAttachments.length === 0;
  const filesReady =
    activePendingAttachments.length > 0 &&
    !viewer?.screenshotBase64 &&
    activePendingAttachments.every((a) => s.attachmentUploader.state(a) === 'uploaded');
  const updateSendStatus = () => confirmation.begin(addressesAgent);
  if (!listPreview && !filesReady) updateSendStatus();

  const submittedDraft = s.composerDraft.value;
  let composerCleared = false;
  let draftCleared = false;
  const clearComposer = () => {
    if (sendShortcut || composerCleared) return;
    composerCleared = true;
    draftCleared = clearSubmittedDraft();
    if (s.activeComposerDraftRef.current !== s.composerDraft) return;
    if (draftCleared) {
      const nextRev = s.composerInputRevisionRef.current + 1;
      s.composerInputRevisionRef.current = nextRev;
      if (s.composerInputRevisionRef.replaceNativeText) {
        s.composerInputRevisionRef.replaceNativeText(s.composerDraft.value);
      } else if (!s.composerDraft.value) {
        s.composerRef.current?.clear?.();
      }
      s.inputTextRef.current = s.composerDraft.value;
      s.composerInput.setComposerInputRevision(nextRev);
      if (!s.composerDraft.value) s.composerInput.setComposerHeight(COMPOSER_MIN_HEIGHT);
      const end = s.composerDraft.value.length;
      s.composerInput.setInputSelection({ start: end, end });
    }
    s.replacePendingAttachments((current) =>
      current.filter((a) => !activePendingAttachments.includes(a)),
    );
    s.setReplyTarget((current) => (current === activeReplyTarget ? null : current));
  };

  let messageCommitted = false;
  let composerRestored = false;
  const restoreComposer = (restorable = submittedDraft) => {
    if (!composerCleared || messageCommitted || s.activeComposerDraftRef.current !== s.composerDraft) {
      return false;
    }
    messageCommitted = true;
    composerRestored = true;
    const nextDraft = s.composerDraft.value;
    if (draftCleared && restorable && (!nextDraft || activePendingAttachments.length === 0)) {
      const restored = nextDraft ? `${restorable}\n${nextDraft}` : restorable;
      s.composerDraft.set(restored);
      s.inputTextRef.current = restored;
      const nextRev = s.composerInputRevisionRef.current + 1;
      s.composerInputRevisionRef.current = nextRev;
      s.composerInput.setComposerInputRevision(nextRev);
      s.composerInputRevisionRef.replaceNativeText?.(restored);
      s.composerInput.setInputSelection({ start: restored.length, end: restored.length });
    }
    s.replacePendingAttachments((current) => [
      ...activePendingAttachments.filter((a) => !current.includes(a)),
      ...current,
    ]);
    if (activeReplyTarget) s.setReplyTarget((current) => current ?? activeReplyTarget);
    return true;
  };

  let releaseUploads: ((keep: boolean) => void) | undefined;
  const provisionalId = filesReady ? null : `pending:${Date.now()}:${Math.random()}`;
  let preparedEvent: Awaited<ReturnType<MonolithRigTransport['composeMessage']>> | undefined;
  try {
    const fallbackAuthor = r.roomSurface?.viewer.identity ?? {
      pubkey: r.userPubkey,
      kind: 'human' as const,
      name: fallbackMemberName(r.userPubkey),
    };
    if (provisionalId) {
      const provisional: ChatDisplayMessage = {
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
      };
      if (activePendingAttachments.length && !sendShortcut) {
        releaseUploads = s.attachmentUploader.hold(activePendingAttachments);
      }
      clearComposer();
      if (listPreview) {
        void r.sendPreview.show(provisional);
        w.scrollController.request({ kind: 'newest' });
        updateSendStatus();
        w.landAtOwnSend(provisionalId);
      } else {
        w.addMessages([provisional]);
        w.landAtOwnSend(provisionalId);
      }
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
      const identity = await loadBuzzIdentity();
      if (!identity) throw new Error('Beeline identity is unavailable');
      sendTransport = new MonolithRigTransport(identity);
    }
    if (!r.transport) r.setSessionTransport(sendTransport);

    const dictationCancelled = () => {
      if (!dictated?.cancelled) return false;
      confirmation.cancelled();
      restoreComposer(dictated.removeDictation?.(submittedDraft) ?? submittedDraft);
      if (provisionalId) {
        r.sendPreview.remove(preparedEvent?.id ?? provisionalId);
        w.removeOptimistic(preparedEvent?.id ?? provisionalId);
      }
      return true;
    };
    if (dictationCancelled()) return;

    const uploadedSnapshot = viewer?.screenshotBase64
      ? await (async () => {
          const bytes = Uint8Array.from(Buffer.from(viewer.screenshotBase64!, 'base64'));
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
    const selectedAttachments = activePendingAttachments.length
      ? await s.attachmentUploader.uploadAll(sendTransport, activePendingAttachments)
      : [];
    const attachments = [
      ...(viewer?.artifact ? [viewer.artifact] : []),
      ...(uploadedSnapshot ? [uploadedSnapshot] : []),
      ...selectedAttachments,
    ];
    if (dictationCancelled()) return;

    const pendingAttemptId = parsePendingCornerAttemptId(r.decodedId);
    const targetRoomId = pendingAttemptId
      ? await waitForPendingCornerAttempt(pendingAttemptId)
      : r.decodedId;
    if (dictationCancelled()) return;

    preparedEvent = preparedReply?.reference
      ? await sendTransport.composeReplyMessage(
          text,
          preparedReply.reference,
          mentionedAgent,
          attachments,
          mentionedPubkeys,
        )
      : await sendTransport.composeMessage(
          { sessionId: targetRoomId, text, attachments },
          mentionedAgent || mentionedPubkeys.length
            ? {
                ...(mentionedAgent ? { mentionAgent: mentionedAgent } : {}),
                ...(mentionedPubkeys.length ? { mentionPubkeys: mentionedPubkeys } : {}),
              }
            : undefined,
        );
    if (filesReady) updateSendStatus();
    confirmation.signed(preparedEvent.id, addressesAgent);
    if (provisionalId) {
      if (listPreview) r.sendPreview.reconcile(provisionalId, preparedEvent.id);
      else w.reconcileOptimistic(provisionalId, preparedEvent.id);
    }
    const optimistic: ChatDisplayMessage = {
      id: preparedEvent.id,
      text,
      isUser: true,
      timestamp: preparedEvent.created_at,
      authorIdentity: fallbackAuthor,
      pubkey: r.userPubkey,
      reference: undefined,
      ...(mentionedPubkeys.length ? { mentionPubkeys: mentionedPubkeys } : {}),
      ...(preparedReply?.reference ? { replyToId: preparedReply.reference.eventId } : {}),
      ...(attachments.length ? { attachments } : {}),
    };
    activeOutbox ??= r.outbox.current();
    if (!activeOutbox && pendingAttemptId) {
      const viewerCtx = peekBuzzViewerContext();
      const pubkey = viewerCtx?.viewerPubkey || r.userPubkey;
      const relayUrl = viewerCtx?.relayUrl;
      if (relayUrl && pubkey) {
        const { createRoomOutbox } = await import('@/buzz/message-outbox-storage');
        activeOutbox = createRoomOutbox(relayUrl, { publicKey: pubkey }, targetRoomId);
      }
    }
    if (!activeOutbox) throw new Error('Message outbox is unavailable');
    if (dictationCancelled()) return;
    if (dictated) {
      trackDictatedMessage(preparedEvent.id, dictated.timing);
      dictated.committed = true;
    }
    await activeOutbox.enqueue(preparedEvent, {
      id: preparedEvent.id,
      text,
      createdAt: preparedEvent.created_at,
      author: fallbackAuthor,
      presentation: 'message',
      ...(preparedReply?.reference ? { reply: preparedReply.reference } : {}),
      ...(mentionedPubkeys.length ? { mentionPubkeys: mentionedPubkeys } : {}),
      ...(attachments.length ? { attachments } : {}),
    });
    w.landAtOwnSend(optimistic.id);
    if (activePendingAttachments.length) w.addMessages([optimistic]);
    messageCommitted = true;
    clearComposer();
    const writeResult = await activeOutbox.send(preparedEvent.id);
    if (!writeResult) {
      confirmation.pending();
      return true;
    }
    recordUntaggedSend(preparedEvent.id);
    if (writeResult.message) r.applyRoomMessageResult(writeResult.message);
    if (writeResult.pendingAgentCommands) r.applyPendingAgentCommands(writeResult.pendingAgentCommands);
    confirmation.accepted(preparedEvent.id, writeResult, r.isCorner, w.activeAgentTurn ?? null);
    r.acknowledgeReadMark(preparedEvent.id);
    return true;
  } catch (err) {
    console.warn('Send failed:', err);
    if (listPreview && provisionalId && (!preparedEvent || !activeOutbox?.get(preparedEvent.id))) {
      r.sendPreview.remove(preparedEvent?.id ?? provisionalId);
    }
    const inOutbox = Boolean(preparedEvent && activeOutbox?.get(preparedEvent.id));
    const restored = !inOutbox && restoreComposer();
    if (provisionalId && (!preparedEvent || restored)) {
      w.removeOptimistic(preparedEvent?.id ?? provisionalId);
    }
    confirmation.failed();
    if (r.isFocused() && (!preparedEvent || !activeOutbox?.get(preparedEvent.id))) {
      Modal.alert('Could not prepare message', appErrorCopy(err));
    }
    return false;
  } finally {
    releaseUploads?.(composerRestored);
    s.sendInFlightRef.current = false;
    confirmation.finished();
  }
}

export async function reactToChatMessage(
  s: ChatComposerActionState,
  message: ChatDisplayMessage,
  emoji: MessageReactionEmoji,
) {
  if (message.isAgentDraft) return;
  const messageId = message.relayId ?? message.id;
  if (s.reactingRef.current.has(messageId)) return;
  s.reactingRef.current.add(messageId);
  const previous = s.win.optimisticReactionsRef.current[messageId] ?? message.reactions ?? [];
  const existing = previous.find((r) => r.emoji === emoji);
  const next = existing
    ? previous
        .map((r) =>
          r.emoji === emoji
            ? { ...r, count: Math.max(0, r.count + (r.reacted ? -1 : 1)), reacted: !r.reacted }
            : r,
        )
        .filter((r) => r.count > 0)
    : [...previous, { emoji, count: 1, reacted: true }];
  s.win.setOptimisticReactions((cur) => ({ ...cur, [messageId]: next }));
  const clear = () =>
    s.win.setOptimisticReactions((cur) => {
      const updated = { ...cur };
      delete updated[messageId];
      return updated;
    });
  try {
    const canonical = await monolithPhoneOperation('reactToMessage', {
      roomId: s.room.decodedId,
      messageId,
      emoji,
    });
    if (canonical) {
      s.room.applyRoomMessageResult(canonical);
      if (canonical.prompt !== undefined) s.room.starPrompt.accept({ prompt: canonical.prompt });
    }
    clear();
  } catch (error) {
    clear();
    Modal.alert('Could not react', appErrorCopy(error));
  } finally {
    s.reactingRef.current.delete(messageId);
  }
}

export async function reportChatMessage(s: ChatComposerActionState, message: ChatDisplayMessage) {
  if (message.isAgentActivity || message.isAgentDraft) return;
  const messageId = message.relayId ?? message.id;
  const outcome = await promptAndReportMessageIssue(
    { roomId: s.room.decodedId, messageId },
    {
      prompt: (title, body, options) => Modal.prompt(title, body, options),
      report: (input) => monolithPhoneOperation('reportMessageIssue', input),
    },
  );
  if (outcome.status === 'cancelled') return;
  if (outcome.status === 'failed') {
    Modal.alert('Could not report message', phoneOperationFailureReason(outcome.error));
    return;
  }
  const row = roomMessageRecord(s.room.messageRecordScope, s.room.decodedId, messageId);
  if (row) s.room.applyRoomMessageResult({ ...row, feedbackReported: true });
  const copy = reportIssueToastCopy(outcome.duplicate);
  s.showReportToast(copy);
  AccessibilityInfo.announceForAccessibility(copy);
}

export async function deleteChatMessage(
  s: ChatComposerActionState,
  message: ChatDisplayMessage,
  canDelete: boolean,
) {
  if (!canDelete) return;
  if (s.room.outbox.current()?.get(message.id)) {
    s.room.outbox.dismiss(message.id);
    AccessibilityInfo.announceForAccessibility('Message deleted');
    return;
  }
  const confirmed = await Modal.confirm(
    'Delete message?',
    'The message text and attachments will be removed. A deleted-message record will remain in this chat.',
    { cancelText: 'Cancel', confirmText: 'Delete', destructive: true },
  );
  if (!confirmed) return;
  const messageId = message.relayId ?? message.id;
  s.win.setOptimisticDeletes((cur) => ({ ...cur, [messageId]: true }));
  const clear = () =>
    s.win.setOptimisticDeletes((cur) => {
      const updated = { ...cur };
      delete updated[messageId];
      return updated;
    });
  try {
    const canonical = await monolithPhoneOperation('deleteRoomMessage', {
      roomId: s.room.decodedId,
      messageId,
    });
    if (canonical) s.room.applyRoomMessageResult(canonical);
    clear();
    AccessibilityInfo.announceForAccessibility('Message deleted');
  } catch (error) {
    clear();
    Modal.alert('Could not delete message', appErrorCopy(error));
  }
}

export async function loadForwardTargets(s: ChatComposerActionState, message: ChatDisplayMessage) {
  const { room: r } = s;
  if (message.isAgentDraft || !r.roomClient || !r.activeCommunityId) return;
  s.setForwardTarget(message);
  s.setForwardRooms(null);
  s.setForwardError(null);
  try {
    const [chats, workspace] = await Promise.all([
      r.workspaceChatList
        ? r.workspaceChatList.chats
        : r.chatListKey
          ? readChatList(r.chatListKey).then((list) => list.chats)
          : Promise.reject(new Error('No chat list is held yet.')),
      r.roomClient.workspace(r.activeCommunityId),
    ]);
    s.setForwardRooms(forwardTargets(chats, workspace, r.decodedId));
  } catch (error) {
    s.setForwardError(appErrorCopy(error));
    s.setForwardRooms([]);
  }
}

export async function forwardChatMessage(
  s: ChatComposerActionState,
  target: ForwardTarget,
): Promise<boolean> {
  const { room: r, win: w, forwardTarget } = s;
  if (!forwardTarget || s.forwardBusyRoomId) return false;
  s.setForwardBusyRoomId(target.id);
  s.setForwardError(null);
  try {
    if (!r.transport || !r.activeCommunityId) throw new Error('Beeline is still connecting.');
    const destination = resolveForwardTargetRoom(target, r.activeCommunityId, (workspaceId, memberId) =>
      r.transport!.resolveDirectMessage(workspaceId, memberId),
    );
    const roomId = typeof destination === 'string' ? destination : await destination;
    await forwardMessageToRoom(
      (input) => monolithPhoneOperation('sendRoomMessage', input),
      roomId,
      {
        text: forwardTarget.text,
        author: forwardTarget.authorIdentity ?? {
          name: forwardTarget.pubkey ? fallbackMemberName(forwardTarget.pubkey) : 'SOMEONE',
          ...(forwardTarget.pubkey ? { handle: fallbackMemberHandle(forwardTarget.pubkey) } : {}),
        },
        attachments: forwardTarget.attachments,
        source: { roomId: r.decodedId, messageId: forwardTarget.relayId ?? forwardTarget.id },
      },
      w.displayRoomName,
    );
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    return true;
  } catch (error) {
    s.setForwardError(appErrorCopy(error));
    return false;
  } finally {
    s.setForwardBusyRoomId(null);
  }
}
