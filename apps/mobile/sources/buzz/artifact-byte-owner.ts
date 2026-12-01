import type { AttachmentReference } from '@beeline/buzz-client';
import { artifactByteDigest } from './artifact-byte-digest';
import { ArtifactByteError } from './artifact-byte-error';
import * as buzzIdentityStorage from '@/auth/buzz-identity-storage';
import { clientResetGeneration } from '@/sync/client-reset';
import { getBuzzRuntimeConfig } from './runtime-config';
import { mediaIdFromUrl } from './artifact';
import { createArtifactByteStore } from './artifact-byte-store';
import { ImmutableByteCache, type ImmutableByteAddress } from './immutable-byte-cache';
import * as mediaCacheConnection from './media-cache-connection';
import {
  ArtifactPreviewUnavailable,
  bindPreparedMediaSession,
  resolveArtifactObjectTarget,
  type ArtifactObjectTarget,
} from './prepared-media-store';

export { ArtifactPreviewUnavailable, resolveArtifactObjectTarget, type ArtifactObjectTarget };

export type ArtifactByteOptions = Readonly<{
  signal?: AbortSignal;
  preview?: boolean;
  thumbnail?: boolean;
  /** Called as the download receives bytes, so a caller can tell slow from stalled. */
  onProgress?: (receivedBytes: number) => void;
  /** Native: read through Expo's streaming fetch so `onProgress` fires as bytes arrive. */
  stream?: boolean;
}>;

type Details = { format: string; objectId: string; parentId: string; size?: number };
const details = new Map<string, Details>();
const listeners = new Set<(ids: ReadonlySet<string> | null) => void>();
const watchedIds = new Map<string, number>();
let epoch = 0;
let lastResolvedPrincipal: { sessionEpoch: number; principal: string } | null = null;
let onDiskEvict: (keys: readonly string[] | null) => void = () => {};
const store = createArtifactByteStore(
  key => details.get(key) ?? { format: 'bin' },
  keys => onDiskEvict(keys),
);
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

function sniffRasterMime(bytes: Uint8Array): string | null {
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

/** Synchronous O(1) session context reader for warm media lookups. Never triggers I/O. */
export function peekArtifactSessionContext(): { origin: string; principal: string; sessionEpoch: number } | null {
  const sessionEpoch = currentSessionEpoch();
  let origin: string;
  try {
    origin = new URL(getBuzzRuntimeConfig().monolithUrl).origin;
  } catch {
    return null;
  }
  let principal: string | null = null;
  let peekViewer: typeof buzzIdentityStorage.peekBuzzViewerContext | undefined;
  try {
    peekViewer = buzzIdentityStorage.peekBuzzViewerContext;
  } catch {
    // Partial test mocks of buzz-identity-storage may mock only loadBuzzIdentity.
  }
  if (typeof peekViewer === 'function') {
    principal = peekViewer()?.viewerPubkey ?? null;
  } else if (lastResolvedPrincipal && lastResolvedPrincipal.sessionEpoch === sessionEpoch) {
    principal = lastResolvedPrincipal.principal;
  }
  if (!principal) return null;
  return { origin, principal, sessionEpoch };
}

const preparedMediaBinding = bindPreparedMediaSession({
  peekContext: peekArtifactSessionContext,
});
onDiskEvict = keys => preparedMediaBinding.onDiskEvict(keys);

cache.subscribePurge(keys => {
  const ids = keys && new Set(keys.flatMap(key => { const held = details.get(key); return held ? [held.objectId, held.parentId] : []; }));
  preparedMediaBinding.onPurge(ids);
  for (const listener of listeners) listener(ids);
});

mediaCacheConnection.subscribeMediaCacheBoundary(() => {
  epoch++;
  lastResolvedPrincipal = null;
  preparedMediaBinding.onSessionBoundary();
  void cache.purge().catch(() => {});
  details.clear();
});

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
  lastResolvedPrincipal = { sessionEpoch, principal: identity.publicKey };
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
