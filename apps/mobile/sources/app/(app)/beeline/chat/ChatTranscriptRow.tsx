import React from 'react';
import { YStack } from 'tamagui';
import { router } from 'expo-router';
import { Modal } from '@/modal';
import { T } from '@/ui/grammar';
import { VaultSaveCard } from '@/components/buzz/VaultSaveCard';
import { AgentSignInCard } from '@/components/buzz/AgentSignInCard';
import { ComputerSessionCard } from '@/components/buzz/ComputerSession';
import { LedgerRoomUpdate } from '@/components/buzz/Ledger';
import { TranscriptCard } from '@/components/buzz/TranscriptCard';
import { AgentCardLine } from '@/components/buzz/AgentApprovalCard';
import {
  TranscriptPills,
  TranscriptSystemBody,
  type PillIdentityResolver,
} from '@/components/buzz/TranscriptPills';
import type { TranscriptSender } from '@/ui/screens/transcript/TranscriptLine';
import type { AgentPresentation, ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { continuedSpeakerIds, ledgerSpeakerKey } from '@/buzz/ledger-attribution';
import { ledgerStamp } from '@/buzz/relative-time';
import { openAppSignIn } from '@/buzz/app-sign-in';
import { resolveAgentDisplayIdentity } from '@/buzz/agent-display';
import { messageJumpHref } from '@/buzz/corner-navigation';
import {
  canBeginReply,
  replyPreviewTarget,
  type MessageReplyDisplayTarget,
} from '@/buzz/message-reply';
import {
  archiveActionPresentation,
  liveCardPresentation,
  messageRosterPresentation,
  type RoomMessagePresentation,
  type RoomMessageRenderContext,
} from '@/buzz/room-message-cell';
import { hasCardBody, isHiddenSystemLine, isPillMessage } from '@/buzz/transcript-pills';
import { transcriptCardAuthor, type TranscriptCardAuthor } from '@/buzz/transcript-card-author';
import { SYSTEM_IDENTITY_PUBKEY } from '@/buzz/system-identity';
import { monolithPhoneOperation, phoneOperationFailureReason } from '@/sync/transport/monolith-operation';
import type { ChannelReferenceTarget } from '@/buzz/channel-reference';
import type { MessageReactionEmoji } from '@beeline/api-contract/phone';
import {
  EmptyLedgerState,
  cornerNeedsStarter,
  type EmptyLedgerStarterPrompt,
} from '@/components/buzz/EmptyLedgerState';
import {
  RoomReviewerAutoMergeNotice,
  RoomReviewerSurfaceNotice,
} from '@/components/buzz/RoomReviewerActions';
import { RepositoryOnboardingCard } from './RepositoryOnboardingCard';
import type { ChatRoomOwner } from './useChatRoomOwner';
import type { ChatWindowOwner } from './useChatWindowOwner';
import {
  GitHubEventCard,
  DaemonFactCard,
  GrantRequestCard,
  SquireApprovalCard,
  ConnectorOfferCard,
  AppSignInCard,
  ChoiceCard,
  WalletCards,
  agentCommandTranscriptMessage,
  OrdinaryLedgerMessage,
  TargetBranchProposalCard,
  WritePermissionCard,
  SwipeToReply,
} from './RoomMessageVariants';
import { durableFactLine, rosterAgent } from './chat-surface-values';
import type { ChatPersonProfile } from './chat-roster';

export type TranscriptRowExtras = {
  resolvePillIdentity: PillIdentityResolver;
  rowActions: {
    handleWritePermission: (message: ChatDisplayMessage, decision: 'allow' | 'deny') => Promise<void>;
    beginForward: (message: ChatDisplayMessage) => Promise<void>;
    handleForwardToNewCorner: (message: ChatDisplayMessage) => void;
    handleConfirmTargetBranch: (message: ChatDisplayMessage) => Promise<void>;
    handleOpenChannelReference: (target: ChannelReferenceTarget, text?: string) => Promise<void>;
    handleOpenMention: (participantId: string) => Promise<void>;
  };
  handleChoiceAnswer: (choiceId: string, optionId: string) => Promise<void>;
  replyTargetForMessage: (message: ChatDisplayMessage) => MessageReplyDisplayTarget;
  beginReply: (message: ChatDisplayMessage) => void;
  openMessageActions: (message: ChatDisplayMessage) => void;
  handleReactToMessage: (message: ChatDisplayMessage, emoji: MessageReactionEmoji) => Promise<void>;
  handleReportMessage: (message: ChatDisplayMessage) => Promise<void>;
  handleCornerProposalDecision: (message: ChatDisplayMessage, decision: 'open' | 'cancel') => void;
};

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

export function renderTranscriptMessage(
  item: ChatDisplayMessage,
  ctx: RoomMessageRenderContext,
  room: ChatRoomOwner,
  win: ChatWindowOwner,
  ex: TranscriptRowExtras,
) {
  let ownsReplyGesture = false;
  const renderContent = () => {
    const rowViewer = ctx.viewerIsAgent ?? room.viewerIsAgent;
    const rowManage = ctx.canManageWorkspace ?? room.canManageWorkspace;
    const rowPermission = ctx.permissionActionId !== undefined ? ctx.permissionActionId : room.permissionActionId;
    const rowGrant = ctx.grantActionId !== undefined ? ctx.grantActionId : room.grantActionId;
    const rowChoice = ctx.choiceActionId !== undefined ? ctx.choiceActionId : room.choiceActionId;
    const rowConnector =
      ctx.connectorOfferActionId !== undefined ? ctx.connectorOfferActionId : room.connectorOfferActionId;
    const rowAppSignIn =
      ctx.appSignInActionId !== undefined ? ctx.appSignInActionId : room.appSignInActionId;
    const rowBranchAction =
      ctx.targetBranchActionId !== undefined ? ctx.targetBranchActionId : room.targetBranchActionId;
    const rowBranch = ctx.targetBranch !== undefined ? ctx.targetBranch : room.roomRepository?.targetBranch;
    const rosterFromProps = ctx.participantsHydrated !== undefined;
    const rowHydrated = rosterFromProps ? ctx.participantsHydrated! : win.participantsHydrated;
    const profileName = rosterFromProps
      ? ctx.personName
      : item.pubkey
        ? win.personProfileByPubkey.get(item.pubkey)?.name
        : undefined;
    const profileAvatar = rosterFromProps ? ctx.personAvatar : undefined;
    const profileFace = rosterFromProps ? ctx.personFace : undefined;
    const agentFor = (pubkey: string | undefined) =>
      rosterAgent(
        pubkey,
        {
          agentPubkey: ctx.agentPubkey,
          agentName: ctx.agentName,
          agentAvatar: ctx.agentAvatar,
          agentFace: ctx.agentFace,
          agentHandle: ctx.agentHandle,
        },
        win.agentByPubkey,
      );

    const renderSystemBody = (msg: ChatDisplayMessage) => {
      if (msg.deleted) return undefined;
      if (msg.vaultSave) {
        return (
          <VaultSaveCard
            card={msg.vaultSave}
            cardId={msg.id}
            roomId={room.decodedId}
            stamp={ledgerStamp(msg.timestamp)}
            viewerId={room.cacheViewerPubkey}
            agentName={agentFor(msg.vaultSave.agentId)?.displayName ?? 'Agent'}
          />
        );
      }
      if (msg.roomUpdate) {
        return (
          <LedgerRoomUpdate
            id={msg.id}
            line={msg.text}
            stamp={ledgerStamp(msg.timestamp)}
            digest={msg.roomUpdate.digest}
          />
        );
      }
      if (msg.writePermission) {
        return (
          <WritePermissionCard
            message={msg}
            roomName={win.roomName}
            agent={agentFor(msg.writePermission.agentPubkey)}
            viewerIsAgent={rowViewer}
            viewerPubkey={room.cacheViewerPubkey}
            viewerCanManage={rowManage}
            actionId={rowPermission}
            targetBranch={rowBranch}
            onDecision={ex.rowActions.handleWritePermission}
            onOpenCorner={room.openCorner}
          />
        );
      }
      if (msg.grantRequest) {
        return (
          <GrantRequestCard
            message={msg}
            agent={agentFor(msg.grantRequest.agent.pubkey)}
            viewerIsAgent={rowViewer}
            viewerPubkey={room.cacheViewerPubkey}
            viewerCanManageWorkspace={rowManage}
            actionId={rowGrant}
            onDecision={room.handleGrantDecision}
            onOpenSource={(roomId, messageId) =>
              router.navigate(messageJumpHref(roomId, messageId, `squire-grant:${msg.id}`))
            }
          />
        );
      }
      if (msg.squireApproval) {
        return (
          <SquireApprovalCard
            message={msg}
            agent={agentFor(msg.squireApproval.agent.pubkey)}
            viewerPubkey={room.cacheViewerPubkey}
            onOpenSource={(roomId, messageId) =>
              router.navigate(messageJumpHref(roomId, messageId, `squire-approval:${msg.id}`))
            }
          />
        );
      }
      if (msg.computerSession) {
        return (
          <ComputerSessionCard
            session={msg.computerSession}
            messageId={msg.id}
            roomId={room.decodedId}
            isDesktop={room.desktopExperience}
            agentHandle={msg.authorIdentity?.kind === 'agent' ? msg.authorIdentity.handle : undefined}
          />
        );
      }
      if (msg.onboarding) {
        return (
          <RepositoryOnboardingCard
            card={msg.onboarding}
            viewerId={room.cacheViewerPubkey}
            author={msg.authorIdentity}
            agent={agentFor(msg.onboarding.agentId)}
          />
        );
      }
      if (msg.choice && (msg.choice.mode === 'poll' || msg.choice.runId)) {
        return (
          <ChoiceCard
            message={msg}
            agent={agentFor(msg.choice.agent.pubkey)}
            viewerIsAgent={rowViewer}
            viewerPubkey={room.cacheViewerPubkey}
            actionId={rowChoice}
            onAnswer={ex.handleChoiceAnswer}
          />
        );
      }
      if (msg.appSignIn) {
        const card = msg.appSignIn;
        const agentName = resolveAgentDisplayIdentity(card.agentId, agentFor(card.agentId)).name;
        return (
          <AppSignInCard
            message={msg}
            agentName={agentName}
            canConnect={!rowViewer && room.cacheViewerPubkey === card.ownerId}
            busy={rowAppSignIn === card.appId}
            onConnect={() => {
              if (rowAppSignIn || rowViewer || room.cacheViewerPubkey !== card.ownerId) return;
              room.setAppSignInActionId(card.appId);
              void monolithPhoneOperation('beginAppSignIn', { appId: card.appId })
                .then((result) =>
                  openAppSignIn(result.authorizationUrl, {
                    workspaceId: room.activeCommunityId ?? '',
                    viewerId: room.cacheViewerPubkey,
                    roomId: room.decodedId,
                    appId: card.appId,
                  }),
                )
                .catch((error) =>
                  Modal.alert('Could not connect app', phoneOperationFailureReason(error)),
                )
                .finally(() => room.setAppSignInActionId(null));
            }}
          />
        );
      }
      if (msg.agentSignIn) {
        const card = msg.agentSignIn;
        const agentName = resolveAgentDisplayIdentity(card.agentId, agentFor(card.agentId)).name;
        return (
          <AgentSignInCard
            card={card}
            agentName={agentName}
            isOwner={!rowViewer && room.cacheViewerPubkey === card.ownerId}
            onStart={async () => {
              try {
                const link = await monolithPhoneOperation('startAgentSignIn', {
                  roomId: room.decodedId,
                  messageId: msg.id,
                });
                return link.authorizeUrl;
              } catch (error) {
                throw new Error(phoneOperationFailureReason(error));
              }
            }}
            onSubmit={async (code) => {
              try {
                await monolithPhoneOperation('completeAgentSignIn', {
                  roomId: room.decodedId,
                  messageId: msg.id,
                  code,
                });
              } catch (error) {
                throw new Error(phoneOperationFailureReason(error));
              }
            }}
            testID={`agent-sign-in-${msg.id}`}
          />
        );
      }
      if (msg.connectorOffer) {
        return (
          <ConnectorOfferCard
            message={msg}
            agent={agentFor(msg.connectorOffer.agent.pubkey)}
            viewerIsAgent={rowViewer}
            viewerPubkey={room.cacheViewerPubkey}
            viewerCanManage={rowManage}
            actionId={rowConnector}
            onAccept={room.handleAcceptConnectorOffer}
            onDecline={async (offerId) => {
              if (rowConnector) return;
              room.setConnectorOfferActionId(offerId);
              try {
                await monolithPhoneOperation('decideApprovalCard', {
                  roomId: room.decodedId,
                  messageId: msg.id,
                  decision: 'deny',
                });
              } catch (error) {
                Modal.alert('Could not decline', phoneOperationFailureReason(error));
              } finally {
                room.setConnectorOfferActionId(null);
              }
            }}
            onContinue={(offerId, connectorType, pairedConnectorId) =>
              void room.continueConnectorOffer(
                offerId,
                connectorType,
                pairedConnectorId,
                msg.connectorOffer!.intent === 'reconnect',
              )
            }
            onOpenWorkbench={room.openWorkbench}
            onOpenReplacement={(messageId) => win.handleOpenMessageSource(room.decodedId, messageId)}
          />
        );
      }
      if (msg.walletTx || msg.walletInsufficient || msg.walletDelegation) {
        return <WalletCards message={msg} stamp={ledgerStamp(msg.timestamp)} />;
      }
      if (msg.targetBranchProposal) {
        const notice =
          ctx.targetBranchNotice !== undefined
            ? ctx.targetBranchNotice
            : room.targetBranchNotice?.proposalId === msg.targetBranchProposal.proposalId
              ? room.targetBranchNotice.text
              : null;
        return (
          <TargetBranchProposalCard
            message={msg}
            roomName={win.roomName}
            agent={agentFor(msg.targetBranchProposal.agentPubkey)}
            currentTargetBranch={rowBranch}
            canManageWorkspace={rowManage}
            viewerIsAgent={rowViewer}
            actionId={rowBranchAction}
            notice={notice}
            onConfirm={ex.rowActions.handleConfirmTargetBranch}
            viewerPubkey={room.cacheViewerPubkey}
            onDeny={async () => {
              if (rowBranchAction) return;
              room.setTargetBranchActionId(msg.targetBranchProposal!.proposalId);
              try {
                await monolithPhoneOperation('decideApprovalCard', {
                  roomId: room.decodedId,
                  messageId: msg.id,
                  decision: 'deny',
                });
              } catch (error) {
                Modal.alert('Could not decline', phoneOperationFailureReason(error));
              } finally {
                room.setTargetBranchActionId(null);
              }
            }}
          />
        );
      }
      if (msg.githubEvent) {
        return (
          <GitHubEventCard
            message={msg}
            onOpenCorner={room.openCorner}
            onOpenUrl={room.handleOpenGitHubEvent}
          />
        );
      }
      if (msg.daemonFact) {
        return (
          <YStack>
            <DaemonFactCard
              message={msg}
              onOpenCorner={room.openCorner}
              onOpenUrl={room.handleOpenGitHubEvent}
              onOpenBacklog={(chatId) =>
                router.push({
                  pathname: '/beeline/tray',
                  params: {
                    ...(room.activeCommunityId ? { communityId: room.activeCommunityId } : {}),
                    chatId,
                  },
                } as never)
              }
            />
          </YStack>
        );
      }
      if (msg.awayWarning) {
        return (
          <TranscriptCard
            tier="record"
            testID="away-warning-card"
            wrapTitle
            title="Routines will pause in 1 day"
            body={msg.text}
            stamp={ledgerStamp(msg.timestamp)}
          />
        );
      }
      if (msg.durableFact && !msg.isSystemNotice && !msg.systemEvent) {
        return (
          <LedgerRoomUpdate
            id={msg.id}
            line={durableFactLine(msg)}
            stamp={ledgerStamp(msg.timestamp)}
            tone={msg.durableFact.kind === 'failure' ? 'brass' : 'quiet'}
          />
        );
      }
      return undefined;
    };

    const cardGutterSender = (
      author: TranscriptCardAuthor,
      agent: ReturnType<typeof agentFor>,
    ): TranscriptSender => {
      const display =
        author.kind === 'agent' ? resolveAgentDisplayIdentity(author.pubkey, agent) : null;
      const name = display && agent ? display.name : author.name;
      return {
        ...(name ? { name } : {}),
        stamp: ledgerStamp(item.timestamp),
        mark: {
          kind: author.kind,
          seed: display?.avatarSeed ?? author.pubkey,
          ...((display?.avatarUrl ?? author.avatar)
            ? { avatarUrl: display?.avatarUrl ?? author.avatar }
            : {}),
          ...((display?.face ?? author.face) ? { face: display?.face ?? author.face } : {}),
        },
        onOpenProfile: () => room.handleOpenProfile(author.pubkey, author.kind),
      };
    };

    const renderPills = (pills: readonly ChatDisplayMessage[]) => (
      <TranscriptPills
        targetId={ctx.landingMessageId}
        run={pills}
        resolve={ex.resolvePillIdentity}
        renderBody={renderSystemBody}
        onOpenIdentity={room.handleOpenSystemIdentity}
        onOpenUrl={room.handleOpenGitHubEvent}
        onOpenBrief={win.openCurrentBrief}
        onOpenCorner={room.openCorner}
        cornerId={room.isCorner ? room.decodedId : undefined}
      />
    );
    if (item.corner || isHiddenSystemLine(item)) return null;
    const run = item.pillRun ?? (isPillMessage(item) ? [item] : null);
    if (run) return renderPills(run);
    if (hasCardBody(item) && (!item.choice || item.choice.mode === 'poll' || item.choice.runId)) {
      const body = (
        <TranscriptSystemBody
          message={item}
          time={ledgerStamp(item.timestamp)}
          renderBody={renderSystemBody}
          onOpenIdentity={room.handleOpenSystemIdentity}
          onOpenUrl={room.handleOpenGitHubEvent}
          onOpenBrief={win.openCurrentBrief}
          onOpenCorner={room.openCorner}
          cornerId={room.isCorner ? room.decodedId : undefined}
        />
      );
      const author = transcriptCardAuthor(item);
      if (author === undefined) return body;
      return (
        <AgentCardLine
          gutter
          continued={ctx.continued && !ctx.firstBylineOfDay}
          sender={author ? cardGutterSender(author, agentFor(author.pubkey)) : undefined}
        >
          {body}
        </AgentCardLine>
      );
    }

    item = agentCommandTranscriptMessage(item, win.roomParticipants);
    if (item.isArchivedNotice) {
      return (
        <YStack paddingVertical="2" marginBottom="4" alignSelf="center" maxWidth="90%">
          <T v="code" color="secondary" textAlign="center">
            □ THREAD ARCHIVED · READ-ONLY
          </T>
        </YStack>
      );
    }

    const knownAgent = agentFor(item.pubkey);
    const referencedTarget = ctx.referencedMessage
      ? ex.replyTargetForMessage(ctx.referencedMessage)
      : replyPreviewTarget(item);
    ownsReplyGesture = item.presentation !== 'card' || item.choice?.mode === 'question';
    return (
      <OrdinaryLedgerMessage
        message={item}
        firstBylineOfDay={ctx.firstBylineOfDay}
        desktopLayout={ctx.desktopLayout ?? false}
        announcementFeed={room.isReadOnlyDirectMessage}
        {...(knownAgent ? { agent: knownAgent } : {})}
        participantsHydrated={rowHydrated}
        {...(profileName ? { personName: profileName } : {})}
        {...(profileAvatar ? { personAvatar: profileAvatar } : {})}
        {...(profileFace ? { personFace: profileFace } : {})}
        viewerPubkey={room.cacheViewerPubkey}
        continued={ctx.continued}
        {...(ctx.immediatelyPrecedingMessage
          ? { immediatelyPrecedingMessage: ctx.immediatelyPrecedingMessage }
          : {})}
        {...(referencedTarget ? { referencedTarget } : {})}
        participantHandles={win.roomParticipants}
        channelIndex={room.channelReferenceIndex}
        untaggedHint={ctx.untaggedHint}
        deliveryFailed={ctx.deliveryFailed ?? false}
        sendState={ctx.sendState}
        sendFailureIds={ctx.sendFailureIds}
        onRetry={room.outbox.retry}
        onChannelReference={ex.rowActions.handleOpenChannelReference}
        codeRoomId={room.decodedId}
        onOpenCode={win.handleOpenCode}
        onOpenSource={win.handleOpenMessageSource}
        onMention={ex.rowActions.handleOpenMention}
        onOpenProfile={room.handleOpenProfile}
        onTapOutsideComposer={win.dismissComposerKeyboard}
        onReply={ex.beginReply}
        onCopy={room.handleCopyLedgerMessage}
        onMessageActions={ex.openMessageActions}
        onReact={ex.handleReactToMessage}
        onForward={ex.rowActions.beginForward}
        onReportIssue={ex.handleReportMessage}
        {...((ctx.cornerSwipeEnabled ?? (!room.isDirectMessage && !room.isArchived && !room.viewerIsAgent)) &&
        ctx.roomArchived !== true
          ? { onForwardToNewCorner: ex.rowActions.handleForwardToNewCorner }
          : {})}
        {...((ctx.cornerProposalEnabled ??
          (!room.isCorner &&
            !room.isArchived &&
            !room.viewerIsAgent &&
            !room.isReadOnlyDirectMessage &&
            !ctx.cornerProposalAnswer)) &&
        ctx.roomArchived !== true
          ? { onCornerProposalDecision: ex.handleCornerProposalDecision }
          : {})}
        cornerProposalAnswer={ctx.cornerProposalAnswer}
        cornerProposalAction={ctx.cornerProposalAction}
        onDismiss={room.outbox.dismiss}
      />
    );
  };

  const content = renderContent();
  if (
    !content ||
    ownsReplyGesture ||
    ctx.desktopLayout ||
    room.isReadOnlyDirectMessage ||
    !canBeginReply(item, room.decodedId)
  ) {
    return content;
  }
  return (
    <SwipeToReply
      messageId={item.id}
      isDesktop={false}
      replyOnly
      onReply={() => ex.beginReply(item)}
      onLongPress={() => undefined}
      onReact={() => undefined}
      onForward={() => undefined}
    >
      {content}
    </SwipeToReply>
  );
}

export function buildMessagePresentation(
  item: ChatDisplayMessage,
  room: ChatRoomOwner,
  win: ChatWindowOwner,
  failureGroups: ReadonlyMap<string, readonly string[]>,
  cornerProposalAction: { messageId: string; decision: 'open' | 'cancel' } | null,
): RoomMessagePresentation {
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

export function renderChatEmptyLedger(
  room: ChatRoomOwner,
  win: ChatWindowOwner,
  {
    onStartCornerMessage,
    onFocusComposer,
    starterPrompts,
    starterIntro,
  }: {
    onStartCornerMessage: () => void;
    onFocusComposer: () => void;
    starterPrompts: EmptyLedgerStarterPrompt[] | null | undefined;
    starterIntro: string | undefined;
  },
) {
  if (!room.roomSurface) return null;
  const showEmptyLedger = room.isCorner
    ? !room.viewerIsAgent && cornerNeedsStarter(win.transcriptMessages)
    : win.transcriptMessages.length === 0;
  const reviewerNoticeEligible =
    room.canManageWorkspace && !room.isCorner && Boolean(room.roomSurface.room.reviewerAgentId);
  const showReviewerNotice = reviewerNoticeEligible && room.roomRepository?.allowAutoMerge === true;
  const reserveReviewerNotice = reviewerNoticeEligible && win.transcriptMessages.length === 0;
  return (
    <>
      {reserveReviewerNotice && !showReviewerNotice ? (
        <YStack
          opacity={0}
          aria-hidden
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
        >
          <RoomReviewerAutoMergeNotice visible surface testID="room-reviewer-notice-space" />
        </YStack>
      ) : (
        <RoomReviewerSurfaceNotice
          allowAutoMerge={room.roomRepository?.allowAutoMerge}
          canManage={room.canManageWorkspace}
          isCorner={room.isCorner}
          reviewerAgentId={room.roomSurface.room.reviewerAgentId}
        />
      )}
      {showEmptyLedger ? (
        <YStack flexGrow={1}>
          <EmptyLedgerState
            variant={win.emptyLedgerVariant}
            name={room.isDirectMessage ? win.displayRoomName : room.isCorner ? undefined : win.roomName}
            agentHandle={room.isCorner ? win.firstRoomAgent?.handle : undefined}
            onPress={room.isCorner ? onStartCornerMessage : onFocusComposer}
            starterPrompts={starterPrompts}
            starterIntro={starterIntro}
          />
        </YStack>
      ) : null}
    </>
  );
}
