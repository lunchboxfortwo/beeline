import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AppState, BackHandler, Platform, type View } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { router, useLocalSearchParams, useNavigation } from 'expo-router';
import type { ChatListItem } from '@beeline/api-contract/phone';
import { getEffectiveRelayUrl, peekBuzzViewerContext } from '@/auth/buzz-identity-storage';
import { githubInstallationRedirectUri } from '@/auth/github-auth-session';
import { useGitHubInstallationSession } from '@/auth/github-installation-host';
import { sharedLiveConnection } from '@/sync/transport/live-connection';
import { setArtifactViewportActive } from '@/buzz/artifact-viewport';
import { pushOpenBuzzChannelId, releaseOpenBuzzChannelId } from '@/buzz/open-room-tracker';
import { parsePendingCornerAttemptId, usePendingCornerAttempt } from '@/buzz/pending-corner-attempt';
import { markRoomOpen } from '@/buzz/room-open-trace';
import { RoomSendPreview } from '@/buzz/room-send-list';
import { useDesktopLayout } from '@/buzz/desktop-layout-state';
import { useDesktopParentRoom } from '@/buzz/use-desktop-parent-room';
import { subscribeDesktopWorkCorner } from '@/buzz/desktop-work-pane';
import { subscribeDesktopArtifact } from '@/buzz/desktop-artifact-pane';
import { subscribeDesktopComputer } from '@/buzz/desktop-computer-pane';
import type { DesktopWorkPanePrimary } from '@/buzz/desktop-workbench-state';
import { useGitHubAccess, type GitHubInstallationAccess } from '@/buzz/github-access-surface';
import { roomIsArchived, roomViewParentId } from '@/buzz/corner-display-state';
import type { RepoCandidate, RoomRepository } from '@/buzz/room-repo-picker';
import type { ChannelKind } from '@/buzz/corner-session';
import { useRoomRoster } from '@/buzz/use-room-roster';
import { useChatList } from '@/buzz/chat-list-store';
import { useUntaggedMessageHints } from '@/buzz/use-untagged-message-hints';
import { useVoiceCall } from '@/buzz/use-voice-call';
import { showVoiceJoinError } from '@/buzz/voice-update';
import { useStarPrompt } from '@/components/buzz/StarPromptCard';
import { useTextDraft } from '@/buzz/use-text-draft';
import { useRoomRepoReplacementGuard } from '@/buzz/room-repo-replacement';
import { prefetchRoomOpen } from '@/push/push-room-prefetch';
import { roomViewTranscriptMessages, workspaceRailItem, type ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { cornerHref } from '@/buzz/corner-navigation';
import { shallowEqualRecord, useStable } from '@/buzz/use-stable';
import { useIsDesktop } from '@/utils/responsive';
import { isDesktopShell } from '@/utils/isDesktopShell';
import { ROOM_TITLE } from '@/buzz/vocabulary';
import type { OwnerGrantNeeded } from '@/components/buzz/OwnerGrantNeededCard';
import type { RoomActionsSheetHandle, RoomRepositoryOptions } from '@/components/buzz/RoomRepositoryChoice';
import type { UseRoomSurfaceSessionResult } from './useRoomSurfaceSession';
import { createChatRoomActions, type ChatRoomActionContext } from './chat-room-actions';
import { createChatRoomCardActions, type ChatRoomCardContext } from './chat-room-card-actions';
import { createChatRoomRepoActions, type ChatRoomRepoContext, type RoomRepoAccessIssue } from './chat-room-repo-actions';
import { buildRoomChannelReferences, resolveDesktopWorkPaneDisplay } from './chat-roster';

export type NotificationAnchor = {
  notificationMessageId?: string;
  notificationResponseId?: string;
  notificationTarget?: string;
};

const NO_REPO_CANDIDATES: RepoCandidate[] = [];
const NO_INSTALLATIONS: GitHubInstallationAccess[] = [];

/**
 * Unidirectional owner 1/3: route identity, Room session lifecycle, workspace
 * & desktop pane context, modal/action state, and room/repo/card/navigation
 * actions. Reads nothing from the transcript window or composer.
 */
export function useChatRoomOwner({
  anchor,
  session,
}: {
  anchor: NotificationAnchor;
  session: UseRoomSurfaceSessionResult;
}) {
  const { notificationMessageId, notificationResponseId, notificationTarget } = anchor;
  const isDesktop = useIsDesktop();
  const { channelId, attemptId: rawAttemptId, communityId, parent, title, returnTo } =
    useLocalSearchParams<{
      channelId: string;
      attemptId?: string;
      communityId?: string;
      parent?: string;
      title?: string;
      returnTo?: string;
    }>();

  const rawDecodedId = channelId ? decodeURIComponent(channelId) : '';
  const pendingAttemptId = rawAttemptId?.trim() || parsePendingCornerAttemptId(rawDecodedId);
  const pendingAttempt = usePendingCornerAttempt(pendingAttemptId);
  const decodedId =
    pendingAttempt?.status === 'bound' && pendingAttempt.authoritativeCornerId
      ? pendingAttempt.authoritativeCornerId
      : rawDecodedId;

  const sendPreview = useMemo(() => new RoomSendPreview(), [pendingAttemptId ?? decodedId]);
  useEffect(() => {
    sendPreview.activate();
    return () => sendPreview.dispose();
  }, [sendPreview]);

  const messageAnchorId = (notificationMessageId ?? notificationTarget ?? '').trim();
  const allowOlderHistoryRef = useRef(false);
  useEffect(() => {
    allowOlderHistoryRef.current = Boolean(messageAnchorId);
  }, [decodedId, messageAnchorId]);

  const desktopExperience = isDesktop || isDesktopShell();
  const routeParentChannelId = parent?.trim() || undefined;
  const routeCommunityId = communityId?.trim() || undefined;
  const routeChannelTitle = title?.trim() || undefined;
  const cornerReturnTarget = returnTo === 'room-list' ? ('room-list' as const) : undefined;
  const insets = useSafeAreaInsets();
  const readOnlyFooterInset = useMemo(
    () =>
      Platform.OS === 'android'
        ? { marginBottom: insets.bottom }
        : { paddingBottom: Math.max(insets.bottom, 8) },
    [insets.bottom],
  );
  const navigation = useNavigation();
  const isFocused = useCallback(() => navigation.isFocused(), [navigation]);

  const {
    transport, adoptTransport: setSessionTransport, roomClient, roomSurface,
    messageRecordScope, applyRoomRepositoryResult, clearRoomRepository, applyRoomMessageResult,
    applyPendingAgentCommands, applyRoomName, applyRoomReviewer, firstUnreadMessageId,
    advanceReadCursor, acknowledgeReadMark, liveOverlays, liveDraftStore, userPubkey,
    heartbeatPresences, presenceNow, setPresenceNow, hydrationFailed: transcriptHydrationFailed,
    hydrationError: transcriptHydrationError, retryHydration, readRoom, outbox,
  } = session;

  // Room-level modal, sheet, and action state.
  const [ownerGrant, setOwnerGrant] = useState<OwnerGrantNeeded | null>(null);
  const uncoveredOwnersRef = useRef<Set<string>>(new Set());
  const [cornerOpenRepoPrompt, setCornerOpenRepoPrompt] = useState(false);
  const [roomRepoAccessIssue, setRoomRepoAccessIssue] = useState<RoomRepoAccessIssue | null>(null);
  const roomActionsRef = useRef<RoomActionsSheetHandle>(null);
  const conversationFrameRef = useRef<View>(null);
  const setRoomActionsVisible = useCallback(
    (visible: boolean) => roomActionsRef.current?.setVisible(visible),
    [],
  );
  const [cornerActionsVisible, setCornerActionsVisible] = useState(false);
  const returnRoomId = roomSurface?.room.parentId;
  useEffect(() => {
    if (cornerActionsVisible && returnRoomId) prefetchRoomOpen(returnRoomId);
  }, [cornerActionsVisible, returnRoomId]);

  const [dmActionsVisible, setDmActionsVisible] = useState(false);
  const [renameEditing, setRenameEditing] = useState(false);
  const [renameDraft, setRenameDraft, renameTextDraft] = useTextDraft(
    `rename:${decodedId}`,
    '',
    userPubkey || null,
  );
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const openingRandomCorner = useRef(false);
  const [forwardCornerPrompt, setForwardCornerPrompt] = useState<ChatDisplayMessage | null>(null);
  const [participantPickerVisible, setParticipantPickerVisible] = useState(false);
  const [participantPickerKind, setParticipantPickerKind] = useState<'person' | 'agent' | null>(null);
  const [membershipError, setMembershipError] = useState<string | null>(null);
  const [agentConnectVisible, setAgentConnectVisible] = useState(false);
  const [roomLifecycleBusy, setRoomLifecycleBusy] = useState(false);
  const [createPollVisible, setCreatePollVisible] = useState(false);
  const [createPollBusy, setCreatePollBusy] = useState(false);
  const [permissionActionId, setPermissionActionId] = useState<string | null>(null);
  const [grantActionId, setGrantActionId] = useState<string | null>(null);
  const [connectorOfferActionId, setConnectorOfferActionId] = useState<string | null>(null);
  const [appSignInActionId, setAppSignInActionId] = useState<string | null>(null);
  const [choiceActionId, setChoiceActionId] = useState<string | null>(null);
  const [targetBranchActionId, setTargetBranchActionId] = useState<string | null>(null);
  const [targetBranchNotice, setTargetBranchNotice] = useState<{
    proposalId: string;
    text: string;
  } | null>(null);
  const [showRoomRepoPicker, setShowRoomRepoPicker] = useState(false);
  const [roomRepoBusy, setRoomRepoBusy] = useState(false);
  const [roomRepoListLoading, setRoomRepoListLoading] = useState(false);
  const [roomRepoError, setRoomRepoError] = useState<string | null>(null);
  const [roomRepoNotice, setRoomRepoNotice] = useState<string | null>(null);
  const [pushMuted, setPushMuted] = useState(false);
  const [pushMuteWorking, setPushMuteWorking] = useState(false);

  useFocusEffect(
    useCallback(() => {
      if (!decodedId || parsePendingCornerAttemptId(decodedId)) return;
      pushOpenBuzzChannelId(decodedId || null);
      let releaseView: (() => void) | undefined;
      const updateViewing = (viewing: boolean) => {
        if (!decodedId) return;
        setArtifactViewportActive(decodedId, viewing);
        if (viewing) releaseView ??= sharedLiveConnection().view(decodedId);
        else {
          releaseView?.();
          releaseView = undefined;
        }
      };
      updateViewing(AppState.currentState === 'active');
      const viewingState = AppState.addEventListener('change', (state) =>
        updateViewing(state === 'active'),
      );
      return () => {
        viewingState.remove();
        updateViewing(false);
        releaseOpenBuzzChannelId(decodedId || null);
      };
    }, [decodedId]),
  );

  useEffect(
    () => navigation.addListener('beforeRemove', () => liveDraftStore.setActive(false)),
    [liveDraftStore, navigation],
  );
  useLayoutEffect(() => {
    if (roomSurface) markRoomOpen('layout-chrome', roomSurface.messages.at(-1)?.id);
  }, [roomSurface]);
  const hasRoomSurface = roomSurface !== null;
  const viewerPushMuted = roomSurface?.viewer.pushMuted === true;
  useEffect(() => {
    if (hasRoomSurface) setPushMuted(viewerPushMuted);
  }, [hasRoomSurface, viewerPushMuted]);

  // Room metadata & desktop work pane.
  const directMessage = roomSurface?.directMessage ?? null;
  const isDirectMessage = Boolean(directMessage);
  const isReadOnlyDirectMessage =
    isDirectMessage && roomSurface?.viewer.permissions.send === false;
  const cacheViewerPubkey = userPubkey;
  const isArchived = roomIsArchived(roomSurface?.room);
  const surfaceParentId = roomSurface ? roomViewParentId(roomSurface) : undefined;
  const parentChannelId = surfaceParentId ?? routeParentChannelId;
  const desktopWorkRoomId = parentChannelId ?? decodedId;
  const channelKind: ChannelKind = roomSurface
    ? surfaceParentId
      ? 'corner'
      : 'room'
    : routeParentChannelId
      ? 'corner'
      : 'unknown';
  const isCorner = Boolean(parentChannelId);
  const resolvedChannelName = roomSurface?.room.name ?? routeChannelTitle ?? null;
  const storedRoomName = resolvedChannelName?.trim() || ROOM_TITLE;
  const activeCommunityId = roomSurface?.room.workspaceId ?? routeCommunityId ?? null;

  useEffect(() => {
    if (!desktopExperience && firstUnreadMessageId) allowOlderHistoryRef.current = true;
  }, [firstUnreadMessageId, desktopExperience]);

  const { content: focusedDesktopWorkPaneContent, select: commitDesktopWorkPane } =
    useDesktopLayout();
  const desktopWorkPaneContent = isFocused() ? focusedDesktopWorkPaneContent : null;
  const needsDesktopParentRoom =
    desktopExperience && !isDirectMessage && desktopWorkPaneContent?.kind === 'computer';
  const desktopParentRoom = useDesktopParentRoom(needsDesktopParentRoom, parentChannelId, roomClient);
  const displayedDesktopWorkPaneContent = resolveDesktopWorkPaneDisplay(
    desktopWorkPaneContent,
    roomSurface,
    parentChannelId ? desktopParentRoom : roomSurface,
  );
  const inspectorRoomId =
    desktopExperience && !isDirectMessage && desktopWorkPaneContent ? desktopWorkRoomId : null;

  const readPickerRoster = useCallback(
    (workspaceId: string) => roomClient!.workspace(workspaceId),
    [roomClient],
  );
  const emptyChat = Boolean(
    roomSurface && !isCorner && !isDirectMessage && roomSurface.messages.length === 0,
  );
  const rosterError = useCallback(
    (reason: string) => {
      if (participantPickerVisible) setMembershipError(reason);
    },
    [participantPickerVisible],
  );
  const { value: workspaceRoster, open: openWorkspaceRoster } = useRoomRoster(
    activeCommunityId,
    userPubkey,
    participantPickerVisible || emptyChat,
    roomClient ? readPickerRoster : undefined,
    rosterError,
  );

  const [chatListRelayUrl, setChatListRelayUrl] = useState<string | null>(
    () => peekBuzzViewerContext()?.relayUrl ?? null,
  );
  useEffect(() => {
    let cancelled = false;
    void getEffectiveRelayUrl().then((url) => {
      if (!cancelled) setChatListRelayUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const chatListKey = useMemo(
    () =>
      chatListRelayUrl && userPubkey && activeCommunityId
        ? { relayUrl: chatListRelayUrl, viewerPubkey: userPubkey, workspaceId: activeCommunityId }
        : null,
    [activeCommunityId, chatListRelayUrl, userPubkey],
  );
  const githubScope =
    chatListRelayUrl && userPubkey ? { relay: chatListRelayUrl, viewer: userPubkey } : null;
  const githubAccess = useGitHubAccess(githubScope);
  const roomRepoCandidates = githubAccess?.candidates ?? NO_REPO_CANDIDATES;
  const githubInstallations = githubAccess?.installations ?? NO_INSTALLATIONS;

  const workspaceChatList = useChatList(chatListKey, { transcriptRoomId: decodedId });
  const workspaceChats = useMemo<readonly ChatListItem[]>(
    () => workspaceChatList?.chats ?? [],
    [workspaceChatList],
  );
  const directMessageListItem = useMemo(
    () => workspaceChats.find((item) => item.room.id === decodedId && item.directMessage) ?? null,
    [decodedId, workspaceChats],
  );
  const viewerIsAgent = roomSurface?.viewer.identity.kind === 'agent';
  const viewerPubkey = roomSurface?.viewer.identity.pubkey;
  const canManageWorkspace = roomSurface?.viewer.permissions.manage ?? false;
  const canRenameTitle = isCorner
    ? !viewerIsAgent && !isArchived
    : Boolean(!isDirectMessage && !viewerIsAgent && canManageWorkspace);
  const cornerTask = surfaceParentId ? roomSurface?.room.about : undefined;

  const {
    captureSend: captureUntaggedSend,
    hintMessageIds,
    endVisit: endUntaggedHintVisit,
  } = useUntaggedMessageHints({
    roomId: decodedId,
    viewerPubkey: userPubkey,
    active: isFocused,
    viewerKind: roomSurface?.viewer.identity.kind,
    isDirectMessage,
    hasAgentMembers: Boolean(roomSurface?.members.some((m) => m.identity.kind === 'agent')),
  });
  useFocusEffect(useCallback(() => () => endUntaggedHintVisit(), [endUntaggedHintVisit]));

  const roomVoiceAgents = useMemo(
    () =>
      roomSurface?.members
        .filter((m) => m.identity.kind === 'agent')
        .map((m) => m.identity) ?? [],
    [roomSurface?.members],
  );
  const voice = useVoiceCall(
    decodedId,
    Boolean(
      roomSurface?.viewer.permissions.send &&
        !viewerIsAgent &&
        !isArchived &&
        !isCorner &&
        isDirectMessage &&
        roomVoiceAgents.length === 1,
    ),
    roomVoiceAgents,
  );
  useEffect(() => {
    if (voice.error && !voice.quotaExhausted && !voice.error.startsWith('Calls resume at ')) {
      showVoiceJoinError(voice.error, () => void voice.join());
    }
  }, [voice.error, voice.quotaExhausted, voice.join]);

  const starPrompt = useStarPrompt(decodedId, Boolean(roomSurface) && !isReadOnlyDirectMessage);
  const communities = useMemo(
    () =>
      roomSurface && activeCommunityId
        ? [
            workspaceRailItem({
              id: activeCommunityId,
              name: roomSurface.parent?.name ?? roomSurface.room.name,
              visibility: 'invite-only',
              role: roomSurface.viewer.role,
              updatedAt: roomSurface.room.updatedAt ?? 0,
            }),
          ]
        : [],
    [activeCommunityId, roomSurface?.parent, roomSurface?.room, roomSurface?.viewer.role],
  );

  const roomRepository = useMemo<RoomRepository | null>(() => {
    if (isCorner || !roomSurface?.repository || !activeCommunityId) return null;
    const r = roomSurface.repository;
    return {
      binding: {
        key: r.key,
        name: r.name,
        remote: r.remote,
        ...(r.githubInstallationId ? { githubInstallationId: r.githubInstallationId } : {}),
      },
      targetBranch: r.targetBranch,
      allowAutoMerge: r.allowAutoMerge,
    };
  }, [activeCommunityId, isCorner, roomSurface?.repository]);
  const roomRepositoryResolved = roomSurface?.repositoryResolution === 'none';
  useEffect(() => {
    if (roomSurface?.repositoryResolution !== 'none' && !roomRepoAccessIssue) {
      setCornerOpenRepoPrompt(false);
    }
  }, [roomRepoAccessIssue, roomSurface?.repositoryResolution]);

  const serverTailRows = useMemo(
    () => (roomSurface ? roomViewTranscriptMessages(roomSurface) : []),
    [roomSurface?.messages, roomSurface?.toolRows],
  );

  const rawChannelReferenceIndex = useMemo(
    () => buildRoomChannelReferences({ workspaceChats, roomSurface, parentChannelId, decodedId, resolvedChannelName, routeChannelTitle }),
    [decodedId, parentChannelId, resolvedChannelName, roomSurface, routeChannelTitle, workspaceChats],
  );
  const channelReferenceIndex = useStable(
    rawChannelReferenceIndex,
    (prev, next) =>
      prev.rooms.length === next.rooms.length &&
      prev.corners.length === next.corners.length &&
      prev.rooms.every((r, i) => shallowEqualRecord(r, next.rooms[i]!)) &&
      prev.corners.every((c, i) => shallowEqualRecord(c, next.corners[i]!)),
  );
  const channelReferenceKey = useMemo(
    () => [
      ...channelReferenceIndex.rooms.map((r) => `${r.channelId}\0${r.name}`),
      ...channelReferenceIndex.corners.map((c) => `${c.channelId}\0${c.parentChannelId}\0${c.name}`),
    ].join('\n'),
    [channelReferenceIndex],
  );

  // Desktop work pane subscriptions.
  const desktopWorkPanePrimary: DesktopWorkPanePrimary = isDirectMessage
    ? 'direct-message'
    : isCorner
      ? 'corner'
      : 'room';
  const openDesktopCorner = useCallback(
    (roomId: string, cornerId: string) => {
      const transition = commitDesktopWorkPane({
        type: 'open-corner',
        cornerId,
        primary: desktopWorkPanePrimary,
      });
      if (transition.placement === 'primary') router.push(cornerHref(cornerId, roomId));
    },
    [commitDesktopWorkPane, desktopWorkPanePrimary],
  );
  const closeDesktopWorkPane = useCallback(
    () => commitDesktopWorkPane({ type: 'close' }),
    [commitDesktopWorkPane],
  );

  useFocusEffect(
    useCallback(() => {
      if (!desktopExperience || !isFocused()) return;
      return subscribeDesktopWorkCorner(({ roomId, cornerId }) => {
        if (roomId !== desktopWorkRoomId) return false;
        openDesktopCorner(roomId, cornerId);
        return true;
      });
    }, [desktopExperience, desktopWorkRoomId, isFocused, openDesktopCorner]),
  );
  useFocusEffect(
    useCallback(() => {
      if (!desktopExperience || !isFocused()) return;
      return subscribeDesktopArtifact(
        (artifact) =>
          commitDesktopWorkPane({ type: 'open-artifact', artifact, primary: desktopWorkPanePrimary })
            .placement === 'pane',
      );
    }, [commitDesktopWorkPane, desktopExperience, desktopWorkPanePrimary, isFocused]),
  );
  useFocusEffect(
    useCallback(() => {
      if (!desktopExperience || !isFocused()) return;
      return subscribeDesktopComputer(
        (sessionItem) =>
          commitDesktopWorkPane({
            type: 'open-computer',
            session: sessionItem,
            primary: desktopWorkPanePrimary,
          }).placement === 'pane',
      );
    }, [commitDesktopWorkPane, desktopExperience, desktopWorkPanePrimary, isFocused]),
  );

  // Sub-domain imperative actions backed by narrow per-domain refs.
  const actionContextRef = useRef<ChatRoomActionContext>(null as unknown as ChatRoomActionContext);
  const repoContextRef = useRef<ChatRoomRepoContext>(null as unknown as ChatRoomRepoContext);
  const cardContextRef = useRef<ChatRoomCardContext>(null as unknown as ChatRoomCardContext);
  const [actions] = useState(() => createChatRoomActions(actionContextRef));
  const [repoActions] = useState(() => createChatRoomRepoActions(repoContextRef));
  const [cardActions] = useState(() => createChatRoomCardActions(cardContextRef));

  const startGitHubInstallation = useCallback(async (installationId?: number) => {
    if (!transport) throw new Error('GitHub transport is unavailable');
    return transport.githubInstallationStart(githubInstallationRedirectUri(), installationId);
  }, [transport]);
  const refreshGitHubRepositories = useCallback(() => repoActions.loadRoomRepoPicker(true), [repoActions]);
  const resumeRoomRepoPicker = useCallback(() => setShowRoomRepoPicker(true), []);
  const { handleAddGitHubAccount, handleManageGitHubInstallation } = useGitHubInstallationSession({
    ready: Boolean(transport && activeCommunityId),
    returnPath: `/beeline/chat/${encodeURIComponent(decodedId)}`,
    startInstallation: startGitHubInstallation,
    refreshRepositories: refreshGitHubRepositories,
    onError: setRoomRepoError,
    onNotice: setRoomRepoNotice,
    onColdResume: resumeRoomRepoPicker,
  });
  const {
    openCornerCount,
    selectCandidate: handleSelectRoomRepoCandidate,
    createRepository: handleCreateRoomRepository,
  } = useRoomRepoReplacementGuard(parentChannelId ?? decodedId, roomRepository, {
    link: repoActions.applyRoomRepository,
    create: repoActions.handleCreateGitHubRepository,
  });

  actionContextRef.current = {
    decodedId, desktopExperience, isCorner, isArchived, viewerIsAgent, canManageWorkspace,
    canRenameTitle, parentChannelId, cornerReturnTarget, storedRoomName, activeCommunityId,
    cacheViewerPubkey, chatListKey, navigation, roomSurface, roomClient, transport, liveDraftStore,
    pushMuted, pushMuteWorking, roomLifecycleBusy, renameBusy, renameDraft, renameTextDraft,
    forwardCornerPrompt, openingRandomCorner, openDesktopCorner, readRoom, applyRoomName,
    setPushMuted, setPushMuteWorking, setMembershipError, setRoomActionsVisible,
    setParticipantPickerVisible, setAgentConnectVisible, setRoomLifecycleBusy, setRenameEditing,
    setRenameBusy, setRenameError, setForwardCornerPrompt,
  };
  repoContextRef.current = {
    decodedId, activeCommunityId, viewerIsAgent, canManageWorkspace, githubScope, transport,
    roomRepository, roomRepoAccessIssue, openCornerCount, roomRepoBusy, targetBranchActionId,
    uncoveredOwnersRef, applyRoomRepositoryResult, clearRoomRepository, handleAddGitHubAccount,
    handleManageGitHubInstallation, setRoomRepoListLoading, setRoomRepoError, setRoomRepoNotice,
    setRoomRepoBusy, setShowRoomRepoPicker, setCornerOpenRepoPrompt, setOwnerGrant,
    setRoomRepoAccessIssue, setTargetBranchActionId, setTargetBranchNotice,
  };
  cardContextRef.current = {
    decodedId, activeCommunityId, cacheViewerPubkey, viewerIsAgent, roomSurface, transport,
    grantActionId, choiceActionId, connectorOfferActionId, createPollBusy, readRoom,
    setPermissionActionId, setGrantActionId, setChoiceActionId, setConnectorOfferActionId,
    setCreatePollBusy, setCreatePollVisible,
  };

  useFocusEffect(
    useCallback(() => {
      if (Platform.OS !== 'android' || !parentChannelId) return;
      const sub = BackHandler.addEventListener('hardwareBackPress', () => {
        actions.handleBack();
        return true;
      });
      return () => sub.remove();
    }, [actions, parentChannelId]),
  );

  const roomRepoOptions: RoomRepositoryOptions = {
    canManage: canManageWorkspace, roomName: roomSurface?.room.name ?? '',
    current: roomRepository?.binding ?? null, candidates: roomRepoCandidates,
    installations: githubInstallations, loading: roomRepoListLoading, busy: roomRepoBusy,
    error: roomRepoError, notice: roomRepoNotice, listOpen: showRoomRepoPicker,
    setListOpen: setShowRoomRepoPicker, onLoad: () => void repoActions.loadRoomRepoChoice(),
    onConnect: () => void handleAddGitHubAccount(), onLink: handleSelectRoomRepoCandidate,
    onCreate: handleCreateRoomRepository, onUnlink: () => void repoActions.handleUnlinkRoomRepository(),
    onCancel: actions.closeRoomActions, draftContext: decodedId,
  };

  return {
    ...session, setSessionTransport, transcriptHydrationFailed, transcriptHydrationError,
    decodedId, isDesktop, desktopExperience, insets, readOnlyFooterInset, navigation,
    routeParentChannelId, routeCommunityId, routeChannelTitle, cornerReturnTarget,
    messageAnchorId, notificationMessageId, notificationResponseId, notificationTarget,
    sendPreview, allowOlderHistoryRef, cacheViewerPubkey, isFocused, pushMuted, pushMuteWorking,
    directMessage, isDirectMessage, isReadOnlyDirectMessage, isArchived, surfaceParentId,
    parentChannelId, desktopWorkRoomId, channelKind, isCorner, resolvedChannelName,
    storedRoomName, activeCommunityId, viewerIsAgent, viewerPubkey, canManageWorkspace,
    canRenameTitle, cornerTask, inspectorRoomId, displayedDesktopWorkPaneContent, workspaceRoster,
    openWorkspaceRoster, chatListKey, githubScope, roomRepoCandidates, githubInstallations,
    workspaceChatList, workspaceChats, directMessageListItem, captureUntaggedSend, hintMessageIds,
    voice, starPrompt, communities, roomRepository, roomRepositoryResolved, serverTailRows,
    channelReferenceIndex, channelReferenceKey, ownerGrant, cornerOpenRepoPrompt,
    setCornerOpenRepoPrompt, roomRepoAccessIssue, roomActionsRef, conversationFrameRef,
    setRoomActionsVisible, cornerActionsVisible, setCornerActionsVisible, dmActionsVisible,
    setDmActionsVisible, renameEditing, setRenameEditing, renameDraft, setRenameDraft, renameBusy,
    renameError, setRenameError, forwardCornerPrompt, setForwardCornerPrompt,
    participantPickerVisible, setParticipantPickerVisible, participantPickerKind,
    setParticipantPickerKind, membershipError, setMembershipError, agentConnectVisible,
    setAgentConnectVisible, roomLifecycleBusy, createPollVisible, setCreatePollVisible,
    createPollBusy, permissionActionId, grantActionId, connectorOfferActionId,
    setConnectorOfferActionId, appSignInActionId, setAppSignInActionId, choiceActionId,
    targetBranchActionId, setTargetBranchActionId, targetBranchNotice, roomRepoBusy, roomRepoError,
    roomRepoNotice, openDesktopCorner, closeDesktopWorkPane, roomRepoOptions,
    handleAddGitHubAccount, handleManageGitHubInstallation, handleSelectRoomRepoCandidate,
    ...actions, ...repoActions, ...cardActions,
  };
}

export type ChatRoomOwner = ReturnType<typeof useChatRoomOwner>;
