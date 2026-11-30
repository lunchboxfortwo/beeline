import { useCallback, useEffect, useRef, useState } from 'react';
import { Platform, type View } from 'react-native';

type Measurable = { measureInWindow?(callback: (x: number, y: number, width: number, height: number) => void): void };

/** The phone transcript's position store: an inverted list, so offset 0 is the newest message. */
type TranscriptPositions = {
    subscribe(listener: () => void): () => void;
    getSnapshot(): { metrics: { offset: number; viewportHeight?: number } | null; position: number | null };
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
 * block's window frame is compared with the header's bottom edge, the full
 * header included, on layout and on every transcript scroll. Phone scrolls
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
    const lastPosition = useRef<number | null>(null);
    const lastViewport = useRef<number | null>(null);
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

    // The header and the block are measured together, so the full header's
    // own height never makes the block look back in view: revealing it pushes
    // the transcript, and the block with it, down by the same amount.
    const measure = useCallback(() => {
        if (!enabled) return;
        const bar = barRef.current as unknown as Measurable | null;
        const block = blockRef.current as unknown as Measurable | null;
        bar?.measureInWindow?.((_bx, barY, _bw, barHeight) => {
            if (!Number.isFinite(barY) || !Number.isFinite(barHeight)) return;
            block?.measureInWindow?.((_x, y, _width, height) => {
                if (!Number.isFinite(y) || !Number.isFinite(height)) return;
                const away = y + height <= barY + barHeight;
                if (away !== collapsedRef.current) {
                    collapsedRef.current = away;
                    setCollapsed(away);
                }
                // Back in view, the block is the header again until the next scroll up.
                if (!away) reveal(false);
            });
        });
    }, [enabled, reveal]);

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
                measure();
                const { metrics, position } = positions.getSnapshot();
                if (!metrics) return;
                // Only the reader's own scroll moves `position`; native anchoring
                // moves the offset alone, and must not read as a scroll up. A
                // resized viewport (the full header showing or hiding) moves the
                // offset without the reader too.
                const viewport = metrics.viewportHeight ?? null;
                const resized = lastViewport.current !== null && viewport !== lastViewport.current;
                lastViewport.current = viewport;
                if (position === lastPosition.current || resized) {
                    lastPosition.current = position;
                    turn.current = metrics.offset;
                    return;
                }
                lastPosition.current = position;
                observeDistance(metrics.offset);
            }));
        }
        if (Platform.OS === 'web' && typeof window !== 'undefined') {
            const onWindowScroll = (event: Event) => {
                measure();
                // The desktop transcript is a plain scroll view with the newest
                // message at its foot; it does not feed the position store.
                const node = event.target as HTMLElement | null;
                if (!positions?.getSnapshot().metrics && node?.getAttribute?.('data-testid') === 'chat-messages')
                    // Only the offset carries direction. Revealing the header
                    // resizes the viewport; history arrivals change content height.
                    observeDistance(-node.scrollTop);
            };
            window.addEventListener('scroll', onWindowScroll, true);
            stops.push(() => window.removeEventListener('scroll', onWindowScroll, true));
        }
        return () => stops.forEach((stop) => stop());
    }, [enabled, measure, observeDistance, positions]);

    const expand = useCallback(() => reveal(true), [reveal]);

    return {
        blockRef, barRef, onBlockLayout: measure, onBarLayout: measure, expand,
        collapsed: enabled && collapsed,
        /** The full header shows under the bar: the block is away and the reader asked for it. */
        expanded: enabled && collapsed && revealed,
    };
}
