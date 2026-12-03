import { useCallback, useEffect, useRef, useState } from 'react';
import { Platform, type View } from 'react-native';

type Measurable = { measureInWindow?(callback: (x: number, y: number, width: number, height: number) => void): void };

/** The phone transcript's position store: an inverted list, so offset 0 is the newest message. */
type TranscriptPositions = {
    subscribe(listener: () => void): () => void;
    getSnapshot(): { metrics: { offset: number; contentHeight: number; viewportHeight: number } | null; travel: number };
};

/**
 * How far the reader must move against the header's current state before it
 * changes. Small reverse moves during a fling, and offset jumps of a few points
 * from row measurement, leave it alone.
 */
export const HEADER_SCROLL_THRESHOLD = 8;

/**
 * Whether the full header shows after the reader moved from `from` to `to`,
 * both coordinates increasing toward older messages. A move toward older messages
 * shows it; a move toward newer messages hides it. Ignore moves within the threshold.
 */
export function headerRevealAfterScroll(revealed: boolean, from: number | null, to: number): boolean {
    if (from !== null && Math.abs(to - from) > HEADER_SCROLL_THRESHOLD) return to > from;
    return revealed;
}

/**
 * Whether a thread's title block has scrolled away under its header (header B),
 * and whether the full header shows under the bar while it is away: the
 * block's window frame is compared with the header on layout. Phone scrolls
 * arrive through the transcript's position store; web (and the desktop
 * transcript) scrolls are caught at the window in the capture phase. No timer,
 * no polling.
 */
export function useTitleBlockVisibility(enabled: boolean, positions?: TranscriptPositions) {
    const blockRef = useRef<View | null>(null);
    const barRef = useRef<View | null>(null);
    // Where the reader last turned, or how far they have gone since, in the
    // direction the header already follows.
    const turn = useRef<number | null>(null);
    const lastTravel = useRef<number | null>(null);
    const [collapsed, setCollapsed] = useState(false);
    const [revealed, setRevealed] = useState(false);
    const collapsedRef = useRef(false);
    const revealedRef = useRef(false);

    // Scroll frames update refs; React only sees an actual visibility change.
    const reveal = useCallback((shown: boolean) => {
        if (shown === revealedRef.current) return;
        revealedRef.current = shown;
        setRevealed(shown);
    }, []);

    const collapseAt = useRef<number | null>(null);
    const setAway = useCallback((away: boolean) => {
        if (away !== collapsedRef.current) {
            collapsedRef.current = away;
            setCollapsed(away);
        }
        if (!away) reveal(false);
    }, [reveal]);

    // Layout calibrates the title's bottom edge against the bar. Scroll frames
    // then need only the chronological offset (the position store tracks tail distance).
    const measure = useCallback(() => {
        if (!enabled) return;
        const bar = barRef.current as unknown as Measurable | null;
        const block = blockRef.current as unknown as Measurable | null;
        bar?.measureInWindow?.((_bx, barY, _bw, barHeight) => {
            block?.measureInWindow?.((_x, y, _width, height) => {
                const gap = y + height - barY - barHeight;
                if (!Number.isFinite(gap)) return;
                const metrics = positions?.getSnapshot().metrics;
                collapseAt.current = metrics
                    ? metrics.contentHeight - metrics.viewportHeight - metrics.offset + gap
                    : height + 16;
                setAway(gap <= 0);
            });
        });
    }, [enabled, positions, setAway]);

    const observeDistance = useCallback((distance: number) => {
        const from = turn.current;
        const shown = revealedRef.current;
        // Moving the way the header already follows only extends the run.
        if (from === null || (shown ? distance >= from : distance <= from)) {
            turn.current = distance;
            return;
        }
        const next = headerRevealAfterScroll(shown, from, distance);
        if (next === shown) return;
        turn.current = distance;
        reveal(collapsedRef.current && next);
    }, [reveal]);

    useEffect(() => {
        if (!enabled) return;
        const stops: (() => void)[] = [];
        if (positions) {
            stops.push(positions.subscribe(() => {
                const { metrics, travel } = positions.getSnapshot();
                if (!metrics) return;
                if (collapseAt.current !== null) setAway(metrics.contentHeight - metrics.viewportHeight - metrics.offset >= collapseAt.current);
                // Direction comes from the reader's own travel: it leaves out
                // native anchoring and frames where the list's geometry changed,
                // such as the full header resizing the viewport, and keeps
                // subpixel steps adding up.
                const step = lastTravel.current === null ? 0 : travel - lastTravel.current;
                lastTravel.current = travel;
                if (step !== 0 || turn.current === null) observeDistance(travel);
            }));
        }
        if (Platform.OS === 'web' && typeof window !== 'undefined') {
            const onWindowScroll = (event: Event) => {
                // The desktop transcript is a plain scroll view with the newest
                // message at its foot; it does not feed the position store.
                const node = event.target as HTMLElement | null;
                if (!positions?.getSnapshot().metrics && node?.getAttribute?.('data-testid') === 'chat-messages') {
                    if (collapseAt.current !== null) setAway(node.scrollTop >= collapseAt.current);
                    // Only the offset carries direction. Revealing the header
                    // resizes the viewport; history arrivals change content height.
                    observeDistance(-node.scrollTop);
                }
            };
            window.addEventListener('scroll', onWindowScroll, true);
            stops.push(() => window.removeEventListener('scroll', onWindowScroll, true));
        }
        return () => stops.forEach((stop) => stop());
    }, [enabled, measure, observeDistance, positions, setAway]);

    const expand = useCallback(() => reveal(true), [reveal]);

    return {
        blockRef, barRef, onBlockLayout: measure, onBarLayout: measure, expand,
        collapsed: enabled && collapsed,
        /** The full header shows under the bar: the block is away and the reader asked for it. */
        expanded: enabled && collapsed && revealed,
    };
}
