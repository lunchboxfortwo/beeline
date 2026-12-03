import { createContext, forwardRef, useContext, useEffect, useImperativeHandle, type ComponentProps } from 'react';
import Animated, {
    measure,
    scrollTo,
    useAnimatedProps,
    useAnimatedReaction,
    useAnimatedRef,
    useDerivedValue,
    useSharedValue,
    type SharedValue,
} from 'react-native-reanimated';
import {
    KeyboardChatScrollView,
    useKeyboardHandler,
    useReanimatedKeyboardAnimation,
} from 'react-native-keyboard-controller';
import { Platform, type ScrollView } from 'react-native';
import { transcriptKeyboardDismissMode } from '@/buzz/composer-keyboard';

const ChatKeyboardInsetContext = createContext<SharedValue<number> | null>(null);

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

type ChatScrollProps = ComponentProps<typeof KeyboardChatScrollView>;

/**
 * Reconciles `KeyboardChatScrollView`'s `offset` across orientation changes
 * while the software keyboard stays open. On Android (and iOS), `useSafeAreaInsets`
 * can update `keyboardOffset` after native `onKeyboardResized` already baked the
 * previous orientation's `offset` into `KeyboardChatScrollView`'s `padding`.
 * Feeding the exact delta into `extraContentPadding` keeps the scroll inset
 * locked to `NativeChatFooter`'s lift without adding timers or extra open/close frames.
 */
export const ChatKeyboardScrollView = forwardRef<Animated.ScrollView, ChatScrollProps>(
    function ChatKeyboardScrollView({ offset = 0, extraContentPadding, ...props }, ref) {
        const { height, progress } = useReanimatedKeyboardAnimation();
        const offsetSV = useSharedValue(offset);
        const bakedOffset = useSharedValue(offset);
        const offsetCorrection = useSharedValue(0);

        useEffect(() => {
            offsetSV.value = offset;
        }, [offset, offsetSV]);

        useKeyboardHandler({
            onStart: (event) => {
                'worklet';
                if (event.height > 0) bakedOffset.value = offset;
                offsetCorrection.value = 0;
            },
            onEnd: () => {
                'worklet';
                bakedOffset.value = offset;
                offsetCorrection.value = 0;
            },
        }, [offset]);

        useAnimatedReaction(
            () => offsetSV.value,
            (current, previous) => {
                if (previous === null || current === previous) return;
                if (height.value < 0 && (progress?.value ?? 0) > 0) {
                    offsetCorrection.value = (bakedOffset.value - current) * (progress?.value ?? 1);
                } else {
                    bakedOffset.value = current;
                    offsetCorrection.value = 0;
                }
            },
        );

        const combinedExtraPadding = useDerivedValue(
            () => (extraContentPadding?.value ?? 0) + offsetCorrection.value,
        );
        const effectiveInset = useDerivedValue(
            () => Math.max(0, -height.value - offsetSV.value + (extraContentPadding?.value ?? 0)),
        );

        return (
            <ChatKeyboardInsetContext.Provider value={effectiveInset}>
                <KeyboardChatScrollView
                    {...props}
                    ref={ref}
                    offset={offset}
                    extraContentPadding={combinedExtraPadding}
                />
            </ChatKeyboardInsetContext.Provider>
        );
    },
);

type AndroidScrollProps = ComponentProps<typeof Animated.ScrollView>;

export const AndroidChatScrollView = forwardRef<ScrollView, AndroidScrollProps>(
    function AndroidChatScrollView({ animatedProps, onContentSizeChange, onLayout, ...props }, ref) {
        const { height } = useReanimatedKeyboardAnimation();
        const effectiveInset = useContext(ChatKeyboardInsetContext);
        const scroll = useAnimatedRef<Animated.ScrollView>();
        useImperativeHandle(ref, () => scroll.current!, [scroll]);
        const offsetY = useSharedValue(0);
        const contentHeight = useSharedValue(0);
        const viewportHeight = useSharedValue(0);
        const clampTick = useSharedValue(0);

        useAnimatedReaction(
            () => [
                height.value,
                viewportHeight.value,
                contentHeight.value,
                effectiveInset ? effectiveInset.value : Math.max(0, -height.value),
            ] as const,
            ([currentHeight, currentViewport, currentContent, currentInset], previous) => {
                if (!previous || currentContent <= 0) return;
                const measured = currentViewport > 0 ? currentViewport : measure(scroll)?.height ?? 0;
                if (measured <= 0) return;
                // Clamp any invalid overscroll when the keyboard closes or resizes,
                // or when orientation changes grow the viewport / shrink content.
                // Once the keyboard sinks behind `keyboardOffset` (`currentInset === 0`),
                // settle the transcript to resting `maxScroll` immediately alongside `NativeChatFooter`
                // rather than stepping down at the end of Android's invisible ease-out tail.
                const inset = currentHeight === 0 ? 0 : Math.min(measured, Math.max(0, currentInset));
                const maxScroll = Math.max(0, currentContent - measured + inset);
                const closingBehindNav = currentHeight < 0 && inset === 0 && previous[0] < currentHeight && offsetY.value >= maxScroll - 20;
                if (offsetY.value > maxScroll + 0.5 || closingBehindNav) {
                    scrollTo(scroll, 0, maxScroll, false);
                    clampTick.value += 1;
                }
            },
        );
        const redraw = useAnimatedProps(() => ({
            // Nonpositive lengths disable both fades. The native setter invalidates
            // the scroll view so its display list records this frame's scroll offset
            // across keyboard transitions and orientation layout changes.
            fadingEdgeLength: -(
                Math.round(Math.abs(height.value) * 100)
                + Math.round(viewportHeight.value)
                + Math.round(contentHeight.value)
                + Math.round(effectiveInset ? effectiveInset.value : 0)
                + clampTick.value
            ),
        }));
        return (
            <Animated.ScrollView
                {...props}
                ref={scroll}
                scrollViewOffset={offsetY}
                animatedProps={animatedProps ? [animatedProps, redraw] : redraw}
                onLayout={event => {
                    viewportHeight.value = event.nativeEvent.layout.height;
                    if (typeof onLayout === 'function') onLayout(event);
                    else onLayout?.value?.(event);
                }}
                onContentSizeChange={(width, size) => {
                    contentHeight.value = size;
                    if (typeof onContentSizeChange === 'function') onContentSizeChange(width, size);
                    else onContentSizeChange?.value?.(width, size);
                }}
            />
        );
    },
);
