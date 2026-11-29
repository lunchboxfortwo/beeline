import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Desktop click-to-type: keys go to the live page while its frame holds the
// focus, a ring marks the stream, and Esc twice or a click outside gives the
// keys back. The page's frame is a stand-in: focus and messages are driven here.

vi.mock('react-native', async () => {
  const ReactModule = await import('react');
  const host = (name: string) => (props: any) => ReactModule.createElement(name, props, props.children);
  return {
    AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
    BackHandler: { addEventListener: () => ({ remove: () => {} }) },
    Platform: { OS: 'web' }, Image: host('Image'), Pressable: host('Pressable'), Text: host('Text'), View: host('View'),
  };
});
vi.mock('expo-clipboard', () => ({ getStringAsync: vi.fn(), setStringAsync: vi.fn() }));
vi.mock('tamagui', async () => ({
  ...(await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts(),
  useTheme: () => new Proxy({}, { get: (_, key) => ({ val: String(key) }) }),
}));
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('expo-image', () => ({ Image: 'Image' }));
vi.mock('@/components/buzz/sandbox-webview', () => ({ useSandboxWebView: () => null }));
vi.mock('@/sync/transport/monolith-operation', () => ({ monolithPhoneOperation: vi.fn(async () => ({ access: 'fresh-token' })) }));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/buzz/desktop-computer-pane', () => ({ openComputerInDesktopWorkPane: () => false }));
vi.mock('@/modal', () => ({ Modal: { show: vi.fn(), alert: vi.fn() } }));
vi.mock('@/components/buzz/ViewerConversationDock', () => ({ ViewerConversationDock: () => null }));

import { ComputerSessionViewer, type ComputerSessionView } from './ComputerSession';

const session = {
  id: 'session-1', title: 'Checkout', url: 'https://server.usebeeline.app/s/session-1/',
  status: 'live' as const, access: `token.${Date.now() + 3_600_000}`,
} as ComputerSessionView;

const pageWindow = { postMessage: vi.fn() };
const frame = { contentWindow: pageWindow, blur: vi.fn() };
let page: EventTarget & { activeElement: unknown };

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  page = Object.assign(new EventTarget(), { activeElement: null as unknown });
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', page);
  frame.blur.mockReset().mockImplementation(() => { page.activeElement = null; });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function render(desktop: boolean) {
  let tree: any;
  act(() => {
    tree = create(<ComputerSessionViewer session={session} desktop={desktop} onClose={() => {}} />, {
      createNodeMock: (element: { type: string }) => element.type === 'iframe' ? frame : null,
    });
  });
  return tree;
}
const ring = (tree: any) => tree.root.findAllByProps({ testID: 'computer-session-typing-ring' }).length > 0;
function clickStream() {
  // A click in the cross-origin page focuses its frame and blurs the app window.
  act(() => { page.activeElement = frame; window.dispatchEvent(new Event('blur')); vi.runOnlyPendingTimers(); });
}

it('rings the stream while it takes the keys, and a click outside gives them back', () => {
  const tree = render(true);
  expect(ring(tree)).toBe(false);
  clickStream();
  expect(ring(tree)).toBe(true);
  act(() => { page.activeElement = { tagName: 'BODY' }; window.dispatchEvent(new Event('focus')); });
  expect(ring(tree)).toBe(false);
  act(() => tree.unmount());
});

it('gives the keys back when the page reports Esc pressed twice', () => {
  const tree = render(true);
  clickStream();
  // Another frame cannot release the keys.
  act(() => window.dispatchEvent(Object.assign(new Event('message'), {
    origin: 'https://server.usebeeline.app', source: {}, data: { type: 'computer-keys-released', id: 'session-1' },
  })));
  expect(ring(tree)).toBe(true);
  act(() => window.dispatchEvent(Object.assign(new Event('message'), {
    origin: 'https://server.usebeeline.app', source: pageWindow, data: { type: 'computer-keys-released', id: 'session-1' },
  })));
  expect(frame.blur).toHaveBeenCalledOnce();
  expect(ring(tree)).toBe(false);
  act(() => tree.unmount());
});

it('draws no ring in the phone viewer', () => {
  const tree = render(false);
  clickStream();
  expect(ring(tree)).toBe(false);
  act(() => tree.unmount());
});
