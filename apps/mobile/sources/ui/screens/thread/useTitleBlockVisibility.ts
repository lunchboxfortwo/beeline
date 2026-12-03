import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Platform, type View } from 'react-native';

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
export function useTitleBlockVisibility(enabled: boolean, positions?: TranscriptPositions, {
    deferInitialLayout = false,
    canShowInitialBlock,
    desktopViewport,
    isWebReaderScrolling,
}: {
    deferInitialLayout?: boolean;
    canShowInitialBlock?: () => boolean;
    desktopViewport?: RefObject<HTMLElement | null>;
    isWebReaderScrolling?: () => boolean;
} = {}) {
    const blockRef = useRef<View | null>(null);
    const barRef = useRef<View | null>(null);
    // Where the reader last turned, or how far they have gone since, in the
    // direction the header already follows.
    const turn = useRef<number | null>(null);
    const lastTravel = useRef<number | null>(null);
    const [collapsed, setCollapsed] = useState(true);
    const [revealed, setRevealed] = useState(false);
    const collapsedRef = useRef(true);
    const revealedRef = useRef(false);

    // Scroll frames update refs; React only sees an actual visibility change.
    const reveal = useCallback((shown: boolean) => {
        if (shown === revealedRef.current) return;
        revealedRef.current = shown;
        setRevealed(shown);
    }, []);

    const collapseAt = useRef<number | null>(null);
    const hasTranscriptLayout = useRef(false);
    const setAway = useCallback((away: boolean) => {
        if (away !== collapsedRef.current) {
            collapsedRef.current = away;
            setCollapsed(away);
        }
        if (!away) reveal(false);
    }, [reveal]);

    useLayoutEffect(() => {
        if (enabled) return;
        hasTranscriptLayout.current = false;
        collapseAt.current = null;
        turn.current = null;
        lastTravel.current = null;
        setAway(true);
        reveal(false);
    }, [enabled, reveal, setAway]);

    // The bar owns the title until the opening transcript has a measured position.
    // Later scroll frames need only the offset (the position store tracks tail distance).
    const measure = useCallback(() => {
        if (!enabled || (deferInitialLayout && !hasTranscriptLayout.current)) return;
        const bar = barRef.current;
        const block = blockRef.current;
        const webBlock = block as unknown as HTMLElement | null;
        const webBar = bar as unknown as HTMLElement | null;
        const viewport = Platform.OS === 'web' && (desktopViewport?.current ?? webBlock?.closest?.<HTMLElement>('[data-testid="chat-messages"]'));
        if (viewport && webBar?.getBoundingClientRect) {
            if (turn.current === null) turn.current = -viewport.scrollTop;
            // The virtual window can land at the tail without mounting its first item.
            if (!webBlock) {
                if (hasTranscriptLayout.current) setAway(true);
                return;
            }
            const gap = webBlock.getBoundingClientRect().bottom - webBar.getBoundingClientRect().bottom;
            collapseAt.current = viewport.scrollTop + gap;
            setAway(gap <= 0);
            return;
        }
        bar?.measureInWindow?.((_bx, barY, _bw, barHeight) => {
            block?.measureInWindow?.((_x, y, _width, height) => {
                if (block !== blockRef.current || bar !== barRef.current || height <= 0 || barHeight <= 0) return;
                const gap = y + height - barY - barHeight;
                if (!Number.isFinite(gap)) return;
                if (gap > 0 && collapseAt.current === null && deferInitialLayout && canShowInitialBlock?.() === false) return;
                const metrics = positions?.getSnapshot().metrics;
                collapseAt.current = metrics
                    ? metrics.contentHeight - metrics.viewportHeight - metrics.offset + gap
                    : height + 16;
                setAway(gap <= 0);
            });
        });
    }, [canShowInitialBlock, deferInitialLayout, desktopViewport, enabled, positions, setAway]);

    const onTranscriptLayout = useCallback(() => {
        if (!enabled) return;
        hasTranscriptLayout.current = true;
        if (collapseAt.current === null) measure();
    }, [enabled, measure]);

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
                if (collapseAt.current === null) {
                    measure();
                    return;
                }
                setAway(metrics.contentHeight - metrics.viewportHeight - metrics.offset >= collapseAt.current);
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
                const node = event.target as HTMLElement | null;
                if (node?.getAttribute?.('data-testid') === 'chat-messages' &&
                    (!desktopViewport || desktopViewport.current === node) && !positions?.getSnapshot().metrics &&
                    (collapseAt.current !== null || (desktopViewport && hasTranscriptLayout.current))) {
                    setAway(collapseAt.current === null || node.scrollTop >= collapseAt.current);
                    // Landing and anchor corrections move the viewport without a reader gesture.
                    if (isWebReaderScrolling?.() === false) turn.current = -node.scrollTop;
                    else observeDistance(-node.scrollTop);
                }
            };
            window.addEventListener('scroll', onWindowScroll, true);
            stops.push(() => window.removeEventListener('scroll', onWindowScroll, true));
        }
        return () => stops.forEach((stop) => stop());
    }, [desktopViewport, enabled, isWebReaderScrolling, measure, observeDistance, positions, setAway]);

    const expand = useCallback(() => {
        if (enabled && (collapseAt.current !== null || (desktopViewport && hasTranscriptLayout.current))) reveal(true);
    }, [desktopViewport, enabled, reveal]);

    return {
        blockRef, barRef, onBlockLayout: measure, onBarLayout: measure, onTranscriptLayout, expand,
        collapsed: !enabled || collapsed,
        /** The full header shows under the bar: the block is away and the reader asked for it. */
        expanded: enabled && collapsed && revealed,
    };
}
