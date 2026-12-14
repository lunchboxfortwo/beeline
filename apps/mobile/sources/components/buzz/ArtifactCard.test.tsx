import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { resetClientState } from '@/sync/client-reset';

const host = vi.hoisted(() => ({
  os: 'web', disk: new Map<string, Uint8Array>(), fetch: vi.fn(), operation: vi.fn(), recovery: 0,
}));
vi.mock('react-native', () => ({
  Platform: { get OS() { return host.os; } },
  View: 'View', Text: 'Text', Image: 'Image', Pressable: 'Pressable',
}));
vi.mock('expo-image', () => ({ Image: 'ExpoImage' }));
vi.mock('expo-crypto', async () => {
  const { sha256 } = await import('@noble/hashes/sha2.js');
  return { CryptoDigestAlgorithm: { SHA256: 'SHA256' }, digest: async (_algorithm: string, bytes: Uint8Array) => sha256(bytes).buffer };
});
vi.mock('./IndexRow', () => ({ IndexRow: 'IndexRow', ContentTarget: 'ContentTarget', InlineRow: 'InlineRow' }));
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('./ArtifactMedia', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ArtifactMedia')>();
  return {
    ArtifactRaster: actual.ArtifactRaster,
    ArtifactText: actual.ArtifactText,
    resolveDirectArtifactMedia: actual.resolveDirectArtifactMedia,
    useDirectImageErrorRecovery: actual.useDirectImageErrorRecovery,
    ArtifactImage: 'ArtifactImage',
  };
});
vi.mock('./ArtifactViewer', () => ({ ArtifactViewerScreen: 'ArtifactViewerScreen' }));
vi.mock('./ChevronGlyph', () => ({ CHEVRON_ROW_SIZE: 16, ChevronGlyph: 'ChevronGlyph' }));
vi.mock('./MonoMarkdown', () => ({ MonoMarkdown: 'MonoMarkdown' }));
vi.mock('./sandbox-webview', () => ({ useSandboxWebView: () => 'WebView', useSandboxWebViewStatus: () => 'ready' }));
vi.mock('@/buzz/artifact-pdf', async importOriginal => {
  const actual = await importOriginal<typeof import('@/buzz/artifact-pdf')>();
  return {
    ...actual,
    loadPdfViewerDocument: vi.fn(async ({ pdfBase64, mode }) =>
      actual.pdfViewerDocument({ pdfBase64, mode, mainSource: '', workerSource: '' })),
  };
});
vi.mock('@/buzz/desktop-artifact-pane', () => ({ openArtifactInDesktopWorkPane: vi.fn() }));
vi.mock('@/buzz/viewer-conversation', () => ({ currentViewerConversation: () => null }));
vi.mock('@/sync/transport/live-connection', () => ({
  sharedLiveConnection: () => ({
    subscribeConnected: () => () => {},
    commandState: () => ({ generation: host.recovery }),
  }),
}));
vi.mock('@/auth/buzz-identity-storage', () => ({
  loadBuzzIdentity: async () => ({ publicKey: 'reader' }),
  peekBuzzViewerContext: () => ({ relayUrl: 'https://media.test', viewerPubkey: 'reader' }),
}));
vi.mock('@/auth/monolith-session', () => ({ monolithSession: { fetch: host.fetch } }));
vi.mock('@/buzz/runtime-config', () => ({ getBuzzRuntimeConfig: () => ({ monolithUrl: 'https://media.test' }) }));
vi.mock('@/sync/transport/monolith-operation', () => ({ monolithPhoneOperation: host.operation }));
vi.mock('@/buzz/artifact-byte-store', () => ({ createArtifactByteStore: () => ({
  get: async (key: string) => host.disk.get(key) ?? null,
  set: async (key: string, bytes: Uint8Array) => { host.disk.set(key, bytes); },
  remove: async (key: string) => { host.disk.delete(key); }, clear: async () => host.disk.clear(),
  localUri: async () => 'file:///cache/spec.pdf',
}) }));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/modal', () => ({ Modal: { show: vi.fn() } }));

import { ArtifactCard, artifactKindWord } from './ArtifactCard';
import { ArtifactPdfView } from './ArtifactPdfView';
import { Modal } from '@/modal';
import { openArtifactInDesktopWorkPane } from '@/buzz/desktop-artifact-pane';
import { fetchArtifactBytes } from '@/buzz/artifact-link';
import { ARTIFACT_MAX_PREVIEW_HEIGHT } from '@/buzz/artifact';
import { loadPdfViewerDocument } from '@/buzz/artifact-pdf';

const objectId = '11111111-1111-4111-8111-111111111111';
const svg = `<svg xmlns="http://www.w3.org/2000/svg"><text>Agent diagram</text>${'<!-- pad -->'.repeat(2000)}</svg>`;
const svgAttachment = { url: `/v1/media/${objectId}`, name: 'diagram.svg', mimeType: 'image/svg+xml', size: new TextEncoder().encode(svg).length, author: 'agent', kind: 'artifact' as const };
const html = `<html><body><h1>Agent mock</h1>${'markup '.repeat(4000)}</body></html>`;
const attachment = { url: `/v1/media/${objectId}`, name: 'mock.html', mimeType: 'text/html', size: new TextEncoder().encode(html).length, author: 'agent', kind: 'artifact' as const };
let renderers: ReactTestRenderer[] = [];
async function render(props: Partial<React.ComponentProps<typeof ArtifactCard>> = {}) {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(<ArtifactCard attachment={svgAttachment} {...props} />); });
  renderers.push(tree);
  if (props.visible !== false) {
    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve(); });
      expect(tree.root.findAllByProps({ testID: 'artifact-preview-loading' })).toHaveLength(0);
      expect([
        ...tree.root.findAllByType(host.os === 'web' ? 'iframe' : 'WebView'),
        ...tree.root.findAllByProps({ testID: 'artifact-preview-snapshot' }),
        ...tree.root.findAllByProps({ testID: 'artifact-preview-failed' }),
      ].length).toBeGreaterThan(0);
    });
  }
  return tree;
}
function install(content: string | Uint8Array = svg, mimeType = 'image/svg+xml', thumbnail = false) {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content);
  const webpThumb = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x20, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
  const metadata = { objectId, mimeType, sha256: bytesToHex(sha256(bytes)), size: bytes.length, expiresAt: Date.now() + 60_000 };
  host.operation.mockResolvedValue({ ...metadata, ...(thumbnail ? { thumbnail: { ...metadata, objectId: '22222222-2222-4222-8222-222222222222', mimeType: 'image/webp', size: webpThumb.byteLength, sha256: bytesToHex(sha256(webpThumb)) } } : {}) });
  host.fetch.mockImplementation(async (url: string) => new Response(url.endsWith('22222222-2222-4222-8222-222222222222') ? webpThumb : bytes));
  return bytes;
}
beforeEach(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  resetClientState();
  await Promise.resolve();
  host.disk.clear(); host.fetch.mockReset(); host.operation.mockReset(); host.os = 'web'; host.recovery = 0;
  vi.mocked(openArtifactInDesktopWorkPane).mockReset();
  vi.mocked(Modal.show).mockClear();
  install();
});
afterEach(() => { act(() => { for (const tree of renderers) tree.unmount(); }); renderers = []; });

describe('agent-posted artifact card previews', () => {
  it('renders an SVG post without a thumbnail on web and shares original bytes with Open', async () => {
    const tree = await render({ isDesktop: true });
    const frame = tree.root.findByType('iframe');
    expect(frame.props.srcDoc).toContain('<text>Agent diagram</text>');
    expect(frame.props.srcDoc).toContain("default-src 'none'");
    expect(frame.props.sandbox).toBe('');
    expect(frame.props.tabIndex).toBe(-1);
    expect(tree.root.findByProps({ testID: 'artifact-preview-render' }).props.height).toBe(ARTIFACT_MAX_PREVIEW_HEIGHT);
    expect(tree.root.findAllByProps({ testID: 'artifact-preview-failed' })).toHaveLength(0);
    expect(host.fetch).toHaveBeenCalledTimes(1);
    expect(new TextDecoder().decode(await fetchArtifactBytes(svgAttachment))).toBe(svg);
    expect(host.fetch).toHaveBeenCalledTimes(1);
  });
  it.each(['android', 'ios'])('renders the script-off SVG preview on %s', async os => {
    host.os = os;
    const tree = await render();
    const webview = tree.root.findByType('WebView');
    expect(webview.props.source.html).toContain('Agent diagram');
    expect(webview.props.source.html).toContain('iframe sandbox=""');
    expect(webview.props.javaScriptEnabled).toBe(false);
    expect(webview.props.scrollEnabled).toBe(false);
    expect(webview.props.onShouldStartLoadWithRequest({ url: 'https://outside.test' })).toBe(false);
  });
  it('renders an available SVG thumbnail directly via canonical /v1/media/<id> URL with zero JS byte fetch on web and native', async () => {
    install(svg, 'image/svg+xml', true);
    const thumbUrl = '/v1/media/22222222-2222-4222-8222-222222222222';
    const tree = await render({ attachment: { ...svgAttachment, thumbnailUrl: thumbUrl, thumbhash: 'IQgSLYZ4iHePh4iHh4iHh4eIeAiI+A==' } });
    expect(tree.root.findByProps({ testID: 'artifact-preview-snapshot' })).toBeDefined();
    const imgs = tree.root.findAllByType('img');
    expect(imgs.some((node: any) => node.props.src === 'https://media.test/v1/media/22222222-2222-4222-8222-222222222222')).toBe(true);
    expect(imgs.some((node: any) => String(node.props.src).startsWith('data:image/png;base64,'))).toBe(true);
    expect(host.fetch).not.toHaveBeenCalled();
    expect(host.operation).not.toHaveBeenCalled();

    host.os = 'ios';
    const nativeTree = await render({ attachment: { ...svgAttachment, thumbnailUrl: thumbUrl, thumbhash: 'IQgSLYZ4iHePh4iHh4iHh4eIeAiI+A==' } });
    expect(nativeTree.root.findByType('ExpoImage').props).toMatchObject({
      source: { uri: 'https://media.test/v1/media/22222222-2222-4222-8222-222222222222' },
      cachePolicy: 'memory-disk',
      placeholder: { thumbhash: 'IQgSLYZ4iHePh4iHh4iHh4eIeAiI+A==' },
    });
    expect(host.fetch).not.toHaveBeenCalled();
  });
  it('does not start a hidden card preview', async () => {
    await render({ visible: false });
    expect(host.operation).not.toHaveBeenCalled();
    expect(host.fetch).not.toHaveBeenCalled();
  });
  it('clears a rendered preview when the identity is reset', async () => {
    const tree = await render();
    expect(tree.root.findByType('iframe')).toBeDefined();
    await act(async () => { resetClientState(); });
    expect(tree.root.findAllByType('iframe')).toHaveLength(0);
    expect(tree.root.findByProps({ testID: 'artifact-preview-failed' })).toBeDefined();
  });
  it('keeps download failures visible without calling readMediaMetadata', async () => {
    host.fetch.mockRejectedValue(new Error('Access denied'));
    const tree = await render();
    expect(tree.root.findByProps({ testID: 'artifact-preview-failed' })).toBeDefined();
    expect(host.operation).not.toHaveBeenCalled();
  });
  it('keeps a failed single preview at the loading height, so the title and Open stay put', async () => {
    const box = (tree: ReactTestRenderer) => tree.root.findByProps({ testID: `artifact-preview-${svgAttachment.name}` });
    const loading = await render({ visible: false });
    expect(box(loading).findByProps({ testID: 'artifact-preview-loading' }).props.height).toBe(ARTIFACT_MAX_PREVIEW_HEIGHT);
    expect(box(loading).props).toMatchObject({ height: ARTIFACT_MAX_PREVIEW_HEIGHT, justifyContent: 'center', overflow: 'hidden' });
    host.fetch.mockRejectedValue(new Error('Access denied'));
    const failed = await render();
    expect(box(failed).findByProps({ testID: 'artifact-preview-failed' })).toBeDefined();
    expect(box(failed).props).toMatchObject({ height: ARTIFACT_MAX_PREVIEW_HEIGHT, justifyContent: 'center', overflow: 'hidden' });
  });
  it('does not restart ready SVG or Markdown previews when parent DTO objects clone or recovery ticks', async () => {
    const svgTree = await render({ isDesktop: true });
    expect(svgTree.root.findByType('iframe')).toBeDefined();
    expect(host.fetch).toHaveBeenCalledTimes(1);
    host.recovery += 1;
    await act(async () => {
      svgTree.update(<ArtifactCard attachment={{ ...svgAttachment }} isDesktop />);
    });
    expect(svgTree.root.findByType('iframe')).toBeDefined();
    expect(svgTree.root.findAllByProps({ testID: 'artifact-preview-loading' })).toHaveLength(0);
    expect(host.fetch).toHaveBeenCalledTimes(1);

    const mdBytes = install('# Notes\nReady markdown preview.', 'text/markdown');
    const mdAttachment = { ...attachment, url: '/v1/media/77777777-7777-4777-8777-777777777777', name: 'notes.md', mimeType: 'text/markdown', size: mdBytes.byteLength };
    let mdTree!: ReactTestRenderer;
    await act(async () => { mdTree = create(<ArtifactCard attachment={mdAttachment} />); });
    renderers.push(mdTree);
    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve(); });
      expect(mdTree.root.findByProps({ testID: 'artifact-preview-markdown' })).toBeDefined();
    });
    expect(host.fetch).toHaveBeenCalledTimes(2);
    host.recovery += 1;
    await act(async () => {
      mdTree.update(<ArtifactCard attachment={{ ...mdAttachment }} />);
    });
    expect(mdTree.root.findByProps({ testID: 'artifact-preview-markdown' })).toBeDefined();
    expect(mdTree.root.findAllByProps({ testID: 'artifact-preview-loading' })).toHaveLength(0);
    expect(host.fetch).toHaveBeenCalledTimes(2);
  });
  it('renders plain text and Markdown from original bytes despite legacy WebP thumbnails, and routes late NUL, malformed UTF-8, and oversized payloads to Preview unavailable', async () => {
    const thumbUrl = '/v1/media/22222222-2222-4222-8222-222222222222';

    // Valid Markdown and plain text with legacy WebP thumbnailUrl render actual text.
    const mdBytes = install('# Clean Notes\nNo WebP bytes.', 'text/markdown', true);
    const mdAttachment = {
      ...attachment,
      url: '/v1/media/77777777-7777-4777-8777-777777777777',
      name: 'notes.md',
      mimeType: 'text/markdown',
      size: mdBytes.byteLength,
      thumbnailUrl: thumbUrl,
    };
    let mdTree!: ReactTestRenderer;
    await act(async () => { mdTree = create(<ArtifactCard attachment={mdAttachment} />); });
    renderers.push(mdTree);
    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve(); });
      expect(mdTree.root.findByProps({ testID: 'artifact-preview-markdown' })).toBeDefined();
    });
    expect(mdTree.root.findByType('MonoMarkdown').props.markdown).toBe('# Clean Notes\nNo WebP bytes.');
    expect(host.fetch).toHaveBeenLastCalledWith(
      'https://media.test/v1/media/77777777-7777-4777-8777-777777777777',
      expect.anything(),
      expect.anything(),
    );

    const txtBytes = install('status=ok\nlatency=42ms', 'text/plain', true);
    const txtAttachment = {
      ...attachment,
      url: '/v1/media/77777777-7777-4777-8777-777777777778',
      name: 'status.txt',
      mimeType: 'text/plain',
      size: txtBytes.byteLength,
      thumbnailUrl: thumbUrl,
    };
    let txtTree!: ReactTestRenderer;
    await act(async () => { txtTree = create(<ArtifactCard attachment={txtAttachment} />); });
    renderers.push(txtTree);
    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve(); });
      expect(txtTree.root.findByProps({ testID: 'artifact-preview-text' })).toBeDefined();
    });
    expect(JSON.stringify(txtTree.toJSON())).toContain('status=ok');
    expect(JSON.stringify(txtTree.toJSON())).not.toContain('WEBPVP8');

    // Oversized plain text (82 KB) with legacy WebP thumbnailUrl settles to Preview unavailable without fetching thumbnailUrl.
    const fetchCountBeforeBig = host.fetch.mock.calls.length;
    let bigPlainTree!: ReactTestRenderer;
    await act(async () => {
      bigPlainTree = create(<ArtifactCard attachment={{
        ...txtAttachment,
        url: '/v1/media/77777777-7777-4777-8777-777777777779',
        name: 'alexander-vector-beats.html',
        size: 82 * 1024,
        thumbnailUrl: thumbUrl,
      }} />);
    });
    renderers.push(bigPlainTree);
    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve(); });
      expect(bigPlainTree.root.findByProps({ testID: 'artifact-text-failed' }).findByType('IndexRow').props.title).toBe('Preview unavailable');
    });
    expect(host.fetch.mock.calls.length).toBe(fetchCountBeforeBig);

    // Late NUL byte (>8 KiB) and malformed UTF-8 (no NUL bytes) both settle to Preview unavailable on Markdown and plain text cards.
    const lateNul = new Uint8Array(12 * 1024).fill(0x61);
    lateNul[10 * 1024] = 0x00;
    const badUtf8 = new Uint8Array([0x23, 0x20, 0xff, 0xfe, 0x80, 0xc3, 0x28]);
    const invalidCases = [
      { id: '88888888-8888-4888-8888-888888888881', mimeType: 'text/markdown', name: 'late-nul.md', bytes: lateNul, failedTestID: 'artifact-preview-failed' },
      { id: '88888888-8888-4888-8888-888888888882', mimeType: 'text/markdown', name: 'bad-utf8.md', bytes: badUtf8, failedTestID: 'artifact-preview-failed' },
      { id: '88888888-8888-4888-8888-888888888883', mimeType: 'text/plain', name: 'late-nul.txt', bytes: lateNul, failedTestID: 'artifact-text-failed' },
      { id: '88888888-8888-4888-8888-888888888884', mimeType: 'text/plain', name: 'bad-utf8.txt', bytes: badUtf8, failedTestID: 'artifact-text-failed' },
    ];
    for (const item of invalidCases) {
      install(item.bytes, item.mimeType, true);
      let invalidTree!: ReactTestRenderer;
      await act(async () => {
        invalidTree = create(<ArtifactCard attachment={{
          ...attachment,
          url: `/v1/media/${item.id}`,
          name: item.name,
          mimeType: item.mimeType,
          size: item.bytes.byteLength,
          thumbnailUrl: thumbUrl,
        }} />);
      });
      renderers.push(invalidTree);
      await vi.waitFor(async () => {
        await act(async () => { await Promise.resolve(); });
        expect(invalidTree.root.findByProps({ testID: item.failedTestID }).findByType('IndexRow').props.title).toBe('Preview unavailable');
      });
      expect(invalidTree.root.findAllByType('MonoMarkdown')).toHaveLength(0);
      expect(invalidTree.root.findAll((node: any) => typeof node.type === 'string' && node.props.testID === 'artifact-preview-text')).toHaveLength(0);
    }
  });
  it('keeps hidden cards on the placeholder frame without waking previews', async () => {
    const image = { ...attachment, name: 'warm.png', mimeType: 'image/png', size: 100 };
    let rasterTree!: ReactTestRenderer;
    await act(async () => {
      rasterTree = create(<ArtifactCard attachment={image} visible={false} />);
    });
    renderers.push(rasterTree);
    expect(rasterTree.root.findByProps({ testID: 'artifact-preview-loading' })).toBeDefined();
    expect(host.fetch).not.toHaveBeenCalled();
  });
  it.each([
    ['text/html', 'mock.html', 'artifact-html-mock.html', 'HTML'],
    ['application/vnd.beeline.game+html', 'play.html', 'artifact-game-play.html', 'Interactive'],
    ['application/pdf', 'spec.pdf', 'artifact-pdf-spec.pdf', 'PDF'],
    ['application/zip', 'bundle.zip', 'artifact-document-bundle.zip', 'APPLICATION/ZIP'],
    ['application/octet-stream', 'data.bin', 'artifact-document-data.bin', 'APPLICATION/OCTET-STREAM'],
  ] as const)('draws single %s as a compact file row with no preview box or Open button, opening the viewer on tap', async (mimeType, name, testID, kindWord) => {
    const file = { ...attachment, name, mimeType };
    let tree!: ReactTestRenderer;
    await act(async () => { tree = create(<ArtifactCard attachment={file} />); });
    renderers.push(tree);
    const row = tree.root.find((node: any) => node.type === 'ListItem' && node.props.testID === testID);
    expect(row.props['aria-label']).toBe(`Open ${name}`);
    expect(tree.root.findByProps({ testID: 'artifact-kind-line' }).props.children).toBe(`@agent · ${kindWord} · ${Math.ceil(file.size / 1024)} KB`);
    expect(tree.root.findAllByProps({ testID: 'artifact-open' })).toHaveLength(0);
    expect(tree.root.findAll((node: any) => node.props.height === ARTIFACT_MAX_PREVIEW_HEIGHT)).toHaveLength(0);
    expect(host.fetch).not.toHaveBeenCalled();
    expect(loadPdfViewerDocument).not.toHaveBeenCalled();
    act(() => { row.props.onPress(); });
    expect(Modal.show).toHaveBeenCalledWith(expect.objectContaining({
      placement: 'fill',
      props: expect.objectContaining({ attachment: file }),
    }));
    expect(host.operation).not.toHaveBeenCalled();
  });

  it('opens an Android PDF from its compact row and gives the viewer the original bytes as data', async () => {
    host.os = 'android';
    const mimeType = 'application/pdf';
    const bytes = install('%PDF-1.4\n%', mimeType);
    const file = { ...attachment, name: 'spec.pdf', mimeType, size: bytes.length };
    let card!: ReactTestRenderer;
    await act(async () => { card = create(<ArtifactCard attachment={file} />); });
    renderers.push(card);
    expect(host.fetch).not.toHaveBeenCalled();
    const row = card.root.find((node: any) => node.type === 'ListItem' && node.props.testID === 'artifact-pdf-spec.pdf');
    act(() => row.props.onPress());

    const opened = vi.mocked(Modal.show).mock.lastCall![0].props as { attachment: typeof file };
    let viewer!: ReactTestRenderer;
    await act(async () => { viewer = create(<ArtifactPdfView attachment={opened.attachment} mode="viewer" />); });
    renderers.push(viewer);
    const webview = viewer.root.findByType('WebView');
    expect(webview.props.source.html).toContain('<script type="application/octet-stream" id="pdf-data">JVBERi0xLjQKJQ==</script>');
    expect(host.fetch).toHaveBeenCalledOnce();
  });
});

describe('artifact card chrome', () => {
  it('names an inline preview artifact as @author · FORMAT · size with one Open into the viewer', async () => {
    const tree = await render({ authorHandle: 'alan' });
    expect(tree.root.findByProps({ testID: 'artifact-title' }).props.children).toBe('diagram.svg');
    expect(tree.root.findByProps({ testID: 'artifact-kind-line' }).props.children).toBe(`@agent · SVG · ${Math.ceil(svgAttachment.size / 1024)} KB`);
    expect(tree.root.findAllByProps({ testID: 'artifact-open-browser' })).toHaveLength(0);
    act(() => { tree.root.findByProps({ testID: 'artifact-open' }).props.onPress(); });
    expect(Modal.show).toHaveBeenCalledWith(expect.objectContaining({ placement: 'fill' }));
  });
  it.each(['image/jpeg', 'image/png'])('renders a posted %s as an inline transcript image', async mimeType => {
    const image = { ...attachment, name: 'Frame.jpg', mimeType };
    let tree!: ReactTestRenderer;
    await act(async () => { tree = create(<ArtifactCard attachment={image} />); });
    renderers.push(tree);
    expect(tree.root.findByType('ArtifactImage').props).toMatchObject({
      attachment: image, testID: 'artifact-preview-image',
    });
    expect(tree.root.findAllByProps({ testID: 'artifact-document-Frame.jpg' })).toHaveLength(0);
  });
  it.each([
    { isDesktop: true, paneAvailable: true },
    { isDesktop: true, paneAvailable: false },
    { isDesktop: false, paneAvailable: true },
  ])('opens the image from its preview and Open (desktop=$isDesktop pane=$paneAvailable)', async ({ isDesktop, paneAvailable }) => {
    vi.mocked(openArtifactInDesktopWorkPane).mockReturnValue(paneAvailable);
    const image = { ...attachment, name: 'Frame.png', mimeType: 'image/png' };
    let tree!: ReactTestRenderer;
    await act(async () => { tree = create(<ArtifactCard attachment={image} isDesktop={isDesktop} />); });
    renderers.push(tree);
    for (const testID of ['artifact-preview-Frame.png', 'artifact-open']) {
      act(() => { tree.root.findByProps({ testID }).props.onPress(); });
    }
    expect(openArtifactInDesktopWorkPane).toHaveBeenCalledTimes(isDesktop ? 2 : 0);
    if (isDesktop) expect(openArtifactInDesktopWorkPane).toHaveBeenCalledWith(expect.objectContaining({ attachment: image }));
    expect(Modal.show).toHaveBeenCalledTimes(isDesktop && paneAvailable ? 0 : 2);
    if (!isDesktop || !paneAvailable) {
      expect(Modal.show).toHaveBeenCalledWith(expect.objectContaining({
        placement: 'fill',
        props: expect.objectContaining({ attachment: image }),
      }));
    }
  });
  it.each([
    ['image/png', 'image', 'PNG'], ['application/pdf', 'pdf', 'PDF'], ['text/plain', 'text', 'TEXT'],
    ['image/svg+xml', 'svg', 'SVG'], ['text/csv', 'document', 'TEXT/CSV'], ['application/x-game', 'game', 'Interactive'],
  ] as const)('%s reads as %s → %s', (mime, format, word) => {
    expect(artifactKindWord(mime, format as never)).toBe(word);
  });
});

describe('stacked card and Option A grouped card for a message with several files', () => {
  const png = { ...attachment, url: '/v1/media/33333333-3333-4333-8333-333333333333', name: 'shot.png', title: 'Room list, before', mimeType: 'image/png', size: 212 };
  const zip = { ...attachment, url: '/v1/media/44444444-4444-4444-8444-444444444444', name: 'logs.zip', mimeType: 'application/zip', size: 9 };
  const pdf = { ...attachment, url: '/v1/media/55555555-5555-4555-8555-555555555555', name: 'report.pdf', mimeType: 'application/pdf', size: 340 };
  const md = { ...attachment, url: '/v1/media/66666666-6666-4666-8666-666666666666', name: 'notes.md', mimeType: 'text/markdown', size: 4 };
  const game = { ...attachment, url: '/v1/media/77777777-7777-4777-8777-777777777777', name: 'play.html', mimeType: 'application/vnd.beeline.game+html', size: 1200 };
  const mp4 = { ...attachment, url: '/v1/media/88888888-8888-4888-8888-888888888888', name: 'clip.mp4', mimeType: 'video/mp4', size: 8000 };
  async function stack(files: (typeof attachment)[], isDesktop = false) {
    let tree!: ReactTestRenderer;
    await act(async () => { tree = create(<ArtifactCard attachment={files[0]!} groupAttachments={files} visible={false} isDesktop={isDesktop} />); });
    renderers.push(tree);
    return tree;
  }
  const byId = (tree: ReactTestRenderer, testID: string) => tree.root.find((node: any) => typeof node.type === 'string' && node.props.testID === testID);
  const rows = (tree: ReactTestRenderer) => tree.root.findAll((node: any) => typeof node.type === 'string' && /^artifact-stack-row-\d+$/.test(node.props.testID ?? ''));
  const groupRows = (tree: ReactTestRenderer) => tree.root.findAll((node: any) => typeof node.type === 'string' && /^artifact-group-row-\d+$/.test(node.props.testID ?? ''));

  it('collapses 2 and 3 non-previewable files into one Option A grouped card with no preview box or Open button', async () => {
    const two = [pdf, game];
    const twoTree = await stack(two);
    expect(twoTree.root.findAll((node: any) => typeof node.type === 'string' && node.props.testID === 'artifact-file-group')).toHaveLength(1);
    expect(twoTree.root.findAll((node: any) => typeof node.type === 'string' && node.props.testID === 'artifact-stack')).toHaveLength(0);
    expect(twoTree.root.findAll((node: any) => typeof node.type === 'string' && node.props.testID === 'artifact-open')).toHaveLength(0);
    expect(twoTree.root.findAll((node: any) => typeof node.type === 'string' && node.props.testID === 'artifact-group-more')).toHaveLength(0);
    expect(groupRows(twoTree)).toHaveLength(2);
    act(() => { byId(twoTree, 'artifact-group-row-1').props.onPress(); });
    expect(Modal.show).toHaveBeenLastCalledWith(expect.objectContaining({
      placement: 'fill',
      props: expect.objectContaining({ attachment: game, groupAttachments: two }),
    }));

    const three = [pdf, game, zip];
    const threeTree = await stack(three);
    expect(groupRows(threeTree)).toHaveLength(3);
    expect(threeTree.root.findAll((node: any) => node.props.testID === 'artifact-group-more')).toHaveLength(0);
  });

  it('folds 5 compact files past 3 rows with Show 2 more, uses short Option A kind labels, and opens the tapped file in desktop pane with full paging', async () => {
    vi.mocked(openArtifactInDesktopWorkPane).mockReturnValueOnce(true);
    const five = [attachment, zip, mp4, pdf, game];
    const tree = await stack(five, true);
    expect(groupRows(tree)).toHaveLength(3);
    expect(byId(tree, 'artifact-group-row-1').findByProps({ testID: 'artifact-kind-line' }).props.children).toBe('ZIP · 9 B');
    expect(byId(tree, 'artifact-group-row-2').findByProps({ testID: 'artifact-kind-line' }).props.children).toBe('MP4 · 8 KB');
    const more = byId(tree, 'artifact-group-more');
    expect(more.props['aria-label']).toBe('Show 2 more files');
    act(() => { more.props.onPress(); });
    expect(groupRows(tree)).toHaveLength(5);
    expect(tree.root.findAll((node: any) => node.props.testID === 'artifact-group-more')).toHaveLength(0);
    act(() => { byId(tree, 'artifact-group-row-4').props.onPress(); });
    expect(openArtifactInDesktopWorkPane).toHaveBeenLastCalledWith(expect.objectContaining({
      attachment: game,
      groupAttachments: five,
    }));

    // Prototype property names as MIME strings must hit the fallback rather than Object.prototype.
    const protoMime = { ...zip, url: `${zip.url}-proto`, name: 'odd.dat', mimeType: 'constructor' };
    const protoTree = await stack([zip, protoMime]);
    expect(byId(protoTree, 'artifact-group-row-1').findByProps({ testID: 'artifact-kind-line' }).props.children).toBe('CONSTRUCTOR · 9 B');
  });

  it('starts a mixed bundle on the first previewable file even when a compact file comes first', async () => {
    const tree = await stack([pdf, png, attachment]);
    expect(tree.root.findAll((node: any) => typeof node.type === 'string' && node.props.testID === 'artifact-stack')).toHaveLength(1);
    expect(byId(tree, 'artifact-stack-position').props.children).toBe('2 of 3');
    expect(byId(tree, 'artifact-title').props.children).toBe('Room list, before');
    expect(rows(tree).map((row: any) => row.props.accessibilityState.selected)).toEqual([false, true, false]);
    act(() => { byId(tree, 'artifact-stack-row-0').props.onPress(); });
    expect(byId(tree, 'artifact-preview-unavailable')).toBeDefined();
  });

  it('draws one card with a row per file, the first selected', async () => {
    const tree = await stack([png, attachment]);
    expect(tree.root.findAll((node: any) => typeof node.type === 'string' && node.props.testID === 'artifact-stack')).toHaveLength(1);
    expect(byId(tree, 'artifact-stack-position').props.children).toBe('1 of 2');
    expect(byId(tree, 'artifact-title').props.children).toBe('Room list, before');
    expect(byId(tree, 'artifact-kind-line').props.children).toBe('@agent · PNG · 212 B · 2 files');
    expect(rows(tree).map((row: any) => row.props.accessibilityState.selected)).toEqual([true, false]);
  });

  it('steps with the arrows and the rows, and keeps the preview box one height', async () => {
    const tree = await stack([png, attachment, zip]);
    const previewHeight = () => tree.root.find((node: any) => typeof node.type === 'string' && /^artifact-preview-/.test(node.props.testID ?? '') && node.props.accessibilityRole === 'button').props.height;
    expect(previewHeight()).toBe(ARTIFACT_MAX_PREVIEW_HEIGHT);
    act(() => { byId(tree, 'artifact-stack-next').props.onPress({ stopPropagation() {} }); });
    expect(byId(tree, 'artifact-title').props.children).toBe('mock.html');
    expect(byId(tree, 'artifact-stack-position').props.children).toBe('2 of 3');
    expect(byId(tree, 'artifact-preview-unavailable')).toBeDefined();
    act(() => { byId(tree, 'artifact-stack-row-2').props.onPress(); });
    expect(byId(tree, 'artifact-preview-unavailable')).toBeDefined();
    expect(previewHeight()).toBe(ARTIFACT_MAX_PREVIEW_HEIGHT);
    act(() => { byId(tree, 'artifact-stack-next').props.onPress({ stopPropagation() {} }); });
    expect(byId(tree, 'artifact-title').props.children).toBe('Room list, before');
    act(() => { byId(tree, 'artifact-stack-previous').props.onPress({ stopPropagation() {} }); });
    expect(byId(tree, 'artifact-stack-position').props.children).toBe('3 of 3');
  });

  it('folds files past three into Show N more', async () => {
    const tree = await stack([png, attachment, zip, pdf, md]);
    expect(rows(tree)).toHaveLength(3);
    const more = byId(tree, 'artifact-stack-more');
    expect(more.props.accessibilityState.selected).toBe(false);
    act(() => { byId(tree, 'artifact-stack-previous').props.onPress({ stopPropagation() {} }); });
    expect(byId(tree, 'artifact-stack-position').props.children).toBe('5 of 5');
    expect(byId(tree, 'artifact-stack-more').props.accessibilityState.selected).toBe(true);
    expect(rows(tree).map((row: any) => row.props.accessibilityState.selected)).toEqual([false, false, false]);
    act(() => { byId(tree, 'artifact-stack-more').props.onPress(); });
    expect(rows(tree)).toHaveLength(5);
    expect(rows(tree)[4].props.accessibilityState.selected).toBe(true);
    expect(tree.root.findAll((node: any) => typeof node.type === 'string' && node.props.testID === 'artifact-stack-more')).toHaveLength(0);
  });

  it('opens the viewer on the selected file with every file of the message', async () => {
    const files = [png, attachment, zip];
    const tree = await stack(files);
    act(() => { byId(tree, 'artifact-stack-row-1').props.onPress(); });
    act(() => { byId(tree, 'artifact-open').props.onPress(); });
    expect(Modal.show).toHaveBeenLastCalledWith(expect.objectContaining({
      placement: 'fill',
      props: expect.objectContaining({ attachment, groupAttachments: files }),
    }));
  });

  it('hands the desktop pane the selected document with every file of the message', async () => {
    vi.mocked(openArtifactInDesktopWorkPane).mockReturnValueOnce(true);
    const files = [png, attachment, zip];
    const tree = await stack(files, true);
    act(() => { byId(tree, 'artifact-stack-row-1').props.onPress(); });
    act(() => { byId(tree, 'artifact-open').props.onPress(); });
    expect(openArtifactInDesktopWorkPane).toHaveBeenLastCalledWith(expect.objectContaining({ attachment, groupAttachments: files }));
  });

  it('starts no byte request while the row is hidden', async () => {
    await stack([png, attachment]);
    expect(host.operation).not.toHaveBeenCalled();
    expect(host.fetch).not.toHaveBeenCalled();
  });
});
