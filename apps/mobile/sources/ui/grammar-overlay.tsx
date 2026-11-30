import React, { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { KeyboardGestureArea, useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import { useWindowDimensions } from './window-dimensions';
import { lowerKeyboard } from '@/ui/lower-keyboard';
import { ListItem, Separator, XStack, YStack } from 'tamagui';
import { ArrowLeft, ChevronRight, X } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, { measure, runOnJS, useAnimatedRef, useAnimatedStyle, useFrameCallback, useSharedValue, type SharedValue } from 'react-native-reanimated';
import { PhoneSheetHeader, PhoneSheetScrollView } from '@/components/buzz/PhoneSheet';
import { HullFloatingSurface, HullModal, useIsDesktop } from './overlay-host';
import { Btn, Copy, Glyph, HEIGHT, T, useStep } from './grammar';

const DESKTOP_SHEET_MAX_HEIGHT_FRACTION = 0.82;

/**
 * A screen's keyboard-avoiding body: fills the space under the header and pads
 * its bottom by the keyboard, on every platform. It never moves, so nothing in
 * it draws over the header or takes the header's taps while the keyboard opens.
 * The padding reads the app-wide keyboard height, which is live even for a
 * screen that mounts while the keyboard is still closing, so no inset from the
 * previous screen is left behind.
 */
export function KeyboardBody({ children }: { children?: React.ReactNode }) {
    const { height } = useReanimatedKeyboardAnimation();
    const pad = useAnimatedStyle(() => ({ paddingBottom: -height.value }));
    return <Animated.View style={[KEYBOARD_BODY, pad]}>{children}</Animated.View>;
}
const KEYBOARD_BODY = { flex: 1 } as const;

export function KeyboardChatBody({ interactiveDismiss, children }: { interactiveDismiss: boolean; children: React.ReactNode }) {
    if (interactiveDismiss) {
        return <KeyboardGestureArea nativeID="chat-keyboard-body" interpolator="linear" style={KEYBOARD_BODY}>{children}</KeyboardGestureArea>;
    }
    return <YStack nativeID="chat-keyboard-body" flex={1}>{children}</YStack>;
}

/** Float the chat footer inside the space between the header and keyboard. */
type ChatLayerProps = { chromeHeight: SharedValue<number>; keyboardOffset?: number; children: React.ReactNode };
type ChatFooterProps = ChatLayerProps & {
    nativeChrome?: boolean;
    /** Stable key for the current resting layout inputs; omit while transient trays are open. */
    restingKey?: string;
    /** Receives live measured resting footer height and the layout key captured when measured. */
    onRestingChromeHeight?: (height: number, restingKey: string) => void;
};
export function KeyboardChatFooter({ native, ...props }: ChatFooterProps & { native: boolean }) {
    if (!native) return <>{props.children}</>;
    return <NativeChatFooter {...props} />;
}

function NativeChatFooter({ chromeHeight, keyboardOffset = 0, children, nativeChrome, restingKey, onRestingChromeHeight }: ChatFooterProps) {
    const { height, progress } = useReanimatedKeyboardAnimation();
    // Keep the footer's layout origin fixed. Moving a Yoga edge can round its
    // measured height differently on adjacent frames and trigger an extra scroll.
    const translate = useAnimatedStyle(() => ({
        transform: [{ translateY: height.value + keyboardOffset * (progress?.value ?? 0) }],
    }));
    // Keep tall menus inside the visible area without relaying out the translated layer.
    const clearance = useAnimatedStyle(() => ({ height: -height.value - keyboardOffset * (progress?.value ?? 0) }));
    const { scale = 1 } = useWindowDimensions();
    const footer = useAnimatedRef<Animated.View>();
    const resolvedRestingKey = onRestingChromeHeight && restingKey ? restingKey : null;
    const reportRestingRef = useRef(onRestingChromeHeight);
    reportRestingRef.current = onRestingChromeHeight;
    const currentRestingKeyRef = useRef<string | null>(resolvedRestingKey);
    currentRestingKeyRef.current = resolvedRestingKey;
    const publishRestingHeight = useCallback((measured: number, measuredKey: string) => {
        if (!measuredKey || measuredKey !== currentRestingKeyRef.current) return;
        reportRestingRef.current?.(measured, measuredKey);
    }, []);
    const activeRestingKey = useSharedValue<string | null>(resolvedRestingKey);
    const lastReportedKey = useSharedValue<string | null>(null);
    const lastReportedHeight = useSharedValue(-1);
    useLayoutEffect(() => {
        activeRestingKey.value = resolvedRestingKey;
        lastReportedKey.value = null;
        lastReportedHeight.value = -1;
    }, [activeRestingKey, lastReportedHeight, lastReportedKey, resolvedRestingKey]);
    // The Android coordinator measures before draw. Layout events suffice to
    // publish its resting chrome height to the floating controls.
    useFrameCallback(() => {
        const layout = measure(footer);
        if (!layout) return;
        if (Math.abs(chromeHeight.value - layout.height) * scale > 1) {
            chromeHeight.value = layout.height;
        }
        const measuredKey = activeRestingKey.value;
        if (
            measuredKey !== null &&
            layout.height > 0 &&
            height.value === 0 &&
            (progress?.value ?? 0) === 0 &&
            (lastReportedKey.value !== measuredKey || Math.abs(lastReportedHeight.value - layout.height) * scale > 1)
        ) {
            lastReportedKey.value = measuredKey;
            lastReportedHeight.value = layout.height;
            runOnJS(publishRestingHeight)(layout.height, measuredKey);
        }
    }, !nativeChrome);
    return (
        <Animated.View pointerEvents="box-none" style={[CHAT_LAYER, { bottom: 0, justifyContent: 'flex-end' }, translate]}>
            <Animated.View pointerEvents="none" style={clearance} />
            <Animated.View
                nativeID="chat-keyboard-footer"
                ref={footer}
                collapsable={false}
                style={{ flexShrink: 1 }}
                onLayout={nativeChrome ? event => {
                    const measured = event.nativeEvent.layout.height;
                    chromeHeight.value = measured;
                    if (resolvedRestingKey !== null && measured > 0 && height.value === 0 && (progress?.value ?? 0) === 0) {
                        publishRestingHeight(measured, resolvedRestingKey);
                    }
                } : undefined}
            >
                {children}
            </Animated.View>
        </Animated.View>
    );
}

/** Give floating transcript controls the same visible viewport as the messages. */
export function KeyboardChatControls({ chromeHeight, keyboardOffset = 0, children }: ChatLayerProps) {
    const { height, progress } = useReanimatedKeyboardAnimation();
    const bounds = useAnimatedStyle(() => ({ bottom: chromeHeight.value - height.value - keyboardOffset * progress.value }));
    return <Animated.View pointerEvents="box-none" style={[CHAT_LAYER, bounds]}>{children}</Animated.View>;
}
const CHAT_LAYER = { position: 'absolute', top: 0, left: 0, right: 0 } as const;

export type OverlaySheetProps = {
    open: boolean;
    close: () => void;
    /** The sheet's name; screen readers read it, and it is the visible title unless `heading` replaces it. */
    title: string;
    /** A richer title row drawn in place of the plain title (Close stays on desktop). */
    heading?: React.ReactNode;
    testID?: string;
    children: React.ReactNode;
    back?: () => void;
    /** Also wrap the desktop body in a scroll view. */
    scrollable?: boolean;
    /** The body already has its own bounded scroll view. */
    bodyOwnsScroll?: boolean;
    /** Optional footer pinned beneath the sheet body. */
    footer?: React.ReactNode;
    /** Optional maximum panel width (defaults to 480; desktop panels stay within 480–560px). */
    maxWidth?: number;
};

/**
 * The one unified sheet surface across phone and desktop:
 * - Compact phone viewports render a bottom-anchored sheet with 14px top corners,
 *   a 34x3px drag grip, safe-area padding, and live keyboard avoidance.
 * - Desktop/web viewports (`useIsDesktop`) render a centered, grip-less panel
 *   with 3px house corners, a strongStroke border, Escape/scrim dismissal, and
 *   shared React Native Modal stacking so `HullDialog` prompts always appear
 *   above open sheets without per-caller z-index overrides.
 */
export function OverlaySheet({
    open,
    close,
    title,
    heading,
    testID,
    children,
    back,
    scrollable = false,
    bodyOwnsScroll = false,
    footer,
    maxWidth = 480,
}: OverlaySheetProps) {
    const desktop = useIsDesktop();
    const insets = useSafeAreaInsets();
    const { height } = useWindowDimensions();
    const step = useStep();
    // Lower the keyboard as a sheet opens so a focused composer never covers it.
    useEffect(() => { if (open) lowerKeyboard(); }, [open]);
    const opened = React.useRef(false);
    if (open) opened.current = true;
    // Retain an opened sheet wrapper for native dismissal; unopened sheets mount nothing.
    if (!opened.current) return null;

    const content = scrollable || (!desktop && !bodyOwnsScroll) ? (
        <PhoneSheetScrollView
            flexGrow={0}
            flexShrink={1}
            minHeight={0}
            keyboardShouldPersistTaps="handled"
            nestedScrollEnabled
            contentContainerStyle={desktop ? undefined : { gap: step('2') }}
            testID={testID ? `${testID}-scroll` : undefined}
        >
            {children}
        </PhoneSheetScrollView>
    ) : children;

    return (
        <HullModal
            visible={open}
            onRequestClose={close}
            placement={desktop ? 'center' : 'bottom'}
            contentMaxWidth={maxWidth}
            contentMaxHeight={desktop ? Math.round(height * DESKTOP_SHEET_MAX_HEIGHT_FRACTION) : undefined}
            animationType={desktop ? 'fade' : 'slide'}
            accessibilityLabel={title ? `Close ${title}` : 'Close sheet'}
            testID={testID ? `${testID}-modal` : undefined}
        >
            {desktop ? (
                <HullFloatingSurface
                    width="100%"
                    // Keep the footer within the centered panel when the body scrolls.
                    {...(heading || (scrollable && footer) ? { flexShrink: 1, minHeight: 0 } : null)}
                    borderRadius="house"
                    borderWidth={1}
                    borderColor="strongStroke"
                    testID={testID}
                >
                    <XStack
                        flexShrink={0}
                        gap={step('2')}
                        alignItems="center"
                        paddingHorizontal={step('4')}
                        paddingVertical={step('3')}
                        minHeight={HEIGHT.control}
                    >
                        {back ? <Btn kind="icon" label="Back" onPress={back}><Glyph icon={ArrowLeft} /></Btn> : null}
                        {heading ? <YStack flex={1} minWidth={0}>{heading}</YStack> : <T v="heading" flex={1} numberOfLines={1}>{title}</T>}
                        <Btn kind="icon" label="Close" onPress={close} testID={testID ? `${testID}-close` : undefined}>
                            <Glyph icon={X} size={18} />
                        </Btn>
                    </XStack>
                    <Separator borderColor="stroke" />
                    <YStack flexShrink={1} minHeight={0} padding={step('4')} gap={step('2')}>
                        {content}
                    </YStack>
                    {footer ? (
                        <>
                            <Separator borderColor="stroke" />
                            <YStack paddingHorizontal={step('4')} paddingVertical={step('2')}>
                                {footer}
                            </YStack>
                        </>
                    ) : null}
                </HullFloatingSurface>
            ) : (
                <HullFloatingSurface
                    width="100%"
                    borderTopLeftRadius="viewer"
                    borderTopRightRadius="viewer"
                    borderBottomLeftRadius={0}
                    borderBottomRightRadius={0}
                    borderColor="stroke"
                    flexShrink={1}
                    minHeight={0}
                    testID={testID}
                >
                    <PhoneSheetHeader>
                        <YStack
                            accessibilityElementsHidden
                            importantForAccessibility="no-hide-descendants"
                            height={18}
                            alignItems="center"
                            justifyContent="center"
                            testID={testID ? `${testID}-grip` : 'sheet-grip'}
                        >
                            <YStack width={34} height={3} borderRadius="house" backgroundColor="secondary" opacity={0.55} />
                        </YStack>
                        <XStack gap={step('2')} alignItems="center" paddingHorizontal={step('4')} paddingBottom={step('2')} minHeight={HEIGHT.control}>
                            {back ? <Btn kind="icon" label="Back" onPress={back}><Glyph icon={ArrowLeft} /></Btn> : null}
                            {heading ? <YStack flex={1} minWidth={0}>{heading}</YStack> : <T v="title" flex={1}>{title}</T>}
                        </XStack>
                    </PhoneSheetHeader>
                    <YStack flexShrink={1} minHeight={0} paddingHorizontal={step('4')} paddingBottom={step('6') + insets.bottom} gap={step('2')}>
                        {content}
                        {footer ? <YStack flexShrink={0}>{footer}</YStack> : null}
                    </YStack>
                </HullFloatingSurface>
            )}
        </HullModal>
    );
}

/** Alias for `OverlaySheet`, kept for existing grammar callers. */
export const SheetFrame = OverlaySheet;

/** Scroll the detail body while its composer stays reachable below it. */
export function SheetScroll({ children, maxHeight }: { children: React.ReactNode; maxHeight?: number }) {
    const desktop = useIsDesktop();
    const { height } = useWindowDimensions();
    return <PhoneSheetScrollView flexShrink={1} minHeight={0} maxHeight={maxHeight ?? (desktop ? height * 0.7 : undefined)}
        keyboardShouldPersistTaps="handled">{children}</PhoneSheetScrollView>;
}

/** One sheet row: an optional icon column, a label and an optional quiet line, then a chevron when it opens a step. */
export function SheetRow({ icon, label, detail, onPress, testID, right, chevron = false, selected }: {
    /** The leading column; omit it for a row with no leading mark. */
    icon?: React.ReactNode; label: string; detail?: string; onPress: () => void; testID?: string; right?: React.ReactNode; chevron?: boolean; selected?: boolean;
}) {
    const step = useStep();
    return (
        <ListItem minHeight={HEIGHT.sheetRow} paddingHorizontal="0" paddingVertical={step('2')} gap={step('3')} justifyContent="flex-start" backgroundColor="raised" onPress={onPress} aria-label={selected !== undefined && detail ? `${label}, ${detail}` : label} accessibilityRole={selected === undefined ? 'button' : 'radio'} role={selected === undefined ? 'button' : 'radio'} aria-checked={selected} testID={testID}>
            {icon === undefined ? null : <YStack width={28} alignItems="center">{icon}</YStack>}
            <YStack flex={1} minWidth={0} gap={step(selected === undefined ? '1' : '0')}>
                <Copy>{label}</Copy>
                {detail ? <Copy small quiet>{detail}</Copy> : null}
            </YStack>
            {right}
            {chevron ? <Glyph icon={ChevronRight} size={16} /> : null}
        </ListItem>
    );
}
