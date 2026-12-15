import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ OS: 'android' as string, Version: 36 as number | string }));
const reanimated = vi.hoisted(() => ({
  height: { value: 0 },
  animatedPropsGetter: null as null | (() => Record<string, unknown>),
}));
vi.mock('react-native', () => ({
  Platform: platform,
}));
vi.mock('tamagui', () => ({
  YStack: 'YStack',
}));
vi.mock('react-native-reanimated', () => ({
  default: {
    ScrollView: React.forwardRef((props: Record<string, unknown>, _ref: unknown) =>
      React.createElement('AnimatedScrollView', props, props.children as React.ReactNode),
    ),
  },
  scrollTo: vi.fn(),
  useAnimatedProps: (fn: () => Record<string, unknown>) => {
    reanimated.animatedPropsGetter = fn;
    return { __animatedProps: true };
  },
  useAnimatedReaction: vi.fn(),
  useAnimatedRef: () => ({ current: null }),
  useSharedValue: (initial: number) => ({ value: initial }),
}));
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardChatScrollView: 'KeyboardChatScrollView',
  KeyboardStickyView: 'KeyboardStickyView',
  useKeyboardHandler: vi.fn(),
  useReanimatedKeyboardAnimation: () => ({ height: reanimated.height }),
}));

import { AndroidChatScrollView, chatKeyboardPlatform } from './grammar-chat-keyboard';

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
  if (renderer) {
    act(() => renderer!.unmount());
    renderer = undefined;
  }
  reanimated.height.value = 0;
  reanimated.animatedPropsGetter = null;
});

it('keeps native dismissal gestures and preserves web composer focus when the list scrolls', () => {
  platform.OS = 'android';
  platform.Version = 36;
  expect(chatKeyboardPlatform()).toEqual({
    os: 'android',
    native: true,
    interactiveDismiss: false,
    dismissMode: 'on-drag',
  });

  platform.OS = 'ios';
  expect(chatKeyboardPlatform()).toEqual({
    os: 'ios',
    native: true,
    interactiveDismiss: false,
    dismissMode: 'interactive',
  });

  platform.OS = 'web';
  expect(chatKeyboardPlatform()).toEqual({
    os: 'web',
    native: false,
    interactiveDismiss: false,
    dismissMode: 'none',
  });

  platform.OS = 'android';
  platform.Version = 36;
});

it('mounts the Android monotonic tail anchor only while pinned, advances only on growth, and ignores pure content growth in fadingEdgeLength redraw', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let notifyPinned!: (pinned: boolean) => void;
  let notifyGrowth!: (delta: number) => void;
  const subscribePinned = vi.fn((listener: (pinned: boolean) => void) => {
    notifyPinned = listener;
    listener(true);
    return () => undefined;
  });
  const subscribeGrowth = vi.fn((listener: (delta: number) => void) => {
    notifyGrowth = listener;
    return () => undefined;
  });
  act(() => {
    renderer = create(
      <AndroidChatScrollView
        initialTailPinned
        subscribeTailPinned={subscribePinned}
        subscribeTailGrowth={subscribeGrowth}
      >
        {React.createElement('ListBody')}
      </AndroidChatScrollView>,
    );
  });
  const scroll = () => renderer!.root.findByType('AnimatedScrollView' as never);
  const childTypes = () => scroll().children.map((child: any) => child.type);

  // Child 0 is the collapsable={false} monotonic sentinel while pinned.
  expect(childTypes()).toEqual(['YStack', 'ListBody']);
  expect((scroll().children[0] as any).props).toMatchObject({
    collapsable: false,
    position: 'absolute',
    left: 0,
    top: 1_000_000,
    height: 1,
    width: 1,
    pointerEvents: 'none',
  });

  // Positive growth advances the sentinel; shrink deltas leave it stationary so
  // ReactScrollView.onLayoutChange + didMountItems cannot double-subtract a shrink.
  act(() => notifyGrowth(64));
  expect((scroll().children[0] as any).props.top).toBe(1_000_064);
  act(() => notifyGrowth(-103));
  expect((scroll().children[0] as any).props.top).toBe(1_000_064);

  // Repeated pinned=true notifications (e.g. toNewest() during a send while
  // already at the tail) must preserve the mounted sentinel's top instead of
  // resetting it backward to origin; subsequent send growth advances from it.
  act(() => notifyPinned(true));
  expect((scroll().children[0] as any).props.top).toBe(1_000_064);
  act(() => notifyGrowth(80));
  expect((scroll().children[0] as any).props.top).toBe(1_000_144);

  // Pure content height growth with keyboard closed does not churn fadingEdgeLength.
  act(() => scroll().props.onLayout({ nativeEvent: { layout: { height: 600 } } }));
  const beforeGrow = reanimated.animatedPropsGetter!().fadingEdgeLength;
  act(() => scroll().props.onContentSizeChange(390, 2000));
  act(() => scroll().props.onContentSizeChange(390, 2180));
  expect(reanimated.animatedPropsGetter!().fadingEdgeLength).toBe(beforeGrow);

  // Keyboard height still updates fadingEdgeLength for #419 clamp redraws.
  reanimated.height.value = -300;
  expect(reanimated.animatedPropsGetter!().fadingEdgeLength).not.toBe(beforeGrow);

  // Scrolling away from the tail removes the sentinel; returning resets its origin.
  act(() => notifyPinned(false));
  expect(childTypes()).toEqual(['ListBody']);
  act(() => notifyPinned(true));
  expect((scroll().children[0] as any).props.top).toBe(1_000_000);
});
