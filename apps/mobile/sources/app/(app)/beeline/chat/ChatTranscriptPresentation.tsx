import React from 'react';
import { YStack } from 'tamagui';
import type { PillIdentityResolver } from '@/components/buzz/TranscriptPills';
import type { AgentPresentation, ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { continuedSpeakerIds, ledgerSpeakerKey } from '@/buzz/ledger-attribution';
import {
  archiveActionPresentation,
  liveCardPresentation,
  messageRosterPresentation,
  type RoomMessagePresentation,
} from '@/buzz/room-message-cell';
import { SYSTEM_IDENTITY_PUBKEY } from '@/buzz/system-identity';
import {
  EmptyLedgerState,
  cornerNeedsStarter,
  type EmptyLedgerStarterPrompt,
} from '@/components/buzz/EmptyLedgerState';
import {
  RoomReviewerAutoMergeNotice,
  RoomReviewerSurfaceNotice,
} from '@/components/buzz/RoomReviewerActions';
import type { ChatRoomOwner } from './useChatRoomOwner';
import type { ChatWindowOwner } from './useChatWindowOwner';
import type { ChatPersonProfile } from './chat-roster';

export type MessagePresentationRoomSlice = Pick<
  ChatRoomOwner,
  | 'isDesktop'
  | 'isArchived'
  | 'isDirectMessage'
  | 'isCorner'
  | 'isReadOnlyDirectMessage'
  | 'viewerIsAgent'
  | 'canManageWorkspace'
  | 'hintMessageIds'
  | 'outbox'
  | 'permissionActionId'
  | 'grantActionId'
  | 'choiceActionId'
  | 'connectorOfferActionId'
  | 'appSignInActionId'
  | 'targetBranchActionId'
  | 'targetBranchNotice'
  | 'roomRepository'
  | 'channelReferenceKey'
>;

export type MessagePresentationWindowSlice = Pick<
  ChatWindowOwner,
  | 'bylineOpeners'
  | 'answerByMessageId'
  | 'participantsHydrated'
  | 'personProfileByPubkey'
  | 'agentByPubkey'
  | 'agentProfileModelByPubkey'
  | 'speakerRoleByPubkey'
  | 'roomParticipants'
  | 'visibleMessageById'
>;

export type EmptyLedgerRoomSlice = Pick<
  ChatRoomOwner,
  'roomSurface' | 'isCorner' | 'isDirectMessage' | 'viewerIsAgent' | 'canManageWorkspace' | 'roomRepository'
>;

export type EmptyLedgerWindowSlice = Pick<
  ChatWindowOwner,
  'transcriptMessages' | 'emptyLedgerVariant' | 'displayRoomName' | 'roomName' | 'firstRoomAgent'
>;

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

export function buildMessagePresentation(
  item: ChatDisplayMessage,
  room: MessagePresentationRoomSlice,
  win: MessagePresentationWindowSlice,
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
  room: EmptyLedgerRoomSlice,
  win: EmptyLedgerWindowSlice,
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
