import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChatDisplayMessage } from './room-view-presentation';
import {
  EMPTY_NEW_MESSAGE_QUEUE,
  acknowledgeNewMessageQueue,
  messageContainsBoundary,
  newMessageBadgeCount,
  newestJumpDiscVisible,
  queueIncomingMessages,
  type NewMessageQueue,
} from './room-new-message-boundary';
export function useNewMessageControl({
  roomId,
  queueableMessages,
  arrivingIds,
  newestMessageId,
  isPinnedToTail,
  enabled = true,
}: {
  roomId: string;
  /** Rows exactly as the list renders them, so a fold is queued by its host. */
  queueableMessages: readonly ChatDisplayMessage[];
  arrivingIds: ReadonlySet<string>;
  newestMessageId: string | null;
  /** Tail distance, also used to suppress a stale jump disc at the visible end. */
  isPinnedToTail: () => boolean;
  /** Room unread state is disabled in corners; only the tail chevron remains. */
  enabled?: boolean;
}): {
  /** True once the list has reported what is on screen at least once. */
  hasObservedVisibility: boolean;
  queue: NewMessageQueue;
  /** The jump disc: shown for as long as the newest row is off screen. */
  discVisible: boolean;
  /** What the disc's badge reads, or 0 for no badge. */
  badgeCount: number;
  observeVisibleMessages: (visible: readonly ChatDisplayMessage[]) => void;
  /** The list's scroll handler reports tail distance. */
  observeTailPinned: (pinned: boolean) => void;
  settleQueueAtBoundary: (boundaryId: string) => void;
} {
  const [queue, setQueue] = useState<NewMessageQueue>(EMPTY_NEW_MESSAGE_QUEUE);
  // Any visible pixel of the newest row, as the list's own viewability pass
  // reports it. False until that pass has run, which is why the disc waits on
  // `hasObservedVisibility`: it now shows without a queue behind it, so an
  // unanswered viewport would flash one over every Room at open.
  const [newestMessageVisible, setNewestMessageVisible] = useState(false);
  const [hasObservedVisibility, setHasObservedVisibility] = useState(false);
  // Tail position is state so a scroll or Android keyboard resize that leaves
  // the viewable set unchanged still redraws the chevron.
  const [tailPinned, setTailPinned] = useState<boolean | null>(null);
  const visibleMessagesRef = useRef<readonly ChatDisplayMessage[]>([]);
  const newestMessageIdRef = useRef(newestMessageId);
  newestMessageIdRef.current = newestMessageId;
  const isPinnedToTailRef = useRef(isPinnedToTail);
  isPinnedToTailRef.current = isPinnedToTail;

  useEffect(() => {
    setQueue(EMPTY_NEW_MESSAGE_QUEUE);
    setNewestMessageVisible(false);
    setHasObservedVisibility(false);
    setTailPinned(null);
    visibleMessagesRef.current = [];
  }, [roomId, enabled]);

  useLayoutEffect(() => {
    if (!enabled || arrivingIds.size === 0) return;
    setQueue((current) =>
      queueIncomingMessages(current, {
        messages: queueableMessages,
        arrivingIds,
        isPinnedToTail: isPinnedToTailRef.current(),
      }),
    );
  }, [arrivingIds, enabled, queueableMessages]);

  // A row arriving below the fold leaves the viewable set untouched, so the
  // list has no reason to run its viewability pass, and the last report —
  // taken while the row above was still the newest — would stand as if the
  // arrival were on screen. Re-ask the same question against that report
  // whenever the newest row changes: an arrival the reader cannot see answers
  // false and the control appears without waiting for a scroll that may never
  // come.
  useEffect(() => {
    setNewestMessageVisible(
      visibleMessagesRef.current.some((message) =>
        messageContainsBoundary(message, newestMessageIdRef.current),
      ),
    );
  }, [newestMessageId]);

  const observeVisibleMessages = useCallback(
    (visible: readonly ChatDisplayMessage[]) => {
      visibleMessagesRef.current = visible;
      const newestVisible = visible.some((message) =>
        messageContainsBoundary(message, newestMessageIdRef.current),
      );
      setNewestMessageVisible(newestVisible);
      setHasObservedVisibility(true);
      if (enabled && newestVisible && isPinnedToTailRef.current()) {
        setQueue(acknowledgeNewMessageQueue);
      }
    },
    [enabled],
  );

  const observeTailPinned = useCallback((pinned: boolean) => {
    setTailPinned(pinned);
  }, []);

  const settleQueueAtBoundary = useCallback(
    (boundaryId: string) => {
      if (!enabled) return;
      setQueue((current) =>
        current.boundaryId === boundaryId ? acknowledgeNewMessageQueue(current) : current,
      );
    },
    [enabled],
  );

  return {
    hasObservedVisibility,
    queue: enabled ? queue : EMPTY_NEW_MESSAGE_QUEUE,
    discVisible:
      newestJumpDiscVisible({
        newestMessageId,
        newestMessageVisible,
        hasObservedVisibility,
      }) &&
      // An inverted list can retain an older viewability report after the
      // keyboard resizes it back to offset zero, and a growing draft can
      // briefly push the newest row past FlashList's pre-scroll window while
      // the reader is still pinned at the tail. Fall back to isPinnedToTail()
      // before the first pin transition so an already-pinned Room never
      // flashes the jump control.
      !(tailPinned ?? isPinnedToTail()),
    badgeCount: enabled ? newMessageBadgeCount(queue, newestMessageVisible) : 0,
    observeVisibleMessages,
    observeTailPinned,
    settleQueueAtBoundary,
  };
}
