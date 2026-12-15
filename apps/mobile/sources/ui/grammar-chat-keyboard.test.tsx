import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ OS: 'android' as string, Version: 36 as number | string }));
const reanimated = vi.hoisted(() => ({
  height: { value: 0 },
  animatedPropsGetter: null as null | (() => Record<string, unknown>),
  scrollTo: vi.fn(),
  sharedValues: [] as Array<{ value: number }>,
  keyboardHandlers: null as null | { onMove?: (e: { height: number }) => void; onEnd?: (e: { height: number }) => void },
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
  scrollTo: (...args: unknown[]) => reanimated.scrollTo(...args),
  useAnimatedProps: (fn: () => Record<string, unknown>) => {
    reanimated.animatedPropsGetter = fn;
    return { __animatedProps: true };
  },
  useAnimatedReaction: vi.fn(),
  useAnimatedRef: () => React.useRef(null),
  useSharedValue: (initial: number) => {
    const ref = React.useRef<{ value: number } | null>(null);
    if (!ref.current) {
      ref.current = { value: initial };
      reanimated.sharedValues.push(ref.current);
    }
    return ref.current;
  },
}));
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardChatScrollView: 'KeyboardChatScrollView',
  KeyboardStickyView: 'KeyboardStickyView',
  useKeyboardHandler: (handlers: { onMove?: (e: { height: number }) => void; onEnd?: (e: { height: number }) => void }) => {
    reanimated.keyboardHandlers = handlers;
  },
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
  reanimated.scrollTo.mockClear();
  reanimated.sharedValues.length = 0;
  reanimated.keyboardHandlers = null;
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

it('advances the Android clamp content bound with tail growth before onContentSizeChange arrives, while preserving keyboard-dismiss clamping', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let notifyGrowth!: (delta: number) => void;
  const subscribePinned = vi.fn((listener: (pinned: boolean) => void) => {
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
  const offsetY = scroll().props.scrollViewOffset as { value: number };

  // Seed viewport + content height with keyboard open (336 dp).
  act(() => scroll().props.onLayout({ nativeEvent: { layout: { height: 668 } } }));
  act(() => scroll().props.onContentSizeChange(411, 8083));
  offsetY.value = 7727;

  // Tail growth advances native scrollY on the UI thread (+83 dp) before
  // onContentSizeChange arrives; a keyboard frame must not clamp offsetY back.
  act(() => notifyGrowth(83));
  offsetY.value = 7810;
  reanimated.keyboardHandlers!.onEnd!({ height: 336 });
  expect(reanimated.scrollTo).not.toHaveBeenCalled();

  // A partial native size update (+82 dp of +83 dp) preserves the unreported
  // 1 dp growth so clamp() does not issue a backward scroll before the final
  // 1 dp update arrives.
  act(() => scroll().props.onContentSizeChange(411, 8165));
  reanimated.keyboardHandlers!.onMove!({ height: 336 });
  expect(reanimated.scrollTo).not.toHaveBeenCalled();
  // Even with keyboard closed, the remaining 1 dp bound prevents a backward clamp.
  offsetY.value = 8166 - 668;
  reanimated.keyboardHandlers!.onMove!({ height: 0 });
  expect(reanimated.scrollTo).not.toHaveBeenCalled();

  // Delivering the final 1 dp size update reconciles pending growth cleanly;
  // when the keyboard closes (#419), clamp still pulls offsetY back to the true end.
  act(() => scroll().props.onContentSizeChange(411, 8166));
  offsetY.value = 7810;
  reanimated.keyboardHandlers!.onMove!({ height: 0 });
  expect(reanimated.scrollTo).toHaveBeenCalledWith(expect.anything(), 0, 8166 - 668, false);
});
