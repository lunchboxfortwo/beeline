import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetClientState } from '@/sync/client-reset';

const mocks = vi.hoisted(() => ({
  monolithUrl: 'https://server.usebeeline.app',
  authorization: vi.fn(),
  fetch: vi.fn(),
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
  ArtifactPreviewUnavailable,
  artifactBase64,
  artifactLocalUri,
  artifactMediaUrl,
  fetchArtifactBytes,
  fetchArtifactText,
  runnableArtifactUrl,
} from './artifact-link';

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

describe('artifact local URI and byte fetches', () => {
  it('gives native the shared local bytes with zero readMediaMetadata calls', async () => {
    mocks.fetch.mockResolvedValue(bytesResponse(new Uint8Array([1, 2, 3])));
    const file = attachment(`https://evil.example/v1/media/${ID}`);
    const uri = await artifactLocalUri(file);
    expect(uri).toBe('file:///cache/immutable-photo.jpg');
    expect(mocks.fetch).toHaveBeenCalledWith(`${mocks.monolithUrl}/v1/media/${ID}`, { signal: expect.any(AbortSignal) }, { timeoutMs: 20_000 });
    expect(mocks.authorization).not.toHaveBeenCalled();
    expect(monolithPhoneOperation).not.toHaveBeenCalled();
  });

  it('re-persists cleanly when a local disk file is evicted while RAM cache stays warm', async () => {
    mocks.fetch.mockResolvedValue(bytesResponse(new Uint8Array([1, 2, 3])));
    const file = attachment(`/v1/media/${ID}`);
    expect(await artifactLocalUri(file)).toBe('file:///cache/immutable-photo.jpg');
    expect(mocks.diskSet).toHaveBeenCalledTimes(1);

    const evictedKey = [...mocks.disk.keys()][0]!;
    mocks.disk.delete(evictedKey);
    mocks.onDiskDelete?.([evictedKey]);

    expect(await artifactLocalUri(file)).toBe('file:///cache/immutable-photo.jpg');
    expect(mocks.disk.has(evictedKey)).toBe(true);
    expect(mocks.diskSet).toHaveBeenCalledTimes(2);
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
    await expect(fetchArtifactBytes(attachment('https://evil.example/anything'))).rejects.toThrow(
      /not a monolith media URL/,
    );
    expect(mocks.authorization).not.toHaveBeenCalled();
  });

  it('refuses WebP and binary bytes in fetchArtifactText and ignores legacy thumbnailUrl', async () => {
    const thumbId = '22222222-2222-4222-8222-222222222222';
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x20, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
    const textBytes = new TextEncoder().encode('# Clean Markdown');
    mocks.fetch.mockImplementation(async (url: string) =>
      bytesResponse(url.endsWith(thumbId) ? webp : textBytes),
    );
    const mdFile = {
      url: `/v1/media/${ID}`,
      name: 'notes.md',
      mimeType: 'text/markdown',
      size: textBytes.byteLength,
      thumbnailUrl: `/v1/media/${thumbId}`,
      kind: 'artifact' as const,
    };
    await expect(fetchArtifactText(mdFile, { preview: true })).resolves.toBe('# Clean Markdown');
    expect(mocks.fetch).toHaveBeenCalledWith(
      `${mocks.monolithUrl}/v1/media/${ID}`,
      { signal: expect.any(AbortSignal) },
      { timeoutMs: 20_000 },
    );

    const binaryId = '33333333-3333-4333-8333-333333333333';
    mocks.fetch.mockResolvedValueOnce(bytesResponse(webp));
    await expect(
      fetchArtifactText({ ...mdFile, url: `/v1/media/${binaryId}`, size: webp.byteLength }),
    ).rejects.toBeInstanceOf(ArtifactPreviewUnavailable);

    // Late NUL byte past 8 KiB must be rejected across the full bounded payload.
    const lateNulId = '44444444-4444-4444-8444-444444444444';
    const lateNul = new Uint8Array(12 * 1024).fill(0x61);
    lateNul[10 * 1024] = 0x00;
    mocks.fetch.mockResolvedValueOnce(bytesResponse(lateNul));
    await expect(
      fetchArtifactText({ ...mdFile, url: `/v1/media/${lateNulId}`, size: lateNul.byteLength }, { preview: true }),
    ).rejects.toBeInstanceOf(ArtifactPreviewUnavailable);

    // Malformed UTF-8 with no NUL bytes must be rejected instead of decoding replacement chars.
    const badUtf8Id = '55555555-5555-4555-8555-555555555555';
    const badUtf8 = new Uint8Array([0x23, 0x20, 0xff, 0xfe, 0x80, 0xc3, 0x28]);
    mocks.fetch.mockResolvedValueOnce(bytesResponse(badUtf8));
    await expect(
      fetchArtifactText({ ...mdFile, url: `/v1/media/${badUtf8Id}`, size: badUtf8.byteLength }, { preview: true }),
    ).rejects.toBeInstanceOf(ArtifactPreviewUnavailable);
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
