import React, { useCallback, useMemo } from 'react';
import { router } from 'expo-router';
import { directMessageTitle } from '@beeline/api-contract/phone';
import { scheduleAnimationFrame } from '@/buzz/host-scheduler';
import { planComposerFill, type ComposerMention } from '@/buzz/composer-fill';
import { roomStarterIntro, roomStarterPrompts } from '@/buzz/starter-prompts';
import { ROOM_TITLE } from '@/buzz/vocabulary';
import { resolveAgentDisplayIdentity } from '@/buzz/agent-display';
import { directMessageHeaderIdentity } from '@/buzz/member-display';
import { directMessageAgentHeaderMeta, directMessageHeaderPresence } from '@/buzz/direct-message-header-presence';
import { channelHeaderTitle,  } from '@/buzz/corner-session';
import { type EmptyLedgerVariant } from '@/components/buzz/EmptyLedgerState';
import { isConnectorLogoUrl } from '@beeline/api-contract/phone';
import { SYSTEM_IDENTITY_PUBKEY } from '@/buzz/system-identity';
import type { DirectMessagePeerMark } from './ChatSurfaceHeader';
import type { useChatDesktopLayout } from './useChatDesktopLayout';
import type { useChatRoomSession } from './useChatRoomSession';
import type { useChatRoute } from './useChatRoute';
import type { useChatActionState } from './useChatActionState';
import type { useChatRoster } from './useChatRoster';
import type { useChatComposerSuggestions } from './useChatComposerSuggestions';
import type { useChatComposerRefs } from './useChatComposerRefs';
import type { useChatComposerDraft } from './useChatComposerDraft';
import type { useChatRoomPresentation } from './useChatRoomPresentation';

type Props = Pick<ReturnType<typeof useChatDesktopLayout>, 'parentChannelId' | 'resolvedChannelName' | 'isCorner' | 'channelKind' | 'workspaceRoster' | 'activeCommunityId' | 'openWorkspaceRoster'> &
  Pick<ReturnType<typeof useChatRoomSession>, 'roomSurface' | 'userPubkey' | 'presenceNow'> &
  Pick<ReturnType<typeof useChatRoute>, 'decodedId'> &
  Pick<ReturnType<typeof useChatActionState>, 'isDirectMessage' | 'directMessage' | 'setAgentConnectVisible' | 'setMembershipError' | 'setParticipantPickerKind' | 'setParticipantPickerVisible'> &
  Pick<ReturnType<typeof useChatRoster>, 'personProfileByPubkey' | 'agentByPubkey'> &
  Pick<ReturnType<typeof useChatComposerSuggestions>, 'directMessageListItem' | 'isReadOnlyDirectMessage'> &
  Pick<ReturnType<typeof useChatComposerRefs>, 'composerRef' | 'inputTextRef' | 'selectedAgentMentionsRef' | 'selectedMentionsRef'> &
  Pick<ReturnType<typeof useChatComposerDraft>, 'setInputSelection'> &
  Pick<ReturnType<typeof useChatRoomPresentation>, 'viewerIsAgent' | 'canManageWorkspace'> &
  {
  setInputText: (update: string | ((previous: string) => string)) => void;
};

export function useChatHeader({
  parentChannelId, roomSurface, resolvedChannelName, isCorner, channelKind, decodedId, isDirectMessage, userPubkey, directMessage, personProfileByPubkey, directMessageListItem, agentByPubkey, presenceNow, workspaceRoster, isReadOnlyDirectMessage, composerRef, inputTextRef, selectedAgentMentionsRef, selectedMentionsRef, setInputText, setInputSelection, activeCommunityId, viewerIsAgent, setAgentConnectVisible, canManageWorkspace, setMembershipError, setParticipantPickerKind, openWorkspaceRoster, setParticipantPickerVisible,
}: Props, insertedStarterRef: React.RefObject<string | null>) {

  // `null` means "show a skeleton": the channel kind or its name is still
  // resolving and no honest word exists yet. A corner never renders the Room
  // label as a stand-in for its own slug.
  // The parent Room's STORED name, for a corner's `#<room>/<corner>` header.
  // Read from the same Room-list cache the reference resolver uses — never a
  // second index. `undefined` = not a corner; `null` = corner whose parent
  // name has not landed yet (the header degrades to `#<corner>`, it does not
  // block on another read).
  const parentRoomName = useMemo(() => {
    if (!parentChannelId) return undefined;
    const parent = roomSurface?.parent;
    return parent?.name?.trim() ? parent.name : null;
  }, [parentChannelId, roomSurface?.parent]);

  const headerTitle = channelHeaderTitle(
    resolvedChannelName,
    isCorner ? 'corner' : channelKind,
    decodedId,
    {
      directMessage: isDirectMessage,
      parentRoomName,
    },
  );

  // Room-lifecycle copy ("Delete <name>?"), rename drafts, and cache writes
  // use the STORED name — the `#` mark is display-only and must never leak
  // into a mutation path. The header renders through `headerTitle` instead.
  const roomName = headerTitle ?? ROOM_TITLE;

  const storedRoomName = resolvedChannelName?.trim() || ROOM_TITLE;

  // A DM's title is its peer's identity. Derived from cached state rather
  // than resolved inside the enter-room fetch chain, so it is right on the
  // first painted frame of a warm cache instead of several server reads later.
  // Deliberately not `directMessagePeer`, which throws when the viewer is not
  // a participant — a throw here would be a render-time crash, not a bad title.
  const dmPeerPubkey = userPubkey
    ? directMessage?.participants.find((pubkey) => pubkey !== userPubkey)
    : undefined;

  const dmPeerProfile = dmPeerPubkey ? personProfileByPubkey.get(dmPeerPubkey) : undefined;

  const dmPeerIdentity = dmPeerPubkey
    ? (roomSurface?.members.find((member) => member.identity.pubkey === dmPeerPubkey)?.identity ??
      directMessageListItem?.directMessage?.peer)
    : undefined;

  const dmPeerAgent = dmPeerPubkey ? agentByPubkey.get(dmPeerPubkey) : undefined;

  const dmPeerAgentDisplay =
    dmPeerPubkey && dmPeerAgent
      ? resolveAgentDisplayIdentity(dmPeerPubkey, dmPeerAgent)
      : undefined;

  const dmPeerPresence = directMessageHeaderPresence(
    directMessageListItem?.room.id === decodedId ? directMessageListItem : null,
    presenceNow,
  );

  const dmPeerWorkspaceAgent = dmPeerPubkey
    ? workspaceRoster?.agents.find((agent) => agent.identity.pubkey === dmPeerPubkey)
    : undefined;

  const dmHeaderPresence =
    dmPeerAgent || dmPeerWorkspaceAgent
      ? directMessageAgentHeaderMeta(
          {
            model: dmPeerWorkspaceAgent?.model,
            ownerHandle: dmPeerWorkspaceAgent?.owner?.handle,
          },
          dmPeerPresence,
        )
      : dmPeerPresence;

  // The DM header's mark: the peer, except a read-only announcement channel
  // that is neither the system account nor a connector with its own logo.
  const dmConnectorAvatar = dmPeerIdentity?.avatar ?? directMessageListItem?.directMessage?.peer.avatar;
  const dmPeerMark: DirectMessagePeerMark | undefined =
    isDirectMessage && dmPeerPubkey &&
    !(isReadOnlyDirectMessage && dmPeerPubkey !== SYSTEM_IDENTITY_PUBKEY && !isConnectorLogoUrl(dmConnectorAvatar))
      ? {
          kind: dmPeerAgentDisplay || dmPeerIdentity?.kind === 'agent' ? 'agent' : 'human',
          seed: dmPeerAgentDisplay?.avatarSeed ?? dmPeerPubkey,
          ...((dmPeerAgentDisplay?.avatarUrl ?? dmConnectorAvatar ?? dmPeerProfile?.avatar)
            ? { avatarUrl: dmPeerAgentDisplay?.avatarUrl ?? dmConnectorAvatar ?? dmPeerProfile?.avatar }
            : {}),
          ...((dmPeerAgentDisplay?.face ?? dmPeerIdentity?.face ?? dmPeerProfile?.face)
            ? { face: dmPeerAgentDisplay?.face ?? dmPeerIdentity?.face ?? dmPeerProfile?.face }
            : {}),
        }
      : undefined;

  const dmAnnouncementAuthor = dmPeerPubkey
    ? roomSurface?.messages.find((message) => message.author.pubkey === dmPeerPubkey)?.author
    : undefined;

  const displayRoomName = useMemo(() => {
    if (!dmPeerPubkey) return roomName;
    // One title rule with the Room list row: `@<handle>` from the peer.
    if (dmPeerAgentDisplay) return directMessageTitle(dmPeerIdentity ?? dmPeerAgentDisplay);
    return directMessageTitle(
      directMessageHeaderIdentity(
        dmPeerIdentity,
        dmPeerProfile,
        dmPeerPubkey,
        isReadOnlyDirectMessage,
        dmAnnouncementAuthor,
      ),
    );
  }, [
    dmAnnouncementAuthor,
    dmPeerAgentDisplay,
    dmPeerIdentity,
    dmPeerProfile,
    dmPeerPubkey,
    isReadOnlyDirectMessage,
    roomName,
  ]);

  // The header's own title still distinguishes "not resolved yet" (`null` —
  // render the skeleton) from a resolved name. A DM is resolved as soon as its
  // peer is known, which the cached roster usually already answers.
  const displayHeaderTitle = dmPeerPubkey ? displayRoomName : headerTitle;

  const headerTitleKind: 'room' | 'dm' | 'corner' = isCorner ? 'corner' : dmPeerPubkey ? 'dm' : 'room';

  const emptyLedgerVariant: EmptyLedgerVariant = isCorner
    ? 'corner'
    : isDirectMessage
      ? 'dm'
      : 'room';

  const focusComposer = useCallback(() => {
    scheduleAnimationFrame(() => composerRef.current?.focus());
  }, []);

  // The first Room teaches by doing: each starter fills the live composer
  // (tagging the Room's first agent when there is one) or opens the invite.
  const firstRoomAgent = useMemo(
    () =>
      roomSurface?.members.find(
        (member) => member.identity.kind === 'agent' && Boolean(member.identity.handle),
      )?.identity,
    [roomSurface?.members],
  );

  // The one way anything but typing puts words in the composer: a starter
  // Starter prompts go through here, and `planComposerFill`
  // owns what that does to a draft somebody already started.
  const fillComposer = useCallback(
    (text: string, options: { mention?: ComposerMention; focusOnRefusal?: boolean } = {}) => {
      const plan = planComposerFill({ draft: inputTextRef.current, text, ...options });
      if (plan.focus) scheduleAnimationFrame(() => composerRef.current?.focus());
      if (!plan.fill) return false;
      if (plan.fill.mention) {
        selectedAgentMentionsRef.current.set(plan.fill.mention.handle, plan.fill.mention.pubkey);
        selectedMentionsRef.current.set(plan.fill.mention.handle, plan.fill.mention.pubkey);
      }
      inputTextRef.current = plan.fill.text;
      setInputText(plan.fill.text);
      setInputSelection(plan.fill.selection);
      return true;
    },
    [],
  );

  const startCornerMessage = useCallback(() => {
    const handle = firstRoomAgent?.handle?.replace(/^@/, '');
    if (!handle || !firstRoomAgent) return focusComposer();
    fillComposer(`@${handle} `, {
      mention: { handle, pubkey: firstRoomAgent.pubkey },
      focusOnRefusal: true,
    });
  }, [fillComposer, firstRoomAgent, focusComposer]);

  // A Room with no agent has nobody to ask yet: the People tab's Add an agent
  // sheet opens here (it mints the pairing command itself).
  const connectAgent = useCallback(async () => {
    if (!activeCommunityId || viewerIsAgent) return;
    setAgentConnectVisible(true);
  }, [activeCommunityId, viewerIsAgent]);

  const closeAgentConnect = useCallback(() => {
    setAgentConnectVisible(false);
  }, []);

  const starterPromptDefs = useMemo(() => {
    if (emptyLedgerVariant !== 'room' || viewerIsAgent) return undefined;
    if (!roomSurface) return null;
    if (!roomSurface.viewer.permissions.send) return undefined;
    if (!workspaceRoster) return null;
    return roomStarterPrompts({
      roomAgent: firstRoomAgent,
      workspaceAgentCount: workspaceRoster.agents.length,
      canManageWorkspace,
      workspaceName: workspaceRoster.workspace.name,
    });
  }, [
    canManageWorkspace,
    emptyLedgerVariant,
    firstRoomAgent,
    roomSurface?.viewer.permissions.send,
    viewerIsAgent,
    workspaceRoster,
  ]);

  const starterIntro = starterPromptDefs ? roomStarterIntro(starterPromptDefs) : undefined;

  const starterPrompts = useMemo(() => {
    if (!starterPromptDefs) return starterPromptDefs;
    return starterPromptDefs.map((prompt) => ({
      lead: prompt.lead,
      detail: prompt.detail,
      testID: prompt.testID,
      onPress: () => {
        if (prompt.action.kind === 'fill') {
          if (fillComposer(prompt.action.text, {
            mention: prompt.action.mention,
            focusOnRefusal: true,
          })) insertedStarterRef.current = prompt.action.text;
        } else if (prompt.action.kind === 'add-room-agent') {
          setMembershipError(null);
          setParticipantPickerKind('agent');
          openWorkspaceRoster();setParticipantPickerVisible(true);
        } else if (prompt.action.kind === 'connect-agent') void connectAgent();
        else
          router.push({
            pathname: '/beeline/members',
            params: {
              ...(activeCommunityId ? { communityId: activeCommunityId } : {}),
              action: 'invite',
            },
          } as never);
      },
    }));
  }, [activeCommunityId, connectAgent, fillComposer, insertedStarterRef, starterPromptDefs,openWorkspaceRoster]);
  return {
    emptyLedgerVariant, displayRoomName, roomName, firstRoomAgent, startCornerMessage, focusComposer, starterPrompts, starterIntro, storedRoomName, headerTitleKind, displayHeaderTitle, dmPeerPubkey, dmPeerIdentity, dmPeerAgentDisplay, dmPeerProfile, dmHeaderPresence, headerTitle, closeAgentConnect, connectAgent, dmPeerMark,
  };
}
