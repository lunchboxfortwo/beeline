import React, { useContext } from 'react';
import { YStack } from 'tamagui';
import {
  approvalSentence,
  formatChoiceClock,
  squireApprovalAction,
  workflowGateOptionLabel,
  type RoomViewIdentity,
} from '@beeline/api-contract/phone';
import type { AgentPresentation, ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { resolveAgentDisplayIdentity } from '@/buzz/agent-display';
import { connectorOfferWaitingLine } from '@/buzz/connector-offer-copy';
import { INSTAGRAM_SIGN_IN_REQUIREMENT } from '@/buzz/app-sign-in-copy';
import { ledgerStamp } from '@/buzz/relative-time';
import { AppMark } from '@/components/buzz/AppMark';
import { AgentApprovalCard, approvalAudience, approvalDecisionNote } from '@/components/buzz/AgentApprovalCard';
import { approvalDecisionTone } from '@/components/buzz/approval-decision-copy';
import { IdentityMark } from '@/components/buzz/IdentityMark';
import {
  TranscriptCard,
  transcriptCardInGutter,
  type TranscriptCardAction,
  type TranscriptCardChoice,
} from '@/components/buzz/TranscriptCard';
import { RequestMedia } from '@/ui/screens/transcript/cards/RequestMedia';
import { openExternalUrl } from '@/utils/open-external-url';

/**
 * One transcript card: a title, a body and actions. An agent's ask leads with
 * the asking agent; a choice card keeps its air when no speaker gutter holds it.
 */
export type CardModel = Omit<React.ComponentProps<typeof TranscriptCard>, 'identity'> & {
  identity?: React.ReactNode;
  asking?: { agent: RoomViewIdentity; presentation?: AgentPresentation };
  spaced?: boolean;
};

export function GenericCard({ model }: { model: CardModel }) {
  const inGutter = useContext(transcriptCardInGutter);
  const { asking, spaced, ...card } = model;
  const drawn = asking
    ? <AgentApprovalCard askingAgent={asking.agent} agent={asking.presentation} {...card} />
    : <TranscriptCard {...card} />;
  return spaced ? <YStack marginTop={inGutter ? 0 : '5'}>{drawn}</YStack> : drawn;
}

/** What a card reads about the viewer and the in-flight action. */
export type CardViewer = {
  pubkey: string;
  isAgent: boolean;
  canManage: boolean;
  /** The id of the card action in flight, if any. */
  actionId: string | null;
  agent?: AgentPresentation;
  roomName?: string;
};

type WriteDecision = 'allow' | 'deny';

export function writePermissionCard(
  message: ChatDisplayMessage,
  viewer: CardViewer,
  inputs: {
    targetBranch?: string;
    onDecision(message: ChatDisplayMessage, decision: WriteDecision): void;
    onOpenCorner(cornerId: string): void;
  },
): CardModel {
  const permission = message.writePermission!;
  const squireSpending = permission.purpose === 'squire-spending';
  const display = resolveAgentDisplayIdentity(permission.agentPubkey, viewer.agent);
  const pending = permission.status === 'pending';
  const busy = viewer.actionId === permission.permissionId;
  // Squire spending is the spending agent's owner's call alone (the server
  // names them on the card); other write requests go to the requester or a
  // Workspace owner or admin, the same rule `decidePermission` enforces.
  const canDecide =
    !viewer.isAgent &&
    (squireSpending
      ? Boolean(permission.ownerPubkey) && viewer.pubkey === permission.ownerPubkey
      : viewer.pubkey === permission.requesterPubkey || viewer.canManage);
  const waiting = squireSpending ? 'waiting for its owner' : 'waiting for the requester or a workspace admin';
  const footerNote = pending
    ? !permission.repository ? 'missing target' : !canDecide ? waiting : undefined
    : approvalDecisionNote(permission.status, permission.decider, permission.decidedAt ?? message.timestamp, viewer.pubkey);
  const actions: TranscriptCardAction[] =
    pending && canDecide && permission.repository
      ? [
          { label: 'Approve', primary: true, disabled: busy, loading: busy,
            onPress: () => inputs.onDecision(message, 'allow'), testID: 'write-permission-allow' },
          { label: 'Deny', secondary: true, disabled: busy,
            onPress: () => inputs.onDecision(message, 'deny'), testID: 'write-permission-deny' },
        ]
      : !pending && permission.status === 'allowed' && permission.subchannelId
        ? [{ label: 'Open', accessibilityRole: 'link',
            onPress: () => inputs.onOpenCorner(permission.subchannelId!), testID: 'write-permission-open-corner' }]
        : [];
  const place = squireSpending ? (viewer.roomName ? `#${viewer.roomName}` : 'Chat') : permission.repository ?? 'Repository';
  return {
    tier: pending ? 'ask' : 'record', testID: `write-permission-${permission.status}`, wrapTitle: true,
    asking: { agent: { pubkey: permission.agentPubkey, kind: 'agent', name: display.name }, presentation: viewer.agent },
    title: approvalSentence(permission.action ?? (squireSpending ? 'Spend with Trusty Squire' : 'Open an edit thread'), permission.approvalPurpose ?? permission.reason),
    subline: `${place} · ${approvalAudience(permission.requester, viewer.pubkey)}`,
    stamp: ledgerStamp(message.timestamp), body: permission.reason,
    media: pending ? <RequestMedia message={message} /> : undefined,
    facts: squireSpending ? [{ label: 'Uses', value: permission.tool }]
      : [{ label: 'Repository', value: permission.repository ?? 'Missing target' }, { label: 'Branch from', value: inputs.targetBranch ?? 'main' }],
    footerNote, decisionNote: !pending,
    footerNoteTestID: pending && permission.repository && !canDecide ? 'brief-approval-audience-wait' : undefined,
    footerNoteTone: approvalDecisionTone(permission.status) === 'failed' || (pending && !permission.repository) ? 'failed' : 'quiet',
    actions,
  };
}

/**
 * A notification, not an authority surface: the primary action opens the
 * exact page Squire returned, where Squire's own passkey policy decides it.
 */
export function squireApprovalCard(
  message: ChatDisplayMessage,
  viewer: Pick<CardViewer, 'pubkey' | 'agent'>,
  onOpenSource?: (roomId: string, messageId: string) => void,
): CardModel {
  const approval = message.squireApproval!;
  const settled = Boolean(approval.status);
  const reference = approval.reference ?? approval.detail.match(/vault:\/\/[^\s·]+/)?.[0];
  const parts = approval.detail.split(' · ');
  const facts = approval.facts ?? (approval.tool === 'inject_card'
    ? [{ label: 'From', value: parts[1]?.replace(/^at /, '') || 'Checkout' }, ...(parts[2] ? [{ label: 'Amount', value: parts[2] }] : [])]
    : [{ label: approval.tool === 'operate_login' ? 'Site' : 'Key', value: reference ? 'Saved credential' : parts[0]?.replace(/^(Reveal|Edit|Delete|Sign in to) /, '') || 'Saved credential' }]);
  const actions: TranscriptCardAction[] = [];
  if (approval.sourceRoomId && approval.sourceMessageId && onOpenSource) {
    actions.push({ label: 'View request', accessibilityRole: 'link',
      onPress: () => onOpenSource(approval.sourceRoomId!, approval.sourceMessageId!), testID: 'squire-approval-source' });
  }
  // Approve opens the exact page Squire returned; Squire's own passkey decides there.
  // Only the owner receives the page; other Room members read the ask.
  const approvalUrl = approval.approvalUrl;
  if (!settled && approvalUrl) {
    actions.push({ label: 'Approve', primary: true, accessibilityRole: 'link', destination: 'external',
      onPress: () => void openExternalUrl(approvalUrl), testID: 'squire-approval-open' });
  }
  const action = approval.action ?? squireApprovalAction(approval.tool, approval.detail, approval.linkKind);
  return {
    tier: settled ? 'record' : 'ask', testID: 'squire-approval-card', wrapTitle: true,
    asking: { agent: approval.agent, presentation: viewer.agent },
    title: approvalSentence(action, approval.purpose ?? approval.reason),
    subline: `${approval.tool === 'Link' ? 'Link' : 'Trusty Squire'} · ${approvalAudience(approval.owner, viewer.pubkey)}`,
    sublineTestID: 'squire-approval-detail', stamp: ledgerStamp(message.timestamp),
    body: approval.reason, media: settled ? undefined : <RequestMedia message={message} />, facts,
    foldCode: true, codeLabel: 'vault reference', code: reference, codePath: reference ? 'vault reference' : undefined,
    footerNote: approval.status
      ? approvalDecisionNote(approval.status, approval.decidedBy, approval.decidedAt ?? message.timestamp, viewer.pubkey, action)
      : undefined,
    footerNoteTone: approvalDecisionTone(approval.status),
    decisionNote: settled, actions,
  };
}

export function appSignInCard(
  message: ChatDisplayMessage,
  inputs: { agentName: string; canConnect: boolean; busy: boolean; onConnect: () => void },
): CardModel {
  const app = message.appSignIn!;
  if (app.status === 'connected') {
    return {
      tier: 'record', wrapTitle: true, title: `${app.name} connected · ${inputs.agentName} continues`,
      identity: <AppMark name={app.name} domain={app.domain} logo={app.logo} size={28} />,
      testID: `app-sign-in-${app.appKey}-connected`,
    };
  }
  const continuation = app.continuation ?? `${inputs.agentName} continues the request right after.`;
  return {
    tier: 'ask', wrapTitle: true,
    title: approvalSentence(app.action ?? `Connect ${app.name}`, app.purpose),
    testID: `app-sign-in-${app.appKey}`,
    body: `Sign in once. ${continuation}${app.appKey === 'instagram' ? `\n${INSTAGRAM_SIGN_IN_REQUIREMENT}` : ''}`,
    inlineError: app.status === 'failed' ? { title: app.errorMessage ?? 'App sign-in failed. Try again.' } : undefined,
    footerNote: inputs.canConnect ? undefined : `Waiting for the account owner to connect ${app.name}.`,
    actions: inputs.canConnect ? [{
      label: inputs.busy ? 'Connecting' : app.status === 'failed' ? `Retry ${app.name}` : `Connect ${app.name}`,
      primary: true, disabled: inputs.busy, loading: inputs.busy, onPress: inputs.onConnect,
      testID: `app-sign-in-${app.appKey}-connect`,
    }] : [],
  };
}

type ConnectorType = NonNullable<ChatDisplayMessage['connectorOffer']>['connectorType'];

export type ConnectorOfferHandlers = {
  onAccept(offerId: string, connectorType: ConnectorType): void;
  /** Reopens an accepted ceremony that has not reached connected yet. */
  onContinue?(offerId: string, connectorType: ConnectorType, connectorId: string): void;
  /** Opens the Workbench page — the settled card is one of its three remaining doors. */
  onOpenWorkbench(): void;
  onOpenReplacement(messageId: string): void;
  onDecline?(offerId: string): void;
};

function connectorOfferActions(
  offer: NonNullable<ChatDisplayMessage['connectorOffer']>,
  viewer: CardViewer,
  handlers: ConnectorOfferHandlers,
): TranscriptCardAction[] {
  const canAccept = !viewer.isAgent && (viewer.pubkey === offer.addressee.pubkey || viewer.canManage);
  const pending = offer.status === 'pending';
  const failed = offer.status === 'failed';
  const connecting = offer.status === 'connecting';
  const id = `connector-offer-${offer.offerId}`;
  if ((pending || failed) && canAccept) {
    const accept: TranscriptCardAction = {
      label: failed ? offer.replacementMessageId ? 'Open current card' : 'Retry' : 'Approve',
      primary: true, disabled: viewer.actionId !== null, loading: viewer.actionId === offer.offerId,
      onPress: () => offer.replacementMessageId
        ? handlers.onOpenReplacement(offer.replacementMessageId)
        : handlers.onAccept(offer.offerId, offer.connectorType),
      testID: `${id}-accept`,
    };
    return pending && handlers.onDecline
      ? [accept, { label: 'Deny', secondary: true, onPress: () => handlers.onDecline!(offer.offerId), testID: `${id}-deny`, disabled: viewer.actionId !== null }]
      : [accept];
  }
  const continueOwner = offer.intent !== 'reconnect' || viewer.pubkey === offer.addressee.pubkey;
  if (connecting && canAccept && continueOwner && offer.connectorId && handlers.onContinue) {
    return [{ label: 'Continue sign-in', primary: true, testID: `${id}-continue`,
      onPress: () => handlers.onContinue!(offer.offerId, offer.connectorType, offer.connectorId!) }];
  }
  return !pending && !connecting
    ? [{ label: 'Manage', accessibilityRole: 'link', onPress: handlers.onOpenWorkbench, testID: `${id}-workbench` }]
    : [];
}

export function connectorOfferCard(
  message: ChatDisplayMessage,
  viewer: CardViewer,
  handlers: ConnectorOfferHandlers,
): CardModel {
  const offer = message.connectorOffer!;
  const pending = offer.status === 'pending';
  const failed = offer.status === 'failed';
  const connecting = offer.status === 'connecting';
  const canAccept = !viewer.isAgent && (viewer.pubkey === offer.addressee.pubkey || viewer.canManage);
  const id = `connector-offer-${offer.offerId}`;
  const verb = offer.intent === 'reconnect' ? 'Reconnect' : offer.intent === 'switch' ? 'Switch' : 'Connect';
  const decision = approvalDecisionNote(offer.status === 'denied' ? 'denied' : 'allowed', offer.acceptedBy, offer.acceptedAt ?? message.timestamp, viewer.pubkey);
  return {
    tier: pending || connecting ? 'ask' : 'record',
    testID: `connector-offer-${pending ? 'pending' : connecting ? 'connecting' : 'settled'}`, wrapTitle: true,
    asking: { agent: offer.agent, presentation: viewer.agent },
    title: approvalSentence(offer.action ?? `${verb} ${offer.connectorName}`, offer.purpose ?? offer.reason),
    subline: offer.addressee.pubkey === viewer.pubkey ? undefined : approvalAudience(offer.addressee, viewer.pubkey),
    sublineTestID: `${id}-line`, body: offer.reason,
    facts: offer.connectorType === 'trusty-squire'
      ? [{ label: 'Can', value: 'Sign in to sites · use vault keys' }]
      : offer.connectorType === 'wallet'
        ? [{ label: 'Can', value: 'Sign transactions with your wallet' }]
        : undefined,
    decisionNote: !pending && !connecting,
    footerNoteTone: approvalDecisionTone(offer.status),
    stamp: ledgerStamp(message.timestamp),
    footerNote: connecting
      ? (offer.intent === 'reconnect' && !offer.acceptedBy ? 'Reconnecting…' : undefined)
      : pending ? (canAccept ? undefined : connectorOfferWaitingLine(offer))
        : !failed ? decision
          : offer.replacementMessageId ? 'This card was replaced. Use the current connection card.' : 'Connection failed. Retry to continue.',
    footerNoteTestID: connecting ? `${id}-connecting` : pending ? (canAccept ? undefined : `${id}-waiting`) : `${id}-outcome`,
    actions: connectorOfferActions(offer, viewer, handlers),
  };
}

function choiceHandle(identity?: { handle?: string; name: string; pubkey: string }): string {
  const handle = identity?.handle?.replace(/^@/, '');
  return handle || identity?.name?.replace(/^@/, '') || 'someone';
}

function choiceFooter(card: NonNullable<ChatDisplayMessage['choice']>, optionLabel: (label: string) => string) {
  const decision = card.footer ||
    (card.status === 'answered'
      ? `picked ${card.selectedOptionId ?? ''} · @${choiceHandle(card.answeredBy)}`
      : card.status === 'skipped'
        ? 'Skipped'
        : card.mode === 'question' ? 'Closed · no longer waiting for an answer' : undefined);
  const selected = card.options.find((option) => option.optionId === card.selectedOptionId);
  return card.mode === 'question' && card.status === 'answered' && selected
    ? `${optionLabel(selected.label)} · ${decision}`
    : decision;
}

/**
 * One choice family: lettered plates for a question or a poll. A question card
 * is its prompt and its choices only. Settled questions show their decision
 * without option plates; closed polls keep their vote results.
 */
export function choiceCard(
  message: ChatDisplayMessage,
  viewer: CardViewer,
  onAnswer: (choiceId: string, optionId: string) => void,
): CardModel {
  const card = message.choice!;
  const display = card.agent.kind === 'agent' ? resolveAgentDisplayIdentity(card.agent.pubkey, viewer.agent) : null;
  const agentName = display && viewer.agent ? display.name : card.agent.name;
  const open = card.status === 'open';
  const viewerVote = card.responses.find((response) => response.identityId === viewer.pubkey);
  const canAct = open && !viewer.isAgent && (card.mode === 'question' || card.electorate.includes(viewer.pubkey));
  const busy = viewer.actionId === card.choiceId;
  // A workflow gate's options are outcome keys (approve_all); show them as words.
  const optionLabel = (label: string) => (card.runId ? workflowGateOptionLabel(label) : label);
  const clock = open && card.closesAt ? `closes ${formatChoiceClock(card.closesAt)}` : undefined;
  const subline = card.mode === 'poll'
    ? [clock, `${card.votedCount} of ${card.electorateCount} voted`].filter(Boolean).join(' · ')
    : open ? [card.constraint, clock].filter(Boolean).join(' · ') || undefined : undefined;
  const pressable = canAct && (card.mode === 'poll' || !busy);
  const choices: TranscriptCardChoice[] = (!open && card.mode === 'question' ? [] : card.options).map((option) => ({
    id: option.optionId, letter: option.letter, label: optionLabel(option.label),
    costly: option.costly, votes: option.votes, share: option.share, leader: option.leader,
    selected: viewerVote?.optionId === option.optionId || card.selectedOptionId === option.optionId,
    ...(pressable ? { onPress: () => onAnswer(card.choiceId, option.optionId) } : {}),
  }));
  return {
    spaced: true,
    tier: open ? 'ask' : 'record', testID: `choice-${card.choiceId}`,
    identity: (
      <IdentityMark kind={card.agent.kind} seed={display?.avatarSeed ?? card.agent.pubkey}
        avatarUrl={display?.avatarUrl ?? card.agent.avatar} face={display?.face ?? card.agent.face} name={agentName} size={26} />
    ),
    // A question card here is a workflow gate; its text repeats the title.
    title: card.prompt, wrapTitle: true, body: card.mode === 'question' ? undefined : message.text || undefined,
    media: <RequestMedia message={message} />,
    subline, sublineTestID: `choice-${card.choiceId}-subline`,
    stamp: ledgerStamp(message.timestamp), choices,
    footerNote: open ? (busy ? 'Sending decision…' : undefined) : choiceFooter(card, optionLabel),
    footerNoteTestID: `choice-${card.choiceId}-footer`,
  };
}

/**
 * The @wallet thread's cards: every transaction, the one refusal, and the
 * delegation grant. The @wallet line itself carries the ledger prose.
 */
export function walletCard(message: ChatDisplayMessage): CardModel | null {
  const tx = message.walletTx;
  const refusal = message.walletInsufficient;
  const delegation = message.walletDelegation;
  const wallet = message.authorIdentity;
  const base = {
    tier: 'record' as const,
    stamp: ledgerStamp(message.timestamp),
    identity: <IdentityMark kind="human" seed={wallet?.pubkey ?? 'wallet'} name={wallet?.name ?? 'Wallet'}
      avatarUrl={wallet?.avatar} face={wallet?.face} size={26} />,
  };
  const actor = (name?: string | null) => (name ? `@${name.replace(/^@/, '')}` : 'You');
  if (tx) {
    return { ...base, testID: `wallet-tx-${tx.direction}`, sublineTestID: 'wallet-tx-subline',
      title: tx.direction === 'out' ? `${actor(tx.agentName)} sent ${tx.amountText}` : `Received ${tx.amountText}`,
      subline: `${tx.counterparty} · ${tx.chain} · ${tx.balanceAfterUsd} left` };
  }
  if (refusal) {
    const who = actor(refusal.agentName);
    return { ...base, testID: 'wallet-insufficient', sublineTestID: 'wallet-insufficient-subline',
      title: refusal.reason ? `${who} could not pay · ${refusal.reason}` : `${who} could not pay`,
      subline: `Needed ${refusal.needed} ${refusal.asset} on ${refusal.chain}${refusal.available ? ` · ${refusal.available} available` : ''}` };
  }
  if (delegation) {
    return { ...base, testID: 'wallet-delegation', sublineTestID: 'wallet-delegation-subline',
      title: 'Granted agents permission to sign',
      subline: 'standing' in delegation
        ? 'Stands until revoked'
        : `Until ${new Date(delegation.expiresAt).toLocaleString()} · renews in the app` };
  }
  return null;
}

export function targetBranchCard(
  message: ChatDisplayMessage,
  viewer: CardViewer,
  inputs: {
    currentTargetBranch?: string;
    notice: string | null;
    onConfirm(message: ChatDisplayMessage): void;
    onDeny?(message: ChatDisplayMessage): void;
  },
): CardModel {
  const proposal = message.targetBranchProposal!;
  const applied = proposal.status === 'allowed' || inputs.currentTargetBranch === proposal.to;
  const settled = applied || proposal.status === 'denied';
  const busy = viewer.actionId === proposal.proposalId;
  const canConfirm = !viewer.isAgent && viewer.canManage;
  const askingAgent = proposal.agentPubkey
    ? resolveAgentDisplayIdentity(proposal.agentPubkey, viewer.agent).name.replace(/^@/, '')
    : undefined;
  const onDeny = inputs.onDeny;
  return {
    tier: settled ? 'record' : 'ask', testID: 'target-branch-proposal', wrapTitle: true,
    asking: { agent: { pubkey: proposal.agentPubkey ?? '', kind: 'agent', name: askingAgent ?? 'Agent' }, presentation: viewer.agent },
    title: `@${askingAgent ?? 'Agent'} wants to change the target branch`,
    subline: `${viewer.roomName ? `#${viewer.roomName}` : proposal.repository ?? 'Chat'} · for you`,
    stamp: ledgerStamp(message.timestamp), body: proposal.purpose,
    facts: [{ label: 'From', value: proposal.from }, { label: 'To', value: proposal.to }],
    footerNote: settled
      ? approvalDecisionNote(proposal.status ?? 'allowed', proposal.decidedBy, proposal.decidedAt ?? message.timestamp, viewer.pubkey)
      : canConfirm ? inputs.notice ?? undefined : 'waiting for a Workspace manager',
    footerNoteTone: approvalDecisionTone(proposal.status),
    decisionNote: settled,
    actions: !settled && canConfirm ? [
      { label: 'Approve', primary: true, loading: busy, disabled: busy, onPress: () => inputs.onConfirm(message), testID: 'target-branch-confirm' },
      ...(onDeny ? [{ label: 'Deny', secondary: true, disabled: busy, onPress: () => onDeny(message), testID: 'target-branch-deny' }] : []),
    ] : [],
  };
}
