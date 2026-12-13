import React from 'react';
import { ArtifactByteError, ArtifactPreviewUnavailable } from '@/buzz/artifact-byte-error';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({
  text: vi.fn(),
  recovery: 0,
  monolithUrl: 'https://media.test',
  platform: { OS: 'android' },
  purge: undefined as (() => void) | undefined,
}));
vi.mock('react-native', () => ({ Platform: host.platform, Image: 'Image', ScrollView: 'ScrollView', Text: 'Text', View: 'View' }));
vi.mock('expo-image', () => ({ Image: 'ExpoImage' }));
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-reanimated', () => ({ default: { View: 'AnimatedView' } }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('./IndexRow', () => ({ IndexRow: 'IndexRow' }));
vi.mock('@/buzz/runtime-config', () => ({ getBuzzRuntimeConfig: () => ({ monolithUrl: host.monolithUrl }) }));
vi.mock('@/sync/transport/live-connection', () => ({
  sharedLiveConnection: () => ({
    subscribeConnected: () => () => {},
    commandState: () => ({ generation: host.recovery }),
  }),
}));
vi.mock('@/buzz/artifact-link', () => ({
  fetchArtifactText: host.text,
  subscribeArtifactBytesPurge: (_attachment: unknown, listener: () => void) => {
    host.purge = listener;
    return () => { host.purge = undefined; };
  },
}));
import { ArtifactImage, ArtifactText } from './ArtifactMedia';

const idA = '11111111-1111-4111-8111-111111111111';
const idB = '22222222-2222-4222-8222-222222222222';
const thumbId = '33333333-3333-4333-8333-333333333333';
const validThumbhash = 'IQgSLYZ4iHePh4iHh4iHh4eIeAiI+A==';
const attachment = {
  url: `/v1/media/${idA}`,
  name: 'Citrus',
  mimeType: 'image/jpeg',
  size: 1022645,
  thumbhash: validThumbhash,
};
let tree: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.resetAllMocks();
  host.recovery = 0;
  host.purge = undefined;
  host.platform.OS = 'android';
});
afterEach(async () => { await act(async () => tree?.unmount()); tree = undefined; });

describe('direct canonical /v1/media/<id> ArtifactImage rendering', () => {
  it('renders native expo-image synchronously on Frame 1 with cachePolicy, recyclingKey, and thumbhash placeholder', async () => {
    await act(async () => {
      tree = create(<ArtifactImage attachment={attachment} fit="cover" testID="loaded" />);
    });
    expect(tree!.root.findAllByProps({ testID: 'artifact-image-loading' })).toHaveLength(0);
    expect(tree!.root.findAllByProps({ testID: 'artifact-image-failed' })).toHaveLength(0);
    const img = tree!.root.findByType('ExpoImage');
    expect(img.props).toMatchObject({
      source: { uri: `${host.monolithUrl}/v1/media/${idA}` },
      cachePolicy: 'memory-disk',
      recyclingKey: idA,
      placeholder: { thumbhash: validThumbhash },
      placeholderContentFit: 'cover',
      contentFit: 'cover',
      transition: 100,
      testID: 'loaded',
    });
  });

  it('prefers thumbnailUrl in cover preview mode and uses full url in contain mode, always targeting monolithUrl', async () => {
    const withThumb = {
      ...attachment,
      url: `https://evil.example/v1/media/${idA}`,
      thumbnailUrl: `https://evil.example/v1/media/${thumbId}`,
    };
    await act(async () => {
      tree = create(<ArtifactImage attachment={withThumb} fit="cover" testID="preview" />);
    });
    expect(tree!.root.findByType('ExpoImage').props.source).toEqual({ uri: `${host.monolithUrl}/v1/media/${thumbId}` });
    expect(tree!.root.findByType('ExpoImage').props.recyclingKey).toBe(thumbId);

    await act(async () => {
      tree!.update(<ArtifactImage attachment={withThumb} fit="contain" testID="viewer" />);
    });
    expect(tree!.root.findByType('ExpoImage').props.source).toEqual({ uri: `${host.monolithUrl}/v1/media/${idA}` });
    expect(tree!.root.findByType('ExpoImage').props.recyclingKey).toBe(idA);
  });

  it('renders failed fallback immediately for expired or non-monolith URLs', async () => {
    await act(async () => {
      tree = create(<ArtifactImage attachment={{ ...attachment, expired: true }} fit="cover" testID="loaded" />);
    });
    expect(tree!.root.findByProps({ testID: 'artifact-image-failed' })).toBeDefined();
    expect(tree!.root.findAllByType('ExpoImage')).toHaveLength(0);

    await act(async () => {
      tree!.update(<ArtifactImage attachment={{ ...attachment, url: 'https://evil.example/anything' }} fit="cover" testID="loaded" />);
    });
    expect(tree!.root.findByProps({ testID: 'artifact-image-failed' })).toBeDefined();
    expect(tree!.root.findAllByType('ExpoImage')).toHaveLength(0);
  });

  it('settles onError to failed, retries once on confirmed recovery, and never loops on a second error', async () => {
    await act(async () => {
      tree = create(<ArtifactImage attachment={attachment} fit="cover" testID="loaded" />);
    });
    // Healthy image ignores recovery ticks.
    host.recovery++;
    await act(async () => tree!.update(<ArtifactImage attachment={{ ...attachment }} fit="cover" testID="loaded" />));
    expect(tree!.root.findByType('ExpoImage')).toBeDefined();

    // Load error settles to failed.
    await act(async () => tree!.root.findByType('ExpoImage').props.onError());
    expect(tree!.root.findByProps({ testID: 'artifact-image-failed' })).toBeDefined();
    expect(tree!.root.findAllByType('ExpoImage')).toHaveLength(0);

    // One confirmed recovery retries once.
    host.recovery++;
    await act(async () => tree!.update(<ArtifactImage attachment={{ ...attachment }} fit="cover" testID="loaded" />));
    expect(tree!.root.findByType('ExpoImage').props.source).toEqual({ uri: `${host.monolithUrl}/v1/media/${idA}` });

    // Second error stays failed across further recoveries.
    await act(async () => tree!.root.findByType('ExpoImage').props.onError());
    expect(tree!.root.findByProps({ testID: 'artifact-image-failed' })).toBeDefined();
    for (let n = 0; n < 4; n++) {
      host.recovery++;
      await act(async () => tree!.update(<ArtifactImage attachment={{ ...attachment }} fit="cover" testID="loaded" />));
    }
    expect(tree!.root.findByProps({ testID: 'artifact-image-failed' })).toBeDefined();
    expect(tree!.root.findAllByType('ExpoImage')).toHaveLength(0);
  });

  it('clears stale error state synchronously when recycled to a different attachment', async () => {
    await act(async () => {
      tree = create(<ArtifactImage attachment={attachment} fit="cover" testID="recycled" />);
    });
    await act(async () => tree!.root.findByType('ExpoImage').props.onError());
    expect(tree!.root.findByProps({ testID: 'artifact-image-failed' })).toBeDefined();

    await act(async () => {
      tree!.update(<ArtifactImage attachment={{ ...attachment, url: `/v1/media/${idB}` }} fit="cover" testID="recycled" />);
    });
    expect(tree!.root.findAllByProps({ testID: 'artifact-image-failed' })).toHaveLength(0);
    expect(tree!.root.findByType('ExpoImage').props.source).toEqual({ uri: `${host.monolithUrl}/v1/media/${idB}` });
    expect(tree!.root.findByType('ExpoImage').props.recyclingKey).toBe(idB);
  });
});

describe('ArtifactImage size reporting', () => {
  const loadHandler = async (onLoadImageSize?: (width: number, height: number) => void) => {
    await act(async () => {
      tree = create(
        <ArtifactImage attachment={attachment} fit="cover" testID="loaded" onLoadImageSize={onLoadImageSize} />,
      );
    });
    return tree!.root.findByType('ExpoImage').props.onLoad as (event: unknown) => void;
  };

  it('reports width and height from expo-image event.source', async () => {
    const onLoadImageSize = vi.fn();
    const onLoad = await loadHandler(onLoadImageSize);
    expect(() => onLoad({ source: { width: 1200, height: 900 } })).not.toThrow();
    expect(onLoadImageSize).toHaveBeenCalledWith(1200, 900);
  });

  it('reports width and height from nativeEvent.source and target fallbacks, ignoring zero sizes', async () => {
    const onLoadImageSize = vi.fn();
    const onLoad = await loadHandler(onLoadImageSize);
    expect(() => onLoad({ nativeEvent: { source: { width: 1024, height: 768 } } })).not.toThrow();
    expect(onLoadImageSize).toHaveBeenCalledWith(1024, 768);
    expect(() => onLoad({ target: { naturalWidth: 800, naturalHeight: 600 } })).not.toThrow();
    expect(onLoadImageSize).toHaveBeenCalledWith(800, 600);
    onLoadImageSize.mockClear();
    expect(() => onLoad({})).not.toThrow();
    expect(() => onLoad(undefined)).not.toThrow();
    onLoad({ source: { width: 0, height: 600 } });
    expect(onLoadImageSize).not.toHaveBeenCalled();
  });
});

it.each(['cover', 'contain'] as const)('sets canonical web img src with decoded thumbhash placeholder in %s mode and clears it onLoad', async (fit) => {
  host.platform.OS = 'web';
  const onLoadImageSize = vi.fn();
  await act(async () => {
    tree = create(<ArtifactImage attachment={attachment} fit={fit} testID="loaded" onLoadImageSize={onLoadImageSize} />);
  });
  const image = tree!.root.findByProps({ 'data-testid': 'loaded' });
  const placeholder = tree!.root.findByProps({ 'data-testid': 'loaded-placeholder' });
  expect(image.props).toMatchObject({
    src: `${host.monolithUrl}/v1/media/${idA}`,
    className: `artifact-raster artifact-raster-${fit}`,
    'data-testid': 'loaded',
  });
  expect(placeholder.props.src).toMatch(/^data:image\/png;base64,/);

  act(() => image.props.onLoad({ currentTarget: { naturalWidth: 320, naturalHeight: 180 } }));
  expect(onLoadImageSize).toHaveBeenCalledWith(320, 180);
  expect(tree!.root.findAllByProps({ 'data-testid': 'loaded-placeholder' })).toHaveLength(0);

  act(() => tree!.root.findByProps({ 'data-testid': 'loaded' }).props.onError());
  expect(tree!.root.findAllByType('img')).toHaveLength(0);
  expect(tree!.root.findByProps({ testID: 'artifact-image-failed' })).toBeDefined();
});

describe('text byte demand', () => {
  const renderText = (file = attachment) => <ArtifactText attachment={file} crop testID="loaded" />;

  it('finishes the original read across equivalent DTOs and socket recovery without refetching', async () => {
    let complete!: (value: string) => void;
    host.text.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    await act(async () => { tree = create(renderText()); });
    const signal = host.text.mock.calls[0][1].signal as AbortSignal;
    for (let n = 0; n < 6; n++) {
      host.recovery++;
      await act(async () => tree!.update(renderText({ ...attachment })));
    }
    expect(signal.aborted).toBe(false);
    expect(host.text).toHaveBeenCalledTimes(1);
    await act(async () => complete('File contents'));
    expect(tree!.root.findAllByProps({ testID: 'artifact-text-loading' })).toHaveLength(0);
    expect(tree!.root.findByProps({ testID: 'loaded' })).toBeDefined();
    host.recovery++;
    await act(async () => tree!.update(renderText({ ...attachment })));
    expect(host.text).toHaveBeenCalledTimes(1);
  });

  it('settles a byte failure, ignores redraws, and rereads once after confirmed recovery', async () => {
    host.text.mockRejectedValue(new ArtifactByteError(new Error('The file failed its immutable integrity check.')));
    await act(async () => { tree = create(renderText()); });
    expect(tree!.root.findByProps({ testID: 'artifact-text-failed' })).toBeDefined();
    await act(async () => tree!.update(renderText({ ...attachment })));
    expect(host.text).toHaveBeenCalledTimes(1);
    host.recovery++;
    await act(async () => tree!.update(renderText({ ...attachment })));
    expect(host.text).toHaveBeenCalledTimes(2);
    for (let n = 0; n < 6; n++) {
      host.recovery++;
      await act(async () => tree!.update(renderText({ ...attachment })));
    }
    expect(host.text).toHaveBeenCalledTimes(2);
  });

  it('purges private text bytes without admitting a replacement read', async () => {
    host.text.mockResolvedValue('Private contents');
    await act(async () => { tree = create(renderText()); });
    await act(async () => host.purge!());
    expect(tree!.root.findByProps({ testID: 'artifact-text-failed' })).toBeDefined();
    host.recovery++;
    await act(async () => tree!.update(renderText({ ...attachment })));
    expect(host.text).toHaveBeenCalledTimes(1);
  });

  it('settles ArtifactPreviewUnavailable to Preview unavailable without retrying on recovery', async () => {
    host.text.mockRejectedValue(new ArtifactPreviewUnavailable());
    await act(async () => { tree = create(renderText()); });
    const failed = tree!.root.findByProps({ testID: 'artifact-text-failed' });
    expect(failed.findByType('IndexRow').props.title).toBe('Preview unavailable');
    host.recovery++;
    await act(async () => tree!.update(renderText({ ...attachment })));
    expect(host.text).toHaveBeenCalledTimes(1);
  });
});
