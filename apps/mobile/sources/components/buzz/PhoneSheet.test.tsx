import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

const animations = vi.hoisted(() => ({ spring: vi.fn(), position: { value: 0 } }));
const viewport = vi.hoisted(() => ({ width: 390, height: 844 }));
const platform = vi.hoisted(() => ({ OS: 'android' }));

vi.mock('@/ui/window-dimensions', () => ({ useWindowDimensions: () => viewport }));
vi.mock('@/ui/overlay-host', async (original) => original());
vi.mock('@/utils/responsive', () => ({ useIsDesktop: () => viewport.width >= 768 }));
vi.mock('react-native', () => ({ Platform: platform, Modal: 'Modal', Keyboard: {}, useWindowDimensions: () => viewport }));
vi.mock('react-native-gesture-handler', () => ({
    GestureHandlerRootView: 'GestureHandlerRootView',
    GestureDetector: 'GestureDetector',
    Gesture: {
        Native: () => 'Native',
        Exclusive: (...gestures: unknown[]) => ({ gestures }),
        Pan: () => {
            const chain = {
                config: {} as Record<string, unknown>,
                enabled: (enabled: boolean) => { chain.config.enabled = enabled; return chain; },
                maxPointers: () => chain,
                activeOffsetY: () => chain,
                failOffsetY: () => chain,
                failOffsetX: () => chain,
                onUpdate: (update: unknown) => { chain.config.update = update; return chain; },
                onEnd: (end: unknown) => { chain.config.end = end; return chain; },
            };
            return chain;
        },
    },
}));
vi.mock('react-native-reanimated', () => ({
    default: { View: 'AnimatedView' },
    useSharedValue: () => animations.position,
    useAnimatedStyle: (make: () => unknown) => make(),
    runOnJS: (call: () => void) => call,
    withSpring: animations.spring.mockReturnValue(0),
    withTiming: (to: number, _config: unknown, done: (finished: boolean) => void) => { done(true); return to; },
}));
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 24, bottom: 30, left: 0, right: 0 }) }));
vi.mock('./MonoHull', () => ({ HullSurface: 'HullSurface' }));

import { SheetFrame } from '@/ui/grammar';
import { HullActionSheetModal } from './HullActionSheet';

let tree: ReactTestRenderer;
const onClose = vi.fn();
const dragAreas = () => tree.root.findAllByType('GestureDetector')
    .map(({ props: { gesture } }: any) => (gesture.gestures?.[0] ?? gesture).config);
const render = (kind: 'grammar' | 'action', dismissOnBackdrop?: boolean) => {
    const body = React.createElement('Text', {}, 'Scrollable options');
    const footer = React.createElement('Text', { testID: 'confirm' }, 'Confirm');
    act(() => {
        tree = create(kind === 'grammar'
            ? <SheetFrame open close={onClose} title="Options" footer={footer}>{body}</SheetFrame>
            : <HullActionSheetModal visible onClose={onClose} dismissOnBackdrop={dismissOnBackdrop} title="Options" footer={footer}>{body}</HullActionSheetModal>);
    });
};

afterEach(() => {
    act(() => tree?.unmount());
    onClose.mockClear();
    animations.spring.mockClear();
    viewport.width = 390;
    platform.OS = 'android';
});

describe.each(['grammar', 'action'] as const)('%s sheet on a phone', (kind) => {
    it('caps the total height inside a gesture root in the native modal and keeps the footer outside the body', () => {
        render(kind);
        const root = tree.root.findByType('Modal').findByType('GestureHandlerRootView');
        const column = root.find((node: any) => node.type === 'YStack' && node.props.accessibilityViewIsModal);
        expect(column.props.maxHeight).toBe(Math.floor(844 * (2 / 3)));
        expect(root.findByType('AnimatedView').props.style[0]).toMatchObject({ flexShrink: 1, minHeight: 0 });
        const scroll = root.findByType('ScrollView');
        expect(scroll.props.flexShrink).toBe(1);
        expect(scroll.findAll((node: any) => node.props.testID === 'confirm')).toHaveLength(0);
        expect(root.find((node: any) => node.props.testID === 'confirm')).toBeDefined();
    });

    it('rejects upward movement and short pulls, and dismisses after a long pull from the header', () => {
        render(kind);
        const [header] = dragAreas();
        expect(header.enabled).toBe(true);
        header.update({ translationY: -24 });
        expect(animations.position.value).toBe(0);
        header.update({ translationY: 40 });
        expect(animations.position.value).toBe(40);
        header.end({ translationY: 40, velocityY: 200 }, true);
        expect(animations.spring).toHaveBeenCalledWith(0, { overshootClamping: true });
        expect(onClose).not.toHaveBeenCalled();
        header.end({ translationY: 102, velocityY: 0 }, true);
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('allows scrolling away from the top and accepts a quick downward pull from the top', () => {
        render(kind);
        const scroll = tree.root.findByType('ScrollView');
        const [, detector] = tree.root.findAllByType('GestureDetector');
        expect(detector.props.gesture.gestures[1]).toBe('Native');
        const offset = (y: number) => act(() => scroll.props.onScroll({ nativeEvent: { contentOffset: { y } } }));
        offset(120);
        expect(dragAreas().map((area: any) => area.enabled)).toEqual([true, false]);
        offset(0);
        const [, body] = dragAreas();
        expect(body.enabled).toBe(true);
        body.end({ translationY: 35, velocityY: 1000 }, false);
        expect(onClose).not.toHaveBeenCalled();
        body.end({ translationY: 35, velocityY: 1000 }, true);
        expect(onClose).toHaveBeenCalledOnce();
    });
});

it('uses browser touch scrolling on compact web', () => {
    platform.OS = 'web';
    render('action');
    const [, detector] = tree.root.findAllByType('GestureDetector');
    expect(detector.props.gesture.gestures).toBeUndefined();
    expect(detector.props.touchAction).toBe('pan-down');
});

it('disables both action sheet drag regions when backdrop dismissal is disabled', () => {
    render('action', false);
    expect(dragAreas().map((area: any) => area.enabled)).toEqual([false, false]);
});

it.each(['grammar', 'action'] as const)('uses the centered desktop cap for the %s sheet without drag regions', (kind) => {
    viewport.width = 1440;
    render(kind);
    const column = tree.root.find((node: any) => node.type === 'YStack' && node.props.accessibilityViewIsModal);
    expect(column.props.maxHeight).toBe(kind === 'grammar' ? Math.round(844 * 0.82) : 844 * 0.82);
    expect(dragAreas()).toHaveLength(0);
});
