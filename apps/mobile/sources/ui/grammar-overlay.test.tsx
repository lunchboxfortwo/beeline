import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  measuredHeight: 87,
  keyboardHeight: { value: 0 },
  keyboardProgress: { value: 0 },
  frameCallbacks: [] as Array<{ fn: () => void; active: boolean }>,
  deferRunOnJS: false,
  queuedJs: [] as Array<() => void>,
}));

vi.mock('react-native-mmkv', () => ({
  MMKV: class {
    private readonly map = new Map<string, string>();
    getString(key: string) { return this.map.get(key); }
    set(key: string, value: string) { this.map.set(key, value); }
    delete(key: string) { this.map.delete(key); }
  },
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
  runOnJS: (fn: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
    if (state.deferRunOnJS) {
      state.queuedJs.push(() => fn(...args));
      return;
    }
    return fn(...args);
  },
  useAnimatedRef: () => () => null,
  useAnimatedStyle: (factory: () => unknown) => factory(),
  useFrameCallback: (fn: () => void, active = true) => {
    const entry = { fn, active };
    state.frameCallbacks.push(entry);
    return { setActive: vi.fn(), isActive: active };
  },
  useSharedValue: (initial: unknown) => {
    const ref = React.useRef({ value: initial });
    return ref.current;
  },
  useReducedMotion: () => false,
  Easing: { bezier: () => 'bezier', cubic: 'cubic', linear: 'linear', inOut: (v: unknown) => v, out: (v: unknown) => v },
  withRepeat: (v: unknown) => v,
  withSequence: (...v: unknown[]) => v[0],
  withTiming: (v: unknown) => v,
}));

import {
  chatChromeHeightCacheKey,
  createChatChromeHeightCache,
  type ChatChromeHeightKeyInput,
} from '@/buzz/chat-chrome-height-cache';
import { KeyboardChatFooter } from './grammar-overlay';

describe('KeyboardChatFooter resting chrome height reporting', () => {
  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    state.measuredHeight = 87;
    state.keyboardHeight.value = 0;
    state.keyboardProgress.value = 0;
    state.frameCallbacks = [];
    state.deferRunOnJS = false;
    state.queuedJs = [];
  });

  const runLatestFrameCallback = () => {
    const latest = state.frameCallbacks.at(-1);
    if (latest?.active) latest.fn();
  };

  const flushQueuedJs = () => {
    const pending = state.queuedJs.splice(0);
    for (const work of pending) work();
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

  it('discards a queued runOnJS resting report if the layout key changes before the callback runs', () => {
    state.deferRunOnJS = true;
    const cache = createChatChromeHeightCache(null);
    const portrait: ChatChromeHeightKeyInput = {
      os: 'ios',
      windowWidth: 390,
      fontScale: 1,
      insetsBottom: 34,
      hasTurnChrome: false,
      isReadOnlyFooter: false,
      draftLineCount: 0,
      textSize: 'medium',
    };
    const landscape: ChatChromeHeightKeyInput = {
      ...portrait,
      windowWidth: 844,
      insetsBottom: 21,
    };
    const portraitKey = chatChromeHeightCacheKey(portrait);
    const landscapeKey = chatChromeHeightCacheKey(landscape);

    const latestSurface = { input: portrait, key: portraitKey };
    const reported: Array<{ height: number; key: string | undefined }> = [];
    const onRestingChromeHeight = (measuredHeight: number, measuredKey?: string) => {
      reported.push({ height: measuredHeight, key: measuredKey });
      if (measuredKey !== undefined && measuredKey !== latestSurface.key) return;
      cache.record(latestSurface.input, measuredHeight);
    };

    const chromeHeight = { value: 0 } as import('react-native-reanimated').SharedValue<number>;
    state.measuredHeight = 87;

    let tree: any;
    act(() => {
      tree = create(
        <KeyboardChatFooter
          native
          chromeHeight={chromeHeight}
          restingKey={portraitKey}
          onRestingChromeHeight={onRestingChromeHeight}
        >
          {React.createElement('View', { testID: 'composer' })}
        </KeyboardChatFooter>,
      );
    });

    // UI thread measures portrait height 87 and queues the runOnJS report.
    runLatestFrameCallback();
    expect(state.queuedJs).toHaveLength(1);

    // Before the queued JS callback runs, rotation commits the new landscape key.
    latestSurface.input = landscape;
    latestSurface.key = landscapeKey;
    act(() => {
      tree.update(
        <KeyboardChatFooter
          native
          chromeHeight={chromeHeight}
          restingKey={landscapeKey}
          onRestingChromeHeight={onRestingChromeHeight}
        >
          {React.createElement('View', { testID: 'composer' })}
        </KeyboardChatFooter>,
      );
    });

    // Delivering the stale portrait report must NOT persist 87 under the landscape key.
    flushQueuedJs();
    expect(reported).toEqual([]);
    expect(cache.read(landscape)).toBeNull();
    expect(cache.read(portrait)).toBeNull();

    // A fresh frame measuring landscape height 74 writes cleanly under the landscape key.
    state.measuredHeight = 74;
    runLatestFrameCallback();
    expect(state.queuedJs).toHaveLength(1);
    flushQueuedJs();
    expect(reported).toEqual([{ height: 74, key: landscapeKey }]);
    expect(cache.read(landscape)).toBe(74);

    // A queued report that arrives after a transient tray clears restingKey is also discarded.
    state.measuredHeight = 96;
    runLatestFrameCallback();
    expect(state.queuedJs).toHaveLength(1);
    act(() => {
      tree.update(
        <KeyboardChatFooter
          native
          chromeHeight={chromeHeight}
          restingKey={undefined}
          onRestingChromeHeight={onRestingChromeHeight}
        >
          {React.createElement('View', { testID: 'composer' })}
        </KeyboardChatFooter>,
      );
    });
    flushQueuedJs();
    expect(reported).toEqual([{ height: 74, key: landscapeKey }]);
    expect(cache.read(landscape)).toBe(74);
    act(() => tree.unmount());
  });
});
