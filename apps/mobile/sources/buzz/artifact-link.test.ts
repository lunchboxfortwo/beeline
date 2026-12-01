import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetClientState } from '@/sync/client-reset';

const mocks = vi.hoisted(() => ({
  monolithUrl: 'https://server.usebeeline.app',
  authorization: vi.fn(),
  fetch: vi.fn(),
  expoFetch: vi.fn(),
  openExternalUrl: vi.fn(),
  writeAsStringAsync: vi.fn(),
  platformOS: { value: 'ios' as 'ios' | 'android' | 'web' },
  disk: new Map<string, Uint8Array>(),
  diskSet: vi.fn(),
  onDiskDelete: undefined as ((keys: readonly string[] | null) => void) | undefined,
  localUriHook: undefined as ((key: string) => Promise<string | null>) | undefined,
  serial: Promise.resolve(),
}));

vi.mock('react-native', () => ({
  Platform: {
    get OS() {
      return mocks.platformOS.value;
    },
  },
}));
vi.mock('@/buzz/runtime-config', () => ({
  getBuzzRuntimeConfig: () => ({ monolithUrl: mocks.monolithUrl }),
}));
vi.mock('expo/fetch', () => ({ fetch: mocks.expoFetch }));
vi.mock('@/auth/monolith-session', () => ({
  monolithSession: { authorization: mocks.authorization, fetch: mocks.fetch },
}));
vi.mock('@/auth/buzz-identity-storage', () => ({
  loadBuzzIdentity: async () => ({ publicKey: 'synthetic-reader' }),
  peekBuzzViewerContext: () => ({ relayUrl: mocks.monolithUrl, viewerPubkey: 'synthetic-reader' }),
}));
vi.mock('./artifact-byte-store', () => ({
  createArtifactByteStore: (_details?: unknown, onDelete?: (keys: readonly string[] | null) => void) => {
    mocks.onDiskDelete = onDelete;
    const run = <T,>(work: () => Promise<T>): Promise<T> => {
      const next = mocks.serial.then(work);
      mocks.serial = next.then(() => {}, () => {});
      return next;
    };
    return {
      get: (key: string) => run(async () => mocks.disk.get(key) ?? null),
      set: (key: string, bytes: Uint8Array) => run(async () => {
        mocks.diskSet(key, bytes);
        mocks.disk.set(key, bytes);
      }),
      remove: (key: string) => run(async () => {
        mocks.disk.delete(key);
        onDelete?.([key]);
      }),
      clear: () => run(async () => {
        mocks.disk.clear();
        onDelete?.(null);
      }),
      revoke: async () => [],
      localUri: (key: string) => run(async () => {
        if (mocks.localUriHook) return mocks.localUriHook(key);
        return mocks.disk.has(key) ? 'file:///cache/immutable-photo.jpg' : null;
      }),
    };
  },
}));
vi.mock('@/sync/transport/monolith-operation', () => ({ monolithPhoneOperation: vi.fn() }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: mocks.openExternalUrl }));
vi.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///cache/',
  writeAsStringAsync: mocks.writeAsStringAsync,
  EncodingType: { Base64: 'base64' },
}));

import { monolithPhoneOperation } from '@/sync/transport/monolith-operation';
import {
  artifactBase64,
  artifactImageSource,
  artifactLocalUri,
  artifactMediaUrl,
  runnableArtifactUrl,
  releaseArtifactImageSource,
} from './artifact-link';
import { peekPreparedArtifactImage } from './prepared-media-store';

const ID = '9f0f6a50-1111-4222-8333-444455556666';
const drain = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function attachment(url: string) {
  return { url, name: 'photo.jpg', mimeType: 'image/jpeg', size: undefined as unknown as number, kind: 'artifact' as const };
}

/** A session response carrying the given bytes, as `fetchArtifactBytes` reads one. */
function bytesResponse(bytes: Uint8Array) {
  return {
    ok: true,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

beforeEach(async () => {
  mocks.localUriHook = undefined;
  resetClientState();
  await drain();
  await mocks.serial;
  mocks.disk.clear();
  mocks.diskSet.mockReset();
  mocks.authorization.mockReset();
  mocks.fetch.mockReset();
  vi.mocked(monolithPhoneOperation).mockReset();
  mocks.authorization.mockResolvedValue('access-token');
  mocks.platformOS.value = 'ios';
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the artifact media url is rebuilt against the monolith origin', () => {
  it('prefixes a stored relative path', () => {
    expect(artifactMediaUrl(attachment(`/v1/media/${ID}`))).toBe(`${mocks.monolithUrl}/v1/media/${ID}`);
  });

  it('sends an absolute monolith url to the configured origin, not the stored host', () => {
    expect(artifactMediaUrl(attachment(`https://other.example/v1/media/${ID}`))).toBe(
      `${mocks.monolithUrl}/v1/media/${ID}`,
    );
  });

  it('refuses a stored url that is not a monolith media path', () => {
    expect(() => artifactMediaUrl(attachment('https://evil.example/steal'))).toThrow(
      /not a monolith media URL/,
    );
  });
});

describe('the authenticated image source', () => {
  it('gives native the shared local bytes and registers a warm handle with zero readMediaMetadata calls', async () => {
    mocks.fetch.mockResolvedValue(bytesResponse(new Uint8Array([1, 2, 3])));
    const file = attachment(`https://evil.example/v1/media/${ID}`);
    const source = await artifactImageSource(file);
    expect(source).toEqual({ uri: 'file:///cache/immutable-photo.jpg' });
    expect(peekPreparedArtifactImage(file)).toEqual({ uri: 'file:///cache/immutable-photo.jpg' });
    expect(mocks.fetch).toHaveBeenCalledWith(`${mocks.monolithUrl}/v1/media/${ID}`, { signal: expect.any(AbortSignal) }, { timeoutMs: 20_000 });
    expect(mocks.authorization).not.toHaveBeenCalled();
    expect(monolithPhoneOperation).not.toHaveBeenCalled();
  });

  it('invalidates a warm native handle on disk LRU eviction and cleanly repersists on reopen', async () => {
    mocks.fetch.mockResolvedValue(bytesResponse(new Uint8Array([1, 2, 3])));
    const file = attachment(`/v1/media/${ID}`);
    const first = await artifactImageSource(file);
    expect(first).toEqual({ uri: 'file:///cache/immutable-photo.jpg' });
    expect(peekPreparedArtifactImage(file)).toEqual({ uri: 'file:///cache/immutable-photo.jpg' });
    expect(mocks.diskSet).toHaveBeenCalledTimes(1);

    // Simulate NativeArtifactByteStore.set deleting this file as an LRU victim.
    const evictedKey = [...mocks.disk.keys()][0]!;
    mocks.disk.delete(evictedKey);
    mocks.onDiskDelete?.([evictedKey]);

    // The stale native URI must be evicted immediately so reopen does not paint a deleted file.
    expect(peekPreparedArtifactImage(file)).toBeNull();

    // Reopening re-persists the file to disk and restores a fresh warm native handle.
    const reopened = await artifactImageSource(file);
    expect(reopened).toEqual({ uri: 'file:///cache/immutable-photo.jpg' });
    expect(mocks.disk.has(evictedKey)).toBe(true);
    expect(mocks.diskSet).toHaveBeenCalledTimes(2);
    expect(peekPreparedArtifactImage(file)).toEqual({ uri: 'file:///cache/immutable-photo.jpg' });
  });

  it('fences fallback disk re-persist against logout while awaiting a missing localUri with no AbortSignal', async () => {
    mocks.fetch.mockResolvedValue(bytesResponse(new Uint8Array([1, 2, 3])));
    const file = attachment(`/v1/media/${ID}`);
    await artifactLocalUri(file);
    const oldKey = [...mocks.disk.keys()][0]!;
    expect(mocks.diskSet).toHaveBeenCalledTimes(1);

    // Pause the missing localUri lookup on the serial disk queue (picture actions pass no AbortSignal).
    let releaseLookup!: (uri: string | null) => void;
    let lookupStarted!: () => void;
    const started = new Promise<void>(resolve => { lookupStarted = resolve; });
    mocks.localUriHook = () => {
      lookupStarted();
      return new Promise<string | null>(resolve => { releaseLookup = resolve; });
    };

    const pending = artifactLocalUri(file);
    await started;

    // Logout / client reset queues store.clear() while localUri is paused.
    resetClientState();
    mocks.localUriHook = undefined;
    releaseLookup(null);

    await expect(pending).rejects.toThrow('no longer visible');
    await mocks.serial;
    await drain();

    // The stale session must never enqueue store.set after clear(), leaving the old key absent from disk.
    expect(mocks.diskSet).toHaveBeenCalledTimes(1);
    expect(mocks.disk.has(oldKey)).toBe(false);
    expect(mocks.disk.size).toBe(0);
  });

  it('never hands the token to a host the stored url named', async () => {
    await expect(artifactImageSource(attachment('https://evil.example/anything'))).rejects.toThrow(
      /not a monolith media URL/,
    );
    expect(mocks.authorization).not.toHaveBeenCalled();
  });

  it('on web pools a ref-counted object URL across unmount/remount and revokes on client reset', async () => {
    mocks.platformOS.value = 'web';
    const created: Blob[] = [];
    const createObjectURL = vi.fn((blob: Blob) => {
      created.push(blob);
      return `blob:https://app.usebeeline.app/artifact-${created.length}`;
    });
    const revokeObjectURL = vi.fn();
    vi.spyOn(URL, 'createObjectURL').mockImplementation(createObjectURL);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revokeObjectURL);
    mocks.fetch.mockResolvedValue(bytesResponse(new Uint8Array([137, 80, 78, 71])));

    const file = attachment(`/v1/media/${ID}`);
    const first = await artifactImageSource(file);
    await drain();
    expect(first).toEqual({ uri: 'blob:https://app.usebeeline.app/artifact-1' });
    expect(first.headers).toBeUndefined();
    expect(created[0]!.type).toBe('image/jpeg');
    expect(mocks.fetch).toHaveBeenCalledWith(
      `${mocks.monolithUrl}/v1/media/${ID}`,
      { signal: expect.any(AbortSignal) },
      { timeoutMs: 20_000 },
    );

    // Unmounting releases the ref without revoking the warm pooled blob URL.
    releaseArtifactImageSource(first);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    expect(peekPreparedArtifactImage(file)).toEqual({ uri: 'blob:https://app.usebeeline.app/artifact-1' });

    // Remounting reuses the exact same pooled blob URL without minting a second one.
    const second = await artifactImageSource(file);
    expect(second).toEqual(first);
    expect(createObjectURL).toHaveBeenCalledTimes(1);

    // Client reset revokes all pooled blob URLs immediately and clears warm handles.
    resetClientState();
    await drain();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:https://app.usebeeline.app/artifact-1');
    expect(peekPreparedArtifactImage(file)).toBeNull();
  });

  it('revokes an unpooled blob URL directly and leaves a native uri alone', () => {
    const revokeObjectURL = vi.fn();
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revokeObjectURL);
    releaseArtifactImageSource({ uri: 'blob:https://app.usebeeline.app/unpooled-1' });
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:https://app.usebeeline.app/unpooled-1');
    releaseArtifactImageSource({ uri: `${mocks.monolithUrl}/v1/media/${ID}` });
    releaseArtifactImageSource(null);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
  });
});

describe('the PDF bytes as a string for the hosts that take one', () => {
  it('encodes the file through the session, padding the tail', async () => {
    mocks.fetch.mockResolvedValue(bytesResponse(new TextEncoder().encode('%PDF-1.4')));
    expect(await artifactBase64(attachment(`/v1/media/${ID}`))).toBe('JVBERi0xLjQ=');
  });

  it('refuses to encode anything the stored url pointed off-origin at', async () => {
    await expect(artifactBase64(attachment('https://evil.example/steal'))).rejects.toThrow(
      /not a monolith media URL/,
    );
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

describe('a download that reports progress', () => {
  it('reads a native download through the streaming fetch and reports each chunk', async () => {
    mocks.platformOS.value = 'android';
    const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])];
    mocks.fetch.mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-length': '5' }),
      body: {
        getReader: () => {
          let index = 0;
          return {
            read: async () => index < chunks.length ? { done: false, value: chunks[index++] } : { done: true, value: undefined },
            cancel: async () => {},
            releaseLock: () => {},
          };
        },
      },
    });
    const onProgress = vi.fn();
    await artifactLocalUri(attachment(`/v1/media/${ID}`), { onProgress, stream: true });
    expect(mocks.fetch.mock.calls[0]![2]).toMatchObject({ fetchImpl: mocks.expoFetch });
    expect(onProgress.mock.calls.map(([received]) => received)).toEqual([3, 5]);
  });
});

describe('runnable capability URL', () => {
  it('mints through the configured session origin and rejects application-host execution', async () => {
    for (const origin of ['https://server.usebeeline.app', 'https://usebeeline.app', 'https://games.usebeeline.app', 'http://games.example.net']) {
      vi.mocked(monolithPhoneOperation).mockResolvedValue({ url: `${origin}/play/${ID}`, expiresIn: 60 });
      await expect(runnableArtifactUrl(attachment(`/v1/media/${ID}`))).rejects.toThrow(/not isolated/);
    }
    const url = `https://beeline-games.fly.dev/play/${ID}?token=opaque`;
    vi.mocked(monolithPhoneOperation).mockResolvedValue({ url, expiresIn: 60 });
    expect(await runnableArtifactUrl(attachment(`https://evil.example/v1/media/${ID}`))).toBe(url);
    expect(monolithPhoneOperation).toHaveBeenLastCalledWith('readMediaPlayback', { objectId: ID });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
