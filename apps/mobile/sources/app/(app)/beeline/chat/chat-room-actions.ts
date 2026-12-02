import React from 'react';
import { Share } from 'react-native';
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
  roomHref,
  type ChatStackRoute,
} from '@/buzz/corner-navigation';
import {
  isUnavailableChannelReferenceError,
  resolveCornerFromList,
  type ChannelReferenceTarget,
} from '@/buzz/channel-reference';
import { openChatMessageLink } from '@/buzz/message-link';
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
import { installRepositoryCandidate } from '@/buzz/install-repository-candidate';
import {
  readGitHubAccess,
  updateGitHubAccess,
  writeGitHubAccess,
  type GitHubInstallationAccess,
} from '@/buzz/github-access-surface';
type GitHubAccessScope = Parameters<typeof readGitHubAccess>[1];
import {
  GITHUB_REPOSITORY_SELECTION_INSTRUCTION,
  githubRepositoryLinkagePlan,
  type RepoCandidate,
  type RoomRepository,
} from '@/buzz/room-repo-picker';
import { ownerGrantShareMessage, type OwnerGrantNeeded } from '@/components/buzz/OwnerGrantNeededCard';
import { monolithPhoneOperation, phoneOperationFailureReason } from '@/sync/transport/monolith-operation';
import { connectorOfferCeremonyRoute } from '@/buzz/connector-offer-ceremony';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import type { MonolithRigTransport, RoomViewClient as RoomClient } from '@/sync/transport';
import type { PollDraft } from '@/components/buzz/CreatePollSheet';

type Setter<T> = React.Dispatch<React.SetStateAction<T>>;

export type RoomRepoAccessIssue = {
  fullName: string;
  reason: 'revoked' | 'not_granted';
  installationId?: number;
};

export type ChatRoomActionContext = {
  decodedId: string;
  isDesktop: boolean;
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
  githubScope: GitHubAccessScope | null;
  navigation: { getState(): { routes?: unknown[] } | undefined };
  roomSurface: RoomView | null;
  roomClient: RoomClient | null;
  transport: MonolithRigTransport | null;
  liveDraftStore: { setActive(active: boolean): void };
  roomRepository: RoomRepository | null;
  roomRepoAccessIssue: RoomRepoAccessIssue | null;
  openCornerCount: number;
  pushMuted: boolean;
  pushMuteWorking: boolean;
  roomLifecycleBusy: boolean;
  renameBusy: boolean;
  renameDraft: string;
  renameTextDraft: { capture(clear?: boolean): () => void; initialize(value: string): void };
  forwardCornerPrompt: ChatDisplayMessage | null;
  roomRepoBusy: boolean;
  createPollBusy: boolean;
  grantActionId: string | null;
  choiceActionId: string | null;
  connectorOfferActionId: string | null;
  targetBranchActionId: string | null;
  openingRandomCorner: { current: boolean };
  uncoveredOwnersRef: { current: Set<string> };
  openDesktopCorner: (roomId: string, cornerId: string) => void;
  readRoom: () => void;
  applyRoomName: (name: string, expected?: string) => void;
  applyRoomRepositoryResult: (published: any) => void;
  clearRoomRepository: () => void;
  handleAddGitHubAccount: () => Promise<void> | void;
  handleManageGitHubInstallation: (installation: GitHubInstallationAccess) => Promise<void> | void;
  setPushMuted: Setter<boolean>;
  setPushMuteWorking: Setter<boolean>;
  setMembershipError: Setter<string | null>;
  setRoomActionsVisible: (visible: boolean) => void;
  setDmActionsVisible: Setter<boolean>;
  setCornerActionsVisible: Setter<boolean>;
  setParticipantPickerVisible: Setter<boolean>;
  setAgentConnectVisible: Setter<boolean>;
  setRoomLifecycleBusy: Setter<boolean>;
  setRenameEditing: Setter<boolean>;
  setRenameBusy: Setter<boolean>;
  setRenameError: Setter<string | null>;
  setForwardCornerPrompt: Setter<ChatDisplayMessage | null>;
  setRoomRepoListLoading: Setter<boolean>;
  setRoomRepoError: Setter<string | null>;
  setRoomRepoNotice: Setter<string | null>;
  setRoomRepoBusy: Setter<boolean>;
  setShowRoomRepoPicker: Setter<boolean>;
  setCornerOpenRepoPrompt: Setter<boolean>;
  setOwnerGrant: Setter<OwnerGrantNeeded | null>;
  setRoomRepoAccessIssue: Setter<RoomRepoAccessIssue | null>;
  setPermissionActionId: Setter<string | null>;
  setGrantActionId: Setter<string | null>;
  setChoiceActionId: Setter<string | null>;
  setConnectorOfferActionId: Setter<string | null>;
  setTargetBranchActionId: Setter<string | null>;
  setTargetBranchNotice: Setter<{ proposalId: string; text: string } | null>;
  setCreatePollBusy: Setter<boolean>;
  setCreatePollVisible: Setter<boolean>;
};

/**
 * Pure non-hook factory for all imperative room/corner/repo/card/navigation
 * actions. Reads latest render state via `ref.current`, keeping every handler
 * referentially stable without `useCallback` dependency-array bloat.
 */
export function createChatRoomActions(ref: { current: ChatRoomActionContext }) {
  let openingChannelReference: string | null = null;
  let openingMention: string | null = null;
  let closeCornerPending = false;

  const openConnectorOfferCeremony = (
    offerId: string,
    connectorType: string,
    pairedConnectorId: string,
    roomId: string,
    directSignIn = false,
  ) => {
    const s = ref.current;
    router.push(
      connectorOfferCeremonyRoute({
        workspaceId: s.activeCommunityId ?? '',
        viewerId: s.cacheViewerPubkey,
        roomId,
        offerId,
        connectorType,
        pairedConnectorId,
        directSignIn,
      }) as Href,
    );
  };

  const handleBack = () => {
    const s = ref.current;
    s.liveDraftStore.setActive(false);
    const routes = (s.navigation.getState()?.routes ?? []) as ChatStackRoute[];
    const action = chatBackAction(routes, s.parentChannelId, s.cornerReturnTarget);
    if (action.type === 'pop') router.dismiss(action.count);
    else if (action.type === 'open-room') router.replace(roomHref(action.channelId));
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
      else router.push(roomHref(resolved.channelId));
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
          else router.replace(roomHref(targetRoomId));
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

  const loadRoomRepoPicker = async (refresh = false) => {
    const s = ref.current;
    if (!s.transport || !s.activeCommunityId || !s.githubScope) return;
    s.setRoomRepoListLoading(true);
    try {
      const access = await readGitHubAccess(s.transport, s.githubScope, refresh);
      s.setRoomRepoError(
        access.githubReconnectNeeded
          ? 'GitHub sign-in expired — reconnect GitHub in Settings to see new repositories.'
          : null,
      );
    } catch (error) {
      if (refresh) throw error;
      const { candidates } = await s.transport.workspaceGitHubAccess();
      await writeGitHubAccess(s.githubScope, {
        installed: false,
        candidates,
        installations: [],
        githubReconnectNeeded: false,
      });
    } finally {
      s.setRoomRepoListLoading(false);
    }
  };

  const applyRoomRepository = async (input: RepoCandidate) => {
    const s = ref.current;
    if (!s.transport || !input.remote || s.roomRepoBusy) return;
    s.setRoomRepoBusy(true);
    s.setRoomRepoError(null);
    try {
      const installed = await installRepositoryCandidate(
        input,
        `/beeline/chat/${encodeURIComponent(s.decodedId)}`,
      );
      if (!installed?.remote) return;
      input = installed;
      if (!input.githubInstallationId) {
        const access = await s.transport.githubRepositoryAccess(input.name).catch(() => undefined);
        if (access && access.accessible === false && access.reason !== 'revoked') {
          s.uncoveredOwnersRef.current.add(input.name.split('/')[0]?.toLowerCase() ?? '');
          if (access.installUrl) {
            s.setOwnerGrant({ repository: input.name, installUrl: access.installUrl });
            return;
          }
        }
      }
      const published = await s.transport.roomRepositorySet(s.decodedId, {
        key: input.key,
        name: input.name,
        remote: installed.remote,
        ...(input.githubInstallationId ? { githubInstallationId: input.githubInstallationId } : {}),
        ...(input.defaultBranch ? { targetBranch: input.defaultBranch } : {}),
        ...(s.activeCommunityId ? { communityId: s.activeCommunityId } : {}),
      });
      s.applyRoomRepositoryResult(published);
      s.setShowRoomRepoPicker(false);
      s.setCornerOpenRepoPrompt(false);
      s.setOwnerGrant(null);
    } catch (err) {
      s.setRoomRepoError(appErrorCopy(err, 'Could not link repo.'));
    } finally {
      s.setRoomRepoBusy(false);
    }
  };

  return {
    handleBack,
    handleOpenChannelReference,
    handleOpenRandomCorner,
    confirmForwardToNewCorner,
    loadRoomRepoPicker,
    applyRoomRepository,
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
        if (action.type === 'open-room') router.push(roomHref(action.channelId));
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
      if (s.desktopExperience) s.openDesktopCorner(s.decodedId, action.cornerId);
      else router.push(cornerHref(action.cornerId, s.decodedId));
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
    loadRoomRepoChoice: async () => {
      const s = ref.current;
      if (!s.transport || !s.activeCommunityId) return;
      s.setRoomRepoError(null);
      try {
        await loadRoomRepoPicker(true);
      } catch {
        s.setRoomRepoError('Could not load repos. Try again.');
      }
    },
    handleAskOwnerGrant: async (fullName: string) => {
      const s = ref.current;
      if (!s.transport) return;
      s.setOwnerGrant(null);
      const access = await s.transport.githubRepositoryAccess(fullName).catch(() => undefined);
      s.uncoveredOwnersRef.current.add(fullName.split('/')[0]?.toLowerCase() ?? '');
      if (access?.installUrl) {
        s.setOwnerGrant({ repository: fullName, installUrl: access.installUrl });
        void Share.share({
          message: ownerGrantShareMessage({ repository: fullName, installUrl: access.installUrl }),
        });
        return;
      }
      s.setRoomRepoNotice(
        access?.accessible
          ? `${fullName} is already available below.`
          : `Could not confirm GitHub coverage for ${fullName}. Try again once the owner has installed the app.`,
      );
    },
    handleCreateGitHubRepository: async (installationId: number, name: string) => {
      const s = ref.current;
      if (!s.transport) return;
      s.setRoomRepoError(null);
      try {
        const candidate = await s.transport.githubRepositoryCreate({
          installationId,
          name,
          private: true,
        });
        if (s.githubScope) {
          await updateGitHubAccess(s.githubScope, (current) => ({
            ...current,
            candidates: [...current.candidates, candidate],
          }));
        }
        await applyRoomRepository(candidate);
      } catch (err) {
        s.setRoomRepoError(appErrorCopy(err, 'Could not create repo.'));
        throw err;
      }
    },
    handleUnlinkRoomRepository: async () => {
      const s = ref.current;
      if (!s.transport || !s.roomRepository || s.roomRepoBusy) return;
      const confirmed = await Modal.confirm(
        `Unlink ${s.roomRepository.binding.name}?`,
        s.openCornerCount > 0
          ? `This ${ROOM_LABEL} becomes chat-only. Open ${CORNER_LABEL}s keep their copies of the repo; messages and history are untouched.`
          : `This ${ROOM_LABEL} becomes chat-only. Messages and history are untouched.`,
        { cancelText: 'Cancel', confirmText: 'Unlink repo', destructive: true },
      );
      if (!confirmed) return;
      s.setRoomRepoBusy(true);
      s.setRoomRepoError(null);
      try {
        await s.transport.roomRepositoryRemove(s.decodedId);
        s.clearRoomRepository();
        s.setShowRoomRepoPicker(false);
      } catch {
        s.setRoomRepoError('Could not unlink the repository.');
      } finally {
        s.setRoomRepoBusy(false);
      }
    },
    handleReconnectRoomRepository: async () => {
      const s = ref.current;
      if (!s.roomRepoAccessIssue || !s.transport || !s.githubScope) return;
      s.setRoomRepoError(null);
      s.setRoomRepoNotice('Refreshing repositories…');
      let candidates: RepoCandidate[];
      let installations: GitHubInstallationAccess[];
      try {
        const access = await readGitHubAccess(s.transport, s.githubScope, true);
        candidates = access.candidates;
        installations = access.installations;
        s.setRoomRepoNotice(null);
      } catch {
        s.setRoomRepoNotice(null);
        s.setRoomRepoError('Could not refresh repositories. Return to Beeline and try again.');
        return;
      }
      const plan = githubRepositoryLinkagePlan(s.roomRepoAccessIssue.fullName, candidates, installations);
      if (plan.kind === 'available') {
        s.setRoomRepoAccessIssue(null);
        s.setCornerOpenRepoPrompt(false);
        return;
      }
      const confirmed = await Modal.confirm(
        'Choose repositories on GitHub',
        GITHUB_REPOSITORY_SELECTION_INSTRUCTION,
        { cancelText: 'Cancel', confirmText: 'Continue to GitHub' },
      );
      if (!confirmed) return;
      if (plan.kind === 'manage') void s.handleManageGitHubInstallation(plan.installation);
      else void s.handleAddGitHubAccount();
    },
    handleWritePermission: async (message: ChatDisplayMessage, decision: 'allow' | 'deny') => {
      const s = ref.current;
      const p = message.writePermission;
      if (
        !s.transport ||
        !p ||
        !p.repository ||
        p.status !== 'pending' ||
        s.viewerIsAgent ||
        (p.purpose === 'squire-spending' && p.ownerPubkey !== s.cacheViewerPubkey)
      ) {
        return;
      }
      s.setPermissionActionId(p.permissionId);
      try {
        await s.transport.respondToWritePermission(
          s.decodedId,
          p.permissionId,
          p.requestId,
          p.agentPubkey,
          decision,
          p.repository,
        );
        void Haptics.notificationAsync(
          decision === 'allow'
            ? Haptics.NotificationFeedbackType.Success
            : Haptics.NotificationFeedbackType.Warning,
        );
      } catch (err) {
        console.warn('Write permission response failed:', err);
      } finally {
        s.setPermissionActionId(null);
      }
    },
    handleGrantDecision: async (grantId: string, decision: 'always' | 'once' | 'deny') => {
      const s = ref.current;
      if (s.viewerIsAgent || s.grantActionId) return;
      s.setGrantActionId(grantId);
      try {
        await monolithPhoneOperation('decideAgentGrant', { grantId, decision });
        void Haptics.notificationAsync(
          decision === 'deny'
            ? Haptics.NotificationFeedbackType.Warning
            : Haptics.NotificationFeedbackType.Success,
        );
      } catch (err) {
        Modal.alert('Could not answer', phoneOperationFailureReason(err));
      } finally {
        s.setGrantActionId(null);
      }
    },
    handleChoiceAnswer: async (choiceId: string, optionId: string): Promise<boolean> => {
      const s = ref.current;
      if (s.viewerIsAgent || s.choiceActionId) return false;
      s.setChoiceActionId(choiceId);
      try {
        await monolithPhoneOperation('answerChoice', { choiceId, optionId });
        const picked = s.roomSurface?.messages.find((m) => m.choice?.choiceId === choiceId)?.choice;
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        return picked?.options.find((o) => o.optionId === optionId)?.label === 'Something else';
      } catch (err) {
        s.readRoom();
        console.warn('Choice answer failed:', err);
        Modal.alert('Could not answer', phoneOperationFailureReason(err));
        return false;
      } finally {
        s.setChoiceActionId(null);
      }
    },
    handleCreatePoll: async (draft: PollDraft): Promise<boolean> => {
      const s = ref.current;
      if (s.createPollBusy) return false;
      s.setCreatePollBusy(true);
      try {
        await monolithPhoneOperation('createRoomPoll', { roomId: s.decodedId, ...draft });
        s.setCreatePollVisible(false);
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        return true;
      } catch (err) {
        Modal.alert('Could not create poll', phoneOperationFailureReason(err));
        return false;
      } finally {
        s.setCreatePollBusy(false);
      }
    },
    continueConnectorOffer: async (
      offerId: string,
      connectorType: string,
      pairedConnectorId: string,
      reconnect: boolean,
    ) => {
      try {
        if (reconnect) await monolithPhoneOperation('acceptConnectorOffer', { offerId });
        openConnectorOfferCeremony(
          offerId,
          connectorType,
          pairedConnectorId,
          ref.current.decodedId,
          reconnect,
        );
      } catch (err) {
        Modal.alert('Could not open sign-in', phoneOperationFailureReason(err));
      }
    },
    handleAcceptConnectorOffer: async (offerId: string, connectorType: string) => {
      const s = ref.current;
      if (s.viewerIsAgent || s.connectorOfferActionId) return;
      s.setConnectorOfferActionId(offerId);
      try {
        const accepted = await monolithPhoneOperation('acceptConnectorOffer', { offerId });
        if (accepted.status !== 'accepted') {
          openConnectorOfferCeremony(offerId, connectorType, accepted.connectorId, accepted.roomId);
        }
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      } catch (err) {
        Modal.alert('Could not connect', phoneOperationFailureReason(err));
      } finally {
        s.setConnectorOfferActionId(null);
      }
    },
    openWorkbench: () => {
      const s = ref.current;
      router.push({
        pathname: '/beeline/settings/workbench',
        params: {
          ...(s.activeCommunityId ? { workspaceId: s.activeCommunityId } : {}),
          ...(s.cacheViewerPubkey ? { viewerId: s.cacheViewerPubkey } : {}),
        },
      } as Href);
    },
    handleConfirmTargetBranch: async (message: ChatDisplayMessage) => {
      const s = ref.current;
      const proposal = message.targetBranchProposal;
      if (!s.transport || !proposal || s.targetBranchActionId) return;
      if (s.viewerIsAgent || !s.canManageWorkspace) {
        s.setTargetBranchNotice({
          proposalId: proposal.proposalId,
          text: 'Only a workspace manager can change the target branch.',
        });
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
        return;
      }
      s.setTargetBranchActionId(proposal.proposalId);
      s.setTargetBranchNotice(null);
      try {
        const result = await s.transport.roomTargetBranchSet(s.decodedId, proposal.to);
        s.applyRoomRepositoryResult(result);
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      } catch (err) {
        s.setTargetBranchNotice({ proposalId: proposal.proposalId, text: appErrorCopy(err) });
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      } finally {
        s.setTargetBranchActionId(null);
      }
    },
    openChatInfo: () =>
      openPlace({ kind: 'chat-info', roomId: ref.current.decodedId }, ref.current.isDesktop),
    openMembers: () =>
      openPlace({ kind: 'members', roomId: ref.current.decodedId }, ref.current.isDesktop),
    openDmActions: () => {
      ref.current.setMembershipError(null);
      ref.current.setDmActionsVisible(true);
    },
    openCornerActions: () => ref.current.setCornerActionsVisible(true),
    openLinkedThread: (link: { roomId: string; parentRoomId: string }) =>
      void handleOpenChannelReference({
        kind: 'corner',
        channelId: link.roomId,
        parentChannelId: link.parentRoomId,
      }),
    openLinkedMessage: (link: { roomId: string; messageId: string; workspaceId: string }) =>
      openChatMessageLink(link, (href) => router.navigate(href as Href)),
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
