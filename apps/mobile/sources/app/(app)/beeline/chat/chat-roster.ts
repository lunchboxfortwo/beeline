import {
  cornerShortTitle,
  directMessageTitle,
  isConnectorLogoUrl,
  roomTitle,
  threadState as threadStateOf,
  type ChatListItem,
  type CornerState,
  type RoomView,
  type RoomViewAgentTurn,
  type RoomViewIdentity,
  type WorkspaceView,
} from '@beeline/api-contract/phone';
import {
  memberAgent,
  type AgentPresentation,
  type ChatDisplayMessage,
} from '@/buzz/room-view-presentation';
import { cornerProposalDecision } from '@/buzz/corner-proposal';
import { threadPrLine } from '@/ui/screens/thread/thread-status';
import type { ThreadHeaderData } from '@/ui/screens/thread/ThreadHeader';
import type { RoomRepository } from '@/buzz/room-repo-picker';
import { resolveAgentDisplayIdentity, type DisplayableAgent } from '@/buzz/agent-display';
import {
  directMessageHeaderIdentity,
  fallbackMemberHandle,
  fallbackMemberName,
} from '@/buzz/member-display';
import {
  directMessageAgentHeaderMeta,
  directMessageHeaderPresence,
} from '@/buzz/direct-message-header-presence';
import { channelHeaderTitle, type ChannelKind } from '@/buzz/corner-session';
import { isAgentTurnActive, mergeAgentPresenceBatch, type RoomAgentPresence } from '@/buzz/agent-presence';
import { memberPresencesFromRoomView } from '@/buzz/room-live-state';
import { roomComposerTagHandles } from '@/buzz/composer-tags';
import { buildChannelReferenceIndex, type ChannelReferenceIndex } from '@/buzz/channel-reference';
import type { DesktopWorkPaneContent } from '@/buzz/desktop-workbench-state';
import { SYSTEM_IDENTITY_PUBKEY } from '@/buzz/system-identity';
import { ROOM_TITLE } from '@/buzz/vocabulary';
import type { EmptyLedgerVariant } from '@/components/buzz/EmptyLedgerState';
import type { DirectMessagePeerMark } from './ChatSurfaceHeader';
import type { RoomMemberOption } from './chat-surface-values';
import type { ChatRoomOwner } from './useChatRoomOwner';

export type ChatPersonProfile = {
  pubkey: string;
  name: string;
  handle?: string;
  avatar?: string;
  face?: RoomViewIdentity['face'];
};

export function normalizedRoomRole(
  member: { role?: string } | undefined,
): 'owner' | 'admin' | 'member' | null {
  if (!member) return null;
  return member.role === 'owner' || member.role === 'admin' ? member.role : 'member';
}

export function projectRoomRosterInputs(
  roomSurface: RoomView | null,
  conversationIdentities: ReadonlyMap<string, RoomViewIdentity>,
) {
  const members = roomSurface?.members ?? [];
  const workspaceId = roomSurface?.room.workspaceId ?? '';
  const idOf = (m: (typeof members)[number]) => conversationIdentities.get(m.identity.pubkey) ?? m.identity;
  const humans = members.filter((m) => m.identity.kind === 'human');
  const availableAgents = members
    .filter((m) => m.identity.kind === 'agent')
    .map((m) => memberAgent({ ...m, identity: idOf(m) }, workspaceId));
  const availablePeople = humans.map((m) => ({ pubkey: m.identity.pubkey, role: m.role, identity: idOf(m) }));
  const selectedMembers = members.map((m) => {
    const identity = idOf(m);
    return {
      pubkey: identity.pubkey,
      role: m.role,
      kind: identity.kind,
      identity: { kind: identity.kind, displayName: identity.name, handle: identity.handle },
    };
  });
  const personProfiles: ChatPersonProfile[] = humans.map((m) => {
    const { pubkey, name, handle, avatar, face } = idOf(m);
    return {
      pubkey,
      name,
      ...(handle ? { handle } : {}),
      ...(avatar ? { avatar } : {}),
      ...(face ? { face } : {}),
    };
  });
  return { availableAgents, availablePeople, selectedMembers, personProfiles };
}

export function deriveChatHeader(
  room: ChatRoomOwner,
  personProfileByPubkey: ReadonlyMap<string, ChatPersonProfile>,
  agentByPubkey: ReadonlyMap<string, AgentPresentation>,
) {
  const {
    parentChannelId, roomSurface, resolvedChannelName, isCorner, channelKind, decodedId,
    isDirectMessage, userPubkey, directMessage, directMessageListItem, presenceNow,
    workspaceRoster, isReadOnlyDirectMessage,
  } = room;
  const parentRoomName = parentChannelId
    ? roomSurface?.parent?.name?.trim()
      ? roomSurface.parent.name
      : null
    : undefined;
  const headerTitle = channelHeaderTitle(
    resolvedChannelName,
    isCorner ? 'corner' : channelKind,
    decodedId,
    { directMessage: isDirectMessage, parentRoomName },
  );
  const roomName = headerTitle ?? ROOM_TITLE;
  const storedRoomName = resolvedChannelName?.trim() || ROOM_TITLE;
  const dmPeerPubkey = userPubkey
    ? directMessage?.participants.find((pubkey) => pubkey !== userPubkey)
    : undefined;
  const dmPeerProfile = dmPeerPubkey ? personProfileByPubkey.get(dmPeerPubkey) : undefined;
  const dmPeerIdentity = dmPeerPubkey
    ? (roomSurface?.members.find((m) => m.identity.pubkey === dmPeerPubkey)?.identity ??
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
  const dmConnectorAvatar =
    dmPeerIdentity?.avatar ?? directMessageListItem?.directMessage?.peer.avatar;
  const dmPeerMark: DirectMessagePeerMark | undefined =
    isDirectMessage &&
    dmPeerPubkey &&
    !(
      isReadOnlyDirectMessage &&
      dmPeerPubkey !== SYSTEM_IDENTITY_PUBKEY &&
      !isConnectorLogoUrl(dmConnectorAvatar)
    )
      ? {
          kind: dmPeerAgentDisplay || dmPeerIdentity?.kind === 'agent' ? 'agent' : 'human',
          seed: dmPeerAgentDisplay?.avatarSeed ?? dmPeerPubkey,
          ...((dmPeerAgentDisplay?.avatarUrl ?? dmConnectorAvatar ?? dmPeerProfile?.avatar)
            ? {
                avatarUrl:
                  dmPeerAgentDisplay?.avatarUrl ?? dmConnectorAvatar ?? dmPeerProfile?.avatar,
              }
            : {}),
          ...((dmPeerAgentDisplay?.face ?? dmPeerIdentity?.face ?? dmPeerProfile?.face)
            ? { face: dmPeerAgentDisplay?.face ?? dmPeerIdentity?.face ?? dmPeerProfile?.face }
            : {}),
        }
      : undefined;
  const dmAnnouncementAuthor = dmPeerPubkey
    ? roomSurface?.messages.find((message) => message.author.pubkey === dmPeerPubkey)?.author
    : undefined;
  const displayRoomName = !dmPeerPubkey
    ? roomName
    : dmPeerAgentDisplay
      ? directMessageTitle(dmPeerIdentity ?? dmPeerAgentDisplay)
      : directMessageTitle(
          directMessageHeaderIdentity(
            dmPeerIdentity,
            dmPeerProfile,
            dmPeerPubkey,
            isReadOnlyDirectMessage,
            dmAnnouncementAuthor,
          ),
        );
  const displayHeaderTitle = dmPeerPubkey ? displayRoomName : headerTitle;
  const emptyLedgerVariant: EmptyLedgerVariant = isCorner
    ? 'corner'
    : isDirectMessage
      ? 'dm'
      : 'room';
  const firstRoomAgent = roomSurface?.members.find(
    (member) => member.identity.kind === 'agent' && Boolean(member.identity.handle),
  )?.identity;

  return {
    headerTitle,
    roomName,
    storedRoomName,
    displayRoomName,
    displayHeaderTitle,
    dmHeaderPresence,
    dmPeerMark,
    emptyLedgerVariant,
    firstRoomAgent,
  };
}

export function resolveThreadActivity({
  roomSurface,
  isArchived,
  cachedState,
  cachedWorkingAgentName,
  threadReason,
  openingAgentPubkey,
  headerReviewerAgentId,
  conversationIdentities,
  agentByPubkey,
}: {
  roomSurface: RoomView | null;
  isArchived: boolean;
  cachedState: CornerState | undefined;
  cachedWorkingAgentName: string | undefined;
  threadReason: string | undefined;
  openingAgentPubkey: string | undefined;
  headerReviewerAgentId: string | undefined;
  conversationIdentities?: ReadonlyMap<string, RoomViewIdentity>;
  agentByPubkey?: ReadonlyMap<string, DisplayableAgent>;
}): { activityState: CornerState | undefined; workingAgentName: string | undefined } {
  if (!roomSurface) {
    return { activityState: undefined, workingAgentName: cachedWorkingAgentName };
  }
  const activeTurns = (roomSurface.latestAgentTurns ?? []).filter(isAgentTurnActive);
  if (isArchived) {
    return { activityState: undefined, workingAgentName: undefined };
  }
  if (!activeTurns.length) {
    return { activityState: threadStateOf({}).state, workingAgentName: undefined };
  }
  const nameOf = (pubkey: string) => {
    const identity =
      conversationIdentities?.get(pubkey) ??
      roomSurface.members.find((m) => m.identity.pubkey === pubkey)?.identity;
    const detail = identity
      ? { pubkey: identity.pubkey, displayName: identity.name }
      : agentByPubkey?.get(pubkey);
    return resolveAgentDisplayIdentity(pubkey, detail).name;
  };
  const reviewerId =
    roomSurface.room.reviewerAgentId ??
    roomSurface.parent?.reviewerAgentId ??
    headerReviewerAgentId;
  const implementerId = openingAgentPubkey ?? roomSurface.cornerOpenerAgentId;
  const isReviewerTurn = (turn: RoomViewAgentTurn) =>
    turn.role === 'review' || (reviewerId !== undefined && turn.agentPubkey === reviewerId);
  const reviewerTurn = activeTurns.find(isReviewerTurn);
  const implementerTurn = implementerId
    ? activeTurns.find((t) => t.agentPubkey === implementerId && t !== reviewerTurn)
    : activeTurns.find((t) => t !== reviewerTurn);
  const peerTurn = activeTurns.find((t) => t !== implementerTurn && t !== reviewerTurn);
  const live = threadStateOf({
    ended: isArchived,
    implementerRunning: Boolean(implementerTurn),
    reviewerActive: Boolean(reviewerTurn),
    checksRunning: cachedState === 'review' && !reviewerTurn,
    decisionOpen: cachedState === 'waiting',
    backlog: threadReason === 'backlog',
    peerRunning: Boolean(peerTurn),
    implementer: implementerTurn?.agentPubkey,
    reviewer: reviewerTurn?.agentPubkey,
    peer: peerTurn?.agentPubkey,
  });
  return {
    activityState: live.state,
    workingAgentName: 'agent' in live && live.agent ? nameOf(live.agent) : undefined,
  };
}

function isAgentActivityRow(message: ChatDisplayMessage): boolean {
  return Boolean(message.isAgentDraft || message.isAgentLiveTurn || message.isAgentActivity);
}

export function buildMessageIndexes(
  combinedMessages: readonly ChatDisplayMessage[],
  visibleMessages: readonly ChatDisplayMessage[],
) {
  const byId = new Map<string, ChatDisplayMessage>();
  for (const m of combinedMessages) {
    byId.set(m.id, m);
    if (m.relayId) byId.set(m.relayId, m);
  }
  for (const m of visibleMessages) {
    byId.set(m.id, m);
    if (m.relayId) byId.set(m.relayId, m);
  }
  const answers = new Map<string, { decision: 'open' | 'cancel' | null; handle: string }>();
  const answerSources = new Map<string, string>();
  const preceding = new Map<string, ChatDisplayMessage>();
  let previousOrdinary: ChatDisplayMessage | undefined;
  let previousAny: ChatDisplayMessage | undefined;
  for (const message of combinedMessages) {
    if (isAgentActivityRow(message)) {
      if (previousAny) preceding.set(message.id, previousAny);
    } else {
      if (previousOrdinary) preceding.set(message.id, previousOrdinary);
      previousOrdinary = message;
    }
    previousAny = message;
  }
  let previousVisible: ChatDisplayMessage | undefined;
  for (let i = 0; i < visibleMessages.length; i += 1) {
    const m = visibleMessages[i]!;
    if (isAgentActivityRow(m)) {
      if (previousVisible) preceding.set(m.id, previousVisible);
      else preceding.delete(m.id);
    }
    previousVisible = m;
    const id = m.authorIdentity;
    if (id?.kind === 'human' && m.replyToId && !answers.has(m.replyToId)) {
      answerSources.set(m.replyToId, m.id);
      answers.set(m.replyToId, {
        decision: cornerProposalDecision(m.text),
        handle: (id.handle || id.name).replace(/^@/, ''),
      });
    }
  }
  return { byId, answers, answerSources, preceding };
}

export function derivePendingRequests(
  combinedMessages: readonly ChatDisplayMessage[],
  roomRepository: RoomRepository | null,
) {
  let pendingCornerRequest: ChatDisplayMessage | undefined;
  let pendingTargetBranchProposal: ChatDisplayMessage | undefined;
  for (let i = combinedMessages.length - 1; i >= 0; i -= 1) {
    const m = combinedMessages[i]!;
    if (
      !pendingCornerRequest &&
      m.writePermission?.status === 'pending' &&
      m.writePermission.repository &&
      m.writePermission.purpose !== 'squire-spending'
    ) {
      pendingCornerRequest = m;
    }
    if (
      !pendingTargetBranchProposal &&
      m.targetBranchProposal &&
      roomRepository?.targetBranch !== m.targetBranchProposal.to
    ) {
      pendingTargetBranchProposal = m;
    }
    if (pendingCornerRequest && pendingTargetBranchProposal) break;
  }
  return { pendingCornerRequest, pendingTargetBranchProposal };
}

export function buildThreadHeaderData({
  isCorner,
  roomSurface,
  decodedId,
  resolvedChannelName,
  isArchived,
  cornerObjectiveText,
  cachedState,
  threadReason,
  parentName,
  openingName,
  recordedWorkItem,
  activityState,
  workingAgentName,
}: {
  isCorner: boolean;
  roomSurface: RoomView | null;
  decodedId: string;
  resolvedChannelName: string | null;
  isArchived: boolean;
  cornerObjectiveText: string;
  cachedState: CornerState | undefined;
  threadReason: ThreadHeaderData['reason'];
  parentName: string | null;
  openingName: string | null;
  recordedWorkItem: RoomView['workItem'] | null | undefined;
  activityState: CornerState | undefined;
  workingAgentName: string | undefined;
}): ThreadHeaderData | undefined {
  if (!isCorner) return undefined;
  const prLine = threadPrLine(roomSurface?.cornerLifecycle, isArchived);
  return {
    workingAgentName,
    ...(activityState ? { activityState } : {}),
    chatTag: parentName ? (roomTitle(parentName) ?? null) : null,
    repositoryHomepageIcon: roomSurface?.room.homepageIcon,
    title: cornerShortTitle(parentName, resolvedChannelName ?? openingName, decodedId),
    ...(cachedState ? { state: cachedState } : isArchived ? threadStateOf({ ended: true }) : {}),
    ...(threadReason ? { reason: threadReason } : {}),
    workItem: recordedWorkItem ?? roomSurface?.workItem,
    people: roomSurface?.members.map((m) => m.identity),
    workspaceId: roomSurface?.room.workspaceId,
    ...(prLine ? { prLine } : {}),
    ...(cornerObjectiveText.trim() ? { objective: cornerObjectiveText.trim() } : {}),
  };
}

export function buildRoomChannelReferences({
  workspaceChats,
  parentRoomId,
  parentRoomName,
  parentChannelId,
  decodedId,
  resolvedChannelName,
  routeChannelTitle,
}: {
  workspaceChats: readonly ChatListItem[];
  parentRoomId?: string;
  parentRoomName?: string;
  parentChannelId: string | undefined;
  decodedId: string;
  resolvedChannelName: string | null;
  routeChannelTitle: string | undefined;
}): ChannelReferenceIndex {
  return buildChannelReferenceIndex(
    [
      ...workspaceChats
        .filter((item) => !item.directMessage)
        .map((item) => ({ channelId: item.room.id, name: item.room.name }))
        // The opaque IDs only need a stable order for the presentation key.
        .sort((a, b) => a.channelId < b.channelId ? -1 : a.channelId > b.channelId ? 1 : 0),
      ...(parentRoomId && parentRoomName !== undefined
        ? [{ channelId: parentRoomId, name: parentRoomName }]
        : []),
      ...(parentChannelId
        ? []
        : [{ channelId: decodedId, name: resolvedChannelName || routeChannelTitle || '' }]),
    ],
    parentChannelId
      ? [
          {
            channelId: decodedId,
            parentChannelId,
            name: resolvedChannelName || routeChannelTitle || '',
          },
        ]
      : [],
  );
}

export function resolveDesktopWorkPaneDisplay(
  content: DesktopWorkPaneContent | null,
  roomSurface: RoomView | null,
  desktopWorkRoom: RoomView | null,
): DesktopWorkPaneContent | null {
  if (content?.kind !== 'computer') return content;
  const current =
    roomSurface?.messages.find((m) => m.computerSession?.id === content.session.id)
      ?.computerSession ??
    desktopWorkRoom?.messages.find((m) => m.computerSession?.id === content.session.id)
      ?.computerSession;
  return current
    ? { ...content, session: { ...current, access: content.session.access } }
    : content;
}

export function deriveRoomRosterDetails({
  userPubkey,
  availablePeople,
  availableAgents,
  selectedMembers,
  personProfiles,
  workspaceRoster,
  roomSurface,
  heartbeatPresences,
}: {
  userPubkey: string;
  availablePeople: readonly { pubkey: string; identity: RoomViewIdentity }[];
  availableAgents: readonly AgentPresentation[];
  selectedMembers: readonly {
    pubkey: string;
    role: string;
    kind: string;
    identity?: { displayName?: string; handle?: string };
  }[];
  personProfiles: readonly ChatPersonProfile[];
  workspaceRoster: WorkspaceView | null;
  roomSurface: RoomView | null;
  heartbeatPresences: Record<string, RoomAgentPresence>;
}) {
  const agentByPubkey = new Map(availableAgents.map((a) => [a.pubkey, a]));
  const personProfileByPubkey = new Map(personProfiles.map((p) => [p.pubkey, p]));
  const options = new Map<string, RoomMemberOption>();
  if (userPubkey) {
    const selfProfile = personProfileByPubkey.get(userPubkey);
    options.set(userPubkey, {
      pubkey: userPubkey,
      name: selfProfile?.name ?? fallbackMemberName(userPubkey),
      handle: selfProfile?.handle ?? fallbackMemberHandle(userPubkey),
      kind: 'person',
    });
  }
  for (const person of availablePeople) {
    const profile = personProfileByPubkey.get(person.pubkey);
    options.set(person.pubkey, {
      pubkey: person.pubkey,
      name: profile?.name ?? fallbackMemberName(person.pubkey),
      handle: person.identity.handle ?? profile?.handle ?? fallbackMemberHandle(person.pubkey),
      kind: 'person',
      ...(person.identity.face ? { face: person.identity.face } : {}),
    });
  }
  for (const agent of availableAgents) {
    const display = resolveAgentDisplayIdentity(agent.pubkey, agent);
    options.set(agent.pubkey, {
      pubkey: agent.pubkey,
      name: display.name,
      handle: display.handle,
      kind: 'agent',
      agent,
    });
  }
  for (const member of selectedMembers) {
    if (options.has(member.pubkey)) continue;
    const profile = personProfileByPubkey.get(member.pubkey);
    options.set(member.pubkey, {
      pubkey: member.pubkey,
      name: profile?.name ?? fallbackMemberName(member.pubkey),
      handle: member.identity?.handle ?? profile?.handle ?? fallbackMemberHandle(member.pubkey),
      kind: 'person',
    });
  }
  const roomParticipants: RoomMemberOption[] = selectedMembers.map((member) => {
    const known = options.get(member.pubkey);
    if (known) return known;
    const name = member.identity?.displayName ?? member.identity?.handle;
    return {
      pubkey: member.pubkey,
      name: name ?? fallbackMemberName(member.pubkey),
      handle: member.identity?.handle ?? fallbackMemberHandle(member.pubkey),
      kind: member.kind === 'agent' ? 'agent' : 'person',
      ...(member.kind === 'agent' && agentByPubkey.get(member.pubkey)
        ? { agent: agentByPubkey.get(member.pubkey) }
        : {}),
    };
  });
  const workspaceAgents = new Map((workspaceRoster?.agents ?? []).map((a) => [a.identity.pubkey, a]));
  const roomRoles = new Map(selectedMembers.map((m) => [m.pubkey, m]));
  const describedRoomParticipants = roomParticipants.map((participant) => {
    if (participant.kind !== 'agent') {
      const role = normalizedRoomRole(roomRoles.get(participant.pubkey));
      return role ? { ...participant, role } : participant;
    }
    const wa = workspaceAgents.get(participant.pubkey);
    return {
      ...participant,
      ...(wa?.model ? { model: wa.model } : {}),
      ...(wa?.owner?.handle ? { ownerHandle: wa.owner.handle } : {}),
    };
  });
  const roomAgents = roomParticipants.filter((p) => p.kind === 'agent');
  const composerTagHandles = roomComposerTagHandles(roomParticipants);
  const seeded = memberPresencesFromRoomView(roomSurface);
  const live = Object.values(heartbeatPresences);
  const agentPresences =
    live.length === 0
      ? seeded
      : Object.keys(seeded).length === 0
        ? heartbeatPresences
        : mergeAgentPresenceBatch(seeded, live);
  const speakerRoleByPubkey = new Map<string, string>();
  for (const member of selectedMembers) {
    const role = normalizedRoomRole(member);
    if (role) speakerRoleByPubkey.set(member.pubkey, role);
  }
  return {
    agentByPubkey,
    personProfileByPubkey,
    roomParticipants,
    describedRoomParticipants,
    roomParticipantTotal: roomParticipants.length,
    roomAgents,
    composerTagHandles,
    agentPresences,
    speakerRoleByPubkey,
  };
}
