import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';

// A quote reply is closed off by a 1 px stroke hairline (with 4 px clearance
// when controls follow directly), and staged file thumbnails keep 8 px above
// and below them, with or without a reply.
vi.mock('react-native-worklets', () => ({ runOnUISync: (fn: Function, ...args: unknown[]) => fn(...args) }));
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  useAnimatedRef: () => () => null,
  useAnimatedStyle: (fn: () => unknown) => fn(),
  useEvent: () => ({ workletEventHandler: { registerForEvents: () => {}, unregisterFromEvents: () => {} } }),
  useSharedValue: (initial: unknown) => ({ value: initial }),
}));
vi.mock('react-native', () => ({ Platform: { OS: 'android' }, Keyboard: { dismiss: () => {} }, Linking: {}, findNodeHandle: () => null }));
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('expo-image', () => ({ Image: 'Image' }));
vi.mock('@/ui/grammar-root', () => ({ NativeTypeInput: 'NativeTypeInput' }));
vi.mock('@/components/buzz/ErrorBanner', () => ({ ErrorBanner: () => null }));
vi.mock('./HullDialog', () => ({ HullDialog: () => null }));
vi.mock('./VoiceBar', () => ({ VoiceBar: () => null }));
vi.mock('./RuntimeErrorBoundary', () => ({ RuntimeErrorBoundary: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('./SurfaceGlyphLoader', () => ({ SurfaceGlyphLoader: () => null }));
vi.mock('@/buzz/speech-input', () => ({ useSpeechInput: () => ({ state: 'idle', capability: 'unavailable' }) }));
vi.mock('@/buzz/report-time', () => ({ useReaderZone: () => 'UTC' }));
vi.mock('@beeline/api-contract/report-time', () => ({ localizeReportTimes: (text: string) => text }));
vi.mock('@beeline/api-contract/phone', () => ({ VOICE_LONG_PRESS_MS: 450 }));

import { ConversationComposer } from './ConversationComposer';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The app's space scale: step "1" is 4 px and step "2" is 8 px. */
const px = (value: unknown) => value === '1' ? 4 : value === '2' ? 8 : typeof value === 'number' ? value : 0;
const top = (node: any) => px(node.props.paddingTop ?? node.props.paddingVertical);
const bottom = (node: any) => px(node.props.paddingBottom ?? node.props.paddingVertical);
const files = [{ uri: 'file:///cover.png', name: 'cover.png', mimeType: 'image/png', sizeLabel: '18 KB', uploadState: 'uploaded' as const }];
const reply = { handle: 'ruby', preview: 'Agreed.' };

function render(withReply: boolean, withFiles: boolean) {
  let tree: any;
  act(() => {
    tree = create(<ConversationComposer value="" height={26} focused={false} disabled={false} onChangeText={() => {}}
      onContentSizeChange={() => {}} onFocus={() => {}} onBlur={() => {}} onKeyPress={() => {}} onSend={() => {}}
      testIDPrefix="chat" {...(withReply ? { reply, onCancelReply: () => {} } : {})}
      {...(withFiles ? { attachments: files, onRemoveAttachment: () => {} } : {})} />);
  });
  const host = (testID: string) => tree.root.findAll((node: any) => typeof node.type === 'string' && node.props.testID === testID)[0];
  return { banner: host('reply-composer-banner'), row: host('chat-attachment-row'), tree };
}
const hairline = (node: any) => {
  expect(node.props.borderBottomWidth).toBe(1);
  expect(node.props.borderColor).toBe('stroke');
};

it('reply only: a 1 px hairline under the reply with 4 px clearance to the controls', () => {
  const { banner, row, tree } = render(true, false);
  hairline(banner);
  expect(banner.props.marginBottom).toBe('1');
  expect(px(banner.props.marginBottom)).toBe(4);
  expect(row).toBeUndefined();
  act(() => tree.unmount());
});

it('files only: 8 px above and below the thumbnails', () => {
  const { banner, row, tree } = render(false, true);
  expect(banner).toBeUndefined();
  expect(top(row)).toBe(8);
  expect(bottom(row)).toBe(8);
  act(() => tree.unmount());
});

it('reply and files: the hairline sits flush on the tray, keeping 8 px above and below the thumbnails', () => {
  const { banner, row, tree } = render(true, true);
  hairline(banner);
  expect(banner.props.marginBottom).toBeUndefined();
  expect(px(banner.props.marginBottom) + top(row)).toBe(8);
  expect(top(row)).toBe(8);
  expect(bottom(row)).toBe(8);
  act(() => tree.unmount());
});
