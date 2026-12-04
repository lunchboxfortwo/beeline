import type React from 'react';
import type { MessageSendState } from '@/buzz/message-outbox';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import type { ChannelReferenceTarget } from '@/buzz/channel-reference';
import type { MessageReplyDisplayTarget } from '@/buzz/message-reply';
import type { PillIdentityResolver } from '@/components/buzz/TranscriptPills';
import type { MessageReactionEmoji } from '@beeline/api-contract/phone';
import type { ChatRoomOwner } from './useChatRoomOwner';
import type { ChatWindowOwner } from './useChatWindowOwner';

/** The Room state a transcript row reads. */
export type MessageRowRoom = Pick<
  ChatRoomOwner,
  | 'decodedId' | 'activeCommunityId' | 'cacheViewerPubkey' | 'desktopExperience' | 'isDesktop'
  | 'isCorner' | 'isDirectMessage' | 'isReadOnlyDirectMessage' | 'isArchived'
  | 'viewerIsAgent' | 'canManageWorkspace' | 'channelReferenceIndex' | 'channelReferenceKey'
  | 'roomRepository' | 'hintMessageIds' | 'outbox' | 'permissionActionId' | 'grantActionId'
  | 'choiceActionId' | 'connectorOfferActionId' | 'appSignInActionId' | 'targetBranchActionId'
  | 'targetBranchNotice' | 'setConnectorOfferActionId' | 'setAppSignInActionId'
  | 'setTargetBranchActionId' | 'openCorner' | 'openWorkbench' | 'continueConnectorOffer'
  | 'handleAcceptConnectorOffer' | 'handleGrantDecision' | 'handleOpenProfile'
  | 'handleCopyLedgerMessage' | 'handleOpenGitHubEvent' | 'handleOpenSystemIdentity'
>;

/** The window state a transcript row reads. */
export type MessageRowWindow = Pick<
  ChatWindowOwner,
  | 'roomName' | 'roomParticipants' | 'participantsHydrated' | 'agentByPubkey'
  | 'personProfileByPubkey' | 'agentProfileModelByPubkey' | 'speakerRoleByPubkey'
  | 'bylineOpeners' | 'answerByMessageId' | 'visibleMessageById' | 'openCurrentBrief'
  | 'handleOpenCode' | 'handleOpenMessageSource' | 'dismissComposerKeyboard'
>;

/** The row actions the composer owner supplies. */
export type MessageRowActions = {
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

/** Everything a row draws from outside its own message. */
export type MessageRowEnv = { room: MessageRowRoom; win: MessageRowWindow; ex: MessageRowActions };

export type RoomMessagePresentation = {
  /** Width-class changes must cross the memo boundary to repaint row controls. */
  desktopLayout?: boolean;
  sendState?: MessageSendState;
  sendFailureIds?: readonly string[];
  firstBylineOfDay?: boolean;
  untaggedHint?: boolean;
  deliveryFailed?: boolean;
  cornerProposalAnswer?: { decision: 'open' | 'cancel' | null; handle: string } | null;
  cornerProposalAction?: 'open' | 'cancel' | null;
  /** Live card inputs. Only the row that paints from a value receives it. */
  permissionActionId?: string | null;
  grantActionId?: string | null;
  choiceActionId?: string | null;
  connectorOfferActionId?: string | null;
  appSignInActionId?: string | null;
  targetBranchActionId?: string | null;
  targetBranchNotice?: string | null;
  targetBranch?: string;
  canManageWorkspace?: boolean;
  viewerIsAgent?: boolean;
  /**
   * Roster paint for this row. Each value is a primitive so a change to some
   * other participant does not redraw this row.
   */
  participantsHydrated?: boolean;
  personName?: string;
  personAvatar?: string;
  personFace?: string;
  personHandle?: string;
  agentPubkey?: string;
  agentName?: string;
  agentAvatar?: string;
  agentFace?: string;
  agentHandle?: string;
  /** Workspace profile model. The byline prints it as the speaker's role. */
  agentModel?: string;
  /** Room membership role for this row's speaker. */
  speakerRole?: string;
  /**
   * `pubkey\0handle` lines for mentions and command recipients this row
   * paints. A handle that this text does not use stays out of the string.
   */
  mentionHandles?: string;
  replyAuthorName?: string;
  replyAuthorHandle?: string;
  /** Room and corner names this transcript can turn into links. */
  channelReferenceKey?: string;
  /**
   * The Room was archived after this row was cached. Only a row that paints
   * a proposal or a corner swipe receives it, so other rows stay mounted.
   */
  roomArchived?: boolean;
  /** This row's swipe-to-corner action. Absent when the row never offers one. */
  cornerSwipeEnabled?: boolean;
  /** This row's proposal choices accept a tap. Absent when the row is not a proposal. */
  cornerProposalEnabled?: boolean;
};

export type RoomMessageRenderContext = RoomMessagePresentation & {
  landingMessageId?: string;
  continued: boolean;
  immediatelyPrecedingMessage?: ChatDisplayMessage;
  referencedMessage?: ChatDisplayMessage;
};

export type RoomMessageRenderer = (
  item: ChatDisplayMessage,
  context: RoomMessageRenderContext,
) => React.ReactNode;
