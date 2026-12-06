import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { resetClientState } from '@/sync/client-reset';
import { ArtifactByteError } from './artifact-byte-error';

const mocks = vi.hoisted(() => ({
  disk: new Map<string, Uint8Array>(),
  origin: 'https://media.test',
  principal: 'ada',
}));

vi.mock('@/auth/buzz-identity-storage', () => ({
  loadBuzzIdentity: async () => ({ publicKey: mocks.principal }),
  peekBuzzViewerContext: () => ({ relayUrl: mocks.origin, viewerPubkey: mocks.principal }),
}));
vi.mock('./runtime-config', () => ({ getBuzzRuntimeConfig: () => ({ monolithUrl: mocks.origin }) }));
vi.mock('./artifact-byte-store', () => ({
  createArtifactByteStore: () => ({
    get: async (key: string) => mocks.disk.get(key) ?? null,
    set: async (key: string, bytes: Uint8Array) => { mocks.disk.set(key, bytes); },
    remove: async (key: string) => { mocks.disk.delete(key); },
    clear: async () => { mocks.disk.clear(); },
    revoke: async () => [],
    localUri: async () => 'file:///synthetic/cache.png',
  }),
}));

import { isBinaryArtifactBytes, readArtifactObject, subscribeArtifactBytesPurge } from './artifact-byte-owner';
import { monolithPhoneOperation } from '@/sync/transport/monolith-operation';

vi.mock('@/sync/transport/monolith-operation', () => ({ monolithPhoneOperation: vi.fn() }));

const id = '11111111-1111-4111-8111-111111111111';
const thumbId = '22222222-2222-4222-8222-222222222222';
const bytes = new Uint8Array([1, 2, 3]);
const digest = bytesToHex(sha256(bytes));
const attachment = {
  url: `/v1/media/${id}`,
  name: 'photo.png',
  mimeType: 'image/png',
  size: 3,
  sha256: digest,
  kind: 'artifact' as const,
};
const drain = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

beforeEach(async () => {
  resetClientState();
  await drain();
  mocks.disk.clear();
  mocks.origin = 'https://media.test';
  mocks.principal = 'ada';
  vi.mocked(monolithPhoneOperation).mockReset();
});

describe('the shared artifact byte owner', () => {
  it('never invokes readMediaMetadata and restores directly from local disk cache across sessions', async () => {
    const firstRead = vi.fn(async () => bytes);
    const first = await readArtifactObject(attachment, firstRead);
    expect(first.bytes).toEqual(bytes);
    expect(firstRead).toHaveBeenCalledTimes(1);
    expect(monolithPhoneOperation).not.toHaveBeenCalled();

    // Simulate a cold process restart: preserve persisted disk bytes while resetting RAM state.
    const persisted = new Map(mocks.disk);
    resetClientState();
    await drain();
    for (const [k, v] of persisted) mocks.disk.set(k, v);

    const coldRestartRead = vi.fn(async () => new Uint8Array([9, 9, 9]));
    const restored = await readArtifactObject(attachment, coldRestartRead);
    expect(restored.bytes).toEqual(bytes);
    expect(coldRestartRead).not.toHaveBeenCalled();
    expect(monolithPhoneOperation).not.toHaveBeenCalled();
  });

  it.each(['transfer', 'integrity'] as const)('identifies a %s failure as an ArtifactByteError', async kind => {
    const cause = new Error('artifact fetch failed: 404');
    const read = kind === 'transfer'
      ? async () => { throw cause; }
      : async () => new Uint8Array([3, 2, 1]);
    const failure = await readArtifactObject(attachment, read).catch(error => error);
    expect(failure).toBeInstanceOf(ArtifactByteError);
    if (kind === 'transfer') expect(failure.cause).toBe(cause);
    else expect(failure.message).toContain('immutable integrity check');
    expect(monolithPhoneOperation).not.toHaveBeenCalled();
  });

  it('preview, native view and save use one current immutable object flight and completion', async () => {
    let resolve!: (value: Uint8Array) => void;
    const read = vi.fn(() => new Promise<Uint8Array>(done => { resolve = done; }));
    const requests = [
      readArtifactObject(attachment, read, { preview: true }),
      readArtifactObject(attachment, read),
      readArtifactObject(attachment, read),
    ];
    await drain();
    expect(read).toHaveBeenCalledTimes(1);
    resolve(bytes);
    await Promise.all(requests);
    expect((await readArtifactObject(attachment, read)).bytes).toEqual(bytes);
    expect(read).toHaveBeenCalledTimes(1);
    expect(monolithPhoneOperation).not.toHaveBeenCalled();
  });

  it('shares a 497 KiB image without a thumbnail across card, viewer and save', async () => {
    const content = new Uint8Array(497 * 1024).fill(137);
    const image = { ...attachment, size: content.byteLength, sha256: bytesToHex(sha256(content)) };
    const read = vi.fn(async () => content);
    const values = await Promise.all([
      readArtifactObject(image, read, { preview: true }),
      readArtifactObject(image, read),
      readArtifactObject(image, read),
    ]);
    for (const value of values) expect(Buffer.from(value.bytes).equals(Buffer.from(content))).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(id, expect.any(AbortSignal), 25 * 1024 * 1024);
    expect(monolithPhoneOperation).not.toHaveBeenCalled();
  });

  it('preserves document 16 KiB preview cap and explicit thumbnail requests directly from AttachmentReference', async () => {
    const read = vi.fn(async () => bytes);
    await expect(
      readArtifactObject({ ...attachment, mimeType: 'application/pdf', size: 32 * 1024 }, read, { preview: true }),
    ).rejects.toThrow('bounded preview');
    await expect(
      readArtifactObject({ ...attachment, mimeType: 'application/pdf', size: undefined as unknown as number }, read, { preview: true }),
    ).rejects.toThrow('bounded preview');
    await expect(
      readArtifactObject(attachment, read, { preview: true, thumbnail: true }),
    ).rejects.toThrow('bounded preview');
    // A thumbnailUrl that points at the same objectId is not a distinct thumbnail.
    await expect(
      readArtifactObject({ ...attachment, thumbnailUrl: `/v1/media/${id}` }, read, { preview: true, thumbnail: true }),
    ).rejects.toThrow('bounded preview');
    expect(read).not.toHaveBeenCalled();

    // A distinct thumbnailUrl is fetched directly without readMediaMetadata.
    const thumbResult = await readArtifactObject(
      { ...attachment, mimeType: 'application/pdf', size: 32 * 1024, thumbnailUrl: `/v1/media/${thumbId}` },
      read,
      { preview: true, thumbnail: true },
    );
    expect(thumbResult.objectId).toBe(thumbId);
    expect(thumbResult.useThumbnail).toBe(true);
    expect(read).toHaveBeenCalledWith(thumbId, expect.any(AbortSignal), 25 * 1024 * 1024);
    expect(monolithPhoneOperation).not.toHaveBeenCalled();
  });

  it('never selects thumbnailUrl for text or Markdown previews and still enforces the 16 KiB cap', async () => {
    const mdBytes = new TextEncoder().encode('# Release Notes\nAll green.');
    const mdDigest = bytesToHex(sha256(mdBytes));
    const read = vi.fn(async () => mdBytes);
    const smallMd = {
      ...attachment,
      name: 'notes.md',
      mimeType: 'text/markdown',
      size: mdBytes.byteLength,
      sha256: mdDigest,
      thumbnailUrl: `/v1/media/${thumbId}`,
    };
    const result = await readArtifactObject(smallMd, read, { preview: true });
    expect(result.objectId).toBe(id);
    expect(result.useThumbnail).toBe(false);
    expect(read).toHaveBeenCalledWith(id, expect.any(AbortSignal), 16 * 1024);

    // Oversized text/plain with a legacy WebP thumbnailUrl must reject instead of reading the thumbnail.
    const bigPlain = {
      ...attachment,
      name: 'alexander-vector-beats.html',
      mimeType: 'text/plain',
      size: 82 * 1024,
      thumbnailUrl: `/v1/media/${thumbId}`,
    };
    await expect(readArtifactObject(bigPlain, read, { preview: true })).rejects.toThrow('bounded preview');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('identifies raster headers and NUL bytes anywhere in the payload as binary while accepting UTF-8 text', () => {
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
    const nul = new Uint8Array([0x41, 0x42, 0x00, 0x43]);
    const lateNul = new Uint8Array(12 * 1024).fill(0x61);
    lateNul[10 * 1024] = 0x00;
    expect(isBinaryArtifactBytes(webp)).toBe(true);
    expect(isBinaryArtifactBytes(png)).toBe(true);
    expect(isBinaryArtifactBytes(jpeg)).toBe(true);
    expect(isBinaryArtifactBytes(gif)).toBe(true);
    expect(isBinaryArtifactBytes(nul)).toBe(true);
    expect(isBinaryArtifactBytes(lateNul)).toBe(true);
    expect(isBinaryArtifactBytes(new TextEncoder().encode('# Hello\n{"ok":true}\n'))).toBe(false);
  });

  it('identity changes purge private bytes without starting another read', async () => {
    const read = vi.fn(async () => bytes);
    const clear = vi.fn();
    const stop = subscribeArtifactBytesPurge(attachment, clear);
    await readArtifactObject(attachment, read);
    resetClientState();
    await drain();
    expect(clear).toHaveBeenCalled();
    expect(mocks.disk.size).toBe(0);
    expect(read).toHaveBeenCalledTimes(1);
    stop();
  });

  it('a view that disappears before loading starts no byte transfer', async () => {
    const controller = new AbortController();
    const read = vi.fn(async () => bytes);
    const pending = readArtifactObject(attachment, read, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });
});
