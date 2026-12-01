import { VaultSaveCard } from '@/components/buzz/VaultSaveCard';
import { RepositoryOnboardingCard } from './RepositoryOnboardingCard';
import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { YStack } from 'tamagui';
import { T } from '@/ui/grammar';
import { router } from 'expo-router';
import { Modal } from '@/modal';
import { type RoomRepository, type MessageReactionEmoji } from '@beeline/buzz-client';
import { openingRasterWindow, warmOpeningRasterAttachments } from '@/buzz/prepared-media-store';
import { type ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { type ChannelReferenceIndex, type ChannelReferenceTarget } from '@/buzz/channel-reference';
import { continuedSpeakerIds, ledgerSpeakerKey } from '@/buzz/ledger-attribution';
import { ledgerStamp } from '@/buzz/relative-time';
import { openAppSignIn } from '@/buzz/app-sign-in';
import { AgentSignInCard } from '@/components/buzz/AgentSignInCard';
import { ComputerSessionCard } from '@/components/buzz/ComputerSession';
import { resolveAgentDisplayIdentity } from '@/buzz/agent-display';
import { messageJumpHref } from '@/buzz/corner-navigation';
import { canBeginReply, replyPreviewTarget, type MessageReplyDisplayTarget } from '@/buzz/message-reply';
import { archiveActionPresentation, liveCardPresentation, messageFailureGroups, messageRosterPresentation, useRoomMessageRenderItem } from '@/buzz/room-message-cell';
import type { RoomMessagePresentation, RoomMessageRenderContext } from '@/buzz/room-message-cell';
import { GitHubEventCard, DaemonFactCard, GrantRequestCard, SquireApprovalCard, ConnectorOfferCard, AppSignInCard, ChoiceCard, WalletCards, agentCommandTranscriptMessage, OrdinaryLedgerMessage, TargetBranchProposalCard, WritePermissionCard, SwipeToReply } from './RoomMessageVariants';
import { monolithPhoneOperation, phoneOperationFailureReason } from '@/sync/transport/monolith-operation';
import { LedgerRoomUpdate } from '@/components/buzz/Ledger';
import { type RoomRosterParticipant } from '@/buzz/room-participants';
import { rosterAgent, durableFactLine, knownAgentPubkeysFor } from './chat-surface-values';
import { TranscriptPills, TranscriptSystemBody, type PillIdentityResolver } from '@/components/buzz/TranscriptPills';
import { TranscriptCard } from '@/components/buzz/TranscriptCard';
import { hasCardBody, isHiddenSystemLine, isPillMessage } from '@/buzz/transcript-pills';
import { transcriptCardAuthor, type TranscriptCardAuthor } from '@/buzz/transcript-card-author';
import { AgentCardLine } from '@/components/buzz/AgentApprovalCard';
import type { TranscriptSender } from '@/ui/screens/transcript/TranscriptLine';
import { SYSTEM_IDENTITY_PUBKEY } from '@/buzz/system-identity';

type Props = [
  viewerIsAgent: boolean,
  canManageWorkspace: boolean,
  permissionActionId: string | null,
  grantActionId: string | null,
  choiceActionId: string | null,
  connectorOfferActionId: string | null,
  appSignInActionId: string | null,
  targetBranchActionId: string | null,
  roomRepository: RoomRepository | null,
  participantsHydrated: boolean,
  personProfileByPubkey: Map<string, { face?: string | undefined; avatar?: string | undefined; handle?: string | undefined; pubkey: string; name: string; }>,
  agentProfileModelByPubkey: Map<string, string>,
  agentByPubkey: Map<string, import("@/buzz/agent-display").DisplayableAgent>,
  roomParticipants: RoomRosterParticipant[],
  decodedId: string,
  cacheViewerPubkey: string,
  roomName: string,
  rowActions: { handleWritePermission: (message: ChatDisplayMessage, decision: "allow" | "deny") => Promise<void>; beginForward: (message: ChatDisplayMessage) => Promise<void>; handleForwardToNewCorner: (message: ChatDisplayMessage) => void; handleConfirmTargetBranch: (message: ChatDisplayMessage) => Promise<void>; handleOpenChannelReference: (target: ChannelReferenceTarget, text?: string) => Promise<void>; handleOpenMention: (participantId: string) => Promise<void>; },
  openCorner: (subchannelId: string | undefined) => void,
  handleGrantDecision: (grantId: string, decision: "always" | "once" | "deny") => Promise<void>,
  desktopExperience: boolean,
  handleChoiceAnswer: (choiceId: string, optionId: string) => Promise<void>,
  setAppSignInActionId: React.Dispatch<React.SetStateAction<string | null>>,
  activeCommunityId: string | null,
  handleAcceptConnectorOffer: (offerId: string, connectorType: string) => Promise<void>,
  setConnectorOfferActionId: React.Dispatch<React.SetStateAction<string | null>>,
  continueConnectorOffer: (offerId: string, connectorType: string, pairedConnectorId: string, reconnect: boolean) => Promise<void>,
  openWorkbench: () => void,
  isCorner: boolean,
  handleOpenGitHubEvent: (url: string) => void,
  targetBranchNotice: { proposalId: string; text: string; } | null,
  setTargetBranchActionId: React.Dispatch<React.SetStateAction<string | null>>,
  handleOpenSystemIdentity: () => void,
  openCurrentBrief: (() => void) | undefined,
  replyTargetForMessage: (message: ChatDisplayMessage) => MessageReplyDisplayTarget,
  isReadOnlyDirectMessage: boolean,
  channelReferenceIndex: ChannelReferenceIndex,
  handleOpenCode: (messageId: string) => void,
  handleOpenMessageSource: (roomId: string, messageId: string) => void,
  handleOpenProfile: (agentId: string, kind?: "human" | "agent") => void,
  dismissComposerKeyboard: () => void,
  beginReply: (message: ChatDisplayMessage) => void,
  handleCopyLedgerMessage: (text: string) => void,
  openMessageActions: (message: ChatDisplayMessage) => void,
  handleReactToMessage: (message: ChatDisplayMessage, emoji: MessageReactionEmoji) => Promise<void>,
  handleReportMessage: (message: ChatDisplayMessage) => Promise<void>,
  isDirectMessage: boolean,
  isArchived: boolean,
  handleCornerProposalDecision: (message: ChatDisplayMessage, decision: "open" | "cancel") => void,
  dismissOutboxMessage: (eventId: string) => void,
  isDesktop: boolean,
  bylineOpeners: Set<string>,
  hintMessageIds: ReadonlySet<string>,
  failedOutboxIds: ReadonlySet<string>,
  outbox: import("@/app/(app)/beeline/chat/useRoomSurfaceSession").RoomSurfaceOutboxHandle,
  answerByMessageId: Map<string, { decision: "open" | "cancel" | null; handle: string; }>,
  cornerProposalAction: { messageId: string; decision: "open" | "cancel"; } | null,
  speakerRoleByPubkey: Map<string, string>,
  visibleMessageById: Map<string, ChatDisplayMessage>,
  channelReferenceKey: string,
  visibleMessages: ChatDisplayMessage[],
  continuedAttributionIds: Set<string>,
  immediatelyPrecedingVisibleMessageById: Map<string, ChatDisplayMessage>,
  firstNewMessageId: string | null,
  arrivalFlashMessageId: string | null,
  sourceLandingFlashMessageId: string | null,
];

export function useChatTranscriptRenderer([
  viewerIsAgent, canManageWorkspace, permissionActionId, grantActionId, choiceActionId,
  connectorOfferActionId, appSignInActionId, targetBranchActionId, roomRepository,
  participantsHydrated, personProfileByPubkey, agentProfileModelByPubkey, agentByPubkey,
  roomParticipants, decodedId, cacheViewerPubkey, roomName, rowActions, openCorner,
  handleGrantDecision, desktopExperience, handleChoiceAnswer,
  setAppSignInActionId, activeCommunityId, handleAcceptConnectorOffer, setConnectorOfferActionId,
  continueConnectorOffer, openWorkbench, isCorner, handleOpenGitHubEvent, targetBranchNotice,
  setTargetBranchActionId, handleOpenSystemIdentity, openCurrentBrief, replyTargetForMessage,
  isReadOnlyDirectMessage, channelReferenceIndex, handleOpenCode, handleOpenMessageSource,
  handleOpenProfile, dismissComposerKeyboard, beginReply, handleCopyLedgerMessage,
  openMessageActions, handleReactToMessage, handleReportMessage,
  isDirectMessage, isArchived, handleCornerProposalDecision, dismissOutboxMessage, isDesktop,
  bylineOpeners, hintMessageIds, failedOutboxIds, outbox, answerByMessageId,
  cornerProposalAction, speakerRoleByPubkey, visibleMessageById, channelReferenceKey,
  visibleMessages, continuedAttributionIds, immediatelyPrecedingVisibleMessageById,
  firstNewMessageId, arrivalFlashMessageId, sourceLandingFlashMessageId,
]: Props): [
  renderItem: ({ item }: { item: ChatDisplayMessage; }) => import("react/jsx-runtime").JSX.Element,
] {

  const knownAgentPubkeys = useMemo(() => knownAgentPubkeysFor(agentByPubkey), [agentByPubkey]);
  // Isolated opening `[anchor - 4 .. anchor + 4]` raster warm slice. Kept
  // strictly separate from `artifact-viewport.ts` so off-screen live
  // ComputerSession cards are never woken.
  const openingAnchorId = sourceLandingFlashMessageId ?? arrivalFlashMessageId ?? firstNewMessageId;
  const openingRasters = useMemo(
    () => openingRasterWindow(visibleMessages, openingAnchorId),
    [visibleMessages, openingAnchorId],
  );
  const openingRasterSignature = useMemo(
    () => openingRasters.attachments.map(att => `${att.url}\0${att.thumbnailUrl ?? ''}\0${att.sha256 ?? ''}`).join('\n'),
    [openingRasters.attachments],
  );
  const openingRasterAttachmentsRef = useRef(openingRasters.attachments);
  openingRasterAttachmentsRef.current = openingRasters.attachments;
  useEffect(() => {
    return warmOpeningRasterAttachments(
      decodedId,
      openingRasterAttachmentsRef.current,
    );
  }, [decodedId, openingRasterSignature]);
  // A pill face: the Beeline account, or the roster's agent or person by id.
  const resolvePillIdentity = useCallback<PillIdentityResolver>((id, name, kind) => {
    if (id === SYSTEM_IDENTITY_PUBKEY) return { kind: 'system', name: 'Beeline' };
    const agent = agentByPubkey.get(id);
    if (agent || (kind === 'agent' && !personProfileByPubkey.has(id))) {
      return {
        kind: 'agent', seed: id, name: agent?.displayName || name,
        ...(agent?.face ? { face: agent.face } : {}),
        ...(agent?.avatar ? { avatarUrl: agent.avatar } : {}),
      };
    }
    const person = personProfileByPubkey.get(id);
    return {
      kind: 'human', seed: id, name: person?.name || name,
      ...(person?.face ? { face: person.face } : {}),
      ...(person?.avatar ? { avatarUrl: person.avatar } : {}),
    };
  }, [agentByPubkey, personProfileByPubkey]);

  const renderMessage = useCallback(
    (
      item: ChatDisplayMessage,
      {
        landingMessageId,
        continued: attributionContinued,
        immediatelyPrecedingMessage,
        referencedMessage,
        firstBylineOfDay,
        untaggedHint,
        deliveryFailed = false,
        desktopLayout: rowDesktopLayout = false,
        sendState,
        sendFailureIds,
        cornerProposalAnswer,
        cornerProposalAction: rowCornerProposalAction,
        roomArchived: rowRoomArchived,
        cornerSwipeEnabled: rowCornerSwipeEnabled,
        cornerProposalEnabled: rowCornerProposalEnabled,
        permissionActionId: rowPermissionActionId,
        grantActionId: rowGrantActionId,
        choiceActionId: rowChoiceActionId,
        connectorOfferActionId: rowConnectorOfferActionId,
        appSignInActionId: rowAppSignInActionId,
        targetBranchActionId: rowTargetBranchActionId,
        targetBranchNotice: rowTargetBranchNotice,
        targetBranch: rowTargetBranch,
        canManageWorkspace: rowCanManage,
        viewerIsAgent: rowViewerIsAgent,
        participantsHydrated: rowParticipantsHydrated,
        personName: rowPersonName,
        personAvatar: rowPersonAvatar,
        personFace: rowPersonFace,
        agentPubkey: rowAgentPubkey,
        agentName: rowAgentName,
        agentAvatar: rowAgentAvatar,
        agentFace: rowAgentFace,
        agentHandle: rowAgentHandle,
        openingRasterWarm: rowOpeningRasterWarm,
      }: RoomMessageRenderContext,
    ) => {
      // Props win over the closed-over renderer. The cell only re-renders a row
      // whose live inputs changed, and this paint must use those inputs.
      // Roster fields that cross the memo boundary: participantsHydrated,
      // person name/avatar/face/handle, agent pubkey/name/avatar/face/handle,
      // agent model (byline role), speakerRole (room role), mentionHandles,
      // reply author name/handle, and channelReferenceKey. Archive fields:
      // roomArchived, cornerSwipeEnabled, and cornerProposalEnabled. The
      // closure still supplies handlers, layout flags, viewer pubkey, room
      // name, and the full handle list; mentionHandles is what makes a row
      // read that list again.
      // Every card, including an unknown or rejected payload, gets this row's
      // shared reply gesture. Ordinary messages own their richer interactions.
      let ownsReplyGesture = false;
      const renderContent = () => {
      const rowViewer = rowViewerIsAgent !== undefined ? rowViewerIsAgent : viewerIsAgent;
      const rowManage = rowCanManage !== undefined ? rowCanManage : canManageWorkspace;
      const rowPermission = rowPermissionActionId !== undefined ? rowPermissionActionId : permissionActionId;
      const rowGrant = rowGrantActionId !== undefined ? rowGrantActionId : grantActionId;
      const rowChoice = rowChoiceActionId !== undefined ? rowChoiceActionId : choiceActionId;
      const rowConnector = rowConnectorOfferActionId !== undefined ? rowConnectorOfferActionId : connectorOfferActionId;
      const rowAppSignIn = rowAppSignInActionId !== undefined ? rowAppSignInActionId : appSignInActionId;
      const rowBranchAction = rowTargetBranchActionId !== undefined ? rowTargetBranchActionId : targetBranchActionId;
      const rowBranch = rowTargetBranch !== undefined ? rowTargetBranch : roomRepository?.targetBranch;
      const rosterFromProps = rowParticipantsHydrated !== undefined;
      const rowHydrated = rosterFromProps ? rowParticipantsHydrated : participantsHydrated;
      const profileName = rosterFromProps
        ? rowPersonName
        : (item.pubkey ? personProfileByPubkey.get(item.pubkey)?.name : undefined);
      const profileAvatar = rosterFromProps ? rowPersonAvatar : undefined;
      const profileFace = rosterFromProps ? rowPersonFace : undefined;
      const agentFor = (pubkey: string | undefined) =>
        rosterAgent(pubkey, {
          agentPubkey: rowAgentPubkey,
          agentName: rowAgentName,
          agentAvatar: rowAgentAvatar,
          agentFace: rowAgentFace,
          agentHandle: rowAgentHandle,
        }, agentByPubkey);
      const renderChoice = (item: ChatDisplayMessage) => item.choice && (item.choice.mode === 'poll' || item.choice.runId)
        ? <ChoiceCard
            message={item}
            agent={agentFor(item.choice.agent.pubkey)}
            viewerIsAgent={rowViewer}
            viewerPubkey={cacheViewerPubkey}
            actionId={rowChoice}
            onAnswer={handleChoiceAnswer}
          />
        : undefined;

      const renderSystemBody = (item: ChatDisplayMessage) => {
        if (item.deleted) return undefined;
        if (item.vaultSave) {
          return <VaultSaveCard card={item.vaultSave} cardId={item.id} roomId={decodedId}
            stamp={ledgerStamp(item.timestamp)}
            viewerId={cacheViewerPubkey} agentName={agentFor(item.vaultSave.agentId)?.displayName ?? 'Agent'} />;
        }
        if (item.roomUpdate) {
          return (
            <LedgerRoomUpdate
              id={item.id}
              line={item.text}
              stamp={ledgerStamp(item.timestamp)}
              digest={item.roomUpdate.digest}
            />
          );
        }

        if (item.writePermission) {
          return (
            <WritePermissionCard
              message={item}
              roomName={roomName}
              agent={agentFor(item.writePermission.agentPubkey)}
              viewerIsAgent={rowViewer}
              viewerPubkey={cacheViewerPubkey}
              viewerCanManage={rowManage}
              actionId={rowPermission}
              targetBranch={rowBranch}
              onDecision={rowActions.handleWritePermission}
              onOpenCorner={openCorner}
            />
          );
        }

        if (item.grantRequest) {
          return (
            <GrantRequestCard
              message={item}
              agent={agentFor(item.grantRequest.agent.pubkey)}
              viewerIsAgent={rowViewer}
              viewerPubkey={cacheViewerPubkey}
              viewerCanManageWorkspace={rowManage}
              actionId={rowGrant}
              onDecision={handleGrantDecision}
              onOpenSource={(roomId, messageId) =>
                router.navigate(messageJumpHref(roomId, messageId, `squire-grant:${item.id}`))
              }
            />
          );
        }
        if (item.squireApproval) {
          return (
            <SquireApprovalCard
              message={item}
              agent={agentFor(item.squireApproval.agent.pubkey)}
              viewerPubkey={cacheViewerPubkey}
              onOpenSource={(roomId, messageId) =>
                router.navigate(messageJumpHref(roomId, messageId, `squire-approval:${item.id}`))
              }
            />
          );
        }
        if (item.computerSession) {
          return (
            <ComputerSessionCard session={item.computerSession} messageId={item.id} roomId={decodedId} isDesktop={desktopExperience}
            agentHandle={item.authorIdentity?.kind === 'agent' ? item.authorIdentity.handle : undefined} />
          );
        }
        if (item.onboarding) return <RepositoryOnboardingCard card={item.onboarding} viewerId={cacheViewerPubkey} author={item.authorIdentity} agent={agentFor(item.onboarding.agentId)} />;
        const choice = renderChoice(item);
        if (choice) return choice;

        if (item.appSignIn) {
          const card = item.appSignIn;
          const agentName = resolveAgentDisplayIdentity(
            card.agentId,
            agentFor(card.agentId),
          ).name;
          return (
            <AppSignInCard
              message={item}
              agentName={agentName}
              canConnect={!rowViewer && cacheViewerPubkey === card.ownerId}
              busy={rowAppSignIn === card.appId}
              onConnect={() => {
                if (rowAppSignIn || rowViewer || cacheViewerPubkey !== card.ownerId) return;
                setAppSignInActionId(card.appId);
                void monolithPhoneOperation('beginAppSignIn', { appId: card.appId })
                  .then((result) =>
                    openAppSignIn(result.authorizationUrl, {
                      workspaceId: activeCommunityId ?? '',
                      viewerId: cacheViewerPubkey,
                      roomId: decodedId,
                      appId: card.appId,
                    }),
                  )
                  .catch((error) =>
                    Modal.alert('Could not connect app', phoneOperationFailureReason(error)),
                  )
                  .finally(() => setAppSignInActionId(null));
              }}
            />
          );
        }
        if (item.agentSignIn) {
          const card = item.agentSignIn;
          const agentName = resolveAgentDisplayIdentity(
            card.agentId,
            agentFor(card.agentId),
          ).name;
          return (
              <AgentSignInCard
                card={card}
                agentName={agentName}
                isOwner={!rowViewer && cacheViewerPubkey === card.ownerId}
                onStart={async () => {
                  try {
                    const link = await monolithPhoneOperation('startAgentSignIn', {
                      roomId: decodedId,
                      messageId: item.id,
                    });
                    return link.authorizeUrl;
                  } catch (error) {
                    throw new Error(phoneOperationFailureReason(error));
                  }
                }}
                onSubmit={async (code) => {
                  try {
                    await monolithPhoneOperation('completeAgentSignIn', {
                      roomId: decodedId,
                      messageId: item.id,
                      code,
                    });
                  } catch (error) {
                    throw new Error(phoneOperationFailureReason(error));
                  }
                }}
                testID={`agent-sign-in-${item.id}`}
              />
          );
        }
        if (item.connectorOffer) {
          return (
            <ConnectorOfferCard
              message={item}
              agent={agentFor(item.connectorOffer.agent.pubkey)}
              viewerIsAgent={rowViewer}
              viewerPubkey={cacheViewerPubkey}
              viewerCanManage={rowManage}
              actionId={rowConnector}
              onAccept={handleAcceptConnectorOffer}
              onDecline={async offerId => {
                if (rowConnector) return;
                setConnectorOfferActionId(offerId);
                try { await monolithPhoneOperation('decideApprovalCard', { roomId: decodedId, messageId: item.id, decision: 'deny' }); }
                catch (error) { Modal.alert('Could not decline', phoneOperationFailureReason(error)); }
                finally { setConnectorOfferActionId(null); }
              }}
              onContinue={(offerId, connectorType, pairedConnectorId) =>
                void continueConnectorOffer(offerId, connectorType, pairedConnectorId, item.connectorOffer!.intent === 'reconnect')
              }
              onOpenWorkbench={openWorkbench}
              onOpenReplacement={messageId => handleOpenMessageSource(decodedId, messageId)}
            />
          );
        }

        if (item.walletTx || item.walletInsufficient || item.walletDelegation) {
          return <WalletCards message={item} stamp={ledgerStamp(item.timestamp)} />;
        }

        if (item.targetBranchProposal) {
          const notice =
            rowTargetBranchNotice !== undefined
              ? rowTargetBranchNotice
              : targetBranchNotice?.proposalId === item.targetBranchProposal.proposalId
                ? targetBranchNotice.text
                : null;
          return (
            <TargetBranchProposalCard
              message={item}
              roomName={roomName}
              agent={agentFor(item.targetBranchProposal.agentPubkey)}
              currentTargetBranch={rowBranch}
              canManageWorkspace={rowManage}
              viewerIsAgent={rowViewer}
              actionId={rowBranchAction}
              notice={notice}
              onConfirm={rowActions.handleConfirmTargetBranch}
              viewerPubkey={cacheViewerPubkey}
              onDeny={async () => {
                if (rowBranchAction) return;
                setTargetBranchActionId(item.targetBranchProposal!.proposalId);
                try { await monolithPhoneOperation('decideApprovalCard', { roomId: decodedId, messageId: item.id, decision: 'deny' }); }
                catch (error) { Modal.alert('Could not decline', phoneOperationFailureReason(error)); }
                finally { setTargetBranchActionId(null); }
              }}
            />
          );
        }
        if (item.githubEvent) {
          return <GitHubEventCard message={item} onOpenCorner={openCorner} onOpenUrl={handleOpenGitHubEvent} />;
        }

        if (item.daemonFact) {
          return (
            <YStack>
              <DaemonFactCard
                message={item}
                onOpenCorner={openCorner}
                onOpenUrl={handleOpenGitHubEvent}
                onOpenBacklog={(chatId) =>
                  router.push({
                    pathname: '/beeline/tray',
                    params: {
                      ...(activeCommunityId ? { communityId: activeCommunityId } : {}),
                      chatId,
                    },
                  } as never)
                }
              />
            </YStack>
          );
        }

        if (item.awayWarning) {
          return <TranscriptCard tier="record" testID="away-warning-card" wrapTitle
            title="Routines will pause in 1 day" body={item.text} stamp={ledgerStamp(item.timestamp)} />;
        }

        if (item.durableFact && !item.isSystemNotice && !item.systemEvent) {
          return (
            <LedgerRoomUpdate
              id={item.id}
              line={durableFactLine(item)}
              stamp={ledgerStamp(item.timestamp)}
              tone={item.durableFact.kind === 'failure' ? 'brass' : 'quiet'}
            />
          );
        }

        return undefined;
      };

      const cardGutterSender = (author: TranscriptCardAuthor, agent: ReturnType<typeof agentFor>): TranscriptSender => {
        const display = author.kind === 'agent' ? resolveAgentDisplayIdentity(author.pubkey, agent) : null;
        const name = display && agent ? display.name : author.name;
        return {
          ...(name ? { name } : {}),
          stamp: ledgerStamp(item.timestamp),
          mark: {
            kind: author.kind,
            seed: display?.avatarSeed ?? author.pubkey,
            ...((display?.avatarUrl ?? author.avatar) ? { avatarUrl: display?.avatarUrl ?? author.avatar } : {}),
            ...((display?.face ?? author.face) ? { face: display?.face ?? author.face } : {}),
          },
          onOpenProfile: () => handleOpenProfile(author.pubkey, author.kind),
        };
      };

      const renderPills = (run: readonly ChatDisplayMessage[]) => (
        <TranscriptPills
          targetId={landingMessageId}
          run={run}
          resolve={resolvePillIdentity}
          renderBody={renderSystemBody}
          onOpenIdentity={handleOpenSystemIdentity}
          onOpenUrl={handleOpenGitHubEvent}
          onOpenBrief={openCurrentBrief}
          onOpenCorner={openCorner}
          cornerId={isCorner ? decodedId : undefined}
        />
      );
      if (item.corner || isHiddenSystemLine(item)) return null;
      const run = item.pillRun ?? (isPillMessage(item) ? [item] : null);
      if (run) return renderPills(run);

      if (hasCardBody(item) && (!item.choice || item.choice.mode === 'poll' || item.choice.runId)) {
        const body = <TranscriptSystemBody message={item} time={ledgerStamp(item.timestamp)}
          renderBody={renderSystemBody} onOpenIdentity={handleOpenSystemIdentity} onOpenUrl={handleOpenGitHubEvent}
          onOpenBrief={openCurrentBrief} onOpenCorner={openCorner} cornerId={isCorner ? decodedId : undefined} />;
        // A card sits on the prose column with its author's face in the speaker gutter.
        const author = transcriptCardAuthor(item);
        if (author === undefined) return body;
        return (
          <AgentCardLine gutter continued={attributionContinued && !firstBylineOfDay}
            sender={author ? cardGutterSender(author, agentFor(author.pubkey)) : undefined}>
            {body}
          </AgentCardLine>
        );
      }

      // Member orders and reports keep their own byline.
      item = agentCommandTranscriptMessage(item, roomParticipants);

      // ── Archived notice ──────────────────────────────────────────
      if (item.isArchivedNotice) {
        return (
          <YStack paddingVertical="2" marginBottom="4" alignSelf="center" maxWidth="90%">
            <T v="code" color="secondary" textAlign="center">□ THREAD ARCHIVED · READ-ONLY</T>
          </YStack>
        );
      }

      const knownAgent = agentFor(item.pubkey);
      const personName = profileName;
      const referencedTarget = referencedMessage
        ? replyTargetForMessage(referencedMessage)
        : replyPreviewTarget(item);
      const ledgerMessage = (
        <OrdinaryLedgerMessage
          message={item}
          firstBylineOfDay={firstBylineOfDay}
          desktopLayout={rowDesktopLayout}
          announcementFeed={isReadOnlyDirectMessage}
          {...(knownAgent ? { agent: knownAgent } : {})}
          participantsHydrated={rowHydrated}
          {...(personName ? { personName } : {})}
          {...(profileAvatar ? { personAvatar: profileAvatar } : {})}
          {...(profileFace ? { personFace: profileFace } : {})}
          viewerPubkey={cacheViewerPubkey}
          continued={attributionContinued}
          {...(immediatelyPrecedingMessage ? { immediatelyPrecedingMessage } : {})}
          {...(referencedTarget ? { referencedTarget } : {})}
          participantHandles={roomParticipants}
          channelIndex={channelReferenceIndex}
          untaggedHint={untaggedHint}
          deliveryFailed={deliveryFailed}
          sendState={sendState}
          sendFailureIds={sendFailureIds}
          onRetry={outbox.retry}
          onChannelReference={rowActions.handleOpenChannelReference}
          codeRoomId={decodedId}
          onOpenCode={handleOpenCode}
          onOpenSource={handleOpenMessageSource}
          onMention={rowActions.handleOpenMention}
          onOpenProfile={handleOpenProfile}
          onTapOutsideComposer={dismissComposerKeyboard}
          onReply={beginReply}
          onCopy={handleCopyLedgerMessage}
          onMessageActions={openMessageActions}
          onReact={handleReactToMessage}
          onForward={rowActions.beginForward}
          onReportIssue={handleReportMessage}
          {...((rowCornerSwipeEnabled ??
            (!isDirectMessage && !isArchived && !viewerIsAgent)) &&
          rowRoomArchived !== true
            ? { onForwardToNewCorner: rowActions.handleForwardToNewCorner }
            : {})}
          {...((rowCornerProposalEnabled ??
            (!isCorner &&
              !isArchived &&
              !viewerIsAgent &&
              !isReadOnlyDirectMessage &&
              !cornerProposalAnswer)) &&
          rowRoomArchived !== true
            ? { onCornerProposalDecision: handleCornerProposalDecision }
            : {})}
          cornerProposalAnswer={cornerProposalAnswer}
          cornerProposalAction={rowCornerProposalAction}
          onDismiss={dismissOutboxMessage}
          {...(rowOpeningRasterWarm ? { openingRasterWarm: true } : {})}
        />
      );
      ownsReplyGesture = item.presentation !== 'card' || item.choice?.mode === 'question';
      return ledgerMessage;
      };
      const content = renderContent();
      if (!content || ownsReplyGesture || rowDesktopLayout || isReadOnlyDirectMessage ||
        !canBeginReply(item, decodedId)) return content;
      return (
        <SwipeToReply messageId={item.id} isDesktop={false} replyOnly
          onReply={() => beginReply(item)}
          onLongPress={() => undefined} onReact={() => undefined} onForward={() => undefined}>
          {content}
        </SwipeToReply>
      );
    },
    [
      knownAgentPubkeys,
      resolvePillIdentity,
      rowActions,
      openCorner,
      isDirectMessage,
      agentByPubkey,
      agentProfileModelByPubkey,
      isDesktop,
      handleGrantDecision,
      handleChoiceAnswer,
      handleOpenSystemIdentity,
      openCurrentBrief,
      handleOpenCode,
      handleOpenMessageSource,
      handleReactToMessage,
      handleReportMessage,
      handleCornerProposalDecision,
      grantActionId,
      connectorOfferActionId,
      appSignInActionId,
      activeCommunityId,
      cacheViewerPubkey,
      decodedId,
      handleAcceptConnectorOffer,
      continueConnectorOffer,
      openWorkbench,
      choiceActionId,
      openCorner,
      participantsHydrated,
      permissionActionId,
      personProfileByPubkey,
      cacheViewerPubkey,
      roomRepository?.targetBranch,
      roomName,
      roomParticipants,
      targetBranchActionId,
      targetBranchNotice,
      canManageWorkspace,
      viewerIsAgent,
      beginReply,
      dismissOutboxMessage,
      outbox.retry,
      replyTargetForMessage,
      channelReferenceIndex,
      dismissComposerKeyboard,
      handleOpenProfile,
      handleOpenGitHubEvent,
      handleCopyLedgerMessage,
      openMessageActions,
      isReadOnlyDirectMessage,
      isDirectMessage,
      desktopExperience,
      isArchived,
      isCorner,
      decodedId,
    ],
  );

  // Resolve changing transcript-wide indexes before the memo boundary. A new
  // hint, byline opener, or this row's roster paint changes only that row's props.
  const failureGroups = useMemo(() => messageFailureGroups(visibleMessages, outbox.states), [visibleMessages, outbox.states]);
  const presentationForMessage = useCallback((item: ChatDisplayMessage): RoomMessagePresentation => ({
    desktopLayout: isDesktop,
    firstBylineOfDay: bylineOpeners.has(item.id),
    untaggedHint: hintMessageIds.has(item.id),
    deliveryFailed: failedOutboxIds.has(item.id),
    sendState: outbox.states?.get(item.id),
    sendFailureIds: failureGroups.get(item.id),
    cornerProposalAnswer: answerByMessageId.get(item.relayId ?? item.id) ?? null,
    cornerProposalAction: cornerProposalAction?.messageId === item.id ? cornerProposalAction.decision : null,
    ...liveCardPresentation(item, {
      permissionActionId,
      grantActionId,
      choiceActionId,
      connectorOfferActionId,
      appSignInActionId,
      targetBranchActionId,
      targetBranchNotice,
      targetBranch: roomRepository?.targetBranch,
      canManageWorkspace,
      viewerIsAgent,
    }),
    ...messageRosterPresentation(
      item,
      {
        participantsHydrated,
        personByPubkey: personProfileByPubkey,
        agentByPubkey,
        agentModelByPubkey: agentProfileModelByPubkey,
        roleByPubkey: speakerRoleByPubkey,
        participants: roomParticipants,
      },
      item.replyToId ? visibleMessageById.get(item.replyToId) : undefined,
    ),
    ...archiveActionPresentation(item, {
      roomArchived: isArchived,
      cornerSwipeOffered: !isDirectMessage && !viewerIsAgent,
      cornerProposalOffered: !isCorner && !viewerIsAgent && !isReadOnlyDirectMessage,
    }),
    ...(openingRasters.messageIds.has(item.id) ? { openingRasterWarm: true } : {}),
    channelReferenceKey,
  }), [
    bylineOpeners,
    hintMessageIds,
    failedOutboxIds,
    outbox.states,
    failureGroups,
    answerByMessageId,
    cornerProposalAction,
    permissionActionId,
    grantActionId,
    choiceActionId,
    connectorOfferActionId,
    appSignInActionId,
    targetBranchActionId,
    targetBranchNotice,
    roomRepository?.targetBranch,
    canManageWorkspace,
    viewerIsAgent,
    participantsHydrated,
    personProfileByPubkey,
    agentByPubkey,
    agentProfileModelByPubkey,
    speakerRoleByPubkey,
    roomParticipants,
    visibleMessageById,
    channelReferenceKey,
    isArchived,
    isDirectMessage,
    isDesktop,
    isCorner,
    isReadOnlyDirectMessage,
    openingRasters.messageIds,
  ]);

  const pendingMessageContext = useCallback((item: ChatDisplayMessage) => {
    const preceding = visibleMessages.at(-1);
    const pair = preceding ? [preceding, item] : [item];
    return {
      immediatelyPrecedingMessage: preceding,
      continued: continuedSpeakerIds(pair.map(message => ({
        id: message.id,
        speaker: ledgerSpeakerKey(message, knownAgentPubkeys),
        isMachine: message.isAgentActivity,
        hasReplyReference: Boolean(message.replyToId),
      }))).has(item.id),
    };
  }, [knownAgentPubkeys, visibleMessages]);

  const renderItem = useRoomMessageRenderItem({
    render: renderMessage,
    presentationForMessage,
    pendingContext: pendingMessageContext,
    continuedIds: continuedAttributionIds,
    precedingMessageById: immediatelyPrecedingVisibleMessageById,
    messageById: visibleMessageById,
    firstNewMessageId,
    arrivalFlashMessageId,
    sourceLandingFlashMessageId,
  });
  return [
    renderItem,
  ];
}
