import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Platform, type ScrollView } from 'react-native';
import { YStack } from 'tamagui';
import Animated, {
    scrollTo,
    useAnimatedProps,
    useAnimatedReaction,
    useAnimatedRef,
    useSharedValue,
} from 'react-native-reanimated';
import { useKeyboardHandler, useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import { transcriptKeyboardDismissMode } from '@/buzz/composer-keyboard';

/** Each platform owns keyboard dismissal natively: iOS tracks drags, Android drops on drag. */
export function chatKeyboardPlatform() {
    const os = Platform.OS;
    return {
        os,
        native: os !== 'web',
        interactiveDismiss: false,
        dismissMode: transcriptKeyboardDismissMode(os),
    };
}

/**
 * The transcript's scroll view: the library's chat scroll view pads the list
 * by the keyboard height less `offset`, the same lift the composer's sticky
 * view gets, so the newest message stays on the composer.
 */
export { KeyboardChatScrollView as ChatKeyboardScrollView } from 'react-native-keyboard-controller';

type AndroidScrollProps = Omit<ComponentProps<typeof Animated.ScrollView>, 'children'> & {
    children?: ReactNode;
    initialTailPinned?: boolean;
    subscribeTailPinned?: (listener: (pinned: boolean) => void) => () => void;
    subscribeTailGrowth?: (listener: (delta: number) => void) => () => void;
};

/**
 * Initial vertical offset for Android's tail-anchor sentinel, matching
 * FlashList's ScrollAnchor so `child.y + child.height > scrollY` always holds
 * regardless of transcript length.
 */
const TAIL_ANCHOR_ORIGIN = 1_000_000;

/**
 * Invisible monotonic tail sentinel placed as child 0 of Android's ScrollView
 * while the reader is at the tail. Fabric's MaintainVisibleScrollPositionHelper
 * tracks child 0 across mount transactions: advancing `top` by +Δh when a row
 * grows moves `scrollY` by +Δh before draw, while leaving `top` unchanged when
 * content shrinks avoids ReactScrollView.onLayoutChange + didMountItems
 * subtracting the shrink twice on Fabric.
 */
const TAIL_ANCHOR_PROPS = {
    position: 'absolute',
    left: 0,
    width: 1,
    height: 1,
    collapsable: false,
    pointerEvents: 'none',
} as const;

/**
 * Android's scroll view for the transcript. When a send lands while the
 * keyboard closes, Android keeps the scroll offset the keyboard padding
 * allowed, and the rows sit above a blank band until the next layout. This
 * pulls the offset back to the end on every keyboard frame and whenever the
 * viewport or the content changes size, on the UI thread, and redraws the
 * view at that offset.
 * The keyboard height bounds the padding from above, so a reader scrolled up
 * in history never moves.
 */
export const AndroidChatScrollView = forwardRef<ScrollView, AndroidScrollProps>(
    function AndroidChatScrollView(
        {
            animatedProps,
            onContentSizeChange,
            onLayout,
            initialTailPinned,
            subscribeTailPinned,
            subscribeTailGrowth,
            children,
            ...props
        },
        ref,
    ) {
        const [tailAnchor, setTailAnchor] = useState(() => ({
            pinned: initialTailPinned ?? false,
            top: TAIL_ANCHOR_ORIGIN,
        }));
        const tailPinnedRef = useRef(initialTailPinned ?? false);
        const lastReportedContentRef = useRef(0);
        const pendingTailGrowthRef = useRef(0);
        const { height } = useReanimatedKeyboardAnimation();
        const scroll = useAnimatedRef<Animated.ScrollView>();
        useImperativeHandle(ref, () => scroll.current as unknown as ScrollView, [scroll]);
        const offsetY = useSharedValue(0);
        const content = useSharedValue(0);
        const viewport = useSharedValue(0);
        const clamped = useSharedValue(0);
        useEffect(() => {
            if (!subscribeTailPinned) return;
            return subscribeTailPinned((pinned) => {
                tailPinnedRef.current = pinned;
                if (!pinned) {
                    pendingTailGrowthRef.current = 0;
                    if (lastReportedContentRef.current > 0) content.value = lastReportedContentRef.current;
                }
                // Only reset the sentinel when mounting/unmounting it; a
                // repeated pinned=true notification (e.g. toNewest() on send)
                // must never move an already-mounted anchor backward.
                setTailAnchor((prev) => (prev.pinned === pinned ? prev : { pinned, top: TAIL_ANCHOR_ORIGIN }));
            });
        }, [subscribeTailPinned, content]);
        useEffect(() => {
            if (!subscribeTailGrowth) return;
            return subscribeTailGrowth((delta) => {
                if (delta > 0 && tailPinnedRef.current) {
                    // Advance the Reanimated content bound before Fabric mounts
                    // the sentinel shift so clamp() cannot yank offsetY backward
                    // against a stale content.value while the keyboard is open.
                    pendingTailGrowthRef.current += delta;
                    if (lastReportedContentRef.current > 0) {
                        content.value = lastReportedContentRef.current + pendingTailGrowthRef.current;
                    }
                    setTailAnchor((prev) => (prev.pinned ? { ...prev, top: prev.top + delta } : prev));
                }
            });
        }, [subscribeTailGrowth, content]);
        const clamp = (keyboard: number) => {
            'worklet';
            if (content.value <= 0 || viewport.value <= 0) return;
            const end = Math.max(0, content.value - viewport.value + keyboard);
            if (offsetY.value > end + 0.5) {
                scrollTo(scroll, 0, end, false);
                clamped.value += 1;
            }
        };
        // Android can keep drawing the old offset after a clamp. Writing a
        // new non-positive fading-edge length (which keeps fades off) makes
        // the native view redraw at the current offset on the same frame.
        // Omit `content.value` here so streaming cell growth with the keyboard
        // closed does not trigger redundant native redraws; any clamp still
        // advances `clamped.value`.
        const redraw = useAnimatedProps(() => ({
            fadingEdgeLength: -(
                Math.round(Math.abs(height.value) * 100)
                + Math.round(viewport.value)
                + clamped.value
            ),
        }));
        // The composer can settle after the keyboard has finished, and a sent
        // row can land then too; both change the viewport or the content.
        useAnimatedReaction(
            () => [viewport.value, content.value] as const,
            (current, previous) => {
                if (previous) clamp(Math.abs(height.value));
            },
        );
        useKeyboardHandler({
            onMove: (event) => {
                'worklet';
                clamp(event.height);
            },
            onEnd: (event) => {
                'worklet';
                clamp(event.height);
            },
        }, []);
        return (
            <Animated.ScrollView
                {...props}
                ref={scroll}
                scrollViewOffset={offsetY}
                animatedProps={animatedProps ? [animatedProps, redraw] : redraw}
                onLayout={(event) => {
                    viewport.value = event.nativeEvent.layout.height;
                    if (typeof onLayout === 'function') onLayout(event);
                    else onLayout?.value?.(event);
                }}
                onContentSizeChange={(width, height) => {
                    const previousHeight = lastReportedContentRef.current;
                    if (previousHeight > 0) {
                        const reportedDelta = height - previousHeight;
                        if (reportedDelta < 0) {
                            pendingTailGrowthRef.current = 0;
                        } else if (reportedDelta > 0) {
                            const remaining = Math.max(0, pendingTailGrowthRef.current - reportedDelta);
                            pendingTailGrowthRef.current = remaining <= 2 ? 0 : remaining;
                        }
                    } else {
                        pendingTailGrowthRef.current = 0;
                    }
                    lastReportedContentRef.current = height;
                    content.value = height + pendingTailGrowthRef.current;
                    if (typeof onContentSizeChange === 'function') onContentSizeChange(width, height);
                    else onContentSizeChange?.value?.(width, height);
                }}
            >
                {tailAnchor.pinned ? <YStack {...TAIL_ANCHOR_PROPS} top={tailAnchor.top} /> : null}
                {children}
            </Animated.ScrollView>
        );
    },
);
