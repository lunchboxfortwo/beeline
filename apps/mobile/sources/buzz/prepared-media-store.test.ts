import { describe, expect, it, vi } from 'vitest';
import {
  PreparedMediaStore,
  openingRasterWindow,
  warmOpeningRasterAttachments,
  type PreparedMediaKey,
} from './prepared-media-store';

const origin = 'https://media.test';
const principal = 'ada';

function keyFor(objectId: string, overrides: Partial<PreparedMediaKey> = {}): PreparedMediaKey {
  return {
    origin,
    principal,
    sessionEpoch: 1,
    objectId,
    variant: 'original',
    version: objectId,
    ...overrides,
  };
}

describe('PreparedMediaStore', () => {
  it('returns warm native handles synchronously via peekSync() and isolates by session tuple', () => {
    const store = new PreparedMediaStore();
    const k = keyFor('obj-1', { version: 'sha-1' });
    expect(store.peekSync(k)).toBeNull();

    const handle = store.registerNativeUri(k, {
      parentId: 'obj-1',
      uri: 'file:///cache/obj-1.png',
      encodedBytes: 1024,
      width: 100,
      height: 100,
    });
    expect(handle.uri).toBe('file:///cache/obj-1.png');
    expect(store.peekSync(k)).toEqual({ uri: 'file:///cache/obj-1.png' });

    // Any change to origin, principal, sessionEpoch, variant, or version misses cleanly.
    expect(store.peekSync(keyFor('obj-1', { origin: 'https://other.test', version: 'sha-1' }))).toBeNull();
    expect(store.peekSync(keyFor('obj-1', { principal: 'grace', version: 'sha-1' }))).toBeNull();
    expect(store.peekSync(keyFor('obj-1', { sessionEpoch: 2, version: 'sha-1' }))).toBeNull();
    expect(store.peekSync(keyFor('obj-1', { variant: 'thumbnail', version: 'sha-1' }))).toBeNull();
    expect(store.peekSync(keyFor('obj-1', { version: 'sha-2' }))).toBeNull();
  });

  it('waits for async img.decode() before marking a Web blob handle warm and pools refs across remounts', async () => {
    let seq = 0;
    const decoders = new Map<string, (dim: { width?: number; height?: number }) => void>();
    const createObjectURL = vi.fn(() => `blob:pool/${++seq}`);
    const revokeObjectURL = vi.fn();
    const decodeImage = vi.fn((url: string) => new Promise<{ width?: number; height?: number }>(resolve => {
      decoders.set(url, resolve);
    }));

    const store = new PreparedMediaStore(
      { maxItems: 4, maxEncodedBytes: 1024 * 1024, maxDecodedPixelBytes: 1024 * 1024 },
      { createObjectURL, revokeObjectURL, decodeImage },
    );

    const k = keyFor('img-1');
    const first = store.acquireWebBlob(k, {
      parentId: 'img-1',
      bytes: new Uint8Array([1, 2, 3, 4]),
      mimeType: 'image/png',
    });
    expect(first.uri).toBe('blob:pool/1');
    // Not warm until img.decode() completes asynchronously.
    expect(store.peekSync(k)).toBeNull();

    // Concurrent acquire reuses the same blob URL without minting another.
    const second = store.acquireWebBlob(k, {
      parentId: 'img-1',
      bytes: new Uint8Array([1, 2, 3, 4]),
      mimeType: 'image/png',
    });
    expect(second.uri).toBe('blob:pool/1');
    expect(createObjectURL).toHaveBeenCalledTimes(1);

    // Finish async decode with real pixel dimensions.
    decoders.get('blob:pool/1')!({ width: 100, height: 50 });
    await Promise.resolve();
    expect(store.peekSync(k)).toEqual({ uri: 'blob:pool/1' });
    expect(store.diagnostics().decodedPixelBytes).toBe(100 * 50 * 4);

    // Releasing both refs drops refCount to 0 without revoking the warm blob URL.
    first.release();
    second.release();
    expect(revokeObjectURL).not.toHaveBeenCalled();
    expect(store.peekSync(k)).toEqual({ uri: 'blob:pool/1' });

    // Retaining synchronously pins it again without minting a new blob URL.
    const retained = store.retainSync(k);
    expect(retained?.uri).toBe('blob:pool/1');
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    retained?.release();
  });

  it('enforces decoded pixel (width * height * 4) and item caps while protecting pinned handles', async () => {
    let seq = 0;
    const createObjectURL = vi.fn(() => `blob:cap/${++seq}`);
    const revokeObjectURL = vi.fn();
    const decodeImage = vi.fn(async () => ({}));

    // Decoded pixel budget holds two 100x100 RGBA images (80,000 bytes), not three.
    const store = new PreparedMediaStore(
      { maxItems: 10, maxEncodedBytes: 1024 * 1024, maxDecodedPixelBytes: 100 * 100 * 4 * 2 },
      { createObjectURL, revokeObjectURL, decodeImage },
    );

    const a = store.acquireWebBlob(keyFor('a'), {
      parentId: 'a', bytes: new Uint8Array(100), mimeType: 'image/png', width: 100, height: 100,
    });
    const b = store.acquireWebBlob(keyFor('b'), {
      parentId: 'b', bytes: new Uint8Array(100), mimeType: 'image/png', width: 100, height: 100,
    });
    await Promise.resolve();

    // Release `b` (now zero-ref), keep `a` pinned (`refCount === 1`).
    b.release();

    // Adding `c` exceeds decoded pixel budget -> evicts & revokes zero-ref `b`, keeps pinned `a`!
    const c = store.acquireWebBlob(keyFor('c'), {
      parentId: 'c', bytes: new Uint8Array(100), mimeType: 'image/png', width: 100, height: 100,
    });
    await Promise.resolve();

    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith(b.uri);
    expect(store.peekSync(keyFor('a'))).toEqual({ uri: a.uri });
    expect(store.peekSync(keyFor('b'))).toBeNull();
    expect(store.peekSync(keyFor('c'))).toEqual({ uri: c.uri });

    // Purge by parentId revokes matching entries; purge(null) revokes everything even if pinned.
    store.purge(new Set(['a']));
    expect(revokeObjectURL).toHaveBeenCalledWith(a.uri);
    expect(store.peekSync(keyFor('a'))).toBeNull();

    store.purge(null);
    expect(revokeObjectURL).toHaveBeenCalledWith(c.uri);
    expect(store.diagnostics()).toEqual({
      items: 0, warmItems: 0, blobUrls: 0, encodedBytes: 0, decodedPixelBytes: 0,
    });
  });

  it('keeps overlapping referenced versions of the same object alive until release and revokes all versions on purge', async () => {
    let seq = 0;
    const createObjectURL = vi.fn(() => `blob:ver/${++seq}`);
    const revokeObjectURL = vi.fn();
    const decodeImage = vi.fn(async () => ({ width: 50, height: 50 }));

    const store = new PreparedMediaStore(
      { maxItems: 1, maxEncodedBytes: 1024 * 1024, maxDecodedPixelBytes: 1024 * 1024 },
      { createObjectURL, revokeObjectURL, decodeImage },
    );

    const k1 = keyFor('shared-img', { version: 'v1' });
    const k2 = keyFor('shared-img', { version: 'v2' });
    const k3 = keyFor('shared-img', { version: 'v3' });

    const first = store.acquireWebBlob(k1, {
      parentId: 'shared-img', bytes: new Uint8Array([1, 2]), mimeType: 'image/png',
    });
    const second = store.acquireWebBlob(k2, {
      parentId: 'shared-img', bytes: new Uint8Array([3, 4]), mimeType: 'image/png',
    });
    await Promise.resolve();

    // Acquiring v2 must NOT revoke v1 while v1 is still referenced.
    expect(first.uri).toBe('blob:ver/1');
    expect(second.uri).toBe('blob:ver/2');
    expect(revokeObjectURL).not.toHaveBeenCalled();
    expect(store.peekSync(k1)).toEqual({ uri: 'blob:ver/1' });
    expect(store.peekSync(k2)).toEqual({ uri: 'blob:ver/2' });

    // Releasing v1 under maxItems=1 evicts and revokes only v1; v2 stays live.
    first.release();
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:ver/1');
    expect(store.peekSync(k1)).toBeNull();
    expect(store.peekSync(k2)).toEqual({ uri: 'blob:ver/2' });

    // Acquiring v3 while v2 is still referenced keeps both live until purge revokes both.
    const third = store.acquireWebBlob(k3, {
      parentId: 'shared-img', bytes: new Uint8Array([5, 6]), mimeType: 'image/png',
    });
    await Promise.resolve();
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(store.peekSync(k2)).toEqual({ uri: 'blob:ver/2' });
    expect(store.peekSync(k3)).toEqual({ uri: 'blob:ver/3' });

    store.purge(new Set(['shared-img']));
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:ver/2');
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:ver/3');
    expect(store.diagnostics().blobUrls).toBe(0);
    second.release();
    third.release();
  });

  it('invalidates only matching native handles on disk key eviction without touching Web blobs', async () => {
    const revokeObjectURL = vi.fn();
    const store = new PreparedMediaStore(
      {},
      { createObjectURL: () => 'blob:keep/1', revokeObjectURL, decodeImage: async () => ({ width: 20, height: 20 }) },
    );
    const nativeA = keyFor('nat-a');
    const nativeB = keyFor('nat-b');
    const webC = keyFor('web-c');
    store.registerNativeUri(nativeA, { parentId: 'nat-a', diskKey: 'disk-a', uri: 'file:///a.png', encodedBytes: 100 });
    store.registerNativeUri(nativeB, { parentId: 'nat-b', diskKey: 'disk-b', uri: 'file:///b.png', encodedBytes: 100 });
    store.acquireWebBlob(webC, { parentId: 'web-c', bytes: new Uint8Array([1]), mimeType: 'image/png' });
    await Promise.resolve();

    store.invalidateNativeDiskKeys(['disk-a']);
    expect(store.peekSync(nativeA)).toBeNull();
    expect(store.peekSync(nativeB)).toEqual({ uri: 'file:///b.png' });
    expect(store.peekSync(webC)).toEqual({ uri: 'blob:keep/1' });
    expect(revokeObjectURL).not.toHaveBeenCalled();

    store.invalidateNativeDiskKeys(null);
    expect(store.peekSync(nativeB)).toBeNull();
    expect(store.peekSync(webC)).toEqual({ uri: 'blob:keep/1' });
  });

  it('evicts oversized zero-ref images when actual dimensions exceed decoded pixel budget', async () => {
    const revokeObjectURL = vi.fn();
    const store = new PreparedMediaStore(
      { maxItems: 8, maxEncodedBytes: 1024 * 1024, maxDecodedPixelBytes: 200 * 200 * 4 },
      { createObjectURL: () => 'blob:huge/1', revokeObjectURL, decodeImage: async () => ({ width: 1000, height: 1000 }) },
    );
    store.acquireWebBlob(keyFor('huge'), {
      parentId: 'huge', bytes: new Uint8Array(500), mimeType: 'image/jpeg', initialRef: false,
    });
    await Promise.resolve();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:huge/1');
    expect(store.peekSync(keyFor('huge'))).toBeNull();
  });
});

describe('openingRasterWindow & warmOpeningRasterAttachments', () => {
  const raster = (id: string) => ({
    url: `/v1/media/${id}`, name: `${id}.png`, mimeType: 'image/png', size: 100, kind: 'artifact' as const,
  });
  const doc = (id: string) => ({
    url: `/v1/media/${id}`, name: `${id}.html`, mimeType: 'text/html', size: 100, kind: 'artifact' as const,
  });

  it('selects only live raster items inside [anchor - 4 .. anchor + 4]', () => {
    const messages = Array.from({ length: 15 }, (_, index) => ({
      id: `m-${index}`,
      attachments: [
        index === 7 ? doc(`doc-${index}`) : raster(`11111111-1111-4111-8111-${String(index).padStart(12, '0')}`),
      ],
    }));
    // Mark m-6 expired and m-8 upload pending.
    messages[6] = { id: 'm-6', attachments: [{ ...raster('11111111-1111-4111-8111-000000000006'), expired: true }] };
    messages[8] = { id: 'm-8', attachmentUploadPending: true, attachments: [raster('11111111-1111-4111-8111-000000000008')] } as any;

    const centered = openingRasterWindow(messages, 'm-7');
    // Window indices 3..11, excluding doc (7), expired (6), and upload-pending (8).
    expect([...centered.messageIds]).toEqual(['m-3', 'm-4', 'm-5', 'm-9', 'm-10', 'm-11']);

    // Default anchor is the newest message (index 14) -> indices 10..14.
    const tail = openingRasterWindow(messages, null);
    expect([...tail.messageIds]).toEqual(['m-10', 'm-11', 'm-12', 'm-13', 'm-14']);
  });

  it('warms asynchronously off the synchronous call path and aborts cleanly on cleanup', async () => {
    const started: string[] = [];
    const signals: AbortSignal[] = [];
    const stop = warmOpeningRasterAttachments('room-1', [raster('11111111-1111-4111-8111-000000000001')], async (att, signal) => {
      started.push(att.url);
      signals.push(signal);
    });
    // Never runs synchronously inside tap/render.
    expect(started).toEqual([]);
    await Promise.resolve();
    expect(started).toEqual(['/v1/media/11111111-1111-4111-8111-000000000001']);
    expect(signals[0]!.aborted).toBe(false);
    stop();
    expect(signals[0]!.aborted).toBe(true);
  });
});
