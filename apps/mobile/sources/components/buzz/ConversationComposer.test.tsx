import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ Platform: { OS: 'android' }, Keyboard: { dismiss: () => {} }, findNodeHandle: () => 42, Linking: {} }));
const nativeChanges = vi.hoisted(() => ({
  count: { value: -1, get() { return this.value; } },
  sharedValues: [] as Array<{ value: unknown }>,
  animatedStyles: [] as Array<() => Record<string, unknown>>,
  handle: undefined as undefined | ((event: { eventCount: number; text?: string }) => void),
  input: vi.fn(), dispatch: vi.fn(), replace: vi.fn(),
  registration: { workletEventHandler: { registerForEvents: vi.fn(), unregisterFromEvents: vi.fn() } },
}));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => ({ replaceText: nativeChanges.replace }) }));
vi.mock('react-native-worklets', () => ({ runOnUISync: (fn: Function, ...args: unknown[]) => fn(...args) }));
vi.mock('react-native-reanimated', () => ({
  useAnimatedRef: () => nativeChanges.input,
  useAnimatedStyle: (fn: () => Record<string, unknown>) => {
    nativeChanges.animatedStyles.push(fn);
    return { read: fn };
  },
  dispatchCommand: nativeChanges.dispatch,
  useSharedValue: <T,>(initial: T) => {
    if (initial === -1) return nativeChanges.count;
    const sv = { value: initial };
    nativeChanges.sharedValues.push(sv);
    return sv;
  },
  useEvent: (handle: typeof nativeChanges.handle) => {
    nativeChanges.handle = handle;
    return nativeChanges.registration;
  },
}));
vi.mock('tamagui', () => ({ YStack: 'YStack', useTheme: () => ({}) }));
const settings = vi.hoisted(() => ({ size: 16, scale: 1 }));
vi.mock('@/ui/window-dimensions', () => ({ useWindowDimensions: () => ({ fontScale: settings.scale }) }));
vi.mock('@/ui/grammar', () => ({
  Motion: ({ children, ...rest }: { children?: React.ReactNode; motion?: unknown }) => React.createElement('Motion', rest, children),
  useTextSize: () => 'medium',
  typeStyle: () => ({ fontSize: settings.size, lineHeight: settings.size + 7 }),
}));
vi.mock('@/ui/grammar-root', () => ({ NativeTypeInput: 'NativeTypeInput' }));
vi.mock('@beeline/design-tokens', () => ({ typeRoles: { body: { lineHeight: 22 } } }));
vi.mock('@/components/buzz/ErrorBanner', () => ({ ErrorBanner: () => null }));
vi.mock('./HullDialog', () => ({ HullDialog: () => null }));
vi.mock('./MicGlyph', () => ({ COMPOSER_GLYPH_SIZE: 20 }));
vi.mock('./VoiceBar', () => ({ VoiceBar: () => null }));
vi.mock('./RuntimeErrorBoundary', () => ({ RuntimeErrorBoundary: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('./BeelineMarkSpinner', () => ({ BeelineMarkSpinner: () => null }));
vi.mock('./SurfaceGlyphLoader', () => ({ SurfaceGlyphLoader: () => null }));
vi.mock('@/buzz/speech-input', () => ({ useSpeechInput: () => ({ state: 'idle', capability: 'unavailable' }) }));
vi.mock('lucide-react-native', () => ({ ArrowUp: 'ArrowUp', AudioLines: 'AudioLines', Mic: 'Mic', Plus: 'Plus', Square: 'Square' }));
vi.mock('@/ui/screens/composer/ComposerChrome', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  return {
    ComposerAdjuncts: Pass, ComposerAttachment: () => null, ComposerButton: () => null, ComposerGlyph: () => null,
    ComposerControls: Pass, ComposerFrame: Pass, ComposerListening: () => null, ComposerMoreAttachments: () => null,
    ComposerNote: () => null, ComposerReply: () => null, ComposerStatus: () => null,
  };
});

import { ConversationComposer } from './ConversationComposer';

import { Platform } from 'react-native';

const props = {
  value: '', height: 26, maxHeight: 132, focused: false, disabled: false, placeholder: 'Message #design-proof',
  onChangeText: () => {}, onContentSizeChange: () => {}, onFocus: () => {}, onBlur: () => {}, onKeyPress: () => {}, onSend: () => {},
};

for (const os of ['ios', 'android', 'web'] as const) {
  it.each([15, 16, 19])(`paints the final ${os} baseline and intrinsically sized hint at %i pt`, size => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    Platform.OS = os;
    settings.size = size;
    settings.scale = 1.3;
    const commits: string[] = [];
    const draw = (value: string, height: number) => <React.Profiler id="composer" onRender={(_, phase) => commits.push(phase)}>
      <ConversationComposer {...props} value={value} height={height} />
    </React.Profiler>;
    let tree: any;
    act(() => { tree = create(draw('', 26)); });
    const input = () => tree.root.findByType('NativeTypeInput' as any);
    expect(commits).toEqual(['mount']);
    expect(input().props.box.height).toBeUndefined();
    expect(input().props.placeholder).toBe(props.placeholder);
    const baseline = input().props.translateY;
    const capOffset = size * (os === 'web' ? 1 : settings.scale) * 0.004;
    expect(baseline).toBeCloseTo(capOffset + (os === 'web' ? 3 : 0));
    act(() => tree.update(draw('first\nsecond\nthird', 84)));
    expect(input().props.box.height).toBeUndefined();
    if (os === 'android') {
      expect(input().props.centered).toBe(false);
      expect(input().props.trimFontPadding).toBe(true);
      expect(input().props.placeholder).toBeUndefined();
      // Native UI-thread clear immediately collapses wrapper maxHeight before React re-renders.
      const motion = tree.root.findByType('Motion' as any);
      expect(motion.props.motion.read().maxHeight).toBe(props.maxHeight);
      nativeChanges.handle?.({ eventCount: 99, text: '' });
      expect(motion.props.motion.read().maxHeight).toBe(Math.max(26, Math.ceil(size * settings.scale * 1.276)));
    }
    act(() => tree.update(draw('', 84)));
    if (os === 'android') {
      expect(input().props.centered).toBe(true);
      expect(input().props.trimFontPadding).toBe(true);
      expect(input().props.placeholder).toBe(props.placeholder);
    }
    expect(input().props.scrollEnabled).toBe(false);
    expect(input().props.translateY).toBe(baseline);
    expect(commits).toEqual(['mount', 'update', 'update']);
    act(() => tree.unmount());
  });
}

it('keeps the Android baseline centered when a leading tag alternates line and view height reports', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Platform.OS = 'android';
  settings.size = 16;
  settings.scale = 1;
  const tagHandles = new Set(['ruby']);
  const draw = (value: string, height: number) =>
    <ConversationComposer {...props} value={value} height={height} tagHandles={tagHandles} />;
  let tree: any;
  act(() => { tree = create(draw('@ruby ', 26)); });
  const input = () => tree.root.findByType('NativeTypeInput' as any);

  // The Room rounds the native text and fallback view heights up, then clamps
  // them to the minimum (20.19 and 26.67 become 26 and 27).
  for (const [value, height] of [['@ruby h', 27], ['@ruby hi', 26], ['@ruby hi a', 27]] as const) {
    act(() => tree.update(draw(value, height)));
    expect(input().props.centered).toBe(true);
  }
  act(() => tree.update(draw('@ruby hi\nsecond line', 41)));
  expect(input().props.centered).toBe(false);
  act(() => tree.update(draw('@ruby hi', 27)));
  expect(input().props.centered).toBe(true);
  act(() => tree.unmount());
});

it('ignores native size reports from the input consumed by send', () => {
  Platform.OS = 'android';
  let revision = 0;
  const onContentSizeChange = vi.fn();
  const render = () => <ConversationComposer {...props} inputRevision={revision}
    isInputRevisionCurrent={input => input === revision} onContentSizeChange={onContentSizeChange} />;
  let tree: any;
  act(() => { tree = create(render()); });
  const input = () => tree.root.findByType('NativeTypeInput' as any);
  const oldSize = input().props.onContentSizeChange;
  revision++;
  act(() => tree.update(render()));
  oldSize({ nativeEvent: { contentSize: { height: 84 } } });
  input().props.onContentSizeChange({ nativeEvent: { contentSize: { height: 26 } } });
  expect(onContentSizeChange.mock.calls.map(([event]) => event.nativeEvent.contentSize.height)).toEqual([26]);
  act(() => tree.unmount());
});

it.each(['android', 'ios'] as const)('accepts a fresh %s edit before the send revision renders', os => {
  Platform.OS = os;
  let revision = 0;
  const onChangeText = vi.fn();
  const nativeRevision: { current: number; replaceNativeText?(text: string): void } = { current: 0 };
  const render = () => <ConversationComposer {...props} inputRevision={revision}
    nativeInputRevision={nativeRevision} isInputRevisionCurrent={input => input === revision} onChangeText={onChangeText} />;
  let tree: ReturnType<typeof create>;
  act(() => { tree = create(render()); });
  const input = () => tree.root.findByType('NativeTypeInput' as any);
  const original = input();
  for (let send = 0; send < 2; send++) {
    if (os === 'ios') nativeChanges.handle!({ eventCount: send * 2 });
    else nativeChanges.replace.mockReturnValueOnce(send * 2);
    nativeRevision.current = ++revision;
    nativeRevision.replaceNativeText!('');
    if (os === 'android') expect(nativeChanges.replace).toHaveBeenLastCalledWith(42, '');
    else expect(nativeChanges.dispatch).toHaveBeenLastCalledWith(nativeChanges.input, 'setTextAndSelection', [send * 2, '', 0, 0]);
    const stale = { nativeEvent: { eventCount: send * 2, text: 'sent' } };
    input().props.onChange(stale);
    const fresh = { nativeEvent: { eventCount: send * 2 + 1, text: 'n' } };
    input().props.onChange(fresh);
    expect(onChangeText).toHaveBeenCalledTimes(send + 1);
    act(() => tree.update(render()));
    expect(input() === original).toBe(true);
    input().props.onChange(stale);
    input().props.onChange(fresh);
  }
  expect(onChangeText.mock.calls).toEqual([['n'], ['n']]);
  act(() => tree.unmount());
});

it('fences an Android IME edit made while the replacement is queued', () => {
  Platform.OS = 'android';
  const revision = { current: 0 } as { current: number; replaceNativeText?(text: string): void };
  const onChangeText = vi.fn();
  let tree: ReturnType<typeof create>;
  act(() => { tree = create(<ConversationComposer {...props} value="sent" inputRevision={0}
    nativeInputRevision={revision} isInputRevisionCurrent={r => r === revision.current} onChangeText={onChangeText} />); });
  const deliver = tree.root.findByType('NativeTypeInput' as any).props.onChange;
  let nativeCount = 4;
  let nativeText = 'sent';
  const imeEdit = () => {
    nativeText += '!';
    return { nativeEvent: { text: nativeText, eventCount: ++nativeCount } };
  };
  let queuedEdit!: ReturnType<typeof imeEdit>;
  // Android rejects a Fabric command whose count predates an IME edit.
  nativeChanges.dispatch.mockImplementationOnce((_ref, _name, [count, text]) => {
    queuedEdit = imeEdit();
    if (count >= nativeCount) nativeText = text;
  });
  nativeChanges.replace.mockImplementationOnce((_tag, text) => {
    queuedEdit = imeEdit();
    nativeText = text;
    return ++nativeCount;
  });
  try {
    nativeChanges.handle!({ eventCount: nativeCount });
    revision.current++;
    revision.replaceNativeText!('');
    deliver(queuedEdit);
    expect(onChangeText).not.toHaveBeenCalled();
    expect(nativeText).toBe('');
    deliver({ nativeEvent: { text: 'sent', eventCount: ++nativeCount } });
    expect(onChangeText.mock.calls).toEqual([['sent']]);
  } finally {
    nativeChanges.dispatch.mockReset();
    nativeChanges.replace.mockReset();
    act(() => tree.unmount());
  }
});

it('shrinks the web textarea in the deletion commit and reports each size once', () => {
  Platform.OS = 'web';
  let lines = 4;
  const textarea = {
    style: { height: '' }, scrollWidth: 300,
    get scrollHeight() { return Math.max(parseInt(this.style.height), lines * 20); },
  };
  const onContentSizeChange = vi.fn();
  const render = () => <ConversationComposer {...props} height={80} value={Array(lines).fill('line').join('\n')}
    onContentSizeChange={onContentSizeChange} />;
  let tree: ReturnType<typeof create>;
  act(() => { tree = create(render(), { createNodeMock: (element: React.ReactElement) =>
    element.type === 'NativeTypeInput' ? textarea : null }); });
  expect(textarea.style.height).toBe('80px');
  lines = 1;
  act(() => tree.update(render()));
  act(() => tree.update(render()));
  expect(textarea.style.height).toBe('26px');
  expect(onContentSizeChange.mock.calls.map(([event]) => event.nativeEvent.contentSize.height)).toEqual([80, 26]);
  act(() => tree.unmount());
});
