import React from 'react';
import { Platform } from 'react-native';
import Animated, { Easing, FadeInDown, ReduceMotion } from 'react-native-reanimated';
import { YStack } from 'tamagui';

/**
 * Onboarding's one motion (build spec → Grammar → Motion): a block rises in
 * over 380 ms, each later block 80 ms after the one before it, and nothing
 * moves when the system asks for reduced motion.
 */
export function Rise({ order = 0, children }: { order?: 0 | 1 | 2; children: React.ReactNode }) {
    // Reanimated's web entering wrapper pins its old geometry during resize.
    // Keep the browser animation in normal flow so the scroll view can reflow.
    if (Platform.OS === 'web') {
        return <YStack className={`onboarding-rise onboarding-rise-${order}`}>{children}</YStack>;
    }
    const entering = FadeInDown.duration(380)
        .delay(order * 80)
        .easing(Easing.bezier(0.2, 0.7, 0.2, 1))
        .withInitialValues({ opacity: 0, transform: [{ translateY: 10 }] })
        .reduceMotion(ReduceMotion.System);
    return <Animated.View entering={entering}>{children}</Animated.View>;
}
