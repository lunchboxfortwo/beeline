import React from 'react';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { YStack } from 'tamagui';
import {
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withTiming,
} from 'react-native-reanimated';
import { Motion, T } from '@/ui/grammar';
import type { RoomTranscriptStore } from '@/buzz/room-transcript-store';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { messageContainsBoundary } from '@/buzz/room-new-message-boundary';
import { arrivalFlashTiming } from '@/buzz/room-arrival-flash';
import { ledgerDayCaption } from '@/buzz/message-dates';
import { canBeginReply } from '@/buzz/message-reply';
import { hasCardBody, isHiddenSystemLine, isPillMessage } from '@/buzz/transcript-pills';
import { AgentCardLine } from '@/components/buzz/AgentApprovalCard';
import {
  TranscriptCellPart,
  splitsTranscriptRow,
  transcriptRowPart,
  wrapsTranscriptRow,
} from '@/buzz/transcript-row-part';
import { withLedgerDayCaption } from '@/components/buzz/Ledger';
import { renderCardRow } from './MessageRow-card';
import { OrdinaryRow } from './MessageRow-ordinary';
import { SwipeToReply } from './MessageRow-swipe';
import { agentCommandTranscriptMessage } from './message-row-presentation';
import type {
  MessageRowEnv,
  RoomMessagePresentation,
  RoomMessageRenderContext,
  RoomMessageRenderer,
} from './message-row-types';

// Prose and gutter cards split their day caption and byline into a list row
// of their own. Live drafts and agent activity draw whole.
splitsTranscriptRow<React.ComponentProps<typeof OrdinaryRow>>(OrdinaryRow,
  ({ message }) => !message.isAgentActivity && !message.isAgentDraft);
splitsTranscriptRow<React.ComponentProps<typeof AgentCardLine>>(AgentCardLine, ({ gutter }) => Boolean(gutter));
wrapsTranscriptRow(SwipeToReply);

/** How a row draws its message. */
export type MessageRowKind = 'hidden' | 'pill' | 'card' | 'archived' | 'ordinary';

export function messageRowKind(item: ChatDisplayMessage): MessageRowKind {
  if (item.corner || isHiddenSystemLine(item)) return 'hidden';
  if (item.pillRun || isPillMessage(item)) return 'pill';
  if (hasCardBody(item) && (!item.choice || item.choice.mode === 'poll' || item.choice.runId)) return 'card';
  return item.isArchivedNotice ? 'archived' : 'ordinary';
}

function ArchivedNotice() {
  return (
    <YStack paddingVertical="2" marginBottom="4" alignSelf="center" maxWidth="90%">
      <T v="code" color="secondary" textAlign="center">
        □ THREAD ARCHIVED · READ-ONLY
      </T>
    </YStack>
  );
}

/**
 * One transcript message: a pill run, a card, the archived notice, or prose.
 * Pills, cards and card-shaped messages take the reply swipe here; prose owns
 * its own swipe.
 */
export function renderMessageRow(item: ChatDisplayMessage, ctx: RoomMessageRenderContext, env: MessageRowEnv): React.ReactNode {
  const kind = messageRowKind(item);
  if (kind === 'hidden') return null;
  const message = kind === 'ordinary' || kind === 'archived' ? agentCommandTranscriptMessage(item, env.win.roomParticipants) : item;
  const content = kind === 'pill' || kind === 'card'
    ? renderCardRow(item, ctx, env)
    : kind === 'archived'
      ? <ArchivedNotice />
      : <OrdinaryRow message={message} ctx={ctx} env={env} />;
  const ownsReplyGesture = kind === 'ordinary' && (message.presentation !== 'card' || message.choice?.mode === 'question');
  if (ownsReplyGesture || ctx.desktopLayout || env.room.isReadOnlyDirectMessage || !canBeginReply(message, env.room.decodedId)) {
    return content;
  }
  return (
    <SwipeToReply
      messageId={item.id}
      isDesktop={false}
      replyOnly
      onReply={() => env.ex.beginReply(message)}
      onLongPress={() => undefined}
      onReact={() => undefined}
      onForward={() => undefined}
    >
      {content}
    </SwipeToReply>
  );
}

type CellProps = RoomMessagePresentation & {
  item: ChatDisplayMessage;
  continued: boolean;
  immediatelyPrecedingMessage?: ChatDisplayMessage;
  referencedMessage?: ChatDisplayMessage;
  arrivalFlashing?: boolean;
  landingMessageId?: string;
};

type CellSource = React.RefObject<(item: ChatDisplayMessage) => CellProps>;

/**
 * One list row. It subscribes to its own presentation, so a Room change that
 * does not touch this message never redraws it; the memo keeps it mounted
 * when the list itself re-renders.
 */
const MessageRow = React.memo(function MessageRow({ store, item, latest, render }: {
  store: RoomTranscriptStore;
  item: ChatDisplayMessage;
  latest: CellSource;
  render: React.RefObject<RoomMessageRenderer>;
}) {
  // The store can notify between this render's commit and React swapping in
  // this render's selector, which costs one more render of this component.
  // The shallow-stable presentation keys the drawn row, so that render reuses
  // it and never calls the row body again.
  const itemRef = React.useRef(item);
  itemRef.current = item;
  const presentation = useStore(store, useShallow(() => latest.current(itemRef.current)));
  // The head row carries the day caption; the body row never does.
  const rowPart = React.useContext(TranscriptCellPart);
  return React.useMemo(() => {
    const { arrivalFlashing = false, landingMessageId, item: message, ...context } = presentation;
    const caption = rowPart === 'body' ? null
      : ledgerDayCaption(message.timestamp, context.immediatelyPrecedingMessage?.timestamp);
    const landing = Boolean(landingMessageId);
    return withLedgerDayCaption(
      <YStack>
        {/* At most one row flashes; its fill mounts under the row only while it plays. */}
        {arrivalFlashing || landing ? <ArrivalFlashFill key={message.id} tint={landing ? 'brass' : 'pointer'} /> : null}
        {transcriptRowPart(render.current(message, { landingMessageId, ...context }), rowPart)}
      </YStack>,
      caption,
    );
  }, [presentation, rowPart, render]);
});

export function useMessageRowRenderItem({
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
  // function in a ref so the row's memo can skip unchanged rows.
  const renderRef = React.useRef(render);
  renderRef.current = render;
  const cellProps = React.useCallback(
    (item: ChatDisplayMessage): CellProps => {
      const pending = !messageById.has(item.id) ? pendingContext?.(item) : undefined;
      return {
        ...presentationForMessage?.(item),
        item,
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
    <MessageRow store={store} item={item} latest={latest} render={renderRef} />, [store]);
}

/**
 * The arrival pointer: `highlight` (or, for a reader-initiated jump to one
 * exact message, the brass wash) laid UNDER the row, never around it, so
 * nothing about the row moves when it plays. One cycle — hold, then fade;
 * under reduce-motion the hold is the whole of it. Mounting is the trigger,
 * so a re-render, a refresh or a live arrival replays nothing.
 */
function ArrivalFlashFill({ tint }: { tint: 'pointer' | 'brass' }) {
  const fill = useSharedValue(0);
  // Read once: a setting toggled mid-flash cannot restart the pointer.
  const reduceMotionAtMount = React.useRef(useReducedMotion());

  React.useEffect(() => {
    const { holdMs, fadeMs } = arrivalFlashTiming(reduceMotionAtMount.current);
    fill.value = 1;
    fill.value = withDelay(holdMs, withTiming(0, { duration: fadeMs }), ReduceMotion.Never);
  }, [fill]);

  const groundStyle = useAnimatedStyle(() => ({ opacity: fill.value }));
  return (
    <Motion overlay pointerEvents="none" motion={groundStyle}>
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
