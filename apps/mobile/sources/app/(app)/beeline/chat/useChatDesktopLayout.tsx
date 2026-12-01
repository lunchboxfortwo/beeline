import { useDesktopParentRoom } from '@/buzz/use-desktop-parent-room';
import { useDesktopLayout } from '@/buzz/desktop-layout-state';
import { useEffect, useState, useCallback, useMemo } from 'react';
import { getEffectiveRelayUrl, peekBuzzViewerContext } from '@/auth/buzz-identity-storage';
import { useGitHubAccess } from '@/buzz/github-access-surface';
import type { GitHubInstallationAccess } from '@/buzz/github-access-surface';
import { roomIsArchived, roomViewParentId } from '@/buzz/corner-display-state';
import { type RepoCandidate } from '@/buzz/room-repo-picker';
import { type ChannelKind } from '@/buzz/corner-session';
import { useRoomRoster } from '@/buzz/use-room-roster';
import type { useChatRoute } from './useChatRoute';
import type { useChatRoomSession } from './useChatRoomSession';
import type { useChatActionState } from './useChatActionState';

// Shared empty lists keep the memoized composer's props equal across renders.
const NO_REPO_CANDIDATES: RepoCandidate[] = [];
const NO_INSTALLATIONS: GitHubInstallationAccess[] = [];

type Props = Pick<ReturnType<typeof useChatRoute>, 'desktopExperience' | 'decodedId' | 'routeParentChannelId' | 'allowOlderHistoryRef' | 'routeChannelTitle' | 'routeCommunityId'> &
  Pick<ReturnType<typeof useChatRoomSession>, 'userPubkey' | 'roomSurface' | 'roomClient' | 'firstUnreadMessageId' | 'isFocused'> &
  Pick<ReturnType<typeof useChatActionState>, 'isDirectMessage' | 'participantPickerVisible' | 'setMembershipError'>;

export function useChatDesktopLayout({
  desktopExperience, decodedId, userPubkey, roomSurface, routeParentChannelId, isDirectMessage, isFocused, roomClient, firstUnreadMessageId, allowOlderHistoryRef, routeChannelTitle, routeCommunityId, participantPickerVisible, setMembershipError,
}: Props) {

  const { content: focusedDesktopWorkPaneContent, select: commitDesktopWorkPane } = useDesktopLayout();

  // Only the focused chat shows the shared desktop work pane.
  const desktopWorkPaneContent = isFocused() ? focusedDesktopWorkPaneContent : null;

  const cacheViewerPubkey = userPubkey;

  const isArchived = roomIsArchived(roomSurface?.room);

  const surfaceParentId = roomSurface ? roomViewParentId(roomSurface) : undefined;

  const parentChannelId = surfaceParentId ?? routeParentChannelId;

  const desktopWorkRoomId = parentChannelId ?? decodedId;

  const needsDesktopParentRoom = desktopExperience && !isDirectMessage && desktopWorkPaneContent?.kind === 'computer';

  const desktopParentRoom = useDesktopParentRoom(needsDesktopParentRoom, parentChannelId, roomClient);

  const desktopWorkRoom = parentChannelId ? desktopParentRoom : roomSurface;

  const currentComputerSession = desktopWorkPaneContent?.kind === 'computer'
    ? (roomSurface?.messages.find((message) => message.computerSession?.id === desktopWorkPaneContent.session.id)?.computerSession
      ?? desktopWorkRoom?.messages.find((message) => message.computerSession?.id === desktopWorkPaneContent.session.id)?.computerSession)
    : undefined;

  const displayedDesktopWorkPaneContent = desktopWorkPaneContent?.kind === 'computer' && currentComputerSession
    ? { ...desktopWorkPaneContent, session: { ...currentComputerSession, access: desktopWorkPaneContent.session.access } }
    : desktopWorkPaneContent;

  // A direct message has no second pane: artifacts open in the full-screen
  // viewer and the transcript keeps the width.
  const inspectorRoomId =
    desktopExperience && !isDirectMessage && desktopWorkPaneContent ? desktopWorkRoomId : null;

  const channelKind: ChannelKind = roomSurface
    ? surfaceParentId
      ? 'corner'
      : 'room'
    : routeParentChannelId
      ? 'corner'
      : 'unknown';

  const isCorner = Boolean(parentChannelId);

  useEffect(() => {
    if (!desktopExperience && firstUnreadMessageId) allowOlderHistoryRef.current = true;
  }, [firstUnreadMessageId, desktopExperience]);

  const resolvedChannelName = roomSurface?.room.name ?? routeChannelTitle ?? null;

  const activeCommunityId = roomSurface?.room.workspaceId ?? routeCommunityId ?? null;

  const readPickerRoster=useCallback((workspaceId:string)=>roomClient!.workspace(workspaceId),[roomClient]);

  // An empty chat's first steps depend on the Workspace's agents, so it reads the roster too;
  // only the picker reports a failed read.
  const emptyChat=Boolean(roomSurface&&!isCorner&&!isDirectMessage&&roomSurface.messages.length===0);
  const rosterError=useCallback((reason:string)=>{if(participantPickerVisible)setMembershipError(reason);},[participantPickerVisible,setMembershipError]);
  const {value:workspaceRoster,open:openWorkspaceRoster}=useRoomRoster(activeCommunityId,userPubkey,participantPickerVisible||emptyChat,roomClient?readPickerRoster:undefined,rosterError);

  // The DM header, the repository-change guard, mentions and forwarding read
  // the app-level Room list, which stays live while this Room is open.
  const [chatListRelayUrl, setChatListRelayUrl] = useState<string | null>(() => peekBuzzViewerContext()?.relayUrl ?? null);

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

  const githubScope = chatListRelayUrl && userPubkey
    ? { relay: chatListRelayUrl, viewer: userPubkey } : null;

  const githubAccess = useGitHubAccess(githubScope);

  const roomRepoCandidates = githubAccess?.candidates ?? NO_REPO_CANDIDATES;

  const githubInstallations = githubAccess?.installations ?? NO_INSTALLATIONS;
  return {
    chatListKey, isArchived, isCorner, activeCommunityId, surfaceParentId, parentChannelId, resolvedChannelName, desktopWorkRoomId, cacheViewerPubkey, workspaceRoster, channelKind, openWorkspaceRoster, roomRepoCandidates, githubScope, chatListRelayUrl, githubInstallations, inspectorRoomId, displayedDesktopWorkPaneContent, commitDesktopWorkPane,
  };
}
