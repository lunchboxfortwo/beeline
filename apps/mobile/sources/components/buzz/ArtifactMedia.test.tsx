import React from 'react';
import { ArtifactByteError } from '@/buzz/artifact-byte-error';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({
  image: vi.fn(), text: vi.fn(), release: vi.fn(), recovery: 0,
  platform: { OS: 'android' },
  purge: undefined as (() => void) | undefined,
}));
vi.mock('react-native', () => ({ Platform: host.platform, Image: 'Image', ScrollView: 'ScrollView', Text: 'Text', View: 'View' }));
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-reanimated', () => ({ default: { View: 'AnimatedView' } }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('./IndexRow', () => ({ IndexRow: 'IndexRow' }));
vi.mock('@/buzz/use-artifact-recovery', () => ({ useArtifactRecoveryGeneration: () => host.recovery }));
vi.mock('@/buzz/artifact-link', () => ({
  artifactImageSource: host.image, fetchArtifactText: host.text, releaseArtifactImageSource: host.release,
  subscribeArtifactBytesPurge: (_attachment: unknown, listener: () => void) => {
    host.purge = listener;
    return () => { host.purge = undefined; };
  },
}));
import { ArtifactImage, ArtifactText } from './ArtifactMedia';
import { bindPreparedMediaSession, preparedMediaStore } from '@/buzz/prepared-media-store';
const attachment = { url: '/v1/media/11111111-1111-4111-8111-111111111111', name: 'Citrus', mimeType: 'image/jpeg', size: 1022645 };
let tree: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.resetAllMocks();
  host.recovery = 0;
  host.purge = undefined;
  host.platform.OS = 'android';
  preparedMediaStore.purge(null);
});
afterEach(async () => { await act(async () => tree?.unmount()); tree = undefined; });

// Fresh server DTOs and connection notifications are not new file demand.
// They must not cancel a download that is slower than transcript updates.
describe.each(['image', 'text'] as const)('%s byte demand', kind => {
  const render = (file = attachment) => kind === 'image'
    ? <ArtifactImage attachment={file} fit="cover" testID="loaded" />
    : <ArtifactText attachment={file} crop testID="loaded" />;
  const read = () => kind === 'image' ? host.image : host.text;
  it('finishes the original read across equivalent DTOs and socket recovery without refetching', async () => {
    let complete!: (value: any) => void;
    read().mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    await act(async () => { tree = create(render()); });
    if (kind === 'image') {
      const placeholder = tree!.root.findByProps({ testID: 'artifact-image-loading' });
      // A growing/padded View consumes the filename column in a compact row:
      // the placeholder fills the caller's frame and nothing more.
      expect(placeholder.props).toMatchObject({ width: '100%', height: '100%' });
      expect(placeholder.props.flex).toBeUndefined();
      expect(placeholder.props.padding).toBeUndefined();
    }
    const signal = read().mock.calls[0][1].signal as AbortSignal;
    for (let n = 0; n < 6; n++) {
      host.recovery++;
      await act(async () => tree!.update(render({ ...attachment })));
    }
    expect(signal.aborted).toBe(false);
    expect(read()).toHaveBeenCalledTimes(1);
    await act(async () => complete(kind === 'image' ? { uri: 'blob:one' } : 'File contents'));
    expect(tree!.root.findAllByProps({ testID: `artifact-${kind}-loading` })).toHaveLength(0);
    expect(tree!.root.findByProps({ testID: 'loaded' })).toBeDefined();
    host.recovery++;
    await act(async () => tree!.update(render({ ...attachment })));
    expect(read()).toHaveBeenCalledTimes(1);
  });
  it('settles a byte failure, ignores redraws, and rereads once after confirmed recovery', async () => {
    read().mockRejectedValue(new ArtifactByteError(new Error('The file failed its immutable integrity check.')));
    await act(async () => { tree = create(render()); });
    expect(tree!.root.findAllByProps({ testID: `artifact-${kind}-loading` })).toHaveLength(0);
    expect(tree!.root.findByProps({ testID: `artifact-${kind}-failed` })).toBeDefined();
    await act(async () => tree!.update(render({ ...attachment })));
    expect(read()).toHaveBeenCalledTimes(1);
    host.recovery++;
    await act(async () => tree!.update(render({ ...attachment })));
    expect(read()).toHaveBeenCalledTimes(2);
    expect(tree!.root.findByProps({ testID: `artifact-${kind}-failed` })).toBeDefined();
    for (let n = 0; n < 6; n++) {
      host.recovery++;
      await act(async () => tree!.update(render({ ...attachment })));
    }
    expect(read()).toHaveBeenCalledTimes(2);
  });
  it('cancels when the actual file changes and ignores the old result', async () => {
    let old!: (value: any) => void;
    read().mockImplementationOnce(() => new Promise(resolve => { old = resolve; }))
      .mockResolvedValueOnce(kind === 'image' ? { uri: 'blob:new' } : 'New contents');
    await act(async () => { tree = create(render()); });
    const signal = read().mock.calls[0][1].signal as AbortSignal;
    await act(async () => tree!.update(render({ ...attachment, url: '/v1/media/22222222-2222-4222-8222-222222222222' })));
    expect(signal.aborted).toBe(true);
    await act(async () => old(kind === 'image' ? { uri: 'blob:old' } : 'Old contents'));
    if (kind === 'image') {
      expect(tree!.root.findByType('Image').props.source.uri).toBe('blob:new');
      expect(host.release).toHaveBeenCalledWith({ uri: 'blob:old' });
    }
    expect(read()).toHaveBeenCalledTimes(2);
  });
  it('purges private bytes without admitting a replacement read', async () => {
    read().mockResolvedValue(kind === 'image' ? { uri: 'blob:private' } : 'Private contents');
    await act(async () => { tree = create(render()); });
    await act(async () => host.purge!());
    expect(tree!.root.findByProps({ testID: `artifact-${kind}-failed` })).toBeDefined();
    host.recovery++;
    await act(async () => tree!.update(render({ ...attachment })));
    expect(read()).toHaveBeenCalledTimes(1);
  });
});

// Reproduction MOBILE-17: chat artifact image finishes loading on Android →
// onLoad throws TypeError, image size never reported. Tamagui's Image calls
// onLoad with a top-level `target` and no `nativeEvent`, so reading
// `event.nativeEvent.source` crashed and the card lost its aspect ratio.
describe('ArtifactImage size reporting', () => {
  const loadHandler = async (onLoadImageSize?: (width: number, height: number) => void) => {
    host.image.mockResolvedValue({ uri: 'blob:one' });
    await act(async () => {
      tree = create(
        <ArtifactImage attachment={attachment} fit="cover" testID="loaded" onLoadImageSize={onLoadImageSize} />,
      );
    });
    return tree!.root.findByType('Image').props.onLoad as (event: unknown) => void;
  };

  it('reports width and height from the Tamagui event that has no nativeEvent', async () => {
    const onLoadImageSize = vi.fn();
    const onLoad = await loadHandler(onLoadImageSize);
    expect(() => onLoad({ target: { naturalWidth: 800, naturalHeight: 600 } })).not.toThrow();
    expect(onLoadImageSize).toHaveBeenCalledWith(800, 600);
  });

  it('reports width and height from the native event source', async () => {
    const onLoadImageSize = vi.fn();
    const onLoad = await loadHandler(onLoadImageSize);
    expect(() => onLoad({ nativeEvent: { source: { width: 1024, height: 768 } } })).not.toThrow();
    expect(onLoadImageSize).toHaveBeenCalledWith(1024, 768);
  });

  it('falls back to the native event target and stays silent without a positive size', async () => {
    const onLoadImageSize = vi.fn();
    const onLoad = await loadHandler(onLoadImageSize);
    expect(() => onLoad({ nativeEvent: { target: { naturalWidth: 640, naturalHeight: 480 } } })).not.toThrow();
    expect(onLoadImageSize).toHaveBeenCalledWith(640, 480);
    onLoadImageSize.mockClear();
    expect(() => onLoad({})).not.toThrow();
    expect(() => onLoad(undefined)).not.toThrow();
    onLoad({ target: { naturalWidth: 0, naturalHeight: 600 } });
    expect(onLoadImageSize).not.toHaveBeenCalled();
  });
});

it.each(['cover', 'contain'] as const)('sets the browser image source in %s mode and shows the existing decode failure state', async (fit) => {
  host.platform.OS = 'web';
  host.image.mockResolvedValue({ uri: 'blob:uploaded-png' });
  const onLoadImageSize = vi.fn();
  await act(async () => {
    tree = create(<ArtifactImage attachment={attachment} fit={fit} testID="loaded" onLoadImageSize={onLoadImageSize} />);
  });
  const image = tree!.root.findByType('img');
  expect(image.props).toMatchObject({ src: 'blob:uploaded-png', className: `artifact-raster artifact-raster-${fit}`, 'data-testid': 'loaded' });
  expect(host.image).toHaveBeenCalledWith(attachment, expect.objectContaining({ preview: fit === 'cover' }));
  act(() => image.props.onLoad({ currentTarget: { naturalWidth: 320, naturalHeight: 180 } }));
  expect(onLoadImageSize).toHaveBeenCalledWith(320, 180);
  act(() => image.props.onError());
  expect(tree!.root.findAllByType('img')).toHaveLength(0);
  expect(tree!.root.findByProps({ testID: 'artifact-image-failed' })).toBeDefined();
});

describe('synchronous Frame-1 warm ArtifactImage mount and cell recycling', () => {
  const session = { origin: 'https://media.test', principal: 'ada', sessionEpoch: 1 };
  const idA = '11111111-1111-4111-8111-111111111111';
  const idB = '22222222-2222-4222-8222-222222222222';
  const idC = '33333333-3333-4333-8333-333333333333';
  const fileA = { url: `/v1/media/${idA}`, name: 'a.png', mimeType: 'image/png', size: 512 };
  const fileB = { url: `/v1/media/${idB}`, name: 'b.png', mimeType: 'image/png', size: 512 };
  const fileC = { url: `/v1/media/${idC}`, name: 'c.png', mimeType: 'image/png', size: 512 };

  beforeEach(() => {
    bindPreparedMediaSession({ peekContext: () => session });
    preparedMediaStore.registerNativeUri(
      { ...session, objectId: idA, variant: 'original', version: idA },
      { parentId: idA, uri: 'file:///cache/a.png', encodedBytes: 512, width: 100, height: 100, initialRef: false },
    );
    preparedMediaStore.registerNativeUri(
      { ...session, objectId: idB, variant: 'original', version: idB },
      { parentId: idB, uri: 'file:///cache/b.png', encodedBytes: 512, width: 100, height: 100, initialRef: false },
    );
  });

  it('paints a warm image synchronously on Frame 1 with zero Loading flash and zero async fetch', async () => {
    // Render synchronously without awaiting any async fetch promise.
    await act(async () => {
      tree = create(<ArtifactImage attachment={fileA} fit="cover" testID="warm-image" />);
    });
    expect(tree!.root.findAllByProps({ testID: 'artifact-image-loading' })).toHaveLength(0);
    expect(tree!.root.findByType('Image').props.source).toEqual({ uri: 'file:///cache/a.png' });
    expect(host.image).not.toHaveBeenCalled();

    // Recycling to warm file B paints B directly on Frame 1 without flashing A or Loading.
    await act(async () => {
      tree!.update(<ArtifactImage attachment={fileB} fit="cover" testID="warm-image" />);
    });
    expect(tree!.root.findAllByProps({ testID: 'artifact-image-loading' })).toHaveLength(0);
    expect(tree!.root.findByType('Image').props.source).toEqual({ uri: 'file:///cache/b.png' });
    expect(host.image).not.toHaveBeenCalled();

    // Recycling to cold file C immediately blanks B (never shows stale URI) and starts loading C.
    host.image.mockImplementation(() => new Promise(() => {}));
    await act(async () => {
      tree!.update(<ArtifactImage attachment={fileC} fit="cover" testID="warm-image" />);
    });
    expect(tree!.root.findByProps({ testID: 'artifact-image-loading' })).toBeDefined();
    expect(tree!.root.findAllByType('Image')).toHaveLength(0);
    expect(host.image).toHaveBeenCalledTimes(1);
  });

  it('purges a warm mounted image immediately without starting a replacement read', async () => {
    await act(async () => {
      tree = create(<ArtifactImage attachment={fileA} fit="cover" testID="warm-image" />);
    });
    expect(tree!.root.findByProps({ testID: 'warm-image' })).toBeDefined();
    await act(async () => host.purge!());
    expect(tree!.root.findByProps({ testID: 'artifact-image-failed' })).toBeDefined();
    expect(host.image).not.toHaveBeenCalled();
  });

  it('rereads once via artifactImageSource if a warm native file fails onError, then settles on a second error', async () => {
    host.image.mockResolvedValueOnce({ uri: 'file:///cache/a-refreshed.png' });
    await act(async () => {
      tree = create(<ArtifactImage attachment={fileA} fit="cover" testID="warm-image" />);
    });
    expect(tree!.root.findByType('Image').props.source).toEqual({ uri: 'file:///cache/a.png' });
    expect(host.image).not.toHaveBeenCalled();

    // Missing disk file triggers onError -> invalidates stale warm URI and rereads once.
    await act(async () => {
      tree!.root.findByType('Image').props.onError();
    });
    expect(host.image).toHaveBeenCalledTimes(1);
    expect(preparedMediaStore.peekSync({ ...session, objectId: idA, variant: 'original', version: idA })).toBeNull();
    expect(tree!.root.findByType('Image').props.source).toEqual({ uri: 'file:///cache/a-refreshed.png' });

    // A decode failure on the freshly loaded image settles to failed without looping.
    await act(async () => {
      tree!.root.findByType('Image').props.onError();
    });
    expect(host.image).toHaveBeenCalledTimes(1);
    expect(tree!.root.findByProps({ testID: 'artifact-image-failed' })).toBeDefined();
  });
});
