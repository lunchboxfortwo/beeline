import type { MessageSendState } from '@/buzz/message-outbox';
import type { AgentPresentation, ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { parseCornerProposal } from '@/buzz/corner-proposal';
import { continuedSpeakerIds, ledgerSpeakerKey } from '@/buzz/ledger-attribution';
import { SYSTEM_IDENTITY_PUBKEY } from '@/buzz/system-identity';
import type { PillIdentityResolver } from '@/components/buzz/TranscriptPills';
import type { ChatPersonProfile } from './chat-roster';
import type { MessageRowRoom, MessageRowWindow, RoomMessagePresentation } from './message-row-types';

/** Only the newest row in each visible consecutive failure run owns its action. */
export function messageFailureGroups(
  messages: readonly Pick<ChatDisplayMessage, 'id' | 'isUser'>[],
  states: ReadonlyMap<string, MessageSendState>,
): ReadonlyMap<string, readonly string[]> {
  const groups = new Map<string, readonly string[]>();
  let run: string[] = [];
  for (const message of messages) {
    const state = states.get(message.id);
    if (message.isUser && state && state.kind !== 'sending') run.push(message.id);
    else if (run.length) {
      groups.set(run[run.length - 1], run);
      run = [];
    }
  }
  if (run.length) groups.set(run[run.length - 1], run);
  return groups;
}

/** Parent state that can change a card's buttons without changing its message. */
export type LiveCardInputs = {
  permissionActionId: string | null;
  grantActionId: string | null;
  choiceActionId: string | null;
  connectorOfferActionId: string | null;
  appSignInActionId: string | null;
  targetBranchActionId: string | null;
  targetBranchNotice: { proposalId: string; text: string } | null;
  targetBranch?: string;
  canManageWorkspace: boolean;
  viewerIsAgent: boolean;
};

/**
 * Button state for one row. Ordinary rows get nothing, so a loading or
 * permission change does not repaint them.
 */
export function liveCardPresentation(
  item: ChatDisplayMessage,
  inputs: LiveCardInputs,
): RoomMessagePresentation {
  if (item.writePermission) {
    return {
      permissionActionId: inputs.permissionActionId,
      canManageWorkspace: inputs.canManageWorkspace,
      viewerIsAgent: inputs.viewerIsAgent,
      targetBranch: inputs.targetBranch,
    };
  }
  if (item.grantRequest) {
    return {
      grantActionId: inputs.grantActionId,
      canManageWorkspace: inputs.canManageWorkspace,
      viewerIsAgent: inputs.viewerIsAgent,
    };
  }
  if (item.choice) {
    return {
      choiceActionId: inputs.choiceActionId,
      viewerIsAgent: inputs.viewerIsAgent,
    };
  }
  if (item.connectorOffer) {
    return {
      connectorOfferActionId: inputs.connectorOfferActionId,
      canManageWorkspace: inputs.canManageWorkspace,
      viewerIsAgent: inputs.viewerIsAgent,
    };
  }
  if (item.appSignIn || item.agentSignIn) {
    return {
      ...(item.appSignIn ? { appSignInActionId: inputs.appSignInActionId } : {}),
      viewerIsAgent: inputs.viewerIsAgent,
    };
  }
  if (item.targetBranchProposal) {
    return {
      targetBranchActionId: inputs.targetBranchActionId,
      canManageWorkspace: inputs.canManageWorkspace,
      viewerIsAgent: inputs.viewerIsAgent,
      targetBranch: inputs.targetBranch,
      targetBranchNotice:
        inputs.targetBranchNotice?.proposalId === item.targetBranchProposal.proposalId
          ? inputs.targetBranchNotice.text
          : null,
    };
  }
  return {};
}

/**
 * Room-wide gates for the two actions an archived Room must take off a cached
 * row. The booleans exclude archive; `roomArchived` turns the actions off.
 */
export type ArchiveActionInputs = {
  roomArchived: boolean;
  /** Phone Room or corner: not a DM, not desktop, and the viewer is a person. */
  cornerSwipeOffered: boolean;
  /** A Room where a person can answer a proposal: not a corner or a read-only DM. */
  cornerProposalOffered: boolean;
};

/**
 * Cards and system lines return before the ledger row, so they never paint
 * these actions. A new card field belongs in this list; prose stays in.
 */
const CARD_FIELDS = [
  'vaultSave', 'roomUpdate', 'writePermission', 'grantRequest', 'squireApproval', 'computerSession',
  'onboarding', 'choice', 'appSignIn', 'agentSignIn', 'connectorOffer', 'notificationLifecycleRun',
  'walletTx', 'walletInsufficient', 'walletDelegation', 'targetBranchProposal', 'corner', 'githubEvent',
  'daemonFact',
] as const satisfies readonly (keyof ChatDisplayMessage)[];

function skipsArchiveActions(item: ChatDisplayMessage): boolean {
  if (item.isArchivedNotice || item.isSystemNotice || item.durableFact) return true;
  if (item.voiceCall && !item.voiceCall.endedAt) return true;
  return CARD_FIELDS.some((field) => item[field] != null);
}

function isCornerProposalRow(item: ChatDisplayMessage): boolean {
  if (item.isAgentActivity || item.isAgentDraft || skipsArchiveActions(item)) return false;
  return parseCornerProposal(item.text) !== null;
}

/**
 * Archive state for one row. Ordinary cards get nothing, so archiving the
 * Room does not repaint them. A proposal or a swipe row receives the archived
 * flag and the action it paints, both false once the Room is archived.
 */
export function archiveActionPresentation(
  item: ChatDisplayMessage,
  inputs: ArchiveActionInputs,
): RoomMessagePresentation {
  const swipe =
    inputs.cornerSwipeOffered && !item.isAgentDraft && !skipsArchiveActions(item);
  const proposal = inputs.cornerProposalOffered && isCornerProposalRow(item);
  if (!swipe && !proposal) return {};
  const enabled = !inputs.roomArchived;
  return {
    roomArchived: inputs.roomArchived,
    ...(swipe ? { cornerSwipeEnabled: enabled } : {}),
    ...(proposal ? { cornerProposalEnabled: enabled } : {}),
  };
}

export type RoomRosterPerson = {
  name?: string;
  avatar?: string;
  face?: string;
  handle?: string;
};

export type RoomRosterAgent = {
  displayName?: string;
  avatar?: string;
  face?: string;
  handle?: string;
};

/** The room-wide maps a transcript row turns into one speaker's paint. */
export type RoomRosterSources = {
  participantsHydrated: boolean;
  personByPubkey: ReadonlyMap<string, RoomRosterPerson>;
  agentByPubkey: ReadonlyMap<string, RoomRosterAgent>;
  agentModelByPubkey: ReadonlyMap<string, string>;
  roleByPubkey: ReadonlyMap<string, string>;
  participants: readonly { pubkey: string; handle: string }[];
};

function cardAgentPubkey(item: ChatDisplayMessage): string | undefined {
  return (
    item.vaultSave?.agentId ??
    item.writePermission?.agentPubkey ??
    item.grantRequest?.agent.pubkey ??
    item.squireApproval?.agent.pubkey ??
    (item.computerSession
      ? (item.authorIdentity?.kind === 'agent' && item.authorIdentity.pubkey
          ? item.authorIdentity.pubkey
          : undefined) ??
        (item.systemEvent?.subject?.kind === 'agent' ? item.systemEvent.subject.id : undefined)
      : undefined) ??
    item.onboarding?.agentId ??
    item.choice?.agent.pubkey ??
    item.appSignIn?.agentId ??
    item.agentSignIn?.agentId ??
    item.connectorOffer?.agent.pubkey ??
    item.targetBranchProposal?.agentPubkey
  );
}

const mentionKeys = new WeakMap<ChatDisplayMessage, { participants: RoomRosterSources['participants']; key: string }>();

/** Handles this row's text, mentions, or command recipient actually resolve. */
function mentionHandleKey(
  item: ChatDisplayMessage,
  participants: readonly { pubkey: string; handle: string }[],
): string {
  const cached = mentionKeys.get(item);
  if (cached?.participants === participants) return cached.key;
  const wanted = new Set(item.mentionPubkeys ?? []);
  if (item.agentCommand?.recipient.id) wanted.add(item.agentCommand.recipient.id);
  const text = item.text.toLocaleLowerCase();
  const key = participants
    .filter(
      (participant) =>
        wanted.has(participant.pubkey) ||
        (participant.handle !== '' &&
          text.includes(`@${participant.handle.toLocaleLowerCase()}`)),
    )
    .map((participant) => `${participant.pubkey}\0${participant.handle}`)
    .sort()
    .join('\n');
  mentionKeys.set(item, { participants, key });
  return key;
}

/**
 * Speaker fields for one row.
 *
 * The cell memo compares these primitives. Passing the room-wide maps would
 * redraw every row when any profile changed; a row redraws only when its own
 * name, avatar, role, model, mentions, or reply author changed.
 */
export function messageRosterPresentation(
  item: ChatDisplayMessage,
  roster: RoomRosterSources,
  referenced?: ChatDisplayMessage,
): RoomMessagePresentation {
  const author = item.pubkey;
  const person = author ? roster.personByPubkey.get(author) : undefined;
  const agentPubkey =
    cardAgentPubkey(item) ??
    (author && roster.agentByPubkey.has(author) ? author : undefined);
  const agent = agentPubkey ? roster.agentByPubkey.get(agentPubkey) : undefined;
  const agentModel =
    (agentPubkey ? roster.agentModelByPubkey.get(agentPubkey) : undefined) ??
    (author ? roster.agentModelByPubkey.get(author) : undefined);
  const speakerRole =
    (author ? roster.roleByPubkey.get(author) : undefined) ??
    (agentPubkey ? roster.roleByPubkey.get(agentPubkey) : undefined);
  const replyPerson = referenced?.pubkey
    ? roster.personByPubkey.get(referenced.pubkey)
    : undefined;
  const replyAgent = referenced?.pubkey
    ? roster.agentByPubkey.get(referenced.pubkey)
    : undefined;
  return {
    participantsHydrated: roster.participantsHydrated,
    personName: person?.name,
    personAvatar: person?.avatar,
    personFace: person?.face,
    personHandle: person?.handle,
    agentPubkey,
    agentName: agent?.displayName,
    agentAvatar: agent?.avatar,
    agentFace: agent?.face,
    agentHandle: agent?.handle,
    agentModel,
    speakerRole,
    mentionHandles: mentionHandleKey(item, roster.participants),
    replyAuthorName: replyAgent?.displayName ?? replyPerson?.name,
    replyAuthorHandle: replyAgent?.handle ?? replyPerson?.handle,
  };
}

export function resolvePillIdentityFor(
  id: string,
  name: string,
  kind: 'human' | 'agent' | undefined,
  agentByPubkey: ReadonlyMap<string, AgentPresentation>,
  personProfileByPubkey: ReadonlyMap<string, ChatPersonProfile>,
): ReturnType<PillIdentityResolver> {
  if (id === SYSTEM_IDENTITY_PUBKEY) return { kind: 'system', name: 'Beeline' };
  const agent = agentByPubkey.get(id);
  if (agent || (kind === 'agent' && !personProfileByPubkey.has(id))) {
    return {
      kind: 'agent',
      seed: id,
      name: agent?.displayName || name,
      ...(agent?.face ? { face: agent.face } : {}),
      ...(agent?.avatar ? { avatarUrl: agent.avatar } : {}),
    };
  }
  const person = personProfileByPubkey.get(id);
  return {
    kind: 'human',
    seed: id,
    name: person?.name || name,
    ...(person?.face ? { face: person.face } : {}),
    ...(person?.avatar ? { avatarUrl: person.avatar } : {}),
  };
}

/** Everything one row paints from outside its message, as primitives its memo compares. */
export function buildMessagePresentation(
  item: ChatDisplayMessage,
  env: { room: MessageRowRoom; win: MessageRowWindow },
  failureGroups: ReadonlyMap<string, readonly string[]>,
  cornerProposalAction: { messageId: string; decision: 'open' | 'cancel' } | null,
): RoomMessagePresentation {
  const { room, win } = env;
  return {
    desktopLayout: room.isDesktop,
    firstBylineOfDay: win.bylineOpeners.has(item.id),
    untaggedHint: room.hintMessageIds.has(item.id),
    deliveryFailed: room.outbox.failedIds.has(item.id),
    sendState: room.outbox.states?.get(item.id),
    sendFailureIds: failureGroups.get(item.id),
    cornerProposalAnswer: win.answerByMessageId.get(item.relayId ?? item.id) ?? null,
    cornerProposalAction:
      cornerProposalAction?.messageId === item.id ? cornerProposalAction.decision : null,
    ...liveCardPresentation(item, {
      permissionActionId: room.permissionActionId,
      grantActionId: room.grantActionId,
      choiceActionId: room.choiceActionId,
      connectorOfferActionId: room.connectorOfferActionId,
      appSignInActionId: room.appSignInActionId,
      targetBranchActionId: room.targetBranchActionId,
      targetBranchNotice: room.targetBranchNotice,
      targetBranch: room.roomRepository?.targetBranch,
      canManageWorkspace: room.canManageWorkspace,
      viewerIsAgent: room.viewerIsAgent,
    }),
    ...messageRosterPresentation(
      item,
      {
        participantsHydrated: win.participantsHydrated,
        personByPubkey: win.personProfileByPubkey,
        agentByPubkey: win.agentByPubkey,
        agentModelByPubkey: win.agentProfileModelByPubkey,
        roleByPubkey: win.speakerRoleByPubkey,
        participants: win.roomParticipants,
      },
      item.replyToId ? win.visibleMessageById.get(item.replyToId) : undefined,
    ),
    ...archiveActionPresentation(item, {
      roomArchived: room.isArchived,
      cornerSwipeOffered: !room.isDirectMessage && !room.viewerIsAgent,
      cornerProposalOffered: !room.isCorner && !room.viewerIsAgent && !room.isReadOnlyDirectMessage,
    }),
    channelReferenceKey: room.channelReferenceKey,
  };
}

export function buildPendingMessageContext(
  item: ChatDisplayMessage,
  visibleMessages: readonly ChatDisplayMessage[],
  knownAgentPubkeys: ReadonlySet<string>,
) {
  const preceding = visibleMessages.at(-1);
  const pair = preceding ? [preceding, item] : [item];
  return {
    immediatelyPrecedingMessage: preceding,
    continued: continuedSpeakerIds(
      pair.map((message) => ({
        id: message.id,
        speaker: ledgerSpeakerKey(message, knownAgentPubkeys),
        isMachine: message.isAgentActivity,
        hasReplyReference: Boolean(message.replyToId),
      })),
    ).has(item.id),
  };
}

/**
 * An agent's order into, or report from, a corner reads as ordinary transcript.
 * The recipient becomes the first word as a plain @mention; the byline still
 * names the agent that wrote it, and every other message action stays available.
 * The record card that used to wrap these rows is gone.
 */
export function agentCommandTranscriptMessage(
  message: ChatDisplayMessage,
  participants: readonly { pubkey: string; handle: string }[],
): ChatDisplayMessage {
  const command = message.agentCommand;
  if (!command) return message;
  const participant = participants.find((candidate) => candidate.pubkey === command.recipient.id);
  const handle = (
    participant?.handle ??
    command.recipient.handle ??
    command.recipient.name
  ).replace(/^@/, '');
  // Keep agentCommand on the row: the text is display-only, but Reply needs
  // the marker to give this card row the same-Room parent proof it lacks.
  return {
    ...message,
    text: `@${handle} ${command.text}`,
  };
}

