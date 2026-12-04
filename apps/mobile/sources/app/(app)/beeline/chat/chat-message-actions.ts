import type React from 'react';
import { AccessibilityInfo } from 'react-native';
import * as Haptics from 'expo-haptics';
import type { MessageReactionEmoji } from '@beeline/api-contract/phone';
import { Modal } from '@/modal';
import { appErrorCopy } from '@/buzz/app-error-copy';
import { fallbackMemberHandle, fallbackMemberName } from '@/buzz/member-display';
import { readChatList } from '@/buzz/chat-list-store';
import { roomMessageRecord } from '@/buzz/room-query';
import { monolithPhoneOperation, phoneOperationFailureReason } from '@/sync/transport/monolith-operation';
import { promptAndReportMessageIssue, reportIssueToastCopy } from '@/buzz/report-message-issue';
import {
  forwardMessageToRoom,
  forwardTargets,
  resolveForwardTargetRoom,
  type ForwardTarget,
} from '@/buzz/message-forward';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import type { ChatRoomOwner } from './useChatRoomOwner';
import type { ChatWindowOwner } from './useChatWindowOwner';

type Setter<T> = React.Dispatch<React.SetStateAction<T>>;

export type ReactMessageInput = Pick<
  ChatRoomOwner,
  'decodedId' | 'applyRoomMessageResult' | 'starPrompt'
> &
  Pick<ChatWindowOwner, 'optimisticReactionsRef' | 'setOptimisticReactions'> & {
    reactingRef: React.MutableRefObject<Set<string>>;
  };

export type ReportMessageInput = Pick<
  ChatRoomOwner,
  'decodedId' | 'messageRecordScope' | 'applyRoomMessageResult'
> & {
  showReportToast: (message: string) => void;
};

export type DeleteMessageInput = Pick<
  ChatRoomOwner,
  'decodedId' | 'outbox' | 'applyRoomMessageResult'
> &
  Pick<ChatWindowOwner, 'setOptimisticDeletes'>;

export type LoadForwardTargetsInput = Pick<
  ChatRoomOwner,
  'decodedId' | 'activeCommunityId' | 'roomClient' | 'workspaceChatList' | 'chatListKey'
> & {
  setForwardTarget: Setter<ChatDisplayMessage | null>;
  setForwardRooms: Setter<readonly ForwardTarget[] | null>;
  setForwardError: Setter<string | null>;
};

export type ForwardMessageInput = Pick<
  ChatRoomOwner,
  'decodedId' | 'activeCommunityId' | 'transport'
> &
  Pick<ChatWindowOwner, 'displayRoomName'> & {
    forwardTarget: ChatDisplayMessage | null;
    forwardBusyRoomId: string | null;
    setForwardBusyRoomId: Setter<string | null>;
    setForwardError: Setter<string | null>;
  };

function omitKey<T>(cur: Record<string, T>, key: string): Record<string, T> {
  const updated = { ...cur };
  delete updated[key];
  return updated;
}

export async function reactToChatMessage(
  s: ReactMessageInput,
  message: ChatDisplayMessage,
  emoji: MessageReactionEmoji,
) {
  if (message.isAgentDraft) return;
  const messageId = message.relayId ?? message.id;
  if (s.reactingRef.current.has(messageId)) return;
  s.reactingRef.current.add(messageId);
  const previous = s.optimisticReactionsRef.current[messageId] ?? message.reactions ?? [];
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
  s.setOptimisticReactions((cur) => ({ ...cur, [messageId]: next }));
  const clear = () => s.setOptimisticReactions((cur) => omitKey(cur, messageId));
  try {
    const canonical = await monolithPhoneOperation('reactToMessage', {
      roomId: s.decodedId,
      messageId,
      emoji,
    });
    if (canonical) {
      s.applyRoomMessageResult(canonical);
      if (canonical.prompt !== undefined) s.starPrompt.accept({ prompt: canonical.prompt });
    }
    clear();
  } catch (error) {
    clear();
    Modal.alert('Could not react', appErrorCopy(error));
  } finally {
    s.reactingRef.current.delete(messageId);
  }
}

export async function reportChatMessage(s: ReportMessageInput, message: ChatDisplayMessage) {
  if (message.isAgentActivity || message.isAgentDraft) return;
  const messageId = message.relayId ?? message.id;
  const outcome = await promptAndReportMessageIssue(
    { roomId: s.decodedId, messageId },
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
  const row = roomMessageRecord(s.messageRecordScope, s.decodedId, messageId);
  if (row) s.applyRoomMessageResult({ ...row, feedbackReported: true });
  const copy = reportIssueToastCopy(outcome.duplicate);
  s.showReportToast(copy);
  AccessibilityInfo.announceForAccessibility(copy);
}

export async function deleteChatMessage(
  s: DeleteMessageInput,
  message: ChatDisplayMessage,
  canDelete: boolean,
) {
  if (!canDelete) return;
  if (s.outbox.current()?.get(message.id)) {
    s.outbox.dismiss(message.id);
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
  s.setOptimisticDeletes((cur) => ({ ...cur, [messageId]: true }));
  const clear = () => s.setOptimisticDeletes((cur) => omitKey(cur, messageId));
  try {
    const canonical = await monolithPhoneOperation('deleteRoomMessage', {
      roomId: s.decodedId,
      messageId,
    });
    if (canonical) s.applyRoomMessageResult(canonical);
    clear();
    AccessibilityInfo.announceForAccessibility('Message deleted');
  } catch (error) {
    clear();
    Modal.alert('Could not delete message', appErrorCopy(error));
  }
}

export async function loadForwardTargets(s: LoadForwardTargetsInput, message: ChatDisplayMessage) {
  if (message.isAgentDraft || !s.roomClient || !s.activeCommunityId) return;
  s.setForwardTarget(message);
  s.setForwardRooms(null);
  s.setForwardError(null);
  try {
    const [chats, workspace] = await Promise.all([
      s.workspaceChatList
        ? s.workspaceChatList.chats
        : s.chatListKey
          ? readChatList(s.chatListKey).then((list) => list.chats)
          : Promise.reject(new Error('No chat list is held yet.')),
      s.roomClient.workspace(s.activeCommunityId),
    ]);
    s.setForwardRooms(forwardTargets(chats, workspace, s.decodedId));
  } catch (error) {
    s.setForwardError(appErrorCopy(error));
    s.setForwardRooms([]);
  }
}

export async function forwardChatMessage(
  s: ForwardMessageInput,
  target: ForwardTarget,
): Promise<boolean> {
  const { forwardTarget } = s;
  if (!forwardTarget || s.forwardBusyRoomId) return false;
  s.setForwardBusyRoomId(target.id);
  s.setForwardError(null);
  try {
    if (!s.transport || !s.activeCommunityId) throw new Error('Beeline is still connecting.');
    const destination = resolveForwardTargetRoom(target, s.activeCommunityId, (workspaceId, memberId) =>
      s.transport!.resolveDirectMessage(workspaceId, memberId),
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
        source: { roomId: s.decodedId, messageId: forwardTarget.relayId ?? forwardTarget.id },
      },
      s.displayRoomName,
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
