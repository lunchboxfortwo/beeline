import React from 'react';
import { router } from 'expo-router';
import { Modal } from '@/modal';
import { VaultSaveCard } from '@/components/buzz/VaultSaveCard';
import { AgentSignInCard } from '@/components/buzz/AgentSignInCard';
import { ComputerSessionCard } from '@/components/buzz/ComputerSession';
import { GitHubEventCard, DaemonFactCard } from '@/components/buzz/LifecycleCard';
import { GrantRequestCard } from '@/components/buzz/GrantRequestCard';
import { LedgerRoomUpdate } from '@/components/buzz/Ledger';
import { TranscriptCard } from '@/components/buzz/TranscriptCard';
import { AgentCardLine } from '@/components/buzz/AgentApprovalCard';
import { TranscriptPills, TranscriptSystemBody } from '@/components/buzz/TranscriptPills';
import { hasCardBody, isPillMessage } from '@/buzz/transcript-pills';
import type { TranscriptSender } from '@/ui/screens/transcript/TranscriptLine';
import type { AgentPresentation, ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { ledgerStamp } from '@/buzz/relative-time';
import { openAppSignIn } from '@/buzz/app-sign-in';
import { resolveAgentDisplayIdentity } from '@/buzz/agent-display';
import { messageJumpHref } from '@/buzz/corner-navigation';
import { transcriptCardAuthor, type TranscriptCardAuthor } from '@/buzz/ledger-attribution';
import { monolithPhoneOperation, phoneOperationFailureReason } from '@/sync/transport/monolith-operation';
import { RepositoryOnboardingCard } from './RepositoryOnboardingCard';
import { durableFactLine, rosterAgent } from './chat-surface-values';
import {
  GenericCard,
  appSignInCard,
  choiceCard,
  connectorOfferCard,
  squireApprovalCard,
  targetBranchCard,
  walletCard,
  writePermissionCard,
  type CardViewer,
} from './message-card-models';
import type { MessageRowEnv, MessageRowRoom, RoomMessageRenderContext } from './message-row-types';

const pick = <T,>(value: T | undefined, fallback: T): T => (value === undefined ? fallback : value);

/** A row's live card inputs; a row painted before the presentation existed reads the Room's own. */
function liveInputs(ctx: RoomMessageRenderContext, room: MessageRowRoom) {
  return {
    viewerIsAgent: ctx.viewerIsAgent ?? room.viewerIsAgent,
    canManage: ctx.canManageWorkspace ?? room.canManageWorkspace,
    permission: pick(ctx.permissionActionId, room.permissionActionId),
    grant: pick(ctx.grantActionId, room.grantActionId),
    choice: pick(ctx.choiceActionId, room.choiceActionId),
    connector: pick(ctx.connectorOfferActionId, room.connectorOfferActionId),
    appSignIn: pick(ctx.appSignInActionId, room.appSignInActionId),
    branchAction: pick(ctx.targetBranchActionId, room.targetBranchActionId),
    branch: pick(ctx.targetBranch, room.roomRepository?.targetBranch),
    notice: (proposalId: string) =>
      ctx.targetBranchNotice !== undefined
        ? ctx.targetBranchNotice
        : room.targetBranchNotice?.proposalId === proposalId ? room.targetBranchNotice.text : null,
  };
}

/** What every card body on one row draws from. */
type CardRow = {
  env: MessageRowEnv;
  live: ReturnType<typeof liveInputs>;
  agentFor: (pubkey: string | undefined) => AgentPresentation | undefined;
};

function cardRow(ctx: RoomMessageRenderContext, env: MessageRowEnv): CardRow {
  return {
    env,
    live: liveInputs(ctx, env.room),
    agentFor: (pubkey) => rosterAgent(pubkey, ctx, env.win.agentByPubkey),
  };
}

function viewer(row: CardRow, actionId: string | null, agentPubkey: string | undefined): CardViewer {
  return {
    pubkey: row.env.room.cacheViewerPubkey,
    isAgent: row.live.viewerIsAgent,
    canManage: row.live.canManage,
    actionId,
    agent: row.agentFor(agentPubkey),
    roomName: row.env.win.roomName,
  };
}

/** A decline that runs through the server's card decision, with the card held busy meanwhile. */
async function declineCard(room: MessageRowRoom, messageId: string, hold: (id: string | null) => void, id: string) {
  hold(id);
  try {
    await monolithPhoneOperation('decideApprovalCard', { roomId: room.decodedId, messageId, decision: 'deny' });
  } catch (error) {
    Modal.alert('Could not decline', phoneOperationFailureReason(error));
  } finally {
    hold(null);
  }
}

function appSignInModel(msg: ChatDisplayMessage, row: CardRow) {
  const card = msg.appSignIn!;
  const { room } = row.env;
  const busy = row.live.appSignIn;
  const owner = !row.live.viewerIsAgent && room.cacheViewerPubkey === card.ownerId;
  const connect = () => {
    if (busy || !owner) return;
    room.setAppSignInActionId(card.appId);
    void monolithPhoneOperation('beginAppSignIn', { appId: card.appId })
      .then((result) => openAppSignIn(result.authorizationUrl, {
        workspaceId: room.activeCommunityId ?? '', viewerId: room.cacheViewerPubkey, roomId: room.decodedId, appId: card.appId,
      }))
      .catch((error) => Modal.alert('Could not connect app', phoneOperationFailureReason(error)))
      .finally(() => room.setAppSignInActionId(null));
  };
  const agentName = resolveAgentDisplayIdentity(card.agentId, row.agentFor(card.agentId)).name;
  return appSignInCard(msg, { agentName, canConnect: owner, busy: busy === card.appId, onConnect: connect });
}

function agentSignInProps(msg: ChatDisplayMessage, row: CardRow): React.ComponentProps<typeof AgentSignInCard> {
  const card = msg.agentSignIn!;
  const roomId = row.env.room.decodedId;
  const run = async <T,>(operation: () => Promise<T>) => {
    try {
      return await operation();
    } catch (error) {
      throw new Error(phoneOperationFailureReason(error));
    }
  };
  return {
    card,
    agentName: resolveAgentDisplayIdentity(card.agentId, row.agentFor(card.agentId)).name,
    isOwner: !row.live.viewerIsAgent && row.env.room.cacheViewerPubkey === card.ownerId,
    onStart: () => run(async () => (await monolithPhoneOperation('startAgentSignIn', { roomId, messageId: msg.id })).authorizeUrl),
    onSubmit: (code) => run(async () => { await monolithPhoneOperation('completeAgentSignIn', { roomId, messageId: msg.id, code }); }),
    testID: `agent-sign-in-${msg.id}`,
  };
}

function connectorOfferModel(msg: ChatDisplayMessage, row: CardRow) {
  const { room, win } = row.env;
  const offer = msg.connectorOffer!;
  const busy = row.live.connector;
  return connectorOfferCard(msg, viewer(row, busy, offer.agent.pubkey), {
    onAccept: room.handleAcceptConnectorOffer,
    onDecline: (offerId) => {
      if (!busy) void declineCard(room, msg.id, room.setConnectorOfferActionId, offerId);
    },
    onContinue: (offerId, connectorType, pairedConnectorId) =>
      void room.continueConnectorOffer(offerId, connectorType, pairedConnectorId, offer.intent === 'reconnect'),
    onOpenWorkbench: room.openWorkbench,
    onOpenReplacement: (messageId) => win.handleOpenMessageSource(room.decodedId, messageId),
  });
}

function targetBranchModel(msg: ChatDisplayMessage, row: CardRow) {
  const { room } = row.env;
  const proposal = msg.targetBranchProposal!;
  const busy = row.live.branchAction;
  return targetBranchCard(msg, viewer(row, busy, proposal.agentPubkey), {
    currentTargetBranch: row.live.branch,
    notice: row.live.notice(proposal.proposalId),
    onConfirm: row.env.ex.rowActions.handleConfirmTargetBranch,
    onDeny: () => {
      if (!busy) void declineCard(room, msg.id, room.setTargetBranchActionId, proposal.proposalId);
    },
  });
}

function sourceOpener(kind: string, msg: ChatDisplayMessage) {
  return (roomId: string, messageId: string) => router.navigate(messageJumpHref(roomId, messageId, `${kind}:${msg.id}`));
}

type CardBody = [(message: ChatDisplayMessage) => unknown, (message: ChatDisplayMessage) => React.ReactNode];

function cardGutterSender(item: ChatDisplayMessage, author: TranscriptCardAuthor, row: CardRow): TranscriptSender {
  const agent = row.agentFor(author.pubkey);
  const display = author.kind === 'agent' ? resolveAgentDisplayIdentity(author.pubkey, agent) : null;
  const name = display && agent ? display.name : author.name;
  const avatarUrl = display?.avatarUrl ?? author.avatar;
  const face = display?.face ?? author.face;
  return {
    ...(name ? { name } : {}),
    stamp: ledgerStamp(item.timestamp),
    mark: { kind: author.kind, seed: display?.avatarSeed ?? author.pubkey, ...(avatarUrl ? { avatarUrl } : {}), ...(face ? { face } : {}) },
    onOpenProfile: () => row.env.room.handleOpenProfile(author.pubkey, author.kind),
  };
}

/**
 * A pill run, or a card on the prose column with its author's face in the
 * speaker gutter. Every card and system body renders inside `renderSystemBody`,
 * reached only through the pill or a row its card predicate admits.
 */
export function renderCardRow(item: ChatDisplayMessage, ctx: RoomMessageRenderContext, env: MessageRowEnv): React.ReactNode {
  const row = cardRow(ctx, env);
  const { room, win } = env;
  const handlers = {
    onOpenIdentity: room.handleOpenSystemIdentity,
    onOpenUrl: room.handleOpenGitHubEvent,
    onOpenBrief: win.openCurrentBrief,
    onOpenCorner: room.openCorner,
    cornerId: room.isCorner ? room.decodedId : undefined,
  };
  const renderSystemBody = (message: ChatDisplayMessage): React.ReactNode => {
    if (message.deleted) return undefined;
    // Every card a message can carry, in the order a message is checked for them.
    const bodies: CardBody[] = [
      [(m) => m.vaultSave, (m) => (
        <VaultSaveCard card={m.vaultSave!} cardId={m.id} roomId={room.decodedId} stamp={ledgerStamp(m.timestamp)}
          viewerId={room.cacheViewerPubkey} agentName={row.agentFor(m.vaultSave!.agentId)?.displayName ?? 'Agent'} />
      )],
      [(m) => m.roomUpdate, (m) => (
        <LedgerRoomUpdate id={m.id} line={m.text} stamp={ledgerStamp(m.timestamp)} digest={m.roomUpdate!.digest} />
      )],
      [(m) => m.writePermission, (m) => (
        <GenericCard model={writePermissionCard(m, viewer(row, row.live.permission, m.writePermission!.agentPubkey), {
          targetBranch: row.live.branch, onDecision: env.ex.rowActions.handleWritePermission, onOpenCorner: room.openCorner,
        })} />
      )],
      [(m) => m.grantRequest, (m) => (
        <GrantRequestCard message={m} agent={row.agentFor(m.grantRequest!.agent.pubkey)} viewerIsAgent={row.live.viewerIsAgent}
          viewerPubkey={room.cacheViewerPubkey} viewerCanManageWorkspace={row.live.canManage} actionId={row.live.grant}
          onDecision={room.handleGrantDecision} onOpenSource={sourceOpener('squire-grant', m)} />
      )],
      [(m) => m.squireApproval, (m) => (
        <GenericCard model={squireApprovalCard(m, viewer(row, null, m.squireApproval!.agent.pubkey), sourceOpener('squire-approval', m))} />
      )],
      [(m) => m.computerSession, (m) => (
        <ComputerSessionCard session={m.computerSession!} messageId={m.id} roomId={room.decodedId} isDesktop={room.desktopExperience}
          agentHandle={m.authorIdentity?.kind === 'agent' ? m.authorIdentity.handle : undefined} />
      )],
      [(m) => m.onboarding, (m) => (
        <RepositoryOnboardingCard card={m.onboarding!} viewerId={room.cacheViewerPubkey} author={m.authorIdentity}
          agent={row.agentFor(m.onboarding!.agentId)} />
      )],
      [(m) => m.choice && (m.choice.mode === 'poll' || m.choice.runId), (m) => (
        <GenericCard model={choiceCard(m, viewer(row, row.live.choice, m.choice!.agent.pubkey), env.ex.handleChoiceAnswer)} />
      )],
      [(m) => m.appSignIn, (m) => <GenericCard model={appSignInModel(m, row)} />],
      [(m) => m.agentSignIn, (m) => <AgentSignInCard {...agentSignInProps(m, row)} />],
      [(m) => m.connectorOffer, (m) => <GenericCard model={connectorOfferModel(m, row)} />],
      [(m) => m.walletTx || m.walletInsufficient || m.walletDelegation, (m) => {
        const model = walletCard(m);
        return model ? <GenericCard model={model} /> : null;
      }],
      [(m) => m.targetBranchProposal, (m) => <GenericCard model={targetBranchModel(m, row)} />],
      [(m) => m.githubEvent, (m) => (
        <GitHubEventCard message={m} onOpenCorner={room.openCorner} onOpenUrl={room.handleOpenGitHubEvent} />
      )],
      [(m) => m.daemonFact, (m) => (
        <DaemonFactCard message={m} onOpenCorner={room.openCorner} onOpenUrl={room.handleOpenGitHubEvent}
          onOpenBacklog={(chatId) => router.push({
            pathname: '/beeline/tray',
            params: { ...(room.activeCommunityId ? { communityId: room.activeCommunityId } : {}), chatId },
          } as never)} />
      )],
      [(m) => m.awayWarning, (m) => (
        <TranscriptCard tier="record" testID="away-warning-card" wrapTitle title="Routines will pause in 1 day" body={m.text} stamp={ledgerStamp(m.timestamp)} />
      )],
      [(m) => m.durableFact && !m.isSystemNotice && !m.systemEvent, (m) => (
        <LedgerRoomUpdate id={m.id} line={durableFactLine(m)} stamp={ledgerStamp(m.timestamp)}
          tone={m.durableFact!.kind === 'failure' ? 'brass' : 'quiet'} />
      )],
    ];
    const body = bodies.find(([carries]) => carries(message));
    return body ? body[1](message) : undefined;
  };
  const renderPills = (run: readonly ChatDisplayMessage[]) => (
    <TranscriptPills targetId={ctx.landingMessageId} run={run} resolve={env.ex.resolvePillIdentity}
      renderBody={renderSystemBody} onOpenSource={win.handleOpenMessageSource} {...handlers} />
  );
  const run = item.pillRun ?? (isPillMessage(item) ? [item] : null);
  if (run) return renderPills(run);
  if (hasCardBody(item) && (!item.choice || item.choice.mode === 'poll' || item.choice.runId)) {
    const body = (
      <TranscriptSystemBody message={item} time={ledgerStamp(item.timestamp)} renderBody={renderSystemBody} {...handlers} />
    );
    const author = transcriptCardAuthor(item);
    if (author === undefined) return body;
    return (
      <AgentCardLine gutter continued={ctx.continued && !ctx.firstBylineOfDay} sender={author ? cardGutterSender(item, author, row) : undefined}>
        {body}
      </AgentCardLine>
    );
  }
  return null;
}
