import { useEffect, useRef, useCallback, useMemo } from 'react';
import { cancelScheduledAnimationFrame, scheduleAnimationFrame } from '@/buzz/host-scheduler';
import { answerPrefillCandidate, planAnswerPrefill, type ComposerPrefill, type ComposerPrefillPlan } from '@/buzz/composer-prefill';
import { visibleTranscriptWindow } from '@/buzz/transcript-presentation';
import { newestTranscriptRowId } from '@/buzz/room-new-message-boundary';
import { useNewMessageControl } from '@/buzz/use-new-message-control';
import { useDesktopUnderfillHistory, usePhoneUnderfillHistory } from '@/buzz/phone-underfill-history';
import { TAIL_PIN_THRESHOLD } from './chat-surface-values';
import type { useChatTranscriptHistory } from './useChatTranscriptHistory';
import type { useChatScrollState } from './useChatScrollState';
import type { useChatRoomPresentation } from './useChatRoomPresentation';
import type { useChatTranscriptProjection } from './useChatTranscriptProjection';
import type { useChatRoomSession } from './useChatRoomSession';
import type { useChatDesktopLayout } from './useChatDesktopLayout';
import type { useChatRoster } from './useChatRoster';
import type { useChatActionState } from './useChatActionState';
import type { useChatRoute } from './useChatRoute';
import type { useChatComposerRefs } from './useChatComposerRefs';
import type { useChatComposerDraft } from './useChatComposerDraft';

type Props = Pick<ReturnType<typeof useChatTranscriptHistory>, 'anchoredSegmentActive' | 'foldedMessages' | 'arrivalMessages' | 'unreadLine' | 'transcriptArrivalObservation'> &
  Pick<ReturnType<typeof useChatScrollState>, 'scrollController'> &
  Pick<ReturnType<typeof useChatRoomPresentation>, 'fillTranscript' | 'transcriptFillStatus' | 'visibleMessageCount' | 'viewerIsAgent'> &
  Pick<ReturnType<typeof useChatTranscriptProjection>, 'desktopTranscript' | 'transcriptMessages' | 'visibleMessages'> &
  Pick<ReturnType<typeof useChatRoomSession>, 'roomClient' | 'userPubkey' | 'roomSurface'> &
  Pick<ReturnType<typeof useChatDesktopLayout>, 'cacheViewerPubkey' | 'isCorner'> &
  Pick<ReturnType<typeof useChatRoster>, 'agentByPubkey'> &
  Pick<ReturnType<typeof useChatActionState>, 'isDirectMessage'> &
  Pick<ReturnType<typeof useChatRoute>, 'decodedId'> &
  Pick<ReturnType<typeof useChatComposerRefs>, 'selectedAgentMentionsRef' | 'selectedMentionsRef' | 'inputTextRef'> &
  Pick<ReturnType<typeof useChatComposerDraft>, 'setInputSelection'> &
  {
  setInputText: (update: string | ((previous: string) => string)) => void;
};

export function useChatTranscriptWindow({
  anchoredSegmentActive, scrollController, fillTranscript, foldedMessages, desktopTranscript, transcriptMessages, roomClient, cacheViewerPubkey, transcriptFillStatus, visibleMessageCount, visibleMessages, viewerIsAgent, userPubkey, agentByPubkey, isDirectMessage, decodedId, roomSurface, selectedAgentMentionsRef, selectedMentionsRef, inputTextRef, setInputText, setInputSelection, arrivalMessages, unreadLine, transcriptArrivalObservation, isCorner,
}: Props) {

  // A detached window fills with newer rows only once a pending landing has
  // landed, so the rows it measured stay where they are. It fills one page
  // per content size the list reports: the window turns idle before the list
  // measures the page it added, and a check in between reads the old short
  // height and would walk the window to the tail.
  const detachedFillMeasuredRef = useRef(true);

  const fillShortTranscript = useCallback(() => {
    if (anchoredSegmentActive) {
      if (scrollController.isLanding() || !detachedFillMeasuredRef.current) return;
      detachedFillMeasuredRef.current = false;
    }
    fillTranscript(visibleTranscriptWindow(foldedMessages, Number.MAX_SAFE_INTEGER).length);
  }, [anchoredSegmentActive, fillTranscript, foldedMessages, scrollController]);

  // Track the phone list's latest reported content height and chronological scroll offset.
  const phoneContentHeightRef = useRef(0);

  const phoneScrollOffsetRef = useRef(0);

  const phoneListHeightRef = useRef(0);

  // The fill waits for the Room connection: the store drops a page request
  // made without one, and nothing else would re-check a short saved copy.
  const phoneUnderfill = usePhoneUnderfillHistory({
    enabled:
      !desktopTranscript &&
      transcriptMessages.length > 0 &&
      Boolean(roomClient) &&
      Boolean(cacheViewerPubkey),
    status: transcriptFillStatus,
    historyRevision: visibleMessageCount,
    threshold: TAIL_PIN_THRESHOLD,
    fill: fillShortTranscript,
  });

  // A page that folds into rows already shown changes no height, so no size
  // report reopens the detached fill. Two frames after the window's rows
  // change, the list has reported any new height; without one, the height it
  // holds is current, so the fill checks it again.
  const observeUnderfillContentHeight = phoneUnderfill.observeContentHeight;

  useEffect(() => {
    if (desktopTranscript || !anchoredSegmentActive || detachedFillMeasuredRef.current) return;
    let second: number | false = false;
    const first = scheduleAnimationFrame(() => {
      second = scheduleAnimationFrame(() => {
        if (detachedFillMeasuredRef.current || phoneContentHeightRef.current <= 0) return;
        detachedFillMeasuredRef.current = true;
        observeUnderfillContentHeight(phoneContentHeightRef.current);
      });
    });
    return () => {
      if (first !== false) cancelScheduledAnimationFrame(first);
      if (second !== false) cancelScheduledAnimationFrame(second);
    };
  }, [anchoredSegmentActive, desktopTranscript, observeUnderfillContentHeight, transcriptMessages]);

  // The read cursor ranks rows by index to decide which is newest, so it reads
  // the chronological order for the same reason the jump control does: on the
  // phone `transcriptMessages` IS the reversed list, and ranking that array
  // picks the oldest visible row and reads a scroll back up as progress.
  const chronologicalMessagesRef = useRef(visibleMessages);

  chronologicalMessagesRef.current = visibleMessages;

  // The composer offers an agent's handle as visible, deletable text: on a
  // quote-reply, and when the newest message is that agent's answer to the
  // viewer, or before a first message to a sole agent member. Each candidate
  // is offered once (`buzz/composer-prefill.ts`).
  const composerPrefillRef = useRef<ComposerPrefill | null>(null);

  const offeredPrefillsRef = useRef(new Set<string>());

  const answerPrefill = useMemo(
    () =>
      viewerIsAgent || anchoredSegmentActive
        ? undefined
        : answerPrefillCandidate(
            visibleMessages,
            userPubkey,
            (message) =>
              message.authorIdentity?.handle ??
              (message.pubkey ? agentByPubkey.get(message.pubkey)?.handle : undefined),
            isDirectMessage ? undefined : {
              roomId: decodedId,
              agents: roomSurface?.members
                .filter((member) => member.identity.kind === 'agent')
                .map((member) => member.identity) ?? [],
              viewerIsAgent,
              humanCount: roomSurface?.members.filter((member) => member.identity.kind === 'human').length ?? 0,
            },
          ),
    [agentByPubkey, anchoredSegmentActive, decodedId, isDirectMessage, roomSurface?.members, userPubkey, viewerIsAgent, visibleMessages],
  );

  const answerPrefillRef = useRef(answerPrefill);

  answerPrefillRef.current = answerPrefill;

  const applyComposerPrefill = useCallback(
    (plan: ComposerPrefillPlan, agent?: { handle: string; pubkey: string }) => {
      if (plan.kind === 'keep') return;
      const text = plan.kind === 'fill' ? plan.text : '';
      composerPrefillRef.current = plan.kind === 'fill' ? plan.prefill : null;
      if (plan.kind === 'fill' && agent) {
        const handle = agent.handle.replace(/^@/, '');
        selectedAgentMentionsRef.current.set(handle, agent.pubkey);
        selectedMentionsRef.current.set(handle, agent.pubkey);
      }
      inputTextRef.current = text;
      setInputText(text);
      setInputSelection({ start: text.length, end: text.length });
    },
    [setInputText],
  );

  useEffect(() => {
    const candidate = answerPrefillRef.current;
    const plan = planAnswerPrefill({
      draft: inputTextRef.current,
      prefill: composerPrefillRef.current,
      candidate,
      offered: offeredPrefillsRef.current,
    });
    if (plan.kind === 'fill' && candidate) offeredPrefillsRef.current.add(candidate.sourceMessageId);
    applyComposerPrefill(plan, candidate);
  }, [answerPrefill?.sourceMessageId, applyComposerPrefill]);

  // The row the jump control exists to reach. Read from the chronological
  // order so the inverted phone list and the desktop list name the same row.
  const newestTranscriptMessageId = newestTranscriptRowId(visibleMessages);

  const newestArrivalMessageId = anchoredSegmentActive
    ? newestTranscriptRowId(arrivalMessages)
    : newestTranscriptMessageId;

  // Rooms use the unread divider and queue; corners use only the viewport-
  // driven jump control (`buzz/use-new-message-control.ts`).
  // The divider answers one question: where the reader's unread run began when
  // they opened this Room. The server's cursor owns that line until the newest
  // row is visible; a message arriving while the reader is in history belongs
  // to the control, not to that line. Binding the divider to the live queue
  // instead dragged it off the unread run and pinned it to whichever row had
  // just landed, which is the divider readers watched appear at the newest
  // message out of nowhere.
  const {
    discVisible: newestJumpDiscShown,
    badgeCount: newMessageBadgeCount,
    hasObservedVisibility: newMessageHasObservedVisibility,
    observeVisibleMessages,
    observeTailPinned,
  } = useNewMessageControl({
    unreadLine,
    roomId: decodedId,
    queueableMessages: arrivalMessages,
    arrivingIds: transcriptArrivalObservation.arrivingIds,
    newestMessageId: newestArrivalMessageId,
    isPinnedToTail: () => !anchoredSegmentActive && scrollController.isPinnedToTail(),
  });

  // The desktop transcript's real scroll container and content node — a
  // plain scrollable View over real DOM (`shouldFollowDesktopTail` in
  // `buzz/room-scroll-follow.ts`), not React Native Web's FlatList/
  // VirtualizedList, whose own provisional layout accounting is the root
  // cause the append-overlap investigation traces eight prior scroll-
  // timing patches back to.
  const desktopScrollNodeRef = useRef<HTMLElement | null>(null);

  const desktopContentNodeRef = useRef<HTMLElement | null>(null);

  const desktopContentObserverRef = useRef<ResizeObserver | null>(null);

  // A newest page made entirely of folded events can occupy just one row.
  // Recheck pages that fold into the same row without changing its height.
  useDesktopUnderfillHistory({
    enabled: desktopTranscript && !anchoredSegmentActive && transcriptMessages.length > 0 &&
      Boolean(roomClient) && Boolean(cacheViewerPubkey),
    status: transcriptFillStatus,
    historyRevision: visibleMessageCount,
    scrollNode: desktopScrollNodeRef,
    contentNode: desktopContentNodeRef,
    threshold: TAIL_PIN_THRESHOLD,
    fill: fillShortTranscript,
  });
  return {
    desktopScrollNodeRef, phoneContentHeightRef, phoneScrollOffsetRef, phoneListHeightRef, observeVisibleMessages, chronologicalMessagesRef, newMessageHasObservedVisibility, newestTranscriptMessageId, desktopContentObserverRef, desktopContentNodeRef, observeTailPinned, applyComposerPrefill, composerPrefillRef, phoneUnderfill, detachedFillMeasuredRef, newMessageBadgeCount, newestJumpDiscShown,
  };
}
