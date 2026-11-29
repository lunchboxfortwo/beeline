import React, { createContext, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { NativeScrollEvent, NativeSyntheticEvent } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, { runOnJS, useAnimatedStyle, useSharedValue, withSpring, withTiming, type SharedValue } from 'react-native-reanimated';
import { ScrollView, YStack } from 'tamagui';
import { sheetScrollGesture } from './phone-sheet-scroll-gesture';

const DRAG_SLOP = 8;
const DISMISS_DISTANCE = 96;
const DISMISS_VELOCITY = 850;
const FLING_MIN_DISTANCE = 24;
const SHEET_LAYOUT = { flexShrink: 1, minHeight: 0 } as const;

export function phoneSheetMaxHeight(windowHeight: number): number {
    return Math.floor(windowHeight * (2 / 3));
}

function shouldDismissPhoneSheet(distance: number, velocity: number): boolean {
    'worklet';
    return distance >= DISMISS_DISTANCE || (distance >= FLING_MIN_DISTANCE && velocity >= DISMISS_VELOCITY);
}

type SheetDrag = {
    translateY: SharedValue<number>;
    maxHeight: number;
    enabled: boolean;
    dismiss: () => void;
};
const SheetDragContext = createContext<SheetDrag | null>(null);

/** The bottom sheet moves as a unit, including its pinned controls. */
export function PhoneSheetMotion({ children, maxHeight, enabled, visible, close }: {
    children: React.ReactNode; maxHeight: number; enabled: boolean; visible: boolean; close: () => void;
}) {
    const translateY = useSharedValue(0);
    const shown = useRef(visible);
    const canDismiss = useRef(enabled);
    const restore = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    useLayoutEffect(() => { canDismiss.current = enabled; }, [enabled]);
    useLayoutEffect(() => {
        shown.current = visible;
        if (visible) translateY.value = 0;
        return () => {
            shown.current = false;
            clearTimeout(restore.current);
        };
    }, [visible, translateY]);
    const drag = useMemo<SheetDrag>(() => ({
        translateY,
        maxHeight,
        enabled,
        dismiss: () => {
            if (!shown.current) return;
            if (!canDismiss.current) {
                translateY.value = withSpring(0, { overshootClamping: true });
                return;
            }
            close();
            // A caller may keep its sheet open while a write is pending.
            if (shown.current) {
                restore.current = setTimeout(() => {
                    if (shown.current) translateY.value = withSpring(0, { overshootClamping: true });
                }, 80);
            }
        },
    }), [enabled, translateY, maxHeight, close]);
    const motion = useAnimatedStyle(() => ({ transform: [{ translateY: translateY.value }] }));
    return (
        <SheetDragContext.Provider value={drag}>
            <Animated.View style={[SHEET_LAYOUT, motion]}>
                {children}
            </Animated.View>
        </SheetDragContext.Provider>
    );
}

function useSheetPan(drag: SheetDrag | null, atTop: boolean) {
    return useMemo(() => {
        if (!drag) return null;
        const { translateY, maxHeight, dismiss } = drag;
        return Gesture.Pan()
            .enabled(drag.enabled && atTop)
            .maxPointers(1)
            .activeOffsetY(DRAG_SLOP)
            .failOffsetY(-DRAG_SLOP)
            .failOffsetX([-DRAG_SLOP * 2, DRAG_SLOP * 2])
            .onUpdate(({ translationY }) => {
                translateY.value = Math.max(0, translationY);
            })
            .onEnd(({ translationY, velocityY }, success) => {
                if (success && shouldDismissPhoneSheet(translationY, velocityY)) {
                    translateY.value = withTiming(Math.max(maxHeight, translationY), { duration: 160 }, (finished) => {
                        if (finished) runOnJS(dismiss)();
                    });
                } else {
                    translateY.value = withSpring(0, { overshootClamping: true });
                }
            });
    }, [drag, atTop]);
}

export function PhoneSheetHeader({ children }: { children: React.ReactNode }) {
    const pan = useSheetPan(useContext(SheetDragContext), true);
    return pan ? (
        <GestureDetector gesture={pan} touchAction="none">
            <YStack flexShrink={0}>{children}</YStack>
        </GestureDetector>
    ) : <>{children}</>;
}

type ScrollEvents = Pick<React.ComponentProps<typeof ScrollView>, 'onScroll' | 'scrollEventThrottle'>;

export function PhoneSheetScrollDrag({ children }: { children: React.ReactElement<ScrollEvents> }) {
    const drag = useContext(SheetDragContext);
    const [atTop, setAtTop] = useState(true);
    const pan = useSheetPan(drag, atTop);
    const gesture = useMemo(() => pan && sheetScrollGesture(pan), [pan]);
    if (!gesture) return children;

    const trackScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
        setAtTop(event.nativeEvent.contentOffset.y <= 0);
        children.props.onScroll?.(event);
    };
    return (
        // At the top, a finger moving up can still start browser scrolling.
        <GestureDetector gesture={gesture} touchAction={drag?.enabled && atTop ? 'pan-down' : 'pan-y'}>
            {React.cloneElement(children, { onScroll: trackScroll, scrollEventThrottle: 16 })}
        </GestureDetector>
    );
}

export function PhoneSheetScrollView(props: React.ComponentProps<typeof ScrollView>) {
    return <PhoneSheetScrollDrag><ScrollView {...props} /></PhoneSheetScrollDrag>;
}
