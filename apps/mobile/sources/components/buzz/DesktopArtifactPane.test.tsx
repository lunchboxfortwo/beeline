vi.mock('@/buzz/use-artifact-recovery', () => ({ useArtifactRecoveryGeneration: mocks.useRecoveryGeneration }));
vi.mock('@/auth/signin-funnel', () => ({ funnelOnboarding: vi.fn(async () => undefined) }));
vi.mock('./Button', () => ({ Button: 'Button' }));
// The runnable boundary has its own suite; this pane suite verifies selection
// and layout without loading the trusted connection/native identity owner.
vi.mock('./RunnableArtifact', () => ({ RunnableArtifact: 'RunnableArtifact' }));
import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  platformOS: { value: 'web' as string },
  fetchArtifactBytes: vi.fn(),
  fetchArtifactText: vi.fn(),
  subscribePurge: vi.fn((_file: unknown, _listener: () => void) => () => {}),
  useRecoveryGeneration: vi.fn(() => 0),
  openArtifactInBrowserOrExplain: vi.fn(),
  copyPicture: vi.fn(async () => true),
  downloadArtifact: vi.fn(),
  showPictureActions: vi.fn(),
  copyText: vi.fn(async () => true),
  onClose: vi.fn(),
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
    ScrollView: host('ScrollView'),
    Text: host('Text'),
    View: host('View'),
  };
});
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-reanimated', () => ({
  default: {
    View: (props: Record<string, unknown>) =>
      React.createElement('AnimatedView', props, props.children as React.ReactNode),
  },
  FadeInDown: {},
  FadeOutDown: {},
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
const theme = vi.hoisted(() => ({
  buzz: { roomList: { edge: 20 },
    border: '#333',
    bgBase: '#111',
    textPrimary: '#eee',
    ledgerQuiet: '#777',
    accent: '#b08a4a',
    space: { sm: 8, md: 12 },
    layout: { row: 64 },
    type: { body: {}, bodyStrong: {}, machine: {}, meta: {} },
  },
}));
vi.mock('@/buzz/artifact-link', () => ({
  subscribeArtifactBytesPurge: mocks.subscribePurge,
  fetchArtifactBytes: mocks.fetchArtifactBytes,
  fetchArtifactText: mocks.fetchArtifactText,
  openArtifactInBrowserOrExplain: mocks.openArtifactInBrowserOrExplain,
}));
vi.mock('@/buzz/picture-actions', () => ({
  copyPicture: mocks.copyPicture,
  downloadArtifact: mocks.downloadArtifact,
  showPictureActions: mocks.showPictureActions,
}));
vi.mock('expo-clipboard', () => ({ setStringAsync: mocks.copyText }));
// The inspector's other occupants have their own suites.
vi.mock('@/buzz/use-surface-focus', () => ({ useSurfaceFocus: () => true }));
vi.mock('@/components/buzz/ComputerSession', () => ({ ComputerSessionViewer: 'ComputerSessionViewer' }));
vi.mock('@/components/DesktopViewerPane', () => ({
  DesktopViewerPane: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/buzz/chat-attachment', () => ({
  formatAttachmentSize: (size: number) => `${(size / 1024).toFixed(1)} KB`,
}));
vi.mock('@/components/buzz/MonoMarkdown', () => ({
  MonoMarkdown: (props: Record<string, unknown>) =>
    React.createElement('MonoMarkdown', props, null),
}));
// The media views have their own suites; here the pane is on trial for which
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
const viewerDock = vi.hoisted(() => vi.fn(() => null));
vi.mock('@/components/buzz/ViewerConversationDock', () => ({
  ViewerConversationDock: viewerDock,
}));

import { DesktopArtifactFrame, DesktopArtifactPane } from './DesktopArtifactPane';
import { DesktopRoomInspector } from '@/components/DesktopRoomInspector';
import { Btn } from '@/ui/grammar';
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
    author: 'hoots',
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
  for (let round = 0; round < 6; round += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('the desktop work pane artifact view', () => {
  it('renders the page in a sandboxed iframe from srcdoc with no script origin', async () => {
    mocks.fetchArtifactBytes.mockResolvedValue(
      new TextEncoder().encode('<html><body><p>mock</p></body></html>'),
    );
    const renderer = render(<DesktopArtifactFrame attachment={attachment()} format="html" />);
    await flush();
    const frame = renderer.root.findByProps({ 'data-testid': 'desktop-artifact-frame' });
    // sandbox with neither allow-scripts nor allow-same-origin; bytes ride srcdoc.
    expect(frame.props.sandbox).toBe('');
    expect(frame.props.srcDoc as string).toContain('<p>mock</p>');
    expect(frame.props.srcDoc as string).toContain('Content-Security-Policy');
  });

  it('the pane carries the caption grammar and markdown renders through the app renderer', async () => {
    mocks.fetchArtifactText.mockResolvedValue('# Heading');
    const renderer = render(
      <DesktopArtifactPane
        attachment={attachment({ mimeType: 'text/markdown', name: 'notes.md', title: 'Notes' })}
        authorHandle="hoots"
        onClose={mocks.onClose}
      />,
    );
    await flush();
    expect(renderer.root.findByProps({ testID: 'desktop-artifact-markdown' })).toBeDefined();
    expect(renderer.root.findByProps({ testID: 'desktop-artifact-title' }).props.children).toBe(
      'Notes',
    );
    expect(renderer.root.findByType('MonoMarkdown')).toBeDefined();
    expect(renderer.root.findByType('MonoMarkdown').props.document).toBe(true);
  });

  it('drops purged Markdown, ignores a late read, and rereads after connection recovery', async () => {
    let resolvePurged!: (text: string) => void;
    let resolveSuperseded!: (text: string) => void;
    let purge!: () => void;
    let reconnect!: () => void;
    const unsubscribe = vi.fn();
    mocks.subscribePurge.mockImplementation((_file, listener) => {
      purge = listener;
      return unsubscribe;
    });
    mocks.useRecoveryGeneration.mockImplementation(() => {
      const [generation, setGeneration] = React.useState(0);
      reconnect = () => setGeneration((current) => current + 1);
      return generation;
    });
    mocks.fetchArtifactText.mockClear()
      .mockImplementationOnce(() => new Promise<string>((resolve) => { resolvePurged = resolve; }))
      .mockRejectedValueOnce(new Error('Offline'))
      .mockImplementationOnce(() => new Promise<string>((resolve) => { resolveSuperseded = resolve; }))
      .mockResolvedValueOnce('# Recovered');
    const first = attachment({ mimeType: 'text/markdown', name: 'first.md' });
    const second = attachment({ ...first, url: first.url.replace(/6$/, '7'), name: 'second.md' });
    const renderer = render(<DesktopArtifactPane attachment={first} onClose={mocks.onClose} />);
    const byId = (testID: string) => renderer.root.findAllByProps({ testID });
    const signal = (call: number) => mocks.fetchArtifactText.mock.calls[call][1].signal;

    try {
      expect(byId('desktop-artifact-loading').length).toBeGreaterThan(0);
      act(() => purge());
      expect(signal(0).aborted).toBe(true);
      await act(async () => resolvePurged('# Removed'));
      expect(byId('desktop-artifact-markdown')).toHaveLength(0);
      expect(byId('desktop-artifact-failed').length).toBeGreaterThan(0);

      await act(async () => renderer.update(<DesktopArtifactPane attachment={second} onClose={mocks.onClose} />));
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      expect(byId('desktop-artifact-failed')).toHaveLength(0);
      expect(byId('desktop-artifact-loading').length).toBeGreaterThan(0);
      expect(mocks.fetchArtifactText).toHaveBeenCalledTimes(2);

      await act(async () => reconnect());
      expect(signal(1).aborted).toBe(true);
      expect(unsubscribe).toHaveBeenCalledTimes(2);
      expect(mocks.fetchArtifactText).toHaveBeenLastCalledWith(second, { signal: signal(2) });
      expect(byId('desktop-artifact-loading').length).toBeGreaterThan(0);

      await act(async () => reconnect());
      expect(signal(2).aborted).toBe(true);
      await act(async () => resolveSuperseded('# Stale'));
      expect(renderer.root.findByType('MonoMarkdown').props).toMatchObject({
        markdown: '# Recovered', document: true,
      });
      act(() => purge());
      expect(byId('desktop-artifact-markdown')).toHaveLength(0);
      expect(byId('desktop-artifact-failed').length).toBeGreaterThan(0);

      const markdown = { title: 'Brief', text: '# Inline brief', revision: 2 };
      act(() => renderer.update(<DesktopArtifactPane markdown={markdown} onClose={mocks.onClose} />));
      expect(unsubscribe).toHaveBeenCalledTimes(4);
      expect(renderer.root.findByType('MonoMarkdown').props).toMatchObject({
        markdown: markdown.text, document: true,
      });
      expect(mocks.fetchArtifactText).toHaveBeenCalledTimes(4);
    } finally {
      act(() => renderer.unmount());
      mocks.subscribePurge.mockReset();
      mocks.useRecoveryGeneration.mockReset();
      mocks.fetchArtifactText.mockReset();
    }
  });

  // The audit found the pane sent a PDF to the browser and had no way to paint
  // one at all. It renders the fitted pdf.js document now.
  it('renders a PDF in the pane rather than sending it to the browser', async () => {
    const renderer = render(
      <DesktopArtifactPane
        attachment={attachment({ mimeType: 'application/pdf', name: 'spec.pdf', title: 'Spec' })}
        onClose={mocks.onClose}
      />,
    );
    await flush();
    expect(
      renderer.root.findAll((node: any) => node.props.testID === 'desktop-artifact-handoff'),
    ).toHaveLength(0);
    const pdf = renderer.root.findByType('ArtifactPdfView' as any);
    // The whole file, not the card's page-one crop.
    expect(pdf.props.mode).toBe('viewer');
    expect(pdf.props.attachment.name).toBe('spec.pdf');
  });

  it('pages through every file of a stacked message, wrapping at both ends', async () => {
    mocks.fetchArtifactBytes.mockResolvedValue(new TextEncoder().encode('<p>mock</p>'));
    const page = attachment();
    const pdf = attachment({ url: 'https://usebeeline.app/v1/media/9f0f6a50-2222-4222-8333-444455556666', mimeType: 'application/pdf', name: 'spec.pdf', title: 'Spec' });
    const renderer = render(<DesktopArtifactPane attachment={pdf} groupAttachments={[page, pdf]} onClose={mocks.onClose} />);
    await flush();
    const byId = (testID: string) => renderer.root.find((node: any) => typeof node.type === 'string' && node.props.testID === testID);
    expect(byId('desktop-artifact-title').props.children).toBe('Spec');
    expect(byId('artifact-viewer-photo-position').props.children).toBe('2 of 2');
    // The pager speaks the place; the header text is for sight.
    expect(renderer.root.findAllByProps({ accessibilityLabel: 'File 2 of 2' }).length).toBeGreaterThan(0);
    act(() => byId('artifact-viewer-photo-next').props.onPress());
    await flush();
    expect(byId('desktop-artifact-title').props.children).toBe('Login mock');
    expect(byId('artifact-viewer-photo-position').props.children).toBe('1 of 2');
    act(() => byId('artifact-viewer-photo-previous').props.onPress());
    expect(renderer.root.findByType('ArtifactPdfView' as any).props.attachment.name).toBe('spec.pdf');
  });

  it('a lone file shows no pager', () => {
    const renderer = render(<DesktopArtifactPane attachment={attachment()} onClose={mocks.onClose} />);
    expect(renderer.root.findAll((node: any) => node.props.testID === 'artifact-viewer-pager')).toHaveLength(0);
  });

  it('paints a raster in the pane, fitted rather than cropped', async () => {
    const photo = attachment({ mimeType: 'image/png', name: 'chart.png', title: 'Chart' });
    const renderer = render(<DesktopArtifactPane attachment={photo} onClose={mocks.onClose} />);
    await flush();
    const image = renderer.root.findByType('ArtifactImage' as any);
    expect(image.props.fit).toBe('contain');
    expect(image.props.testID).toBe('desktop-artifact-image');

    await act(async () => {
      renderer.root.findByProps({ testID: 'desktop-artifact-copy' }).props.onPress();
      renderer.root.findByProps({ testID: 'desktop-artifact-download' }).props.onPress();
      renderer.root.findByProps({ testID: 'desktop-artifact-image-actions' }).props.onContextMenu({
        preventDefault: vi.fn(),
      });
    });
    expect(mocks.copyPicture).toHaveBeenCalledWith(photo);
    expect(mocks.downloadArtifact).toHaveBeenCalledWith(photo);
    expect(mocks.showPictureActions).toHaveBeenCalledWith(photo);
  });

  it('confirms a copied picture with a toast, and reports a failed copy with a failure toast', async () => {
    vi.useFakeTimers();
    try {
      const photo = attachment({ mimeType: 'image/png', name: 'chart.png', title: 'Chart' });
      const renderer = render(<DesktopArtifactPane attachment={photo} onClose={mocks.onClose} />);
      await act(async () => {
        renderer.root.findByProps({ testID: 'desktop-artifact-copy' }).props.onPress();
        await Promise.resolve();
      });
      const toast = renderer.root.findByProps({ testID: 'desktop-artifact-copied' });
      expect(toast.findAllByType('Text' as any).map((t: any) => t.props.children)).toContain(
        'Image copied to clipboard',
      );
      act(() => vi.advanceTimersByTime(2000));
      expect(renderer.root.findAllByProps({ testID: 'desktop-artifact-copied' })).toHaveLength(0);

      mocks.copyPicture.mockResolvedValueOnce(false);
      await act(async () => {
        renderer.root.findByProps({ testID: 'desktop-artifact-copy' }).props.onPress();
        await Promise.resolve();
      });
      const failed = renderer.root.findByProps({ testID: 'desktop-artifact-copied' });
      expect(failed.findAllByType('Text' as any).map((t: any) => t.props.children)).toContain(
        "Couldn't copy image",
      );
      act(() => vi.advanceTimersByTime(2000));
      expect(renderer.root.findAllByProps({ testID: 'desktop-artifact-copied' })).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('zooms a desktop raster with the wheel and resets from an accessible control', () => {
    const renderer = render(
      <DesktopArtifactPane
        attachment={attachment({ mimeType: 'image/png' })}
        onClose={mocks.onClose}
      />,
    );
    const viewport = renderer.root.findByProps({ testID: 'desktop-artifact-image-viewport' });
    act(() => viewport.props.onLayout({ nativeEvent: { layout: { width: 500, height: 300 } } }));
    const preventDefault = vi.fn();
    act(() =>
      viewport.props.onWheel({
        preventDefault,
        nativeEvent: { deltaY: -200, offsetX: 250, offsetY: 150 },
      }),
    );
    expect(preventDefault).toHaveBeenCalled();
    act(() => {
      viewport.props.onPanResponderGrant({ nativeEvent: { pageX: 100, pageY: 100 } });
      viewport.props.onPanResponderMove({ nativeEvent: { pageX: 140, pageY: 100 } });
    });
    expect(
      renderer.root.findByProps({ testID: 'desktop-artifact-image-actions' }).props.x,
    ).toBe(40);
    const reset = renderer.root.findByProps({ testID: 'desktop-artifact-zoom-reset' });
    expect(reset.props.label).toBe('Reset image zoom');
    expect(reset.props.disabled).toBe(false);
    act(() => reset.props.onPress());
    expect(
      renderer.root.findByProps({ accessibilityLabel: 'Image zoom 100 percent' }),
    ).toBeDefined();
  });

  it.each([
    ['plain text', 'text/plain', 'notes.txt'],
    ['JSON', 'application/json', 'payload.json'],
    ['CSV', 'text/csv', 'rows.csv'],
  ])('reads %s in the pane, whole and uncropped', async (_name, mimeType, fileName) => {
    const renderer = render(
      <DesktopArtifactPane
        attachment={attachment({ mimeType, name: fileName, title: fileName })}
        onClose={mocks.onClose}
      />,
    );
    await flush();
    const text = renderer.root.findByType('ArtifactText' as any);
    expect(text.props.crop).toBe(false);
    expect(text.props.testID).toBe('desktop-artifact-text');
  });

  it('a format the pane cannot paint is explained and keeps the browser path', async () => {
    mocks.openArtifactInBrowserOrExplain.mockClear();
    const renderer = render(
      <DesktopArtifactPane
        attachment={attachment({
          mimeType: 'application/zip',
          name: 'bundle.zip',
          title: 'Bundle',
        })}
        onClose={mocks.onClose}
      />,
    );
    await flush();
    expect(renderer.root.findByProps({ testID: 'desktop-artifact-handoff' })).toBeDefined();
    await act(async () => {
      renderer.root.findByProps({ testID: 'desktop-artifact-open-browser' }).props.onPress();
    });
    expect(mocks.openArtifactInBrowserOrExplain).toHaveBeenCalled();
  });

  // The fallback when a render fails, and the way out for a reader who wants
  // the file in a tab of their own — so it stays on every format, not only the
  // ones the pane cannot paint.
  // The same glyph set and order as the phone viewer (approved mock v4),
  // and no Reopen: opening the file again restarts it.
  it.each([
    ['markup', 'text/html', ['Download', 'Open in browser']],
    ['markdown', 'text/markdown', ['Download', 'Open in browser']],
    ['a raster', 'image/png', ['Copy image', 'Download', 'Open in browser']],
    ['plain text', 'text/plain', ['Copy text', 'Download', 'Open in browser']],
    ['a PDF', 'application/pdf', ['Download', 'Open in browser']],
    ['an interactive page', 'application/vnd.beeline.game+html', ['Download', 'Open in browser']],
    ['an unknown format', 'application/zip', ['Download', 'Open in browser']],
  ])('keeps Download and Open in browser on %s, as glyphs, before Close', async (_name, mimeType, labels) => {
    mocks.fetchArtifactBytes.mockResolvedValue(new TextEncoder().encode('<html></html>'));
    mocks.fetchArtifactText.mockResolvedValue('# Heading');
    mocks.downloadArtifact.mockClear();
    const file = attachment({ mimeType });
    const renderer = render(
      <DesktopArtifactPane attachment={file} onClose={mocks.onClose} />,
    );
    await flush();
    const header = renderer.root.findByType(ViewerHeader);
    expect(header.findAllByType(ViewerAction).map((action: any) => action.props.label))
      .toEqual([...labels, 'Close artifact pane']);
    expect(header.findAllByType(Btn).every((button: any) => button.props.kind === 'icon')).toBe(true);
    expect(renderer.root.findAllByProps({ testID: 'desktop-artifact-reopen' })).toHaveLength(0);
    await act(async () => { renderer.root.findByProps({ testID: 'desktop-artifact-download' }).props.onPress(); });
    expect(mocks.downloadArtifact).toHaveBeenCalledWith(file);
  });

  it('opening the interactive file already in the pane starts it again', async () => {
    const game = attachment({ mimeType: 'application/vnd.beeline.game+html', name: 'race.html', title: 'Race' });
    const roomId = 'room-1';
    const open = () => ({ kind: 'artifact' as const, artifact: { attachment: game } });
    const first = open();
    const renderer = render(<DesktopRoomInspector roomId={roomId} content={first} onClose={mocks.onClose} />);
    const firstRun = renderer.root.findByType('RunnableArtifact' as any);
    // A re-render of the same open keeps the running page.
    act(() => renderer.update(<DesktopRoomInspector roomId={roomId} content={first} onClose={mocks.onClose} />));
    expect(renderer.root.findByType('RunnableArtifact' as any) === firstRun).toBe(true);
    // A second Open press hands over a new selection for the same file.
    act(() => renderer.update(<DesktopRoomInspector roomId={roomId} content={open()} onClose={mocks.onClose} />));
    expect(renderer.root.findByType('RunnableArtifact' as any) === firstRun).toBe(false);
  });

  it('aligns its desktop header to the 52px top-bar baseline and omits the duplicate phone TalkDock', async () => {
    viewerDock.mockClear();
    mocks.fetchArtifactBytes.mockResolvedValue(new TextEncoder().encode('<p>mock</p>'));
    const renderer = render(
      <DesktopArtifactPane attachment={attachment()} authorHandle="crayon" roomId="room-1" onClose={mocks.onClose} />,
    );
    await flush();
    const header = renderer.root.find(
      (node: any) => typeof node.type === 'string' && node.props.testID === 'desktop-artifact-header',
    );
    expect(header.props.height).toBe(52);
    expect(header.props.paddingTop).toBe('0');
    expect(header.props.paddingBottom).toBe('0');
    expect(viewerDock).not.toHaveBeenCalled();
  });

  it('the close affordance clears the pane', async () => {
    const renderer = render(
      <DesktopArtifactPane attachment={attachment()} onClose={mocks.onClose} />,
    );
    await flush();
    await act(async () => {
      renderer.root.findByProps({ testID: 'desktop-artifact-close' }).props.onPress();
    });
    expect(mocks.onClose).toHaveBeenCalled();
  });
});

it('renders a brief through the file chrome without a browser link', async () => {
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(React.createElement(DesktopArtifactPane, {
    markdown: { title: 'Layout brief', text: '# Layout brief', revision: 3 },
    authorHandle: 'ruby', onClose: mocks.onClose,
  })); });
  expect(renderer.root.findByProps({ testID: 'desktop-artifact-title' }).props.children).toBe('Layout brief');
  expect(renderer.root.findByProps({ testID: 'desktop-artifact-kind-line' }).props.children).toBe('@ruby · brief · revision 3');
  expect(renderer.root.findAllByProps({ testID: 'desktop-artifact-open-browser' })).toHaveLength(0);
  await act(async () => renderer.root.findByProps({ testID: 'desktop-artifact-close' }).props.onPress());
  expect(mocks.onClose).toHaveBeenCalled();
  await act(async () => renderer.unmount());
});
