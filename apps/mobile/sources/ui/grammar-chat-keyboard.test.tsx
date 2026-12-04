import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  type Reaction = {
    read: () => unknown;
    react: (current: unknown, previous: unknown) => void;
    previous: unknown;
  };
  const sharedValues: Array<{ value: unknown }> = [];
  const reactions: Reaction[] = [];
  const animatedPropsFns: Array<() => Record<string, unknown>> = [];
  const scrollTo = vi.fn();
  const measure = vi.fn(() => ({ height: 600 }));
  const keyboard = {
    height: { value: 0 },
    progress: { value: 0 },
    handlers: [] as Array<{
      onStart?: (e: { height: number }) => void;
      onMove?: (e: { height: number }) => void;
      onEnd?: (e: { height: number }) => void;
    }>,
  };
  return {
    sharedValues,
    reactions,
    animatedPropsFns,
    scrollTo,
    measure,
    keyboard,
    flushReactions() {
      for (const reaction of reactions) {
        const current = reaction.read();
        const prev = reaction.previous;
        reaction.previous = current;
        if (JSON.stringify(current) !== JSON.stringify(prev)) {
          reaction.react(current, prev);
        }
      }
    },
    reset() {
      sharedValues.length = 0;
      reactions.length = 0;
      animatedPropsFns.length = 0;
      scrollTo.mockClear();
      measure.mockClear();
      keyboard.height.value = 0;
      keyboard.progress.value = 0;
      keyboard.handlers = [];
      measure.mockImplementation(() => ({ height: 600 }));
    },
  };
});

const platform = vi.hoisted(() => ({ OS: 'android' as string, Version: 36 as number | string }));
vi.mock('react-native', () => ({ Platform: platform }));
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardChatScrollView: React.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) =>
    React.createElement('KeyboardChatScrollView', { ...props, ref })),
  useReanimatedKeyboardAnimation: () => ({ height: mocks.keyboard.height, progress: mocks.keyboard.progress }),
  useKeyboardHandler: (handlers: {
    onStart?: (e: { height: number }) => void;
    onMove?: (e: { height: number }) => void;
    onEnd?: (e: { height: number }) => void;
  }) => {
    mocks.keyboard.handlers.push(handlers);
  },
}));
vi.mock('react-native-reanimated', async () => {
  const ReactMod = await import('react');
  const ScrollView = ReactMod.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) =>
    ReactMod.createElement('AnimatedScrollView', { ...props, ref }));
  return {
    default: { ScrollView },
    measure: mocks.measure,
    scrollTo: mocks.scrollTo,
    useAnimatedRef: () => {
      const refRef = ReactMod.useRef<ReturnType<typeof Object.assign> | null>(null);
      if (!refRef.current) refRef.current = Object.assign(() => ({}), { current: {} });
      return refRef.current;
    },
    useSharedValue: <T,>(initial: T) => {
      const svRef = ReactMod.useRef<{ value: T } | null>(null);
      if (!svRef.current) {
        svRef.current = { value: initial };
        mocks.sharedValues.push(svRef.current);
      }
      return svRef.current;
    },
    useDerivedValue: <T,>(fn: () => T) => {
      const fnRef = ReactMod.useRef(fn);
      fnRef.current = fn;
      const derivedRef = ReactMod.useRef<{ readonly value: T } | null>(null);
      if (!derivedRef.current) {
        derivedRef.current = {
          get value() {
            return fnRef.current();
          },
        };
      }
      return derivedRef.current;
    },
    useAnimatedReaction: (read: () => unknown, react: (current: unknown, previous: unknown) => void) => {
      const entryRef = ReactMod.useRef<{ read: () => unknown; react: (c: unknown, p: unknown) => void; previous: unknown } | null>(null);
      if (!entryRef.current) {
        entryRef.current = { read, react, previous: read() };
        mocks.reactions.push(entryRef.current);
      } else {
        entryRef.current.read = read;
        entryRef.current.react = react;
      }
    },
    useAnimatedProps: (fn: () => Record<string, unknown>) => {
      mocks.animatedPropsFns.push(fn);
      return { animatedPropsFn: fn };
    },
  };
});

import { AndroidChatScrollView, ChatKeyboardScrollView, chatKeyboardPlatform } from './grammar-chat-keyboard';

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
  if (renderer) {
    act(() => renderer!.unmount());
    renderer = undefined;
  }
  mocks.reset();
});

it('reconciles stale KeyboardChatScrollView offset via extraContentPadding across landscape -> portrait with keyboard open', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  // Start in landscape with 3-button nav on the side (offset = 0) and keyboard open.
  mocks.keyboard.height.value = -240;
  mocks.keyboard.progress.value = 1;
  act(() => {
    renderer = create(<ChatKeyboardScrollView offset={0} />);
  });
  const inner = () => renderer!.root.findByType('KeyboardChatScrollView' as never);
  expect(inner().props.extraContentPadding.value).toBe(0);

  // Native Android onKeyboardResized fires for portrait (335dp) before React updates safe-area offset (48dp).
  mocks.keyboard.height.value = -335;
  mocks.keyboard.handlers.forEach((h) => h.onStart?.({ height: 335 }));
  mocks.keyboard.handlers.forEach((h) => h.onEnd?.({ height: 335 }));
  expect(inner().props.extraContentPadding.value).toBe(0);

  // React commits the new portrait safe-area offset (48dp): extraContentPadding subtracts the exact 48dp delta.
  act(() => {
    renderer!.update(<ChatKeyboardScrollView offset={48} />);
  });
  mocks.flushReactions();
  expect(inner().props.extraContentPadding.value).toBe(-48);

  // Closing the keyboard resets the correction on onStart so close animates with the new offset cleanly.
  mocks.keyboard.handlers.forEach((h) => h.onStart?.({ height: 0 }));
  expect(inner().props.extraContentPadding.value).toBe(0);
});

it('clamps AndroidChatScrollView overscroll on viewport growth while keyboard stays open, without moving scrolled-up history', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mocks.keyboard.height.value = -287;
  mocks.keyboard.progress.value = 1;

  act(() => {
    renderer = create(
      <ChatKeyboardScrollView offset={48}>
        <AndroidChatScrollView />
      </ChatKeyboardScrollView>,
    );
  });
  const scrollView = renderer!.root.findByType('AnimatedScrollView' as never);
  const offsetY = scrollView.props.scrollViewOffset as { value: number };

  // Landscape geometry: viewport 176, content 1000, keyboard inset capped to viewport (176).
  mocks.measure.mockReturnValue({ height: 176 });
  act(() => {
    scrollView.props.onLayout({ nativeEvent: { layout: { width: 815, height: 176 } } });
    scrollView.props.onContentSizeChange(815, 1000);
  });
  offsetY.value = 1000; // at landscape tail (1000 - 176 + min(176, 239))
  mocks.flushReactions();
  expect(mocks.scrollTo).not.toHaveBeenCalled();

  // Rotate to portrait with keyboard still open: viewport grows to 567 -> maxScroll = 1000 - 567 + 239 = 672.
  mocks.measure.mockReturnValue({ height: 567 });
  act(() => {
    scrollView.props.onLayout({ nativeEvent: { layout: { width: 411, height: 567 } } });
  });
  mocks.flushReactions();
  expect(mocks.scrollTo).toHaveBeenLastCalledWith(expect.anything(), 0, 672, false);

  // Scrolled-up reader (offsetY = 200 < maxScroll) is untouched on further resize.
  mocks.scrollTo.mockClear();
  offsetY.value = 200;
  mocks.measure.mockReturnValue({ height: 610 });
  act(() => {
    scrollView.props.onLayout({ nativeEvent: { layout: { width: 411, height: 610 } } });
  });
  mocks.flushReactions();
  expect(mocks.scrollTo).not.toHaveBeenCalled();

  // When keyboard sinks behind the 48dp navigation bar (-14dp), AndroidChatScrollView
  // clamps straight to resting maxScroll (1000 - 610 = 390) without waiting for height=0.
  offsetY.value = 390 + 12;
  mocks.keyboard.height.value = -14;
  mocks.keyboard.progress.value = 0.04;
  mocks.flushReactions();
  expect(mocks.scrollTo).toHaveBeenLastCalledWith(expect.anything(), 0, 390, false);
});

it('clamps synchronously inside Android onMove using live UI-thread measure() after composer collapse', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mocks.keyboard.height.value = -336;
  mocks.keyboard.progress.value = 1;
  act(() => {
    renderer = create(
      <ChatKeyboardScrollView offset={48}>
        <AndroidChatScrollView />
      </ChatKeyboardScrollView>,
    );
  });
  const scrollView = renderer!.root.findByType('AnimatedScrollView' as never);
  const offsetY = scrollView.props.scrollViewOffset as { value: number };

  // Expanded 4-line composer leaves a 556dp viewport; JS onLayout records 556.
  mocks.measure.mockReturnValue({ height: 556 });
  act(() => {
    scrollView.props.onLayout({ nativeEvent: { layout: { width: 411, height: 556 } } });
    scrollView.props.onContentSizeChange(411, 2000);
  });
  // Composer collapses to 1 line on the UI thread (live measure is now 612dp) while JS onLayout is still stale at 556dp.
  mocks.measure.mockReturnValue({ height: 612 });
  offsetY.value = 1732; // at open tail before collapse
  mocks.scrollTo.mockClear();

  // First dismiss frame arrives (h=83dp, offset=48 -> inset=35dp): clamps synchronously to 2000 - 612 + 35 = 1423 (no 56dp stale-viewport gap).
  mocks.keyboard.handlers.forEach((h) => h.onMove?.({ height: 83 }));
  expect(mocks.scrollTo).toHaveBeenLastCalledWith(expect.anything(), 0, 1423, false);

  // Keyboard sinks behind the 48dp navigation bar (h=12dp -> inset=0): settles directly to 2000 - 612 = 1388.
  offsetY.value = 1423;
  mocks.keyboard.handlers.forEach((h) => h.onMove?.({ height: 12 }));
  expect(mocks.scrollTo).toHaveBeenLastCalledWith(expect.anything(), 0, 1388, false);
});

it('leaves keyboard dismissal to each platform natively without hijacking Android IME gestures', () => {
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
    dismissMode: 'on-drag',
  });

  platform.OS = 'android';
  platform.Version = 36;
});
