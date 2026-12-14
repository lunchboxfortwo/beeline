// @vitest-environment jsdom

import { IndexRow } from './IndexRow';
// The row has its own suite; this one only needs to find it.
vi.mock('./IndexRow', () => ({ IndexRow: 'IndexRow' }));
vi.mock('@/components/buzz/IndexRow', () => ({ IndexRow: 'IndexRow' }));
vi.mock('@/sync/transport/live-connection', () => ({
  sharedLiveConnection: () => ({
    subscribeConnected: () => () => {},
    commandState: () => ({ generation: 0 }),
  }),
}));
import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  platformOS: { value: 'android' as string },
  artifactBase64: vi.fn(),
  loadPdfViewerDocument: vi.fn(),
  sandboxStatus: { value: 'ready' as string },
  sandboxWebView: { value: null as unknown },
  openInBrowser: vi.fn(),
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
    Text: host('Text'),
    View: host('View'),
  };
});
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('@/buzz/artifact-link', () => ({
  artifactBase64: mocks.artifactBase64,
  openArtifactInBrowserOrExplain: mocks.openInBrowser,
  subscribeArtifactBytesPurge: () => () => {},
}));
// The generated document has its own suite; stubbing the loader keeps the
// megabyte of vendored pdf.js source out of a component render.
vi.mock('@/buzz/artifact-pdf', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/buzz/artifact-pdf')>()),
  loadPdfViewerDocument: mocks.loadPdfViewerDocument,
}));
vi.mock('@/components/buzz/sandbox-webview', () => ({
  useSandboxWebView: () => mocks.sandboxWebView.value,
  useSandboxWebViewStatus: () => mocks.sandboxStatus.value,
}));

import { ARTIFACT_PDF_BASE_URL, ARTIFACT_PDF_FAILURE_TEXT, ARTIFACT_PDF_STALL_MS, pdfViewerDocument } from '@/buzz/artifact-pdf';
import { ArtifactPdfView } from './ArtifactPdfView';

const WebViewStub = (props: Record<string, unknown>) => React.createElement('WebView', props, null);

const originalConsoleError = console.error;
beforeAll(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.spyOn(console, 'error').mockImplementation((message?: unknown, ...args: unknown[]) => {
    if (typeof message === 'string' && message.startsWith('react-test-renderer is deprecated')) return;
    originalConsoleError(message, ...args);
  });
});
afterAll(() => vi.restoreAllMocks());
beforeEach(() => {
  mocks.platformOS.value = 'android';
  mocks.sandboxStatus.value = 'ready';
  mocks.sandboxWebView.value = WebViewStub;
  mocks.artifactBase64.mockReset();
  mocks.loadPdfViewerDocument.mockReset();
  mocks.openInBrowser.mockReset();
  mocks.artifactBase64.mockResolvedValue('JVBERi0xLjQK');
  mocks.loadPdfViewerDocument.mockResolvedValue('<!doctype html><html>pdf</html>');
});

function attachment(overrides: Record<string, unknown> = {}) {
  return {
    url: 'https://usebeeline.app/v1/media/9f0f6a50-1111-4222-8333-444455556666',
    name: 'spec.pdf',
    mimeType: 'application/pdf',
    size: 2048,
    kind: 'artifact' as const,
    title: 'Spec',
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
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe('the Android PDF render', () => {
  it('gives the document a real origin and the script it is made of', async () => {
    const renderer = render(<ArtifactPdfView attachment={attachment()} mode="viewer" />);
    await flush();
    const webview = renderer.root.findByType('WebView' as any);
    expect(webview.props.source).toEqual({
      html: '<!doctype html><html>pdf</html>',
      baseUrl: ARTIFACT_PDF_BASE_URL,
    });
    // pdf.js inside an opaque origin never finishes loading; the base URL is
    // what keeps the page out of one.
    expect(webview.props.javaScriptEnabled).toBe(true);
  });

  it('keeps the rest of the sandbox table even with script on', async () => {
    const renderer = render(<ArtifactPdfView attachment={attachment()} mode="viewer" />);
    await flush();
    const webview = renderer.root.findByType('WebView' as any);
    expect(webview.props.originWhitelist).toEqual(['*']);
    expect(webview.props.setSupportMultipleWindows).toBe(false);
    expect(webview.props.allowFileAccess).toBe(false);
    expect(Object.hasOwn(webview.props, 'onMessage')).toBe(false);
  });

  it('allows the initial load and denies every request after it', async () => {
    const renderer = render(<ArtifactPdfView attachment={attachment()} mode="viewer" />);
    await flush();
    const guard = renderer.root.findByType('WebView' as any).props
      .onShouldStartLoadWithRequest as (request: { url: string }) => boolean;
    expect(guard({ url: ARTIFACT_PDF_BASE_URL })).toBe(true);
    expect(guard({ url: 'https://evil.example/next' })).toBe(false);
  });

  it('lets the reader scroll the whole file and holds the card crop still', async () => {
    const viewer = render(<ArtifactPdfView attachment={attachment()} mode="viewer" />);
    await flush();
    expect(viewer.root.findByType('WebView' as any).props.scrollEnabled).toBe(true);
    const preview = render(<ArtifactPdfView attachment={attachment()} mode="preview" />);
    await flush();
    expect(preview.root.findByType('WebView' as any).props.scrollEnabled).toBe(false);
  });

  it('asks the document for page one on the card and the whole file in the viewer', async () => {
    render(<ArtifactPdfView attachment={attachment()} mode="preview" />);
    await flush();
    expect(mocks.loadPdfViewerDocument).toHaveBeenCalledWith({
      pdfBase64: 'JVBERi0xLjQK',
      mode: 'preview',
    });
    mocks.loadPdfViewerDocument.mockClear();
    render(<ArtifactPdfView attachment={attachment()} mode="viewer" />);
    await flush();
    expect(mocks.loadPdfViewerDocument).toHaveBeenCalledWith({
      pdfBase64: 'JVBERi0xLjQK',
      mode: 'viewer',
    });
  });

  it('reports the render finished so the card can snapshot it', async () => {
    const onLoadEnd = vi.fn();
    const renderer = render(
      <ArtifactPdfView attachment={attachment()} mode="preview" onLoadEnd={onLoadEnd} />,
    );
    await flush();
    act(() => renderer.root.findByType('WebView' as any).props.onLoadEnd());
    expect(onLoadEnd).toHaveBeenCalled();
  });

  it('says so when the WebView the render needs is not there', async () => {
    mocks.sandboxWebView.value = null;
    mocks.sandboxStatus.value = 'unavailable';
    const renderer = render(<ArtifactPdfView attachment={attachment()} mode="preview" />);
    await flush();
    const failed = renderer.root.findByProps({ testID: 'artifact-pdf-failed' });
    expect(failed.findByType(IndexRow).props.description).toBe(ARTIFACT_PDF_FAILURE_TEXT);
  });
});

describe('the desktop PDF render', () => {
  it('rides a blob URL, because a srcdoc origin leaves pdf.js hanging blank', async () => {
    mocks.platformOS.value = 'web';
    const created: Blob[] = [];
    const createObjectURL = vi.fn((blob: Blob) => {
      created.push(blob);
      return 'blob:https://app.usebeeline.app/pdf-1';
    });
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL: vi.fn() });
    const renderer = render(<ArtifactPdfView attachment={attachment()} mode="viewer" />);
    await flush();
    const frame = renderer.root.findByType('iframe' as any);
    expect(frame.props.src).toBe('blob:https://app.usebeeline.app/pdf-1');
    expect(frame.props.title).toBe('spec.pdf');
    expect(created[0]!.type).toBe('text/html');
    vi.unstubAllGlobals();
  });

  it('frees the blob URL when the frame goes away', async () => {
    mocks.platformOS.value = 'web';
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: () => 'blob:https://app.usebeeline.app/pdf-2',
      revokeObjectURL,
    });
    const renderer = render(<ArtifactPdfView attachment={attachment()} mode="viewer" />);
    await flush();
    act(() => renderer.unmount());
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:https://app.usebeeline.app/pdf-2');
    vi.unstubAllGlobals();
  });
});

const texts = (node: any): string[] => node.findAllByType('Text').flatMap((text: any) =>
  [text.props.children].flat().filter((child: unknown) => typeof child === 'string'));

/** The viewer's failure state: what happened, and Open in browser as the way out. */
function expectViewerFailure(renderer: ReactTestRenderer, file = attachment()) {
  const failed = renderer.root.findByProps({ testID: 'artifact-pdf-failed' });
  expect(texts(failed)).toEqual(['PDF unavailable', 'This PDF could not be rendered here.', 'Open in browser']);
  expect(renderer.root.findAllByProps({ testID: 'artifact-pdf-loading' })).toHaveLength(0);
  act(() => failed.findByProps({ testID: 'artifact-pdf-open-browser' }).props.onPress());
  expect(mocks.openInBrowser).toHaveBeenCalledWith(file);
}

describe('a PDF that cannot be fetched at all', () => {
  it('speaks the failure on the card and names the way out, never a blank frame', async () => {
    mocks.artifactBase64.mockRejectedValue(new Error('404'));
    const renderer = render(<ArtifactPdfView attachment={attachment()} mode="preview" />);
    await flush();
    const failed = renderer.root.findByProps({ testID: 'artifact-pdf-failed' });
    expect(failed.findByType(IndexRow).props.description).toBe(ARTIFACT_PDF_FAILURE_TEXT);
    expect(ARTIFACT_PDF_FAILURE_TEXT).toContain('Open in browser');
  });

  it.each([
    ['the bytes fetch fails', () => mocks.artifactBase64.mockRejectedValue(new Error('404'))],
    ['the pdf.js renderer fails to load', () => mocks.loadPdfViewerDocument.mockRejectedValue(new Error('chunk failed'))],
  ])('in the viewer, ends in the failure state with Open in browser when %s', async (_case, fail) => {
    fail();
    const renderer = render(<ArtifactPdfView attachment={attachment()} mode="viewer" />);
    await flush();
    expectViewerFailure(renderer);
  });

  it('in the viewer, says so when the WebView the render needs is not there', async () => {
    mocks.sandboxWebView.value = null;
    mocks.sandboxStatus.value = 'unavailable';
    const renderer = render(<ArtifactPdfView attachment={attachment()} mode="viewer" />);
    await flush();
    expectViewerFailure(renderer);
  });

  it('says it is loading while the bytes are still on the way', () => {
    mocks.artifactBase64.mockReturnValue(new Promise(() => {}));
    const renderer = render(<ArtifactPdfView attachment={attachment()} mode="viewer" />);
    expect(renderer.root.findByProps({ testID: 'artifact-pdf-loading' })).toBeDefined();
  });
});

describe('a PDF load that never settles', () => {
  afterEach(() => vi.useRealTimers());

  async function advance(ms: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  it.each([
    ['the download never finishes', () => mocks.artifactBase64.mockReturnValue(new Promise(() => {}))],
    ['the pdf.js renderer never loads', () => mocks.loadPdfViewerDocument.mockReturnValue(new Promise(() => {}))],
    ['the WebView never arrives', () => { mocks.sandboxWebView.value = null; mocks.sandboxStatus.value = 'loading'; }],
  ])('stops saying Loading and fails when %s', async (_case, stall) => {
    vi.useFakeTimers();
    stall();
    const renderer = render(<ArtifactPdfView attachment={attachment()} mode="viewer" />);
    await advance(ARTIFACT_PDF_STALL_MS - 1000);
    expect(renderer.root.findByProps({ testID: 'artifact-pdf-loading' })).toBeDefined();
    await advance(1000);
    expectViewerFailure(renderer);
  });

  it('keeps waiting while bytes still arrive, then fails once they stop', async () => {
    vi.useFakeTimers();
    let progress!: (bytes: number) => void;
    mocks.artifactBase64.mockImplementation((_file: unknown, options: { onProgress: (bytes: number) => void }) => {
      progress = options.onProgress;
      return new Promise(() => {});
    });
    const renderer = render(<ArtifactPdfView attachment={attachment()} mode="viewer" />);
    for (let chunk = 1; chunk <= 4; chunk += 1) {
      await advance(ARTIFACT_PDF_STALL_MS - 1000);
      act(() => progress(chunk * 65_536));
    }
    expect(renderer.root.findByProps({ testID: 'artifact-pdf-loading' })).toBeDefined();
    await advance(ARTIFACT_PDF_STALL_MS);
    expectViewerFailure(renderer);
  });

  it('gives a large file time to download on a slow link before its first byte report', async () => {
    vi.useFakeTimers();
    mocks.artifactBase64.mockReturnValue(new Promise(() => {}));
    // 20 MB at 64 KB/s is 320 seconds.
    const large = attachment({ size: 20 * 1024 * 1024 });
    const renderer = render(<ArtifactPdfView attachment={large} mode="viewer" />);
    await advance(315_000);
    expect(renderer.root.findByProps({ testID: 'artifact-pdf-loading' })).toBeDefined();
    await advance(5_000);
    expectViewerFailure(renderer, large);
  });

  it('never fails a PDF that is already on screen', async () => {
    vi.useFakeTimers();
    const renderer = render(<ArtifactPdfView attachment={attachment()} mode="viewer" />);
    await advance(10);
    expect(renderer.root.findByType('WebView' as any)).toBeDefined();
    await advance(ARTIFACT_PDF_STALL_MS * 4);
    expect(renderer.root.findAllByProps({ testID: 'artifact-pdf-failed' })).toHaveLength(0);
  });
});

describe('the document inside the PDF viewer', () => {
  const completed = () => ({ promise: Promise.resolve(), cancel: vi.fn() });
  function page(width: number, height: number) {
    return {
      getViewport: ({ scale }: { scale: number }) => ({ width: width * scale, height: height * scale }),
      render: vi.fn(completed),
    };
  }

  function open(pages: ReturnType<typeof page>[]) {
    let report!: (entries: { target: Element; isIntersecting: boolean }[]) => void;
    const observe = vi.fn();
    vi.stubGlobal('IntersectionObserver', class {
      observe = observe;
      unobserve = vi.fn();
      constructor(callback: typeof report) { report = callback; }
    });
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:renderer') });
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const pdfjs = {
      GlobalWorkerOptions: {},
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: pages.length,
          getPage: async (number: number) => pages[number - 1]!,
        }),
      }),
    };
    document.body.innerHTML = pdfViewerDocument({ pdfBase64: 'AA==', mainSource: '', workerSource: '', mode: 'viewer' });
    const script = document.querySelector('script:not([type])')!.textContent!;
    // Substitute the module import so the actual viewer script runs on controllable pages.
    new Function('importRenderer', script.replace('import(mainUrl)', 'importRenderer(mainUrl)'))(() => Promise.resolve(pdfjs));
    return {
      observe,
      boxes: () => Array.from(document.querySelectorAll<HTMLElement>('#pages > *')),
      intersect: (target: Element, isIntersecting: boolean) => report([{ target, isIntersecting }]),
      restore: () => context.mockRestore(),
    };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it('reserves mixed page sizes and cancels a stale render when the reader jumps ahead', async () => {
    const [first, wide, tall, fourth] = [page(600, 800), page(800, 400), page(400, 900), page(600, 800)] as const;
    let cancel!: () => void;
    const pending = new Promise<void>((_, reject) => { cancel = () => reject(new Error('Cancelled')); });
    const cancelRender = vi.fn(cancel);
    wide.render.mockReturnValueOnce({ promise: pending, cancel: cancelRender });
    const viewer = open([first, wide, tall, fourth]);
    try {
      await vi.waitFor(() => expect(viewer.observe).toHaveBeenCalledTimes(3));
      const [firstBox, wideBox, tallBox, fourthBox] = viewer.boxes();
      expect(document.querySelectorAll('canvas')).toHaveLength(1);
      expect(firstBox!.querySelector('canvas')).toBeTruthy();
      expect(wideBox!.style.aspectRatio).toBe('800 / 400');
      expect(tallBox!.style.aspectRatio).toBe('400 / 900');
      expect(wide.render).not.toHaveBeenCalled();

      viewer.intersect(wideBox!, true);
      expect(wide.render).toHaveBeenCalledTimes(1);
      viewer.intersect(wideBox!, false);
      viewer.intersect(fourthBox!, true);
      expect(cancelRender).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(fourthBox!.querySelector('canvas')).toBeTruthy());
      expect(tall.render).not.toHaveBeenCalled();
      expect(wideBox!.querySelector('canvas')).toBeNull();

      viewer.intersect(wideBox!, true);
      await vi.waitFor(() => expect(wideBox!.querySelector('canvas')).toBeTruthy());
      expect(wideBox!.style.aspectRatio).toBe('800 / 400');
    } finally {
      viewer.restore();
    }
  });

  it('keeps page one and renders subsequent pages when a later page fails', async () => {
    const broken = page(600, 800);
    broken.render.mockImplementationOnce(() => ({
      promise: Promise.reject(new Error('Page render failed')),
      cancel: vi.fn(),
    }));
    const viewer = open([page(600, 800), broken, page(600, 800)]);
    try {
      await vi.waitFor(() => expect(viewer.observe).toHaveBeenCalledTimes(2));
      const [first, second, third] = viewer.boxes();
      viewer.intersect(second!, true);
      viewer.intersect(third!, true);
      await vi.waitFor(() => expect(third!.querySelector('canvas')).toBeTruthy());
      expect(first!.querySelector('canvas')).toBeTruthy();
      expect(second!.querySelector('canvas')).toBeNull();
      expect(document.getElementById('fallback')!.textContent).toBe('');
    } finally {
      viewer.restore();
    }
  });
});
