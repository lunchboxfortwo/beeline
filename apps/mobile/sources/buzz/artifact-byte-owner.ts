import type { AttachmentReference } from '@beeline/api-contract/phone';
import { artifactByteDigest } from './artifact-byte-digest';
import { ArtifactByteError, ArtifactPreviewUnavailable } from './artifact-byte-error';
export { ArtifactPreviewUnavailable };
import * as buzzIdentityStorage from '@/auth/buzz-identity-storage';
import { clientResetGeneration } from '@/sync/client-reset';
import { getBuzzRuntimeConfig } from './runtime-config';
import { artifactFormat, mediaIdFromUrl } from './artifact';
import { createArtifactByteStore } from './artifact-byte-store';
import { ImmutableByteCache, type ImmutableByteAddress } from './immutable-byte-cache';
import * as mediaCacheConnection from './media-cache-connection';

export type ArtifactObjectTarget = Readonly<{
  objectId: string;
  targetId: string;
  useThumbnail: boolean;
  raster: boolean;
  mimeType: string;
  version: string;
  size?: number;
  maxBytes: number;
}>;

/**
 * Derive the immutable media target directly from AttachmentReference.
 * No server media permission RPC is performed; if the viewer can see the
 * attachment in a room or thread, local RAM/disk cache reuse and `/v1/media/<id>`
 * download are authorized directly from the attachment metadata.
 */
export function resolveArtifactObjectTarget(
  attachment: AttachmentReference,
  options: Readonly<{ preview?: boolean; thumbnail?: boolean }> = {},
): ArtifactObjectTarget {
  const objectId = mediaIdFromUrl(attachment.url);
  if (!objectId) throw new Error('attachment is not a monolith media URL');
  const format = artifactFormat(attachment.mimeType);
  const raster = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(attachment.mimeType);
  const textLike = format === 'text' || format === 'markdown';
  const rawThumbnailId = attachment.thumbnailUrl ? mediaIdFromUrl(attachment.thumbnailUrl) : null;
  const distinctThumbnailId = rawThumbnailId && rawThumbnailId !== objectId ? rawThumbnailId : null;
  const thumbnailId = options.thumbnail === false || (textLike && !options.thumbnail)
    ? null
    : distinctThumbnailId;
  if (options.thumbnail && !thumbnailId) throw new ArtifactPreviewUnavailable();
  if (
    options.preview &&
    !raster &&
    !thumbnailId &&
    (!Number.isSafeInteger(attachment.size) || attachment.size > 16 * 1024)
  ) {
    throw new ArtifactPreviewUnavailable();
  }
  const useThumbnail = Boolean(options.thumbnail || (options.preview && thumbnailId));
  const targetId = useThumbnail ? thumbnailId! : objectId;
  const mimeType = useThumbnail ? (raster ? attachment.mimeType : 'image/png') : attachment.mimeType;
  const version = (!useThumbnail ? attachment.sha256 : undefined) ?? targetId;
  const size = !useThumbnail && Number.isSafeInteger(attachment.size) ? attachment.size : undefined;
  const maxBytes = options.preview && !raster && !useThumbnail ? 16 * 1024 : 25 * 1024 * 1024;
  return { objectId, targetId, useThumbnail, raster, mimeType, version, size, maxBytes };
}

export type ArtifactByteOptions = Readonly<{
  signal?: AbortSignal;
  preview?: boolean;
  thumbnail?: boolean;
  /** Called as the download receives bytes, so a caller can tell slow from stalled. */
  onProgress?: (receivedBytes: number) => void;
}>;

type Details = { format: string; objectId: string; parentId: string; size?: number };
const details = new Map<string, Details>();
const listeners = new Set<(ids: ReadonlySet<string> | null) => void>();
const watchedIds = new Map<string, number>();
let epoch = 0;
const store = createArtifactByteStore(key => details.get(key) ?? { format: 'bin' });
const cache: ImmutableByteCache = new ImmutableByteCache(store, async (address, bytes, signal): Promise<boolean> => {
  const size = details.get(cache.key(address))?.size;
  return (size === undefined || bytes.byteLength === size) &&
    (!/^[a-f0-9]{64}$/.test(address.version) || await artifactByteDigest(bytes, signal) === address.version);
});

function formatOf(mime: string): string {
  if (mime === 'application/pdf') return 'pdf';
  if (mime === 'image/jpeg') return 'jpg';
  if (mime === 'image/png') return 'png';
  if (mime === 'image/gif') return 'gif';
  if (mime === 'image/webp') return 'webp';
  if (mime === 'image/svg+xml') return 'svg';
  return mime.startsWith('text/') ? 'txt' : 'bin';
}

export function sniffRasterMime(bytes: Uint8Array): string | null {
  if (bytes.byteLength >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.byteLength >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif';
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

/** Reject raster magic headers or NUL bytes so binary data never decodes as UTF-8 text. */
export function isBinaryArtifactBytes(bytes: Uint8Array): boolean {
  if (sniffRasterMime(bytes) !== null) return true;
  const limit = Math.min(bytes.byteLength, 8192);
  for (let index = 0; index < limit; index += 1) {
    if (bytes[index] === 0x00) return true;
  }
  return false;
}

function currentSessionEpoch(): number {
  try {
    if (typeof mediaCacheConnection.mediaCacheSessionEpoch === 'function') {
      return mediaCacheConnection.mediaCacheSessionEpoch();
    }
  } catch {
    // Partial test mocks of media-cache-connection may omit mediaCacheSessionEpoch.
  }
  return epoch;
}

cache.subscribePurge(keys => {
  const ids = keys && new Set(keys.flatMap(key => { const held = details.get(key); return held ? [held.objectId, held.parentId] : []; }));
  for (const listener of listeners) listener(ids);
});

/** Drop every held file byte; the next view reads through access again. */
export function purgeArtifactBytes(): void {
  epoch++;
  void cache.purge().catch(() => {});
  details.clear();
}

mediaCacheConnection.subscribeMediaCacheBoundary(purgeArtifactBytes);

/** Called by the existing authenticated artifact byte leaf. No feature can
 * choose a URL, transport or arbitrary operation through this owner.
 */
export async function readArtifactObject(
  attachment: AttachmentReference,
  read: (objectId: string, signal: AbortSignal, maxBytes: number) => Promise<Uint8Array>,
  options: ArtifactByteOptions = {},
): Promise<{
  bytes: Uint8Array;
  key: string;
  address: ImmutableByteAddress;
  objectId: string;
  parentId: string;
  useThumbnail: boolean;
  sessionEpoch: number;
  mimeType: string;
  isCurrent(): boolean;
}> {
  if (attachment.expired) throw new ArtifactByteError(new Error('This file has expired.'));
  const target = resolveArtifactObjectTarget(attachment, options);
  const reset = clientResetGeneration();
  const localEpoch = epoch;
  const sessionEpoch = currentSessionEpoch();
  const origin = new URL(getBuzzRuntimeConfig().monolithUrl).origin;
  const identity = await buzzIdentityStorage.loadBuzzIdentity();
  if (!identity || reset !== clientResetGeneration() || localEpoch !== epoch || options.signal?.aborted) {
    throw new Error('The file belongs to another session.');
  }
  const address: ImmutableByteAddress = {
    origin,
    principal: identity.publicKey,
    objectId: target.targetId,
    version: target.version,
  };
  const key = cache.key(address);
  if (!details.has(key) && details.size >= 512) {
    const expendable = [...details].find(([heldKey, value]) => !cache.hasFlight(heldKey) &&
      !watchedIds.has(value.objectId) && !watchedIds.has(value.parentId));
    if (!expendable) throw new Error('Too many files are visible.');
    details.delete(expendable[0]);
  }
  details.delete(key);
  details.set(key, {
    format: formatOf(target.mimeType),
    objectId: target.targetId,
    parentId: target.objectId,
    size: target.size,
  });
  const current = () =>
    reset === clientResetGeneration() &&
    localEpoch === epoch &&
    new URL(getBuzzRuntimeConfig().monolithUrl).origin === origin;
  const bytes = await cache.get(address, async signal => {
    return read(target.targetId, signal, target.maxBytes);
  }, {
    signal: options.signal,
    restoreAuthorized: true,
    reuseAuthorized: true,
    isCurrent: current,
    maxBytes: target.maxBytes,
  }).catch(cause => {
    throw new ArtifactByteError(cause);
  });
  if (!current() || options.signal?.aborted) throw new Error('The file is no longer visible.');
  const mimeType = target.useThumbnail ? (sniffRasterMime(bytes) ?? target.mimeType) : target.mimeType;
  return {
    bytes,
    key,
    address,
    objectId: target.targetId,
    parentId: target.objectId,
    useThumbnail: target.useThumbnail,
    sessionEpoch,
    mimeType,
    isCurrent: current,
  };
}

type ArtifactLocalUriOptions = Readonly<{
  bytes: Uint8Array;
  isCurrent(): boolean;
  signal?: AbortSignal;
}>;

export async function artifactObjectLocalUri(
  key: string,
  options?: ArtifactLocalUriOptions,
): Promise<string> {
  const checkCurrent = () => {
    if (options?.signal?.aborted || (options && !options.isCurrent())) {
      throw new Error('The file is no longer visible.');
    }
  };
  checkCurrent();
  let uri = await store.localUri(key).catch(cause => { throw new ArtifactByteError(cause); });
  checkCurrent();
  if (!uri && options) {
    // Disk LRU eviction can drop a file while bytes remain warm in RAM;
    // fence the fallback re-persist with session validity and boundary abort
    // so logout/client reset never queues old-session bytes after clear().
    const controller = new AbortController();
    const abort = () => controller.abort();
    options.signal?.addEventListener('abort', abort, { once: true });
    const stopBoundary = mediaCacheConnection.subscribeMediaCacheBoundary(abort);
    let writeStarted = false;
    try {
      checkCurrent();
      writeStarted = true;
      await store.set(key, options.bytes, controller.signal).catch(cause => {
        if (controller.signal.aborted || !options.isCurrent()) {
          throw new Error('The file is no longer visible.');
        }
        throw new ArtifactByteError(cause);
      });
      checkCurrent();
      uri = await store.localUri(key).catch(cause => { throw new ArtifactByteError(cause); });
      checkCurrent();
    } catch (error) {
      if (writeStarted && !options.isCurrent()) {
        await store.remove(key).catch(() => {});
      }
      throw error;
    } finally {
      options.signal?.removeEventListener('abort', abort);
      stopBoundary();
    }
  }
  if (!uri) throw new ArtifactByteError(new Error('The file could not be saved to the local cache.'));
  return uri;
}

export function subscribeArtifactBytesPurge(attachment: AttachmentReference, listener: () => void): () => void {
  const objectId = mediaIdFromUrl(attachment.url);
  if (objectId) watchedIds.set(objectId, (watchedIds.get(objectId) ?? 0) + 1);
  const receive = (ids: ReadonlySet<string> | null) => { if (!ids || objectId && ids.has(objectId)) listener(); };
  listeners.add(receive);
  return () => {
    if (!listeners.delete(receive)) return;
    if (objectId) {
      const count = (watchedIds.get(objectId) ?? 1) - 1;
      if (count) watchedIds.set(objectId, count); else watchedIds.delete(objectId);
    }
  };
}
