import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';

// Every gap in the composer card is 8 px: reply to buttons, reply to file
// thumbnails, and file thumbnails to buttons. The quote reply draws no line.
vi.mock('react-native-worklets', () => ({ runOnUISync: (fn: Function, ...args: unknown[]) => fn(...args) }));
vi.mock('react-native-reanimated', () => ({ useAnimatedRef: () => () => null, useEvent: () => ({}), useSharedValue: () => ({ value: -1 }) }));
vi.mock('react-native', () => ({ Platform: { OS: 'android' }, Keyboard: { dismiss: () => {} }, Linking: {} }));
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

/** The app's space scale: step "2" is 8 px (the web proof measures it: evidence/artifact-viewer-glyphs/gaps.mjs). */
const px = (value: unknown) => value === '2' ? 8 : typeof value === 'number' ? value : 0;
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
const lined = (node: any) => ['borderWidth', 'borderBottomWidth', 'borderTopWidth'].some((side) => (node.props[side] ?? 0) > 0);

it('reply only: no line under the reply and 8 px to the buttons', () => {
  const { banner, row, tree } = render(true, false);
  expect(lined(banner)).toBe(false);
  expect(row).toBeUndefined();
  expect(px(banner.props.marginBottom)).toBe(8);
  act(() => tree.unmount());
});

it('files only: 8 px from the thumbnails to the buttons', () => {
  const { banner, row, tree } = render(false, true);
  expect(banner).toBeUndefined();
  expect(bottom(row)).toBe(8);
  act(() => tree.unmount());
});

it('reply and files: 8 px from the reply to the thumbnails, not 16, and 8 px to the buttons', () => {
  const { banner, row, tree } = render(true, true);
  expect(lined(banner)).toBe(false);
  expect(px(banner.props.marginBottom) + top(row)).toBe(8);
  expect(bottom(row)).toBe(8);
  act(() => tree.unmount());
});
