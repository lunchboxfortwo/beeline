import React from 'react';
import { Platform } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { router, type Href } from 'expo-router';
import { Modal } from '@/modal';
import { appErrorCopy, appReadErrorCopy } from '@/buzz/app-error-copy';
import { readChatList, type ChatListKey } from '@/buzz/chat-list-store';
import { leaveRoomWithConfirmation } from '@/buzz/room-leave';
import { roomTitle, type RoomView } from '@beeline/api-contract/phone';
import { CORNER_LABEL, CORNER_TITLE, ROOM_LABEL, ROOM_TITLE } from '@/buzz/vocabulary';
import { ROOM_SLUG_HINT, validRoomSlug } from '@/buzz/room-name';
import {
  chatBackAction,
  cornerHref,
  cornerOpenAction,
  pendingCornerHref,
  resolveMentionDirectMessageAction,
  intentionalRoomHref,
  type ChatStackRoute,
} from '@/buzz/corner-navigation';
import {
  isUnavailableChannelReferenceError,
  resolveCornerFromList,
  type ChannelReferenceTarget,
} from '@/buzz/channel-reference';
import { copyEntireTurn } from '@/buzz/message-copy';
import { storeTempText } from '@/sync/persistence';
import { openExternalUrl } from '@/utils/open-external-url';
import { openPlace } from '@/ui/shell/panel';
import { formatForwardedMessage } from '@/buzz/message-forward';
import { fallbackMemberHandle, fallbackMemberName } from '@/buzz/member-display';
import {
  newCornerOpenAttempt,
  openRandomNamedCorner,
  type CornerOpenAttempt,
} from '@/buzz/open-random-corner';
import { alertCornerOpenFailure } from '@/buzz/room-list-new-corner';
import { cornerOpenTappedAgain } from '@/buzz/corner-open-status';
import {
  forwardMessageToNewCorner,
  stageCornerComposerDraft,
} from '@/buzz/message-corner-forward';
import { prefetchRoomOpen } from '@/push/push-room-prefetch';
import { monolithPhoneOperation } from '@/sync/transport/monolith-operation';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import type { MonolithRigTransport, RoomViewClient as RoomClient } from '@/sync/transport';

type Setter<T> = React.Dispatch<React.SetStateAction<T>>;

export type ChatRoomActionContext = {
  decodedId: string;
  desktopExperience: boolean;
  isCorner: boolean;
  isArchived: boolean;
  viewerIsAgent: boolean;
  canManageWorkspace: boolean;
  canRenameTitle: boolean;
  parentChannelId: string | undefined;
  cornerReturnTarget: 'room-list' | undefined;
  storedRoomName: string;
  activeCommunityId: string | null;
  cacheViewerPubkey: string;
  chatListKey: ChatListKey | null;
  navigation: {
    getState(): { routes?: unknown[] } | undefined;
    dispatch(action: { type: 'PUSH'; payload: { name: string; params: ReturnType<typeof cornerHref>['params'] } }): void;
  };
  roomSurface: RoomView | null;
  roomClient: RoomClient | null;
  transport: MonolithRigTransport | null;
  liveDraftStore: { setActive(active: boolean): void };
  pushMuted: boolean;
  pushMuteWorking: boolean;
  roomLifecycleBusy: boolean;
  renameBusy: boolean;
  renameDraft: string;
  renameTextDraft: { capture(clear?: boolean): () => void; initialize(value: string): void };
  forwardCornerPrompt: ChatDisplayMessage | null;
  openingRandomCorner: { current: boolean };
  openDesktopCorner: (roomId: string, cornerId: string) => void;
  readRoom: () => void;
  applyRoomName: (name: string, previous?: string) => void;
  setPushMuted: Setter<boolean>;
  setPushMuteWorking: Setter<boolean>;
  setMembershipError: Setter<string | null>;
  setRoomActionsVisible: (visible: boolean) => void;
  setParticipantPickerVisible: Setter<boolean>;
  setAgentConnectVisible: Setter<boolean>;
  setRoomLifecycleBusy: Setter<boolean>;
  setRenameEditing: Setter<boolean>;
  setRenameBusy: Setter<boolean>;
  setRenameError: Setter<string | null>;
  setForwardCornerPrompt: Setter<ChatDisplayMessage | null>;
};

/**
 * Room navigation, corner creation/forwarding, rename, mute, and lifecycle
 * imperative actions owned 1:1 by `useChatRoomOwner`.
 */
export function createChatRoomActions(ref: { current: ChatRoomActionContext }) {
  let openingChannelReference: string | null = null;
  let openingMention: string | null = null;
  let closeCornerPending = false;

  const handleBack = () => {
    const s = ref.current;
    s.liveDraftStore.setActive(false);
    const routes = (s.navigation.getState()?.routes ?? []) as ChatStackRoute[];
    const action = chatBackAction(routes, s.parentChannelId, s.cornerReturnTarget);
    if (action.type === 'pop') router.dismiss(action.count);
    else if (action.type === 'open-room') router.replace(intentionalRoomHref(action.channelId));
    else if (action.type === 'back') router.back();
    else router.replace('/beeline/channels');
  };

  const handleOpenChannelReference = async (target: ChannelReferenceTarget, text?: string) => {
    const s = ref.current;
    if (target.kind === 'room' && (!target.channelId || target.channelId === s.decodedId)) return;
    if (target.kind === 'corner' && target.channelId === s.decodedId) return;
    if (openingChannelReference || !s.roomClient) return;
    const label = text ?? 'this destination';
    openingChannelReference =
      target.kind === 'corner'
        ? (target.channelId ?? `pending:${target.parentChannelId}:${target.name ?? text ?? ''}`)
        : target.channelId;
    try {
      let resolved = target;
      if (resolved.kind === 'corner' && !resolved.channelId) {
        const list = await s.roomClient.corners(resolved.parentChannelId);
        const found = resolveCornerFromList(
          text ?? '',
          { id: list.room.id, name: list.room.name },
          list.corners.map((item) => ({ id: item.corner.id, name: item.corner.name })),
        );
        if (!found) {
          Modal.alert('Access denied', `${label} is unavailable or you no longer have access.`);
          return;
        }
        resolved = found;
      }
      if (!resolved.channelId || resolved.channelId === s.decodedId) return;
      if (resolved.kind === 'corner') s.openDesktopCorner(resolved.parentChannelId, resolved.channelId);
      else router.push(intentionalRoomHref(resolved.channelId));
    } catch (error) {
      if (isUnavailableChannelReferenceError(error)) {
        Modal.alert('Access denied', `${label} is unavailable or you no longer have access.`);
      } else {
        const copy = appReadErrorCopy(error);
        if (copy) Modal.alert('Could not open destination', copy);
      }
    } finally {
      openingChannelReference = null;
    }
  };

  const handleOpenRandomCorner = async (attempt?: CornerOpenAttempt): Promise<void> => {
    const s = ref.current;
    if (s.openingRandomCorner.current) {
      cornerOpenTappedAgain();
      return;
    }
    if (s.isArchived || s.viewerIsAgent) return;
    if (!s.transport) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      Modal.alert(
        `Could not open ${CORNER_LABEL}`,
        `A new ${CORNER_LABEL} could not be opened while chats are loading. Try again.`,
      );
      return;
    }
    s.openingRandomCorner.current = true;
    const current = attempt ?? newCornerOpenAttempt();
    const targetRoomId = s.parentChannelId ?? s.decodedId;
    const transport = s.transport;
    try {
      await openRandomNamedCorner({
        attempt: current,
        createCorner: (roomId, title, cornerId) =>
          transport.createHumanCorner(roomId, title, undefined, true, cornerId),
        roomId: targetRoomId,
        openPendingCorner: (attemptId, title) =>
          router.push(pendingCornerHref(attemptId, targetRoomId, title)),
        bindCorner: (_attemptId, cornerId) => {
          prefetchRoomOpen(cornerId);
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        },
        restoreDraft: (draft) => {
          if (draft) stageCornerComposerDraft(targetRoomId, draft);
        },
        rollbackCorner: () => {
          if (router.canGoBack()) router.back();
          else router.replace(intentionalRoomHref(targetRoomId));
        },
      });
    } catch (err) {
      alertCornerOpenFailure(err, targetRoomId, () => void handleOpenRandomCorner(current));
    } finally {
      s.openingRandomCorner.current = false;
    }
  };

  const confirmForwardToNewCorner = async (
    displayRoomName?: string,
    retry?: { target: ChatDisplayMessage; attempt: CornerOpenAttempt },
  ): Promise<void> => {
    const s = ref.current;
    const target = retry?.target ?? s.forwardCornerPrompt;
    if (!target || s.openingRandomCorner.current || s.isArchived || s.viewerIsAgent || !s.transport) {
      return;
    }
    s.setForwardCornerPrompt(null);
    s.openingRandomCorner.current = true;
    const attempt = retry?.attempt ?? newCornerOpenAttempt();
    const targetRoomId = s.parentChannelId ?? s.decodedId;
    const roomTitleText = displayRoomName ?? s.storedRoomName;
    const transport = s.transport;
    try {
      await forwardMessageToNewCorner({
        attempt,
        confirm: async () => true,
        forwardText: formatForwardedMessage(
          target.text,
          roomTitleText,
          target.authorIdentity ?? {
            name: target.pubkey ? fallbackMemberName(target.pubkey) : 'SOMEONE',
            ...(target.pubkey ? { handle: fallbackMemberHandle(target.pubkey) } : {}),
          },
          { roomId: s.decodedId, messageId: target.relayId ?? target.id },
        ),
        sourceMessageId: target.relayId ?? target.id,
        createCorner: (roomId, title, sourceMessageId, cornerId) =>
          transport.createHumanCorner(roomId, title, sourceMessageId, true, cornerId),
        roomId: targetRoomId,
        openCorner: (cornerId, title) => {
          prefetchRoomOpen(cornerId);
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          if (s.desktopExperience) s.openDesktopCorner(targetRoomId, cornerId);
          else router.push(cornerHref(cornerId, targetRoomId, title));
        },
      });
    } catch (err) {
      alertCornerOpenFailure(err, targetRoomId, () =>
        void confirmForwardToNewCorner(roomTitleText, { target, attempt }),
      );
    } finally {
      s.openingRandomCorner.current = false;
    }
  };

  return {
    handleBack,
    handleOpenChannelReference,
    handleOpenRandomCorner,
    confirmForwardToNewCorner,
    togglePushMute: async () => {
      const s = ref.current;
      if (s.pushMuteWorking) return;
      const previous = s.pushMuted;
      s.setPushMuteWorking(true);
      s.setPushMuted(!previous);
      try {
        const result = await monolithPhoneOperation('updateRoomPushState', {
          roomId: s.decodedId,
          muted: !previous,
        });
        s.setPushMuted(result.muted);
      } catch (error) {
        s.setPushMuted(previous);
        s.setMembershipError(appErrorCopy(error, 'Could not update notifications.'));
      } finally {
        s.setPushMuteWorking(false);
      }
    },
    handleOpenProfile: (agentId: string, kind: 'human' | 'agent' = 'agent') => {
      const s = ref.current;
      if (agentId === s.cacheViewerPubkey) {
        router.push('/beeline/settings' as Href);
        return;
      }
      if (!s.activeCommunityId) return;
      openPlace(
        kind === 'human'
          ? { kind: 'person', memberId: agentId, workspaceId: s.activeCommunityId }
          : { kind: 'agent', agentId, workspaceId: s.activeCommunityId },
        s.desktopExperience,
      );
    },
    handleOpenMention: async (participantId: string) => {
      const s = ref.current;
      if (participantId === s.cacheViewerPubkey || openingMention) return;
      if (!s.transport || !s.activeCommunityId) {
        Modal.alert(
          'Could not open direct message',
          'Beeline is still connecting. Try the mention again in a moment.',
        );
        return;
      }
      openingMention = participantId;
      try {
        const action = await resolveMentionDirectMessageAction(
          (workspaceId, memberId) => s.transport!.resolveDirectMessage(workspaceId, memberId),
          s.activeCommunityId,
          participantId,
          s.decodedId,
        );
        if (action.type === 'open-room') router.push(intentionalRoomHref(action.channelId));
      } catch (reason) {
        Modal.alert('Could not open direct message', appErrorCopy(reason));
      } finally {
        openingMention = null;
      }
    },
    handleCloseCorner: async () => {
      const s = ref.current;
      if (closeCornerPending) return;
      closeCornerPending = true;
      try {
        if (!s.transport) throw new Error('Still connecting. Try again in a moment.');
        await s.transport.closeCorner(s.decodedId);
        handleBack();
      } catch (error) {
        s.readRoom();
        Modal.alert('Could not close thread', appErrorCopy(error));
      } finally {
        closeCornerPending = false;
      }
    },
    handleCommunitySelect: (communityIdParam: string | null) => {
      if (communityIdParam) {
        router.replace({ pathname: '/beeline/channels', params: { communityId: communityIdParam } });
      }
    },
    openCorner: (subchannelId: string | undefined) => {
      const s = ref.current;
      const action = cornerOpenAction(subchannelId, s.decodedId);
      if (action.type === 'explain') {
        Modal.alert('Thread unavailable', action.message);
        return;
      }
      prefetchRoomOpen(action.cornerId);
      if (s.desktopExperience) {
        s.openDesktopCorner(s.decodedId, action.cornerId);
        return;
      }
      const href = cornerHref(action.cornerId, s.decodedId);
      if (Platform.OS === 'android') {
        // This destination is already named in the same mounted stack.
        s.navigation.dispatch({ type: 'PUSH', payload: { name: href.pathname.slice(1), params: href.params } });
      } else {
        router.push(href);
      }
    },
    handleConnectAgent: () => {
      const s = ref.current;
      s.setParticipantPickerVisible(false);
      router.push({
        pathname: '/beeline/members',
        params: { ...(s.activeCommunityId ? { communityId: s.activeCommunityId } : {}), action: 'add-agent' },
      } as Href);
    },
    closeAgentConnect: () => ref.current.setAgentConnectVisible(false),
    closeRoomActions: () => {
      const s = ref.current;
      if (s.renameBusy) return;
      s.setRenameEditing(false);
      s.setRenameError(null);
      s.setRoomActionsVisible(false);
    },
    handleRoomLifecycle: async (action: 'delete' | 'leave' | 'close', displayRoomName?: string) => {
      const s = ref.current;
      if (!s.transport || (action === 'delete' && !s.canManageWorkspace) || s.roomLifecycleBusy) return;
      const deleting = action === 'delete';
      const titleText = displayRoomName ?? s.storedRoomName;
      s.setRoomLifecycleBusy(true);
      s.setMembershipError(null);
      try {
        if (deleting) {
          const confirmed = await Modal.confirm(
            `Delete ${titleText}?`,
            `This ${ROOM_LABEL} and its workspace data will be permanently deleted.`,
            { cancelText: 'Cancel', confirmText: `Delete ${ROOM_LABEL}`, destructive: true },
          );
          if (!confirmed) return;
          await s.transport.deleteRoom(s.decodedId);
        } else if (action === 'close') {
          await s.transport.closeChat(s.decodedId);
        } else {
          const left = await leaveRoomWithConfirmation(
            roomTitle(titleText) ?? titleText,
            s.roomSurface?.leaveDeletesRoom === true,
            (confirmDelete) => s.transport!.leaveRoom(s.decodedId, confirmDelete),
          );
          if (!left) return;
        }
        if (s.chatListKey) await readChatList(s.chatListKey, true);
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        router.replace({
          pathname: '/beeline/channels',
          ...(s.activeCommunityId ? { params: { communityId: s.activeCommunityId } } : {}),
        });
        React.startTransition(() => s.setRoomActionsVisible(false));
      } catch (err) {
        s.readRoom();
        s.setMembershipError(
          action === 'close'
            ? appErrorCopy(err, 'Could not close chat.')
            : appErrorCopy(err, `Could not ${deleting ? 'delete' : 'leave'} ${ROOM_LABEL}.`),
        );
      } finally {
        React.startTransition(() => s.setRoomLifecycleBusy(false));
      }
    },
    handleRenameRoom: async () => {
      const s = ref.current;
      const name = s.renameDraft.trim();
      const kindLabel = s.isCorner ? CORNER_LABEL : ROOM_LABEL;
      if (!name) {
        s.setRenameError(`${s.isCorner ? CORNER_TITLE : ROOM_TITLE} name cannot be empty.`);
        return;
      }
      if (!s.isCorner && !validRoomSlug(name)) {
        s.setRenameError(ROOM_SLUG_HINT);
        return;
      }
      if (!s.transport || !s.canRenameTitle || s.renameBusy) return;
      s.setRenameBusy(true);
      s.setRenameError(null);
      const clearSubmitted = s.renameTextDraft.capture(false);
      const previousName = s.roomSurface?.room.name;
      s.applyRoomName(name);
      try {
        await s.transport.renameChannel(s.decodedId, name);
        clearSubmitted();
        s.setRenameEditing(false);
        s.setRoomActionsVisible(false);
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      } catch (err) {
        if (previousName) s.applyRoomName(previousName, name);
        s.setRenameError(appErrorCopy(err, `Could not rename ${kindLabel}.`));
      } finally {
        s.setRenameBusy(false);
      }
    },
    startRenameFromTitle: () => {
      const s = ref.current;
      if (!s.canRenameTitle) return;
      s.renameTextDraft.initialize(s.storedRoomName);
      s.setRenameError(null);
      s.setRenameEditing(true);
      if (!s.isCorner) s.setRoomActionsVisible(true);
    },
    handleForwardToNewCorner: (message: ChatDisplayMessage) => {
      const s = ref.current;
      if (s.openingRandomCorner.current || s.isArchived || s.viewerIsAgent) return;
      if (!s.transport) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        Modal.alert(
          `Could not open ${CORNER_LABEL}`,
          `A new ${CORNER_LABEL} could not be opened while chats are loading. Try again.`,
        );
        return;
      }
      void Haptics.selectionAsync();
      s.setForwardCornerPrompt(message);
    },
    handleOpenGitHubEvent: (url: string) => void openExternalUrl(url).catch(() => undefined),
    handleOpenSystemIdentity: () =>
      router.push({
        pathname: '/beeline/members',
        params: ref.current.activeCommunityId ? { communityId: ref.current.activeCommunityId } : {},
      } as Href),
    handleCopyLedgerMessage: (text: string) => void copyEntireTurn(text, Clipboard.setStringAsync),
    handleSelectLedgerMessage: (text: string) =>
      router.push({ pathname: '/text-selection', params: { textId: storeTempText(text) } } as Href),
  };
}
