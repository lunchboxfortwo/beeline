import { forwardRef, useImperativeHandle, type ComponentProps } from 'react';
import Animated, { measure, scrollTo, useAnimatedRef, useAnimatedProps, useAnimatedReaction, useSharedValue, type SharedValue } from 'react-native-reanimated';
import { useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import { Platform, type ScrollView, type ScrollViewProps } from 'react-native';
import { CHAT_SCROLL_HOST_LAYOUT } from './grammar';
import { ChatChromeHost } from '../../modules/chat-chrome';
import { transcriptKeyboardDismissMode } from '@/buzz/composer-keyboard';

/** The Android gesture area handles dismissal itself on API 30 and later. */
export function chatKeyboardPlatform() {
    const os = Platform.OS;
    const interactiveDismiss = os === 'android' && Number(Platform.Version) >= 30;
    return {
        os,
        native: os !== 'web',
        interactiveDismiss,
        nativeChrome: os === 'android' && hasAndroidChatChrome,
        dismissMode: interactiveDismiss ? 'none' as const : transcriptKeyboardDismissMode(os),
    };
}

export const hasAndroidChatChrome = ChatChromeHost !== null;

type AndroidScrollProps = ComponentProps<typeof Animated.ScrollView> & {
    chromePadding?: SharedValue<number>;
    chromePinThreshold?: number;
    onNativeChromeInset?: (insets: { bottom: number }) => void;
};

export const AndroidChatScrollView = forwardRef<ScrollView, AndroidScrollProps>(
    function AndroidChatScrollView({
        chromePadding, chromePinThreshold, onNativeChromeInset, animatedProps, onContentSizeChange, ...props
    }, ref) {
        const { height } = useReanimatedKeyboardAnimation();
        const scroll = useAnimatedRef<Animated.ScrollView>();
        useImperativeHandle(ref, () => scroll.current!, [scroll]);
        const offsetY = useSharedValue(0);
        const contentHeight = useSharedValue(0);
        useAnimatedReaction(() => height.value, (current, previous) => {
            if (current !== 0 || !previous || contentHeight.value <= 0) return;
            const viewport = measure(scroll);
            if (!viewport) return;
            // Android may deliver the end event without a final move at height zero.
            // Clamp only the range that disappears as the keyboard closes.
            const tail = Math.max(0, contentHeight.value + (chromePadding?.value ?? 0) - viewport.height);
            if (offsetY.value > tail) scrollTo(scroll, 0, tail, false);
        });
        const appliedPadding = useSharedValue(0);
        useAnimatedReaction(() => chromePadding?.value ?? 0, (next, previous) => {
            if (next !== previous) {
                // KeyboardChatScrollView applies the corresponding Android scroll on the next frame.
                requestAnimationFrame(() => { appliedPadding.value = next; });
            }
        });
        const redraw = useAnimatedProps(() => ({
            // Nonpositive lengths disable both fades. The native setter invalidates
            // the scroll view so its display list records this frame's scroll offset.
            fadingEdgeLength: -Math.round((Math.abs(height.value) + appliedPadding.value) * 100),
        }));
        const list = (
            <Animated.ScrollView
                nativeID="chat-keyboard-scroll"
                {...props}
                ref={scroll}
                scrollViewOffset={offsetY}
                animatedProps={animatedProps ? [animatedProps, redraw] : redraw}
                onContentSizeChange={(width, size) => {
                    contentHeight.value = size;
                    if (typeof onContentSizeChange === 'function') onContentSizeChange(width, size);
                    else onContentSizeChange?.value?.(width, size);
                }}
            />
        );
        if (!ChatChromeHost || !onNativeChromeInset) return list;
        return (
            <ChatChromeHost
                {...CHAT_SCROLL_HOST_LAYOUT}
                pinThreshold={chromePinThreshold}
                onChromeInsetChange={event => onNativeChromeInset(event.nativeEvent)}
            >
                {list}
            </ChatChromeHost>
        );
    },
);

type IOSScrollProps = ScrollViewProps & {
    chromePadding: SharedValue<number>;
    keyboardOffset?: number;
    readingHistory: boolean;
};

export const IOSChatScrollView = forwardRef<ScrollView, IOSScrollProps>(function IOSChatScrollView(
    { chromePadding, keyboardOffset = 0, readingHistory, onLayout, onContentSizeChange, ...props }, ref,
) {
    const { height, progress } = useReanimatedKeyboardAnimation();
    const viewportHeight = useSharedValue(0);
    const contentHeight = useSharedValue(0);
    const previousInset = useSharedValue(-1);
    const geometry = useAnimatedProps(() => {
        const bottom = Math.max(0, chromePadding.value - height.value - keyboardOffset * progress.value);
        const insets = { top: 0, left: 0, right: 0, bottom };
        const insetChanged = previousInset.value >= 0 && previousInset.value !== bottom;
        previousInset.value = bottom;
        // A tray can grow while the keyboard is reopening. Two relative scrolls
        // would both start at the old offset and lose one of those movements.
        const pinTail = insetChanged && !readingHistory && viewportHeight.value > 0 && contentHeight.value > 0;
        return {
            contentInset: insets,
            scrollIndicatorInsets: insets,
            ...(pinTail && {
                contentOffset: { x: 0, y: Math.max(0, contentHeight.value - viewportHeight.value + bottom) },
            }),
        };
    });
    return (
        <Animated.ScrollView
            {...props}
            ref={ref}
            animatedProps={geometry}
            onLayout={event => {
                viewportHeight.value = event.nativeEvent.layout.height;
                onLayout?.(event);
            }}
            onContentSizeChange={(width, height) => {
                contentHeight.value = height;
                onContentSizeChange?.(width, height);
            }}
        />
    );
});
