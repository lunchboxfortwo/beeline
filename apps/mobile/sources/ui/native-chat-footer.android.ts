import { useMemo } from 'react';
import { Animated as RNAnimated } from 'react-native';
import { useKeyboardAnimation } from 'react-native-keyboard-controller';
import type { AndroidFooterDriver } from './native-chat-footer';

const CHAT_FOOTER = { flexShrink: 0 } as const;

// On Android, drive translateY via RN's NativeAnimated driver (`View.setTranslationY`)
// so a heavy React/Fabric commit (such as sending a message) cannot hold the footer
// mid-screen while the keyboard dismisses underneath it. Memoize the full style array
// so unrelated React re-renders never detach/re-commit the AnimatedProps node on Fabric.
export function useAndroidFooterDriver(keyboardOffset: number): AndroidFooterDriver {
    const { height } = useKeyboardAnimation();
    const style = useMemo(() => {
        const translateY = height.interpolate(
            keyboardOffset > 0
                ? { inputRange: [-10000, -keyboardOffset, 0], outputRange: [-10000 + keyboardOffset, 0, 0], extrapolate: 'clamp' }
                : { inputRange: [-10000, 0], outputRange: [-10000, 0], extrapolate: 'clamp' },
        );
        return [CHAT_FOOTER, { transform: [{ translateY }] }] as const;
    }, [height, keyboardOffset]);
    return useMemo(() => ({ View: RNAnimated.View, style }), [style]);
}
