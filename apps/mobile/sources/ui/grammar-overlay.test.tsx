import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  measuredHeight: 87,
  keyboardHeight: { value: 0 },
  keyboardProgress: { value: 0 },
  frameCallbacks: [] as Array<{ fn: () => void; active: boolean }>,
}));

vi.mock('@/ui/window-dimensions', () => ({
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
}));
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardGestureArea: (props: Record<string, unknown>) => React.createElement('KeyboardGestureArea', props),
  useReanimatedKeyboardAnimation: () => ({
    height: state.keyboardHeight,
    progress: state.keyboardProgress,
  }),
}));
vi.mock('react-native-reanimated', () => ({
  default: {
    View: (props: Record<string, unknown>) => React.createElement('AnimatedView', props),
    Text: (props: Record<string, unknown>) => React.createElement('AnimatedText', props),
  },
  measure: () => ({ height: state.measuredHeight, width: 390, x: 0, y: 0, pageX: 0, pageY: 0 }),
  runOnJS: (fn: (...args: unknown[]) => unknown) => fn,
  useAnimatedRef: () => () => null,
  useAnimatedStyle: (factory: () => unknown) => factory(),
  useFrameCallback: (fn: () => void, active = true) => {
    const entry = { fn, active };
    state.frameCallbacks.push(entry);
    return { setActive: vi.fn(), isActive: active };
  },
  useSharedValue: (initial: number) => {
    const ref = React.useRef({ value: initial });
    return ref.current;
  },
  useReducedMotion: () => false,
  Easing: { bezier: () => 'bezier', cubic: 'cubic', linear: 'linear', inOut: (v: unknown) => v, out: (v: unknown) => v },
  withRepeat: (v: unknown) => v,
  withSequence: (...v: unknown[]) => v[0],
  withTiming: (v: unknown) => v,
}));

import { KeyboardChatFooter } from './grammar-overlay';

describe('KeyboardChatFooter resting chrome height reporting', () => {
  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    state.measuredHeight = 87;
    state.keyboardHeight.value = 0;
    state.keyboardProgress.value = 0;
    state.frameCallbacks = [];
  });

  const runLatestFrameCallback = () => {
    const latest = state.frameCallbacks.at(-1);
    if (latest?.active) latest.fn();
  };

  it('keeps Frame-1 seeded chromeHeight steady when live measurement matches, and still overwrites when geometry changes', () => {
    const reported: number[] = [];
    const chromeHeight = { value: 87 } as import('react-native-reanimated').SharedValue<number>;
    let tree: any;
    act(() => {
      tree = create(
        <KeyboardChatFooter
          native
          chromeHeight={chromeHeight}
          restingKey="ios|390|100|34|0|0|0|medium"
          onRestingChromeHeight={(h) => reported.push(h)}
        >
          {React.createElement('View', { testID: 'composer' })}
        </KeyboardChatFooter>,
      );
    });

    // Frame 1 seeded chromeHeight already matches live footer geometry (no 0 -> 87 shift).
    expect(chromeHeight.value).toBe(87);
    runLatestFrameCallback();
    expect(chromeHeight.value).toBe(87);
    expect(reported).toEqual([87]);

    // Subsequent identical frames do not spam JS callbacks.
    runLatestFrameCallback();
    expect(reported).toEqual([87]);

    // Live geometry changes (e.g. rotation / multi-line draft) immediately update chromeHeight and report the new height.
    state.measuredHeight = 112;
    act(() => {
      tree.update(
        <KeyboardChatFooter
          native
          chromeHeight={chromeHeight}
          restingKey="ios|390|100|34|0|0|2|medium"
          onRestingChromeHeight={(h) => reported.push(h)}
        >
          {React.createElement('View', { testID: 'composer' })}
        </KeyboardChatFooter>,
      );
    });
    runLatestFrameCallback();
    expect(chromeHeight.value).toBe(112);
    expect(reported).toEqual([87, 112]);
    act(() => tree.unmount());
  });

  it('suppresses resting cache writes while the keyboard is open or when a transient tray hides restingKey', () => {
    const reported: number[] = [];
    const chromeHeight = { value: 87 } as import('react-native-reanimated').SharedValue<number>;
    state.measuredHeight = 140;
    state.keyboardHeight.value = -300;
    state.keyboardProgress.value = 1;

    let tree: any;
    act(() => {
      tree = create(
        <KeyboardChatFooter
          native
          chromeHeight={chromeHeight}
          restingKey="ios|390|100|34|0|0|0|medium"
          onRestingChromeHeight={(h) => reported.push(h)}
        >
          {React.createElement('View', { testID: 'composer' })}
        </KeyboardChatFooter>,
      );
    });

    // Live chromeHeight still updates for the open keyboard, but resting cache write is suppressed.
    runLatestFrameCallback();
    expect(chromeHeight.value).toBe(140);
    expect(reported).toEqual([]);

    // Closing keyboard with restingKey omitted (transient tray open) also suppresses writes.
    state.keyboardHeight.value = 0;
    state.keyboardProgress.value = 0;
    act(() => {
      tree.update(
        <KeyboardChatFooter
          native
          chromeHeight={chromeHeight}
          restingKey={undefined}
          onRestingChromeHeight={(h) => reported.push(h)}
        >
          {React.createElement('View', { testID: 'composer' })}
        </KeyboardChatFooter>,
      );
    });
    runLatestFrameCallback();
    expect(reported).toEqual([]);
    act(() => tree.unmount());
  });

  it('reports resting height on Android nativeChrome onLayout only while keyboard is closed', () => {
    const reported: number[] = [];
    const chromeHeight = { value: 0 } as import('react-native-reanimated').SharedValue<number>;
    let tree: any;
    act(() => {
      tree = create(
        <KeyboardChatFooter
          native
          nativeChrome
          chromeHeight={chromeHeight}
          restingKey="android|390|100|24|0|0|0|medium"
          onRestingChromeHeight={(h) => reported.push(h)}
        >
          {React.createElement('View', { testID: 'composer' })}
        </KeyboardChatFooter>,
      );
    });

    const footer = tree.root.findByProps({ nativeID: 'chat-keyboard-footer' });
    state.keyboardHeight.value = -260;
    state.keyboardProgress.value = 1;
    act(() => footer.props.onLayout({ nativeEvent: { layout: { height: 120 } } }));
    expect(chromeHeight.value).toBe(120);
    expect(reported).toEqual([]);

    state.keyboardHeight.value = 0;
    state.keyboardProgress.value = 0;
    act(() => footer.props.onLayout({ nativeEvent: { layout: { height: 85 } } }));
    expect(chromeHeight.value).toBe(85);
    expect(reported).toEqual([85]);
    act(() => tree.unmount());
  });
});
