import type { MessageSendState } from './message-outbox';
import React from 'react';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import type { RoomTranscriptStore } from './room-transcript-store';
import { YStack } from 'tamagui';
import {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withTiming,
} from 'react-native-reanimated';
import { Motion } from '@/ui/grammar';
import { parseCornerProposal } from './corner-proposal';
import type { ChatDisplayMessage } from './room-view-presentation';
import { messageContainsBoundary } from './room-new-message-boundary';
import { arrivalFlashTiming } from './room-arrival-flash';
import { ledgerDayCaption } from './message-dates';
import { withLedgerDayCaption } from '@/components/buzz/Ledger';
import { TranscriptCellPart, transcriptRowPart } from './transcript-row-part';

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
   * other participant does not redraw this row. `renderMessage` reads these
   * instead of the room-wide maps it closes over.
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
   * `pubkey\\0handle` lines for mentions and command recipients this row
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
    else if (run.length) { groups.set(run[run.length - 1], run); run = []; }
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
function skipsArchiveActions(item: ChatDisplayMessage): boolean {
  if (item.isArchivedNotice || item.isSystemNotice || item.durableFact) return true;
  if (item.voiceCall && !item.voiceCall.endedAt) return true;
  return (
    item.vaultSave != null ||
    item.roomUpdate != null ||
    item.writePermission != null ||
    item.grantRequest != null ||
    item.squireApproval != null ||
    item.computerSession != null ||
    item.onboarding != null ||
    item.choice != null ||
    item.appSignIn != null ||
    item.agentSignIn != null ||
    item.connectorOffer != null ||
    item.notificationLifecycleRun != null ||
    item.walletTx != null ||
    item.walletInsufficient != null ||
    item.walletDelegation != null ||
    item.targetBranchProposal != null ||
    item.corner != null ||
    item.githubEvent != null ||
    item.daemonFact != null
  );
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


export function useRoomMessageRenderItem({
  store,
  render,
  continuedIds,
  precedingMessageById,
  messageById,
  arrivalFlashMessageId = null,
  sourceLandingFlashMessageId = null,
  presentationForMessage,
  pendingContext,
}: {
  store: RoomTranscriptStore;
  render: RoomMessageRenderer;
  pendingContext?: (
    item: ChatDisplayMessage,
  ) => Pick<RoomMessageRenderContext, 'continued' | 'immediatelyPrecedingMessage'>;
  continuedIds: ReadonlySet<string>;
  precedingMessageById: ReadonlyMap<string, ChatDisplayMessage>;
  messageById: ReadonlyMap<string, ChatDisplayMessage>;
  /** The row a completed notification landing just put on screen, or null. */
  arrivalFlashMessageId?: string | null;
  /** The row a settled quote/forward/notification message-source jump just centered, or null. */
  sourceLandingFlashMessageId?: string | null;
  presentationForMessage?: (item: ChatDisplayMessage) => RoomMessagePresentation;
}) {
  // The row body closes over Room handlers. A fresh payload recreates that
  // function even when a cached row's text did not change. Keep the latest
  // function in a ref so the cell's memo can skip unchanged rows.
  const renderRef = React.useRef(render);
  renderRef.current = render;
  const stableRender = React.useCallback<RoomMessageRenderer>(
    (item, context) => renderRef.current(item, context),
    [],
  );
  const cellProps = React.useCallback(
    (item: ChatDisplayMessage) => {
      const pending = !messageById.has(item.id) ? pendingContext?.(item) : undefined;
      return {
        ...presentationForMessage?.(item),
        item,
        render: stableRender,
        continued: continuedIds.has(item.id) || Boolean(pending?.continued),
        immediatelyPrecedingMessage: precedingMessageById.get(item.id) ?? pending?.immediatelyPrecedingMessage,
        referencedMessage: item.replyToId ? messageById.get(item.replyToId) : undefined,
        arrivalFlashing: messageContainsBoundary(item, arrivalFlashMessageId),
        landingMessageId: messageContainsBoundary(item, sourceLandingFlashMessageId) ? sourceLandingFlashMessageId! : undefined,
      };
    },
    [
      arrivalFlashMessageId,
      continuedIds,
      messageById,
      precedingMessageById,
      presentationForMessage,
      pendingContext,
      stableRender,
      sourceLandingFlashMessageId,
    ],
  );
  // A newly mounted or recycled row needs the current render's inputs. Existing
  // rows check their own presentation when the owner's layout effect publishes it.
  const latest = React.useRef(cellProps);
  latest.current = cellProps;
  React.useLayoutEffect(() => {
    store.setState(state => ({ presentationRevision: state.presentationRevision + 1 }));
  }, [store, cellProps]);
  return React.useCallback(({ item }: { item: ChatDisplayMessage }) =>
    <SubscribedMessageCell store={store} item={item} latest={latest} />, [store]);
}

function SubscribedMessageCell({ store, item, latest }: {
  store: RoomTranscriptStore;
  item: ChatDisplayMessage;
  latest: React.RefObject<(item: ChatDisplayMessage) => React.ComponentProps<typeof RoomMessageCell>>;
}) {
  const props = useStore(store, useShallow(() => latest.current(item)));
  return <RoomMessageCell {...props} />;
}

/** Keep an unchanged FlatList row mounted when a live insertion updates its parent list. */
export const RoomMessageCell = React.memo(function RoomMessageCell({
  item,
  render,
  continued,
  immediatelyPrecedingMessage,
  referencedMessage,
  arrivalFlashing = false,
  landingMessageId,
  sourceLandingFlashing = Boolean(landingMessageId),
  firstBylineOfDay,
  untaggedHint,
  deliveryFailed,
  cornerProposalAnswer,
  cornerProposalAction,
  ...live
}: RoomMessagePresentation & {
  item: ChatDisplayMessage;
  render: RoomMessageRenderer;
  continued: boolean;
  immediatelyPrecedingMessage?: ChatDisplayMessage;
  referencedMessage?: ChatDisplayMessage;
  arrivalFlashing?: boolean;
  landingMessageId?: string;
  sourceLandingFlashing?: boolean;
}) {
  // The head row carries the day caption; the body row never does.
  const rowPart = React.useContext(TranscriptCellPart);
  const caption = rowPart === 'body' ? null
    : ledgerDayCaption(item.timestamp, immediatelyPrecedingMessage?.timestamp);
  return withLedgerDayCaption(
    <ArrivalFlashGround
      messageId={item.id}
      flashing={arrivalFlashing || sourceLandingFlashing}
      tint={sourceLandingFlashing ? 'brass' : 'pointer'}
    >
      {transcriptRowPart(render(item, {
        landingMessageId,
        continued,
        immediatelyPrecedingMessage,
        referencedMessage,
        firstBylineOfDay,
        untaggedHint,
        deliveryFailed,
        cornerProposalAnswer,
        cornerProposalAction,
        ...live,
      }), rowPart)}
    </ArrivalFlashGround>,
    caption,
  );
});

/** The ground's two shapes: the passive arrival pointer, and a reader reaching for one exact message. */
type FlashTint = 'pointer' | 'brass';

/**
 * The row's ground. At most one row in a transcript is ever flashing, so the
 * fill — and every animation hook that drives it — is mounted only for that
 * row. The slot stays in the tree as `null` the rest of the time, which keeps
 * the children at a stable position: swapping the wrapper itself in and out
 * would remount the message under it every time a pointer started or ended.
 */
function ArrivalFlashGround({
  messageId,
  children,
  flashing,
  tint = 'pointer',
}: {
  children: React.ReactNode;
  messageId: string;
  flashing: boolean;
  tint?: FlashTint;
}) {
  return (
    <YStack>
      {flashing ? <ArrivalFlashFill key={messageId} tint={tint} /> : null}
      {children}
    </YStack>
  );
}

/**
 * The arrival pointer: `bgHighlight` (or, for a reader-initiated jump to one
 * exact message, `brassWash` — the same token the ledger already uses for a
 * settling card, never a new color) laid UNDER the row, never around it, so
 * nothing about the row itself moves or re-lays-out when it plays. One cycle
 * — hold, then fade — and the fill is gone; under reduce-motion the hold is
 * the whole of it and the fill clears without animating.
 *
 * Mounting IS the trigger, and this only mounts for a landing, so a
 * re-render, a refresh or a live arrival replays nothing.
 */
function ArrivalFlashFill({ tint }: { tint: FlashTint }) {
  const fill = useSharedValue(0);
  // Read once: the cycle is decided when it starts, so a setting toggled
  // mid-flash cannot restart the pointer the reader is already watching.
  const reduceMotionAtMount = React.useRef(useReducedMotion());

  React.useEffect(() => {
    const { holdMs, fadeMs } = arrivalFlashTiming(reduceMotionAtMount.current);
    fill.value = 1;
    fill.value = withDelay(holdMs, withTiming(0, { duration: fadeMs }));
  }, [fill]);

  const groundStyle = useAnimatedStyle(() => ({ opacity: fill.value }));
  return (
    <Motion overlay pointerEvents="none" motion={groundStyle}>
      {/* Area, not stroke: the fill is the signal, and it sits behind the row's
          own content so the transcript's layout is untouched while it plays.
          A reader-initiated jump to one exact message reads as a brass wash,
          not the passive highlight arrival pointer. */}
      <YStack
        flex={1}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        pointerEvents="none"
        backgroundColor={tint === 'brass' ? 'needsYou' : 'highlight'}
        opacity={tint === 'brass' ? 0.28 : 1}
        testID="arrival-flash-ground"
      />
    </Motion>
  );
}
