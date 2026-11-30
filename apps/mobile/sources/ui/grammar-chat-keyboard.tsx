import { forwardRef, useImperativeHandle, type ComponentProps } from 'react';
import Animated, { measure, scrollTo, useAnimatedRef, useAnimatedProps, useAnimatedReaction, useSharedValue, type SharedValue } from 'react-native-reanimated';
import { useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import { Platform, type ScrollView } from 'react-native';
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
