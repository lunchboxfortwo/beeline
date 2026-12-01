import { useLayoutEffect, useRef } from 'react';

/**
 * The scroll rule for the transcript (2026-09): whenever a new message or live
 * card mutation arrives for the open Room or corner, the viewport follows only
 * while the reader is already at the newest end. Reading history is never
 * interrupted. Both transcripts render oldest to newest, so a cold open asks
 * for one tail scroll.
 *
 * `scrollFollowOnLayoutChange` follows a shrinking composer/keyboard footprint
 * on the web, where a send can make the list taller with no new row id.
 */
type ScrollFollowDecision = 'scroll' | 'hold';

export function scrollFollowOnArrival({
  previousNewestId,
  nextNewestId,
  isPinnedToTail,
  isUserDragging,
}: {
  /** Newest row id seen before this commit; null on a cold open. */
  previousNewestId: string | null;
  /** Newest row id in this commit; null when the transcript is empty. */
  nextNewestId: string | null;
  /** The reader was already at (or within the threshold of) the newest end. */
  isPinnedToTail: boolean;
  /** A drag (or its momentum) is in progress right now. */
  isUserDragging: boolean;
}): ScrollFollowDecision {
  // Nothing arrived (same newest row, or an emptied transcript).
  if (!nextNewestId || nextNewestId === previousNewestId) return 'hold';
  if (!isPinnedToTail) return 'hold';
  if (previousNewestId === null) return 'scroll';
  // Never fight the user's finger mid-drag.
  if (isUserDragging) return 'hold';
  return 'scroll';
}

/**
 * Decide during render, before React Native Web lays out the appended row and
 * can report the formerly pinned viewport as being above the new bottom.
 */
export function useScrollFollowOnArrival({
  newestId,
  isPinnedToTail,
  isUserDragging,
}: {
  newestId: string | null;
  isPinnedToTail: boolean;
  isUserDragging: boolean;
}): ScrollFollowDecision {
  const previousNewestIdRef = useRef<string | null>(null);
  const decision = scrollFollowOnArrival({
    previousNewestId: previousNewestIdRef.current,
    nextNewestId: newestId,
    isPinnedToTail,
    isUserDragging,
  });
  useLayoutEffect(() => {
    previousNewestIdRef.current = newestId;
  }, [newestId]);
  return decision;
}

export function scrollFollowOnLayoutChange({
  previousFootprint,
  nextFootprint,
  previousLayoutKey,
  nextLayoutKey,
  isPinnedToTail,
  isUserDragging,
}: {
  /** Composer height + keyboard height before this commit; null before the first measurement. */
  previousFootprint: number | null;
  /** Composer height + keyboard height in this commit. */
  nextFootprint: number;
  /** Fixed chrome rendered below the list before this commit. */
  previousLayoutKey?: string | null;
  /** Fixed chrome rendered below the list in this commit. */
  nextLayoutKey?: string;
  /** The reader was already at (or within the tail threshold of) the newest end. */
  isPinnedToTail: boolean;
  /** A drag (or its momentum) is in progress right now. */
  isUserDragging: boolean;
}): ScrollFollowDecision {
  // First measurement; nothing to compare against yet.
  if (previousFootprint === null) return 'hold';
  const fixedChromeChanged =
    previousLayoutKey != null && nextLayoutKey != null && previousLayoutKey !== nextLayoutKey;
  // A composer/keyboard shrink makes the viewport taller. Mounting or
  // unmounting either fixed status line changes it in the other direction.
  // Growth from opening the keyboard alone remains the browser's.
  if (nextFootprint >= previousFootprint && !fixedChromeChanged) return 'hold';
  // A reader who scrolled back to read history keeps their place.
  if (!isPinnedToTail) return 'hold';
  // Never fight the user's finger mid-drag.
  if (isUserDragging) return 'hold';
  return 'scroll';
}

/**
 * Capture the tail verdict during render, before the list lays out the new
 * footer height and reports the resulting offset; an effect would read the
 * pinned state after the offset already moved.
 */
export function useScrollFollowOnLayoutChange({
  footprint,
  layoutKey,
  isPinnedToTail,
  isUserDragging,
}: {
  footprint: number;
  layoutKey?: string;
  isPinnedToTail: boolean;
  isUserDragging: boolean;
}): ScrollFollowDecision {
  const previousFootprintRef = useRef<number | null>(null);
  const previousLayoutKeyRef = useRef<string | null>(null);
  const decision = scrollFollowOnLayoutChange({
    previousFootprint: previousFootprintRef.current,
    nextFootprint: footprint,
    previousLayoutKey: previousLayoutKeyRef.current,
    nextLayoutKey: layoutKey,
    isPinnedToTail,
    isUserDragging,
  });
  useLayoutEffect(() => {
    previousFootprintRef.current = footprint;
    previousLayoutKeyRef.current = layoutKey ?? null;
  }, [footprint, layoutKey]);
  return decision;
}

/**
 * Desktop tail-follow (2026-09, superseding eight prior scroll-timing
 * heuristics — see the append-overlap investigation): React Native
 * Web's `scrollToEnd`/`scrollToOffset`/`onContentSizeChange` report RN's own
 * provisional layout accounting, which can race the browser's real commit
 * and land the reader mid-list. The desktop transcript no longer asks RN Web
 * for any of that — it renders as a plain scrollable View over real DOM, and
 * the tail follow is one measured comparison: land only while the reader's
 * real scroll position is already within the pin threshold of the real
 * scrollHeight. No retry budget, no settle window, no held-offset guard —
 * a `ResizeObserver` on the content node re-checks this on every real layout
 * change (an appended row, streaming text, a late-loading image), and
 * `scrollTop` is native browser state, so a reader who scrolled away is
 * simply no longer pinned; there is nothing left to disarm.
 */
export function shouldFollowDesktopTail({
  isPinnedToTail,
  isUserDragging,
  hasLandingAnchor,
}: {
  isPinnedToTail: boolean;
  isUserDragging: boolean;
  /** A message anchor (notification, unread boundary) owns this landing. */
  hasLandingAnchor: boolean;
}): boolean {
  return isPinnedToTail && !isUserDragging && !hasLandingAnchor;
}
