vi.mock('@/buzz/use-artifact-recovery', () => ({ useArtifactRecoveryGeneration: () => 0 }));
import { ViewerConversationDock } from './ViewerConversationDock';
vi.mock('./Button', () => ({ Button: 'Button' }));
vi.mock('./RunnableArtifact', () => ({ RunnableArtifact: 'RunnableArtifact' }));
import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  platformOS: { value: 'android' as string },
  safeAreaTop: { value: 42 },
  safeAreaBottom: { value: 0 },
  fetchArtifactBytes: vi.fn(),
  fetchArtifactText: vi.fn(),
  openArtifactInBrowserOrExplain: vi.fn(),
  artifactPdfLocalUri: vi.fn(),
  copyPicture: vi.fn(async () => true),
  downloadArtifact: vi.fn(async (..._args: unknown[]) => ({ outcome: 'shared' })),
  shareArtifactFile: vi.fn(async (..._args: unknown[]) => {}),
  shareArtifactText: vi.fn(async (..._args: unknown[]) => {}),
  showPictureActions: vi.fn(),
  copyText: vi.fn(async () => true),
  onClose: vi.fn(),
}));

// Shared between the StyleSheet.create factory and useUnistyles so the test
// can assert against the same spacing the header reads.
const theme = vi.hoisted(() => ({
  buzz: { roomList: { edge: 20 },
    border: '#333',
    bgBase: '#111',
    textPrimary: '#eee',
    ledgerQuiet: '#777',
    space: { sm: 8, md: 12, xl: 32 },
    layout: { row: 64 },
    type: { body: {}, bodyStrong: {}, meta: {} },
  },
}));

vi.mock('react-native', async () => {
  const ReactModule = await import('react');
  const host = (name: string) => (props: Record<string, unknown>) =>
    ReactModule.createElement(name, props, props.children as React.ReactNode);
  return {
    Platform: {
      get OS() {
        return mocks.platformOS.value;
      },
      select: (choices: Record<string, unknown>) => choices.default,
    },
    Pressable: host('Pressable'),
    PanResponder: { create: (handlers: Record<string, unknown>) => ({ panHandlers: handlers }) },
    Image: host('Image'),
    ScrollView: host('ScrollView'),
    Text: host('Text'),
    View: host('View'),
  };
});
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-webview', () => ({
  default: (props: Record<string, unknown>) => React.createElement('WebView', props, null),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({
    top: mocks.safeAreaTop.value,
    right: 0,
    bottom: mocks.safeAreaBottom.value,
    left: 0,
  }),
}));
vi.mock('@/buzz/artifact-link', () => ({
  subscribeArtifactBytesPurge: () => () => {},
  artifactPdfLocalUri: mocks.artifactPdfLocalUri,
  fetchArtifactBytes: mocks.fetchArtifactBytes,
  fetchArtifactText: mocks.fetchArtifactText,
  openArtifactInBrowserOrExplain: mocks.openArtifactInBrowserOrExplain,
}));
vi.mock('@/buzz/picture-actions', () => ({
  copyPicture: mocks.copyPicture,
  downloadArtifact: mocks.downloadArtifact,
  shareArtifactFile: mocks.shareArtifactFile,
  shareArtifactText: mocks.shareArtifactText,
  showPictureActions: mocks.showPictureActions,
}));
vi.mock('expo-clipboard', () => ({ setStringAsync: mocks.copyText }));
vi.mock('react-native-reanimated', () => ({
  default: {
    View: (props: Record<string, unknown>) =>
      React.createElement('AnimatedView', props, props.children as React.ReactNode),
  },
  FadeInDown: {},
  FadeOutDown: {},
  Easing: { linear: (t: number) => t },
  useReducedMotion: () => true,
  useSharedValue: (value: unknown) => ({ value }),
  useAnimatedStyle: () => ({}),
  withRepeat: (value: unknown) => value,
  withTiming: (value: unknown) => value,
}));
vi.mock('@/components/buzz/MonoMarkdown', () => ({
  MonoMarkdown: (props: Record<string, unknown>) =>
    React.createElement('MonoMarkdown', props, null),
}));
vi.mock('@/components/buzz/CodeHighlighter', () => ({
  CodeHighlighter: (props: Record<string, unknown>) =>
    React.createElement('CodeHighlighter', props, null),
}));
// The media views have their own suites; here the viewer is on trial for which
// view it reaches for and what it hands it.
vi.mock('@/components/buzz/ArtifactMedia', () => ({
  ArtifactImage: (props: Record<string, unknown>) =>
    React.createElement('ArtifactImage', props, null),
  ArtifactText: (props: Record<string, unknown>) =>
    React.createElement('ArtifactText', props, null),
}));
vi.mock('@/components/buzz/ArtifactPdfView', () => ({
  ArtifactPdfView: (props: Record<string, unknown>) =>
    React.createElement('ArtifactPdfView', props, null),
}));
vi.mock('@/components/buzz/ViewerConversationDock', () => ({
  ViewerConversationDock: () => null,
}));

import { ARTIFACT_DEFAULT_CANVAS } from '@/buzz/artifact';
import { ArtifactViewerSandbox, ArtifactViewerScreen } from './ArtifactViewer';
import { Btn, SafeBottom, SafeTop } from '@/ui/grammar';
import { ViewerAction, ViewerHeader } from '@/ui/screens/viewers/ViewerChrome';

const originalConsoleError = console.error;
beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  vi.spyOn(console, 'error').mockImplementation((message?: unknown, ...args: unknown[]) => {
    if (typeof message === 'string' && message.startsWith('react-test-renderer is deprecated'))
      return;
    originalConsoleError(message, ...args);
  });
});
afterAll(() => vi.restoreAllMocks());

function attachment(overrides: Record<string, unknown> = {}) {
  return {
    url: 'https://usebeeline.app/v1/media/9f0f6a50-1111-4222-8333-444455556666',
    name: 'login-mock.html',
    mimeType: 'text/html',
    size: 2048,
    kind: 'artifact' as const,
    title: 'Login mock',
    ...overrides,
  };
}

function render(element: React.ReactElement): ReactTestRenderer {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(element);
  });
  return renderer;
}

async function flush(): Promise<void> {
  // Real macrotask ticks, not just microtasks: under a loaded test worker the
  // dynamic `import('react-native-webview')` a full suite run contends with
  // needs more than a handful of Promise.resolve() turns to settle.
  for (let round = 0; round < 20; round += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe('the full-screen artifact viewer (mock 1c)', () => {
  // Phone is the default; web and desktop cases switch for one test.
  afterEach(() => { mocks.platformOS.value = 'android'; });
  // The sandbox renderer loads once per process and a web render would settle
  // it as absent, so it loads on the phone before any web case runs.
  beforeAll(async () => {
    mocks.fetchArtifactBytes.mockResolvedValue(new TextEncoder().encode('<p>warm</p>'));
    const renderer = render(<ArtifactViewerSandbox attachment={attachment()} format="html" />);
    await flush();
    act(() => renderer.unmount());
  });
  const onWeb = () => { mocks.platformOS.value = 'web'; };
  const imageScale = (renderer: ReactTestRenderer) =>
    renderer.root.findByProps({ testID: 'artifact-viewer-image-actions' }).props.scale;
  // Two quick taps in one spot on the image viewport.
  function doubleTap(renderer: ReactTestRenderer, x = 200, y = 150) {
    const viewport = renderer.root.findByProps({ testID: 'artifact-viewer-image-viewport' });
    const now = vi.spyOn(Date, 'now');
    try {
      act(() => {
        for (const at of [1000, 1100]) {
          now.mockReturnValue(at);
          viewport.props.onTouchStart({ nativeEvent: { touches: [{ pageX: x, pageY: y }], pageX: x, pageY: y } });
          now.mockReturnValue(at + 60);
          viewport.props.onTouchEnd({ nativeEvent: { touches: [], pageX: x, pageY: y } });
        }
      });
    } finally {
      now.mockRestore();
    }
  }
  it('labels runnable pages Interactive while keeping the existing game MIME', () => {
    const renderer = render(<ArtifactViewerScreen
      attachment={attachment({ mimeType: 'application/vnd.beeline.game+html', title: 'After midnight' })}
      onClose={mocks.onClose}
    />);
    expect(renderer.root.findAllByType('Text' as any).map((node: any) => node.props.children))
      .toContain('Interactive · After midnight');
    act(() => renderer.unmount());
  });

  // Web and desktop keep one action set in one order: Copy for code, text
  // and images only; Download and Open in browser on every file; Close.
  it.each([
    ['PDF', 'application/pdf', ['Download', 'Open in browser', 'Close artifact viewer']],
    ['interactive', 'application/vnd.beeline.game+html', ['Download', 'Open in browser', 'Close artifact viewer']],
    ['HTML', 'text/html', ['Download', 'Open in browser', 'Close artifact viewer']],
    ['SVG', 'image/svg+xml', ['Download', 'Open in browser', 'Close artifact viewer']],
    ['Markdown', 'text/markdown', ['Download', 'Open in browser', 'Close artifact viewer']],
    ['text', 'text/plain', ['Copy text', 'Download', 'Open in browser', 'Close artifact viewer']],
    ['image', 'image/png', ['Copy image', 'Download', 'Open in browser', 'Close artifact viewer']],
    ['unknown', 'application/zip', ['Download', 'Open in browser', 'Close artifact viewer']],
  ])('on web a %s file shows its glyph actions in order, with Open in browser and no Reopen', async (_kind, mimeType, labels) => {
    onWeb();
    mocks.openArtifactInBrowserOrExplain.mockClear();
    mocks.downloadArtifact.mockClear();
    mocks.fetchArtifactText.mockResolvedValue('notes');
    mocks.fetchArtifactBytes.mockResolvedValue(new TextEncoder().encode('<p>mock</p>'));
    mocks.artifactPdfLocalUri.mockResolvedValue('file:///cache/spec.pdf');
    const file = attachment({ mimeType, name: 'file', title: 'File' });
    const renderer = render(<ArtifactViewerScreen attachment={file} onClose={mocks.onClose} />);
    await flush();
    const header = renderer.root.findAllByType(ViewerHeader)[0]!;
    const actions = header.findAllByType(ViewerAction);
    expect(actions.map((action: any) => action.props.label)).toEqual(labels);
    expect(header.findAllByType(Btn).map((button: any) => button.props.kind)).toEqual(labels.map(() => 'icon'));
    expect(renderer.root.findAll((node: any) => typeof node.props.testID === 'string' && node.props.testID.endsWith('-reopen'))).toHaveLength(0);
    await act(async () => {
      renderer.root.findByProps({ testID: 'artifact-viewer-open-browser' }).props.onPress();
      renderer.root.findByProps({ testID: 'artifact-viewer-download' }).props.onPress();
    });
    expect(mocks.openArtifactInBrowserOrExplain).toHaveBeenCalledWith(file);
    expect(mocks.downloadArtifact).toHaveBeenCalledWith(file);
    act(() => renderer.unmount());
    mocks.openArtifactInBrowserOrExplain.mockClear();
  });

  it('on web copies a text file whole from the header', async () => {
    onWeb();
    mocks.copyText.mockClear();
    mocks.fetchArtifactText.mockResolvedValue('line one\nline two');
    const notes = attachment({ mimeType: 'text/plain', name: 'notes.txt' });
    const renderer = render(<ArtifactViewerScreen attachment={notes} onClose={mocks.onClose} />);
    await flush();
    await act(async () => { renderer.root.findByProps({ testID: 'artifact-viewer-copy' }).props.onPress(); });
    await flush();
    expect(mocks.fetchArtifactText).toHaveBeenCalledWith(notes);
    expect(mocks.copyText).toHaveBeenCalledWith('line one\nline two');
  });

  it('on web renders code in the existing viewer shell and copies the complete document', async () => {
    onWeb();
    mocks.copyText.mockClear();
    const document = {
      type: 'code' as const,
      title: 'typescript',
      inscription: 'typescript · 2 lines · 24 B',
      code: 'const first = 1;\nsecond();',
      language: 'typescript',
    };
    const renderer = render(<ArtifactViewerScreen document={document} onClose={mocks.onClose} />);

    expect(renderer.root.findByProps({ testID: 'artifact-viewer-code' })).toBeDefined();
    expect(renderer.root.findByType('CodeHighlighter').props).toMatchObject({
      code: document.code,
      language: 'typescript',
    });
    await act(async () => {
      renderer.root.findByProps({ testID: 'artifact-viewer-copy' }).props.onPress();
      await Promise.resolve();
    });
    expect(mocks.copyText).toHaveBeenCalledWith(document.code);
    const toast = renderer.root.findByProps({ testID: 'artifact-viewer-copied' });
    expect(toast.findAllByType('Text' as any).map((t: any) => t.props.children)).toContain(
      'Code copied to clipboard',
    );
  });

  it('shows a spinner while saving, ignores a second tap, and announces the save once', async () => {
    onWeb();
    let finish!: (result: { outcome: string; savedName?: string }) => void;
    mocks.downloadArtifact.mockClear();
    mocks.downloadArtifact.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const file = attachment({ mimeType: 'application/zip', name: 'build', size: 1000 });
    const renderer = render(<ArtifactViewerScreen attachment={file} onClose={mocks.onClose} />);
    await flush();
    const download = () => renderer.root.findAllByType(ViewerAction).find((action: any) => action.props.label === 'Download')!;
    await act(async () => { download().props.onPress(); });
    expect(download().props.busy).toBe(true);
    expect(renderer.root.findByProps({ testID: 'artifact-viewer-download-progress' })).toBeDefined();
    await act(async () => { download().props.onPress(); });
    expect(mocks.downloadArtifact).toHaveBeenCalledTimes(1);
    await act(async () => { finish({ outcome: 'saved', savedName: 'build (1).zip' }); await Promise.resolve(); });
    expect(download().props.busy).toBe(false);
    const toast = renderer.root.findByProps({ testID: 'artifact-viewer-copied' });
    expect(toast.findAllByType('Text' as any).map((t: any) => t.props.children)).toContain('Saved build (1).zip');
  });

  it('confirms a copied picture with a toast that dismisses itself', async () => {
    onWeb();
    vi.useFakeTimers();
    try {
      const photo = attachment({ mimeType: 'image/jpeg', name: 'photo.jpg', title: 'Photo' });
      const renderer = render(<ArtifactViewerScreen attachment={photo} onClose={mocks.onClose} />);
      await act(async () => {
        renderer.root.findByProps({ testID: 'artifact-viewer-copy' }).props.onPress();
        await Promise.resolve();
      });
      const toast = renderer.root.findByProps({ testID: 'artifact-viewer-copied' });
      expect(toast.findAllByType('Text' as any).map((t: any) => t.props.children)).toContain(
        'Image copied to clipboard',
      );
      act(() => vi.advanceTimersByTime(2000));
      expect(renderer.root.findAllByProps({ testID: 'artifact-viewer-copied' })).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a failed picture copy with a failure toast that dismisses itself', async () => {
    onWeb();
    vi.useFakeTimers();
    try {
      mocks.copyPicture.mockResolvedValueOnce(false);
      const photo = attachment({ mimeType: 'image/jpeg', name: 'photo.jpg', title: 'Photo' });
      const renderer = render(<ArtifactViewerScreen attachment={photo} onClose={mocks.onClose} />);
      await act(async () => {
        renderer.root.findByProps({ testID: 'artifact-viewer-copy' }).props.onPress();
        await Promise.resolve();
      });
      const toast = renderer.root.findByProps({ testID: 'artifact-viewer-copied' });
      const texts = toast.findAllByType('Text' as any).map((t: any) => t.props.children);
      expect(texts).toContain("Couldn't copy image");
      expect(texts).toContain('!');
      act(() => vi.advanceTimersByTime(2000));
      expect(renderer.root.findAllByProps({ testID: 'artifact-viewer-copied' })).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['resolves false', () => mocks.copyText.mockResolvedValueOnce(false)],
    ['rejects', () => mocks.copyText.mockRejectedValueOnce(new Error('denied'))],
  ])('reports a failed code copy with a failure toast when the clipboard %s', async (_name, fail) => {
    onWeb();
    fail();
    const document = {
      type: 'code' as const,
      title: 'typescript',
      inscription: 'typescript · 1 line · 8 B',
      code: 'second()',
      language: 'typescript',
    };
    const renderer = render(<ArtifactViewerScreen document={document} onClose={mocks.onClose} />);
    await act(async () => {
      renderer.root.findByProps({ testID: 'artifact-viewer-copy' }).props.onPress();
      await Promise.resolve();
    });
    const toast = renderer.root.findByProps({ testID: 'artifact-viewer-copied' });
    expect(toast.findAllByType('Text' as any).map((t: any) => t.props.children)).toContain(
      "Couldn't copy code",
    );
  });

  it('renders HTML in the sandboxed WebView: script off, guarded, no message bridge', async () => {
    mocks.fetchArtifactBytes.mockResolvedValue(
      new TextEncoder().encode('<html><body><p>mock</p></body></html>'),
    );
    const renderer = render(
      <ArtifactViewerScreen attachment={attachment()} onClose={mocks.onClose} />,
    );
    await flush();
    const webview = renderer.root.findByType('WebView');
    expect(webview.props.javaScriptEnabled).toBe(false);
    expect(webview.props.originWhitelist).toEqual(['*']);
    expect(webview.props.setSupportMultipleWindows).toBe(false);
    expect(webview.props.allowFileAccess).toBe(false);
    expect(Object.hasOwn(webview.props, 'onMessage')).toBe(false);
    expect(webview.props.scrollEnabled).toBe(true);
    // The wrapped source carries the CSP meta ahead of the page.
    const html = (webview.props.source as { html: string }).html;
    expect(html.indexOf('Content-Security-Policy')).toBeLessThan(html.indexOf('<body>'));
    expect(html).toContain('<iframe sandbox="" srcdoc="');
    expect(html).toContain('&lt;p&gt;mock&lt;/p&gt;');
    // Closing is the header affordance only.
    await act(async () => {
      renderer.root.findByProps({ testID: 'artifact-viewer-close' }).props.onPress();
    });
    expect(mocks.onClose).toHaveBeenCalled();
  });

  it('the header clears the Android status tray: the safe-area spacer sits above the title row', async () => {
    mocks.fetchArtifactBytes.mockResolvedValue(
      new TextEncoder().encode('<html><body></body></html>'),
    );
    const renderer = render(
      <ArtifactViewerScreen attachment={attachment()} onClose={mocks.onClose} />,
    );
    await flush();
    const screen = renderer.root.findByProps({ testID: 'artifact-viewer' });
    const order = screen.findAll((node: any) => node.type === SafeTop || node.props.testID === 'artifact-viewer-close');
    expect(order[0].type).toBe(SafeTop);
    expect(order.at(-1).props.testID).toBe('artifact-viewer-close');
  });

  it('renders an SVG attachment on the browser-default canvas in the sandbox', async () => {
    mocks.fetchArtifactBytes.mockResolvedValue(
      new TextEncoder().encode(
        '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>',
      ),
    );
    const renderer = render(
      <ArtifactViewerScreen
        attachment={attachment({ mimeType: 'image/svg+xml', name: 'mark.svg' })}
        onClose={mocks.onClose}
      />,
    );
    await flush();
    const html = (renderer.root.findByType('WebView').props.source as { html: string }).html;
    expect(html).toContain(ARTIFACT_DEFAULT_CANVAS.replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
    // The transparent-page regression painted the SVG over the app ink plate.
    expect(html.includes('background:transparent')).toBe(false);
  });

  it('fits a photo to the screen in-app, never handing it to the browser', async () => {
    const photo = attachment({ mimeType: 'image/jpeg', name: 'photo.jpg', title: 'Photo' });
    const renderer = render(<ArtifactViewerScreen attachment={photo} onClose={mocks.onClose} />);
    await flush();
    const image = renderer.root.findByType('ArtifactImage' as any);
    expect(image.props.fit).toBe('contain');
    expect(image.props.testID).toBe('artifact-viewer-image');
    expect(image.props.attachment).toBe(photo);
    expect(mocks.openArtifactInBrowserOrExplain).not.toHaveBeenCalled();
  });

  it('on web offers labeled zoom controls and restores the fitted view', () => {
    onWeb();
    const photo = attachment({ mimeType: 'image/jpeg', name: 'photo.jpg', title: 'Photo' });
    const renderer = render(<ArtifactViewerScreen attachment={photo} onClose={mocks.onClose} />);
    const plus = renderer.root.findByProps({ testID: 'artifact-viewer-zoom-in' });
    const minus = renderer.root.findByProps({ testID: 'artifact-viewer-zoom-out' });
    const reset = renderer.root.findByProps({ testID: 'artifact-viewer-zoom-reset' });
    expect(plus.props.label).toBe('Zoom in');
    expect(minus.props.accessibilityState.disabled).toBe(true);
    act(() => plus.props.onPress());
    expect(minus.props.accessibilityState.disabled).toBe(false);
    expect(
      renderer.root.findByProps({ accessibilityLabel: 'Image zoom 150 percent' }),
    ).toBeDefined();
    act(() => reset.props.onPress());
    expect(minus.props.accessibilityState.disabled).toBe(true);
    expect(
      renderer.root.findByProps({ accessibilityLabel: 'Image zoom 100 percent' }),
    ).toBeDefined();
  });

  it('pinches to zoom and pans within the image viewport', () => {
    const photo = attachment({ mimeType: 'image/jpeg', name: 'photo.jpg' });
    const renderer = render(<ArtifactViewerScreen attachment={photo} onClose={mocks.onClose} />);
    const viewport = renderer.root.findByProps({ testID: 'artifact-viewer-image-viewport' });
    act(() => viewport.props.onLayout({ nativeEvent: { layout: { width: 400, height: 300 } } }));
    const point = (x: number, y: number) => ({ pageX: x, pageY: y });
    act(() => {
      viewport.props.onPanResponderGrant({
        nativeEvent: { touches: [point(100, 100), point(200, 100)] },
      });
      viewport.props.onPanResponderMove({
        nativeEvent: { touches: [point(50, 100), point(250, 100)] },
      });
    });
    expect(imageScale(renderer)).toBe(2);
    act(() => {
      viewport.props.onPanResponderRelease();
      viewport.props.onPanResponderGrant({ nativeEvent: { touches: [point(100, 100)] } });
      viewport.props.onPanResponderMove({ nativeEvent: { touches: [point(180, 100)] } });
    });
    const image = renderer.root.findByProps({ testID: 'artifact-viewer-image-actions' });
    expect({ x: image.props.x, y: image.props.y, scale: image.props.scale }).toEqual({ x: 80, y: 0, scale: 2 });
  });

  it('zooms with the desktop wheel and allows reset', () => {
    mocks.platformOS.value = 'web';
    try {
      const photo = attachment({ mimeType: 'image/png', name: 'photo.png' });
      const renderer = render(<ArtifactViewerScreen attachment={photo} onClose={mocks.onClose} />);
      const viewport = renderer.root.findByProps({ testID: 'artifact-viewer-image-viewport' });
      expect(viewport.props.touchAction).toBe('none');
      act(() => viewport.props.onLayout({ nativeEvent: { layout: { width: 400, height: 300 } } }));
      const preventDefault = vi.fn();
      act(() =>
        viewport.props.onWheel({
          preventDefault,
          nativeEvent: { deltaY: -200, offsetX: 200, offsetY: 150 },
        }),
      );
      expect(preventDefault).toHaveBeenCalled();
      expect(
        renderer.root.findByProps({ testID: 'artifact-viewer-zoom-reset' }).props.disabled,
      ).toBe(false);
      act(() =>
        renderer.root.findByProps({ testID: 'artifact-viewer-zoom-reset' }).props.onPress(),
      );
      expect(
        renderer.root.findByProps({ accessibilityLabel: 'Image zoom 100 percent' }),
      ).toBeDefined();
    } finally {
      mocks.platformOS.value = 'android';
    }
  });

  it('on web gives a full-screen picture direct copy, download, and long-press actions', async () => {
    onWeb();
    const photo = attachment({ mimeType: 'image/jpeg', name: 'photo.jpg', title: 'Photo' });
    const renderer = render(<ArtifactViewerScreen attachment={photo} onClose={mocks.onClose} />);
    await flush();

    await act(async () => {
      renderer.root.findByProps({ testID: 'artifact-viewer-copy' }).props.onPress();
      renderer.root.findByProps({ testID: 'artifact-viewer-download' }).props.onPress();
      renderer.root.findByProps({ testID: 'artifact-viewer-image-actions' }).props.onLongPress();
    });

    expect(mocks.copyPicture).toHaveBeenCalledWith(photo);
    expect(mocks.downloadArtifact).toHaveBeenCalledWith(photo);
    expect(mocks.showPictureActions).toHaveBeenCalledWith(photo);
  });

  const photos = ['First', 'Second', 'Third'].map((title, index) => attachment({
    url: `https://usebeeline.app/v1/media/photo-${index}`,
    mimeType: 'image/png', name: `${title}.png`, title,
  }));
  const point = (pageX: number, pageY = 100) => ({ pageX, pageY });
  const touch = (...points: ReturnType<typeof point>[]) => ({ nativeEvent: { touches: points } });
  const viewportFor = (renderer: ReactTestRenderer) =>
    renderer.root.findByProps({ testID: 'artifact-viewer-image-viewport' });
  const currentPhoto = (renderer: ReactTestRenderer) =>
    renderer.root.findByType('ArtifactImage' as any).props.attachment;
  function swipe(renderer: ReactTestRenderer, dx: number, dy = 0, cancel = false) {
    const viewport = viewportFor(renderer);
    act(() => {
      viewport.props.onStartShouldSetPanResponderCapture(touch(point(200)));
      const state = { dx, dy };
      if (!viewport.props.onMoveShouldSetPanResponderCapture(touch(point(200 + dx, 100 + dy)), state)) return;
      viewport.props.onPanResponderGrant(touch(point(200)));
      viewport.props.onPanResponderMove(touch(point(200 + dx, 100 + dy)));
      if (cancel) viewport.props.onPanResponderTerminate();
      else viewport.props.onPanResponderRelease(touch(), state);
    });
  }
  function gallery(platform = 'android', selected = 2) {
    mocks.onClose.mockClear();
    mocks.platformOS.value = platform;
    return render(<ArtifactViewerScreen attachment={photos[selected]!} groupAttachments={photos} onClose={mocks.onClose} />);
  }

  it('opens a non-first photo and swipes both ways, wrapping within its message group', () => {
    const renderer = gallery();
    expect(currentPhoto(renderer)).toBe(photos[2]);
    expect(renderer.root.findByProps({ accessibilityLabel: 'Photo 3 of 3' })).toBeDefined();
    swipe(renderer, 120);
    expect(currentPhoto(renderer)).toBe(photos[1]);
    swipe(renderer, -120);
    expect(currentPhoto(renderer)).toBe(photos[2]);
    swipe(renderer, -120);
    expect(currentPhoto(renderer)).toBe(photos[0]);
    swipe(renderer, 120);
    expect(currentPhoto(renderer)).toBe(photos[2]);
    expect(mocks.onClose).not.toHaveBeenCalled();
    console.log('Reproduction PHOTO-SWIPE-1 demonstrated: Third → right swipe → Second → left swipe → Third; boundaries wrap within the message');
  });

  it('on web updates the title, Copy, Download and long press to the picture reached by a swipe', async () => {
    const renderer = gallery('web');
    swipe(renderer, 120);
    expect(renderer.root.findAllByType('Text' as any)[0].props.children).toBe('Second');
    await act(async () => {
      renderer.root.findByProps({ testID: 'artifact-viewer-copy' }).props.onPress();
      renderer.root.findByProps({ testID: 'artifact-viewer-download' }).props.onPress();
      renderer.root.findByProps({ testID: 'artifact-viewer-image-actions' }).props.onLongPress();
    });
    expect(mocks.copyPicture).toHaveBeenLastCalledWith(photos[1]);
    expect(mocks.downloadArtifact).toHaveBeenLastCalledWith(photos[1]);
    expect(mocks.showPictureActions).toHaveBeenLastCalledWith(photos[1]);
  });

  it('preserves zoomed pan, and resets zoom and image dimensions when navigation changes the photo', () => {
    const renderer = gallery();
    const viewport = viewportFor(renderer);
    act(() => {
      viewport.props.onLayout({ nativeEvent: { layout: { width: 400, height: 300 } } });
      renderer.root.findByType('ArtifactImage' as any).props.onLoadImageSize(800, 600);
    });
    doubleTap(renderer);
    swipe(renderer, 80);
    expect(currentPhoto(renderer)).toBe(photos[2]);
    expect(renderer.root.findByProps({ testID: 'artifact-viewer-image-actions' }).props.x).toBe(80);
    act(() => renderer.root.findByProps({ testID: 'artifact-viewer-photo-next' }).props.onPress());
    expect(currentPhoto(renderer)).toBe(photos[0]);
    expect(imageScale(renderer)).toBe(1);
    act(() => renderer.root.findByProps({ testID: 'artifact-viewer-photo-previous' }).props.onPress());
    expect(currentPhoto(renderer)).toBe(photos[2]);
    expect(imageScale(renderer)).toBe(1);
  });

  it('never pages during a pinch, even after returning to fitted size and lifting one finger', () => {
    const renderer = gallery();
    const viewport = viewportFor(renderer);
    act(() => {
      viewport.props.onLayout({ nativeEvent: { layout: { width: 400, height: 300 } } });
      viewport.props.onStartShouldSetPanResponderCapture(touch(point(100)));
      viewport.props.onPanResponderGrant(touch(point(100)));
      viewport.props.onPanResponderStart(touch(point(100), point(200)));
      viewport.props.onPanResponderMove(touch(point(100), point(200)));
      viewport.props.onPanResponderMove(touch(point(50), point(250)));
    });
    expect(imageScale(renderer)).toBe(2);
    act(() => {
      viewport.props.onPanResponderMove(touch(point(100), point(200)));
      viewport.props.onPanResponderMove(touch(point(300)));
      viewport.props.onPanResponderRelease(touch(), { dx: 200, dy: 0 });
    });
    expect(imageScale(renderer)).toBe(1);
    expect(currentPhoto(renderer)).toBe(photos[2]);
  });

  it('ignores short, vertical, diagonal and cancelled swipes, and movement after long press', () => {
    const renderer = gallery();
    for (const [dx, dy, cancel] of [[30, 0, false], [0, 120, false], [120, 100, false], [120, 0, true]] as const) {
      swipe(renderer, dx, dy, cancel);
      expect(currentPhoto(renderer)).toBe(photos[2]);
    }
    const viewport = viewportFor(renderer);
    act(() => {
      viewport.props.onStartShouldSetPanResponderCapture(touch(point(100)));
      renderer.root.findByProps({ testID: 'artifact-viewer-image-actions' }).props.onLongPress();
      expect(viewport.props.onMoveShouldSetPanResponderCapture(touch(point(300)), { dx: 200, dy: 0 })).toBe(false);
      viewport.props.onPanResponderRelease(touch(), { dx: 200, dy: 0 });
    });
    expect(currentPhoto(renderer)).toBe(photos[2]);
    act(() => {
      viewport.props.onStartShouldSetPanResponderCapture(touch(point(100)));
      expect(viewport.props.onMoveShouldSetPanResponderCapture(touch(point(100, 150)), { dx: 0, dy: 50 })).toBe(false);
      expect(viewport.props.onMoveShouldSetPanResponderCapture(touch(point(300)), { dx: 200, dy: 0 })).toBe(false);
    });
  });

  it('ignores a previous photo size callback after switching, without clamping the new photo pan', () => {
    const renderer = gallery();
    const staleSize = renderer.root.findByType('ArtifactImage' as any).props.onLoadImageSize;
    act(() => staleSize(100, 1000));
    swipe(renderer, 120);
    const viewport = viewportFor(renderer);
    act(() => {
      viewport.props.onLayout({ nativeEvent: { layout: { width: 400, height: 300 } } });
      renderer.root.findByType('ArtifactImage' as any).props.onLoadImageSize(800, 600);
    });
    doubleTap(renderer);
    swipe(renderer, 80);
    act(() => staleSize(100, 1000));
    expect(renderer.root.findByProps({ testID: 'artifact-viewer-image-actions' }).props.x).toBe(80);
    expect(currentPhoto(renderer)).toBe(photos[1]);
  });

  it('keeps a single photo fitted without paging controls or claiming horizontal swipes', () => {
    const renderer = render(<ArtifactViewerScreen attachment={photos[0]!} onClose={mocks.onClose} />);
    swipe(renderer, 120);
    expect(currentPhoto(renderer)).toBe(photos[0]);
    expect(renderer.root.findAllByProps({ testID: 'artifact-viewer-photo-position' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ testID: 'artifact-viewer-photo-next' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ testID: 'artifact-viewer-photo-previous' })).toHaveLength(0);
  });

  it.each([
    ['plain text', 'text/plain', 'notes.txt'],
    ['JSON', 'application/json', 'payload.json'],
    ['CSV', 'text/csv', 'rows.csv'],
  ])('reads %s in-app, whole and uncropped', async (_name, mimeType, fileName) => {
    const renderer = render(
      <ArtifactViewerScreen
        attachment={attachment({ mimeType, name: fileName })}
        onClose={mocks.onClose}
      />,
    );
    await flush();
    const text = renderer.root.findByType('ArtifactText' as any);
    expect(text.props.crop).toBe(false);
    expect(text.props.testID).toBe('artifact-viewer-text');
    expect(mocks.openArtifactInBrowserOrExplain).not.toHaveBeenCalled();
  });
  it('pages a mixed message from a photo to its HTML mock and back, as files', async () => {
    mocks.platformOS.value = 'android';
    mocks.fetchArtifactBytes.mockResolvedValue(new TextEncoder().encode('<p>mock</p>'));
    const html = attachment();
    const mixed = [photos[0]!, html];
    const renderer = render(<ArtifactViewerScreen attachment={html} groupAttachments={mixed} onClose={mocks.onClose} />);
    expect(renderer.root.findByProps({ accessibilityLabel: 'File 2 of 2' })).toBeDefined();
    await flush();
    expect(renderer.root.findByType('WebView')).toBeDefined();
    act(() => renderer.root.findByProps({ testID: 'artifact-viewer-photo-next' }).props.onPress());
    expect(currentPhoto(renderer)).toBe(photos[0]);
    expect(renderer.root.findByProps({ accessibilityLabel: 'File 1 of 2' })).toBeDefined();
    expect(renderer.root.findAllByType('WebView')).toHaveLength(0);
    swipe(renderer, -120);
    expect(renderer.root.findByProps({ accessibilityLabel: 'File 2 of 2' })).toBeDefined();
    await flush();
    expect(renderer.root.findByType('WebView')).toBeDefined();
  });

  // Phone header (approved table): one action plus Close. Share for every
  // file except an interactive one, which offers Open in browser instead.
  it.each([
    ['PDF', 'application/pdf', 'Share'],
    ['interactive', 'application/vnd.beeline.game+html', 'Open in browser'],
    ['HTML', 'text/html', 'Share'],
    ['SVG', 'image/svg+xml', 'Share'],
    ['Markdown', 'text/markdown', 'Share'],
    ['text', 'text/plain', 'Share'],
    ['image', 'image/png', 'Share'],
    ['no-preview', 'application/zip', 'Share'],
  ])('on a phone a %s file shows one header action, %s, plus Close', async (_kind, mimeType, action) => {
    for (const os of ['android', 'ios']) {
      mocks.platformOS.value = os;
      mocks.fetchArtifactText.mockResolvedValue('notes');
      mocks.fetchArtifactBytes.mockResolvedValue(new TextEncoder().encode('<p>mock</p>'));
      mocks.artifactPdfLocalUri.mockResolvedValue('file:///cache/spec.pdf');
      const renderer = render(<ArtifactViewerScreen attachment={attachment({ mimeType, name: 'file', title: 'File' })} onClose={mocks.onClose} />);
      await flush();
      const header = renderer.root.findAllByType(ViewerHeader)[0]!;
      expect(header.findAllByType(ViewerAction).map((node: any) => node.props.label)).toEqual([action, 'Close artifact viewer']);
      act(() => renderer.unmount());
    }
  });

  it('on a phone an interactive demo is never shared and opens in the browser', async () => {
    mocks.openArtifactInBrowserOrExplain.mockClear();
    const game = attachment({ mimeType: 'application/vnd.beeline.game+html', title: 'After midnight' });
    const renderer = render(<ArtifactViewerScreen attachment={game} onClose={mocks.onClose} />);
    expect(renderer.root.findAllByProps({ testID: 'artifact-viewer-share' })).toHaveLength(0);
    act(() => renderer.root.findByProps({ testID: 'artifact-viewer-open-browser' }).props.onPress());
    expect(mocks.openArtifactInBrowserOrExplain).toHaveBeenCalledWith(game);
  });

  it('on a phone Share hands over an image, PDF or SVG as the file itself', async () => {
    for (const mimeType of ['image/png', 'application/pdf', 'image/svg+xml']) {
      mocks.shareArtifactFile.mockClear();
      mocks.artifactPdfLocalUri.mockResolvedValue('file:///cache/spec.pdf');
      mocks.fetchArtifactBytes.mockResolvedValue(new TextEncoder().encode('<svg/>'));
      const file = attachment({ mimeType, name: 'file' });
      const renderer = render(<ArtifactViewerScreen attachment={file} onClose={mocks.onClose} />);
      await flush();
      await act(async () => { renderer.root.findByProps({ testID: 'artifact-viewer-share' }).props.onPress(); });
      expect(mocks.shareArtifactFile).toHaveBeenCalledWith(file);
      expect(mocks.shareArtifactText).not.toHaveBeenCalled();
      act(() => renderer.unmount());
    }
  });

  it('on a phone Share hands over code and text as text, not a file', async () => {
    mocks.shareArtifactFile.mockClear();
    mocks.shareArtifactText.mockClear();
    const document = { type: 'code' as const, title: 'typescript', inscription: 'ts', code: 'const a = 1;', language: 'typescript' };
    const code = render(<ArtifactViewerScreen document={document} onClose={mocks.onClose} />);
    await act(async () => { code.root.findByProps({ testID: 'artifact-viewer-share' }).props.onPress(); });
    const [codeTitle, readCode] = mocks.shareArtifactText.mock.calls[0]! as [string, () => Promise<string>];
    expect(codeTitle).toBe('typescript');
    await expect(readCode()).resolves.toBe('const a = 1;');

    mocks.fetchArtifactText.mockResolvedValue('line one');
    const notes = attachment({ mimeType: 'text/plain', name: 'notes.txt', title: 'Notes' });
    const text = render(<ArtifactViewerScreen attachment={notes} onClose={mocks.onClose} />);
    await flush();
    await act(async () => { text.root.findByProps({ testID: 'artifact-viewer-share' }).props.onPress(); });
    const [textTitle, readText] = mocks.shareArtifactText.mock.calls[1]! as [string, () => Promise<string>];
    expect(textTitle).toBe('Notes');
    await expect(readText()).resolves.toBe('line one');
    expect(mocks.fetchArtifactText).toHaveBeenCalledWith(notes);
    expect(mocks.shareArtifactFile).not.toHaveBeenCalled();
  });

  it('on a phone a no-preview file keeps Share in the header and Open in browser in the body', async () => {
    mocks.openArtifactInBrowserOrExplain.mockClear();
    const zip = attachment({ mimeType: 'application/zip', name: 'build.zip' });
    const renderer = render(<ArtifactViewerScreen attachment={zip} onClose={mocks.onClose} />);
    await flush();
    expect(renderer.root.findByProps({ testID: 'artifact-viewer-share' })).toBeDefined();
    expect(renderer.root.findAllByProps({ testID: 'artifact-viewer-open-browser' })).toHaveLength(0);
    act(() => renderer.root.findByProps({ testID: 'artifact-viewer-failed' }).props.onOpenInBrowser());
    expect(mocks.openArtifactInBrowserOrExplain).toHaveBeenCalledWith(zip);
  });

  it('on a phone paged photos drop the header counter but keep the pager and speak the position', () => {
    const renderer = gallery();
    expect(renderer.root.findAllByProps({ testID: 'artifact-viewer-photo-position' })).toHaveLength(0);
    expect(renderer.root.findByProps({ testID: 'artifact-viewer-photo-next' })).toBeDefined();
    expect(renderer.root.findAllByProps({ testID: 'artifact-viewer-dot' }).length).toBeGreaterThan(0);
    const position = renderer.root.findByProps({ accessibilityLabel: 'Photo 3 of 3' });
    expect(position.props.accessibilityLiveRegion).toBe('polite');
    act(() => renderer.root.findByProps({ testID: 'artifact-viewer-photo-next' }).props.onPress());
    expect(renderer.root.findByProps({ accessibilityLabel: 'Photo 1 of 3' })).toBeDefined();
  });

  it('on web paged photos keep the header counter', () => {
    const renderer = gallery('web');
    expect(renderer.root.findByProps({ testID: 'artifact-viewer-photo-position' })).toBeDefined();
  });

  it.each([
    ['android', false],
    ['ios', false],
    ['web', true],
  ])('on %s the image zoom bar and Reset show: %s', (os, shown) => {
    mocks.platformOS.value = os;
    const renderer = render(<ArtifactViewerScreen attachment={photos[0]!} onClose={mocks.onClose} />);
    expect(renderer.root.findAllByProps({ testID: 'artifact-viewer-zoom' }).length > 0).toBe(shown);
    expect(renderer.root.findAllByProps({ testID: 'artifact-viewer-zoom-reset' }).length > 0).toBe(shown);
  });

  it('on a phone double-tap zooms a fitted image to 2x about the tap and back to 1x', () => {
    const renderer = render(<ArtifactViewerScreen attachment={photos[0]!} onClose={mocks.onClose} />);
    const viewport = renderer.root.findByProps({ testID: 'artifact-viewer-image-viewport' });
    act(() => viewport.props.onLayout({ nativeEvent: { layout: { width: 400, height: 300 } } }));
    doubleTap(renderer, 300, 150);
    const zoomed = renderer.root.findByProps({ testID: 'artifact-viewer-image-actions' }).props;
    expect({ scale: zoomed.scale, x: zoomed.x, y: zoomed.y }).toEqual({ scale: 2, x: 0, y: 0 });
    doubleTap(renderer);
    expect(imageScale(renderer)).toBe(1);
  });

  it('every navigation after the initial load is denied', async () => {
    mocks.fetchArtifactBytes.mockResolvedValue(
      new TextEncoder().encode('<html><body></body></html>'),
    );
    const renderer = render(<ArtifactViewerSandbox attachment={attachment()} format="html" />);
    await flush();
    const webview = renderer.root.findByType('WebView');
    const guard = webview.props.onShouldStartLoadWithRequest as (r: { url: string }) => boolean;
    expect(guard({ url: 'about:blank' })).toBe(true);
    expect(guard({ url: 'https://evil.example/next' })).toBe(false);
  });

  it('renders markdown through the app renderer with its own scroll', async () => {
    mocks.fetchArtifactText.mockResolvedValue('# Heading');
    const renderer = render(
      <ArtifactViewerScreen
        attachment={attachment({ mimeType: 'text/markdown', name: 'notes.md' })}
        onClose={mocks.onClose}
      />,
    );
    await flush();
    expect(renderer.root.findByProps({ testID: 'artifact-viewer-markdown' })).toBeDefined();
    expect(renderer.root.findByType('MonoMarkdown')).toBeDefined();
    expect(renderer.root.findByType('MonoMarkdown').props.document).toBe(true);
  });

  it('renders app-composed markdown (the corner brief) without fetching anything', () => {
    mocks.fetchArtifactText.mockClear();
    const renderer = render(
      <ArtifactViewerScreen
        markdown={{ title: 'Brief · revision 2', text: '# Spec\n\n> Approved.' }}
        onClose={mocks.onClose}
      />,
    );
    expect(renderer.root.findAllByType('Text' as any)[0].props.children).toBe('Brief · revision 2');
    expect(renderer.root.findByProps({ testID: 'artifact-viewer-markdown' })).toBeDefined();
    expect(renderer.root.findByType('MonoMarkdown').props).toMatchObject({
      markdown: '# Spec\n\n> Approved.',
      document: true,
    });
    expect(renderer.root.findAllByProps({ testID: 'artifact-viewer-copy' })).toHaveLength(0);
    expect(mocks.fetchArtifactText).not.toHaveBeenCalled();
  });

  it('lets the end of a code or markdown document scroll clear of the system navigation bar', async () => {
    const code = render(
      <ArtifactViewerScreen
        document={{ type: 'code', title: 'ts', inscription: 'ts', code: 'x();', language: 'typescript' }}
        onClose={mocks.onClose}
      />,
    );
    expect(code.root.findByProps({ testID: 'artifact-viewer-code' }).findAllByType(SafeBottom)).toHaveLength(1);

    mocks.fetchArtifactText.mockResolvedValue('# Heading');
    const markdown = render(
      <ArtifactViewerScreen
        attachment={attachment({ mimeType: 'text/markdown', name: 'notes.md' })}
        onClose={mocks.onClose}
      />,
    );
    await flush();
    expect(markdown.root.findByProps({ testID: 'artifact-viewer-markdown' }).findAllByType(SafeBottom)).toHaveLength(1);
  });

  // The audit found Android had no PDF viewer: opening one threw the reader
  // out to a browser tab and shut the modal behind them.
  it('on Android a PDF renders in the viewer instead of bouncing out to the browser', async () => {
    mocks.platformOS.value = 'android';
    mocks.openArtifactInBrowserOrExplain.mockClear();
    mocks.onClose.mockClear();
    const renderer = render(
      <ArtifactViewerScreen
        attachment={attachment({ mimeType: 'application/pdf', name: 'spec.pdf' })}
        onClose={mocks.onClose}
      />,
    );
    await flush();
    const pdf = renderer.root.findByType('ArtifactPdfView' as any);
    // The whole file, not the card's page-one crop.
    expect(pdf.props.mode).toBe('viewer');
    expect(pdf.props.testID).toBe('artifact-viewer-pdf');
    expect(mocks.openArtifactInBrowserOrExplain).not.toHaveBeenCalled();
    expect(mocks.onClose).not.toHaveBeenCalled();
  });

  it('on iOS a PDF rides the local cache file in the sandbox', async () => {
    mocks.platformOS.value = 'ios';
    mocks.artifactPdfLocalUri.mockResolvedValue('file:///cache/artifact-pdf-x.pdf');
    const renderer = render(
      <ArtifactViewerScreen
        attachment={attachment({ mimeType: 'application/pdf', name: 'spec.pdf' })}
        onClose={mocks.onClose}
      />,
    );
    await flush();
    const webview = renderer.root.findByType('WebView');
    expect((webview.props.source as { uri: string }).uri).toBe('file:///cache/artifact-pdf-x.pdf');
    expect(webview.props.javaScriptEnabled).toBe(false);
  });

  it('a failed socket fetch leaves recovery to the app banner without local error copy', async () => {
    mocks.fetchArtifactBytes.mockRejectedValue(Object.assign(new Error('socket closed'), { socketRequest: true }));
    const renderer = render(<ArtifactViewerScreen attachment={attachment()} onClose={mocks.onClose} />);
    await flush();
    expect(renderer.root.findAllByProps({ testID: 'artifact-viewer-failed' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ testID: 'artifact-viewer-loading' }).length).toBeGreaterThan(0);
  });

  it('a refused file read retains its human access explanation', async () => {
    mocks.fetchArtifactBytes.mockRejectedValue(Object.assign(new Error('This file belongs to another member.'), { status: 403 }));
    const renderer = render(<ArtifactViewerScreen attachment={attachment()} onClose={mocks.onClose} />);
    await flush();
    expect(renderer.root.findByProps({ testID: 'artifact-viewer-failed' })).toBeDefined();
  });

  it('a format with no inline preview is explained, never a blank screen', async () => {
    const renderer = render(
      <ArtifactViewerSandbox
        attachment={attachment({ mimeType: 'application/octet-stream', name: 'blob.bin' })}
        format="document"
      />,
    );
    await flush();
    const failed = renderer.root.findByProps({ testID: 'artifact-viewer-failed' });
    expect(failed.props.title).toBe('Preview unavailable');
    expect(failed.props.message).toBe('Open the file to view it.');
    act(() => failed.props.onOpenInBrowser());
    expect(mocks.openArtifactInBrowserOrExplain).toHaveBeenCalled();
  });
});


it('lets the artifact modal own keyboard avoidance for its dock', () => {
  const renderer = render(<ArtifactViewerScreen notice={{ title: 'HTML', message: 'Fixture' }} onClose={mocks.onClose} />);
  expect(renderer.root.findByType(ViewerConversationDock).props.keyboardAvoidedByParent).toBe(true);
});

it('initializes ZoomableArtifactImage frame bounds synchronously on Frame 1 from attachment width and height', () => {
  const widePhoto = attachment({
    name: 'wide.png',
    mimeType: 'image/png',
    width: 1600,
    height: 400,
  });
  const renderer = render(<ArtifactViewerScreen attachment={widePhoto} onClose={mocks.onClose} />);
  const viewport = renderer.root.findByProps({ testID: 'artifact-viewer-image-viewport' });
  const actions = () => renderer.root.findByProps({ testID: 'artifact-viewer-image-actions' });
  // Lay out a 400x400 viewport BEFORE ArtifactImage calls onLoadImageSize.
  act(() => {
    viewport.props.onLayout({ nativeEvent: { layout: { width: 400, height: 400 } } });
  });
  // Zoom in 2x and pan vertically: a 1600x400 image fitted to 400x400 is 400x100,
  // so at 2x (800x200) vertical pan must clamp to 0 immediately on Frame 1.
  act(() => {
    for (let tap = 0; tap < 2; tap += 1) {
      viewport.props.onTouchStart({ nativeEvent: { touches: [{ pageX: 200, pageY: 200 }], pageX: 200, pageY: 200 } });
      viewport.props.onTouchEnd({ nativeEvent: { touches: [], pageX: 200, pageY: 200 } });
    }
  });
  act(() => {
    viewport.props.onPanResponderGrant({ nativeEvent: { touches: [{ pageX: 200, pageY: 200 }] } });
    viewport.props.onPanResponderMove({ nativeEvent: { touches: [{ pageX: 100, pageY: 100 }] } });
  });
  expect(actions().props.x).not.toBe(0);
  expect(actions().props.y).toBe(0);
});
