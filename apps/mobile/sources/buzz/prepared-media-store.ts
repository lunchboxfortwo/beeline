import type { AttachmentReference } from '@beeline/buzz-client';
import { artifactFormat, mediaIdFromUrl } from './artifact';

export type PreparedMediaVariant = 'original' | 'thumbnail';

export type PreparedMediaKey = Readonly<{
  origin: string;
  principal: string;
  sessionEpoch: number;
  objectId: string;
  variant: PreparedMediaVariant;
  version?: string;
}>;

export type PreparedMediaSource = Readonly<{ uri: string }>;

export type RetainedPreparedMedia = Readonly<{
  uri: string;
  release: () => void;
}>;

export type PreparedMediaLimits = Readonly<{
  maxItems?: number;
  maxEncodedBytes?: number;
  maxDecodedPixelBytes?: number;
}>;

export type PreparedMediaRuntime = Readonly<{
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
  decodeImage?: (url: string) => Promise<{ width?: number; height?: number }>;
}>;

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

export class ArtifactPreviewUnavailable extends Error {
  constructor() {
    super('A bounded preview is unavailable.');
    this.name = 'ArtifactPreviewUnavailable';
  }
}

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
  const raster = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(attachment.mimeType);
  const rawThumbnailId = attachment.thumbnailUrl ? mediaIdFromUrl(attachment.thumbnailUrl) : null;
  const thumbnailId = rawThumbnailId && rawThumbnailId !== objectId ? rawThumbnailId : null;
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

type PreparedEntry = {
  mapKey: string;
  objectId: string;
  parentId: string;
  version: string;
  diskKey?: string;
  uri: string;
  kind: 'native' | 'blob';
  encodedBytes: number;
  decodedPixelBytes: number;
  refCount: number;
  warm: boolean;
  retired: boolean;
  revoked: boolean;
};

export const DEFAULT_MAX_PREPARED_ITEMS = 64;
export const DEFAULT_MAX_PREPARED_ENCODED_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_PREPARED_DECODED_PIXEL_BYTES = 64 * 1024 * 1024;
const UNKNOWN_DIMENSION_PIXEL_FLOOR = 64 * 1024;

function mapKeyOf(key: PreparedMediaKey): string {
  return JSON.stringify([
    key.origin,
    key.principal,
    key.sessionEpoch,
    key.objectId,
    key.variant,
    key.version ?? key.objectId,
  ]);
}

function estimateDecodedPixelBytes(
  width: number | undefined,
  height: number | undefined,
  encodedBytes: number,
): number {
  if (
    typeof width === 'number' &&
    typeof height === 'number' &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    return Math.ceil(width) * Math.ceil(height) * 4;
  }
  return Math.max(encodedBytes * 4, UNKNOWN_DIMENSION_PIXEL_FLOOR);
}

function defaultDecodeImage(url: string): Promise<{ width?: number; height?: number }> {
  const ImageCtor = (globalThis as { Image?: new () => HTMLImageElement }).Image;
  if (typeof ImageCtor !== 'function') {
    return Promise.resolve({});
  }
  const img = new ImageCtor();
  img.decoding = 'async';
  img.src = url;
  if (typeof img.decode === 'function') {
    return img.decode().then(() => ({
      width: img.naturalWidth > 0 ? img.naturalWidth : undefined,
      height: img.naturalHeight > 0 ? img.naturalHeight : undefined,
    }));
  }
  return new Promise((resolve, reject) => {
    img.onload = () => resolve({
      width: img.naturalWidth > 0 ? img.naturalWidth : undefined,
      height: img.naturalHeight > 0 ? img.naturalHeight : undefined,
    });
    img.onerror = () => reject(new Error('Image decode failed.'));
  });
}

/**
 * Bounded, session-scoped RAM index of ready display handles:
 * - Native `file://` URIs from the owned immutable byte store.
 * - Web ref-counted LRU `blob:` URLs pre-decoded asynchronously via `img.decode()`.
 *
 * `peekSync()` is strictly O(1) RAM-only and never blocks on disk, network, or decode.
 */
export class PreparedMediaStore {
  private readonly entries = new Map<string, PreparedEntry>();
  private readonly entriesByUri = new Map<string, PreparedEntry>();
  private readonly retiredEntries = new Set<PreparedEntry>();
  private readonly maxItems: number;
  private readonly maxEncodedBytes: number;
  private readonly maxDecodedPixelBytes: number;
  private readonly createObjectURL: (blob: Blob) => string;
  private readonly revokeObjectURL: (url: string) => void;
  private readonly decodeImage: (url: string) => Promise<{ width?: number; height?: number }>;
  private totalEncodedBytes = 0;
  private totalDecodedPixelBytes = 0;

  constructor(limits: PreparedMediaLimits = {}, runtime: PreparedMediaRuntime = {}) {
    this.maxItems = limits.maxItems ?? DEFAULT_MAX_PREPARED_ITEMS;
    this.maxEncodedBytes = limits.maxEncodedBytes ?? DEFAULT_MAX_PREPARED_ENCODED_BYTES;
    this.maxDecodedPixelBytes = limits.maxDecodedPixelBytes ?? DEFAULT_MAX_PREPARED_DECODED_PIXEL_BYTES;
    this.createObjectURL = runtime.createObjectURL ?? (blob => URL.createObjectURL(blob));
    this.revokeObjectURL = runtime.revokeObjectURL ?? (url => URL.revokeObjectURL(url));
    this.decodeImage = runtime.decodeImage ?? defaultDecodeImage;
  }

  /** Pure O(1) synchronous lookup. Returns a warm handle only; never mutates ref counts. */
  peekSync(key: PreparedMediaKey): PreparedMediaSource | null {
    const entry = this.entries.get(mapKeyOf(key));
    if (!entry || entry.revoked || !entry.warm) return null;
    if (key.version !== undefined && entry.version !== key.version) return null;
    return { uri: entry.uri };
  }

  /** Synchronously retain an already-warm handle, pinning it against LRU eviction until released. */
  retainSync(key: PreparedMediaKey): RetainedPreparedMedia | null {
    const mapKey = mapKeyOf(key);
    const entry = this.entries.get(mapKey);
    if (!entry || entry.revoked || !entry.warm) return null;
    if (key.version !== undefined && entry.version !== key.version) return null;
    this.touch(entry);
    entry.refCount += 1;
    return this.makeHandle(entry);
  }

  /**
   * Acquire or reuse a ref-counted Web `blob:` URL from the LRU pool.
   * Starts `img.decode()` asynchronously before marking the handle warm for `peekSync()`.
   */
  acquireWebBlob(
    key: PreparedMediaKey,
    params: Readonly<{
      parentId: string;
      bytes: Uint8Array;
      mimeType: string;
      width?: number;
      height?: number;
      initialRef?: boolean;
    }>,
  ): RetainedPreparedMedia {
    const mapKey = mapKeyOf(key);
    const version = key.version ?? key.objectId;
    const existing = this.entries.get(mapKey);
    if (existing && !existing.revoked && existing.kind === 'blob' && existing.version === version) {
      this.touch(existing);
      if (params.initialRef !== false) existing.refCount += 1;
      return this.makeHandle(existing, params.initialRef !== false);
    }
    if (existing) this.retireOrRemove(existing);

    const uri = this.createObjectURL(new Blob([params.bytes as unknown as BlobPart], { type: params.mimeType }));
    const encodedBytes = params.bytes.byteLength;
    const decodedPixelBytes = estimateDecodedPixelBytes(params.width, params.height, encodedBytes);
    const entry: PreparedEntry = {
      mapKey,
      objectId: key.objectId,
      parentId: params.parentId,
      version,
      uri,
      kind: 'blob',
      encodedBytes,
      decodedPixelBytes,
      refCount: params.initialRef === false ? 0 : 1,
      warm: false,
      retired: false,
      revoked: false,
    };
    this.insertEntry(entry);
    this.evictIfNeeded(entry);

    void this.decodeImage(uri).then(
      dimensions => {
        if (entry.revoked || this.entries.get(mapKey) !== entry) return;
        if (dimensions?.width && dimensions?.height) {
          this.updateDecodedBytes(entry, dimensions.width, dimensions.height);
        }
        if (
          entry.refCount === 0 &&
          (entry.decodedPixelBytes > this.maxDecodedPixelBytes || entry.encodedBytes > this.maxEncodedBytes)
        ) {
          this.removeEntry(entry, true);
          return;
        }
        entry.warm = true;
        this.evictIfNeeded(entry);
      },
      () => {
        if (entry.revoked || this.entries.get(mapKey) !== entry) return;
        if (entry.refCount === 0) this.removeEntry(entry, true);
      },
    );

    return this.makeHandle(entry, params.initialRef !== false);
  }

  /** Register a verified native `file://` URI handle as immediately warm. */
  registerNativeUri(
    key: PreparedMediaKey,
    params: Readonly<{
      parentId: string;
      diskKey?: string;
      uri: string;
      encodedBytes: number;
      width?: number;
      height?: number;
      initialRef?: boolean;
    }>,
  ): RetainedPreparedMedia {
    const mapKey = mapKeyOf(key);
    const version = key.version ?? key.objectId;
    const existing = this.entries.get(mapKey);
    if (existing && !existing.revoked && existing.kind === 'native' && existing.version === version && existing.uri === params.uri) {
      if (params.diskKey) existing.diskKey = params.diskKey;
      this.touch(existing);
      if (params.initialRef !== false) existing.refCount += 1;
      return this.makeHandle(existing, params.initialRef !== false);
    }
    if (existing) this.retireOrRemove(existing);

    const decodedPixelBytes = estimateDecodedPixelBytes(params.width, params.height, params.encodedBytes);
    const entry: PreparedEntry = {
      mapKey,
      objectId: key.objectId,
      parentId: params.parentId,
      version,
      ...(params.diskKey ? { diskKey: params.diskKey } : {}),
      uri: params.uri,
      kind: 'native',
      encodedBytes: params.encodedBytes,
      decodedPixelBytes,
      refCount: params.initialRef === false ? 0 : 1,
      warm: true,
      retired: false,
      revoked: false,
    };
    if (
      entry.refCount === 0 &&
      (entry.decodedPixelBytes > this.maxDecodedPixelBytes || entry.encodedBytes > this.maxEncodedBytes)
    ) {
      return { uri: params.uri, release: () => {} };
    }
    this.insertEntry(entry);
    this.evictIfNeeded(entry);
    return this.makeHandle(entry, params.initialRef !== false);
  }

  /** Release one reference by URI. Revokes a pooled `blob:` URL only if zero-ref eviction triggers. */
  releaseUri(uri: string): boolean {
    const entry = this.entriesByUri.get(uri);
    if (!entry) return false;
    this.releaseEntry(entry);
    return true;
  }

  /** Refine the decoded pixel estimate once actual raster dimensions are known. */
  reportDimensions(uri: string, width: number, height: number): void {
    const entry = this.entriesByUri.get(uri);
    if (!entry || entry.revoked) return;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
    this.updateDecodedBytes(entry, width, height);
    this.evictIfNeeded();
  }

  /**
   * Drop warm native `file://` handles whose backing files were evicted or
   * removed from the owned disk store, so the next mount rereads safely.
   */
  invalidateNativeDiskKeys(diskKeys: readonly string[] | null): void {
    const keySet = diskKeys ? new Set(diskKeys) : null;
    for (const entry of [...this.entries.values(), ...this.retiredEntries]) {
      if (entry.kind !== 'native') continue;
      if (!keySet || (entry.diskKey !== undefined && keySet.has(entry.diskKey))) {
        this.removeEntry(entry, false);
      }
    }
  }

  /** Drop a specific handle (e.g. after an out-of-band OS cache eviction triggered onError). */
  invalidateUri(uri: string): void {
    const entry = this.entriesByUri.get(uri);
    if (!entry) return;
    if (entry.kind === 'native') {
      this.removeEntry(entry, false);
      return;
    }
    this.retireOrRemove(entry);
  }

  /** Purge matching object IDs (or everything when `null`), revoking all purged `blob:` URLs. */
  purge(objectIds: ReadonlySet<string> | null): void {
    const all = [...this.entries.values(), ...this.retiredEntries];
    if (!objectIds) {
      for (const entry of all) {
        this.removeEntry(entry, true);
      }
      this.totalEncodedBytes = 0;
      this.totalDecodedPixelBytes = 0;
      return;
    }
    for (const entry of all) {
      if (objectIds.has(entry.objectId) || objectIds.has(entry.parentId)) {
        this.removeEntry(entry, true);
      }
    }
  }

  diagnostics(): Readonly<{
    items: number;
    warmItems: number;
    blobUrls: number;
    encodedBytes: number;
    decodedPixelBytes: number;
  }> {
    let warmItems = 0;
    let blobUrls = 0;
    for (const entry of this.entries.values()) {
      if (entry.warm) warmItems += 1;
      if (entry.kind === 'blob' && !entry.revoked) blobUrls += 1;
    }
    for (const entry of this.retiredEntries) {
      if (entry.kind === 'blob' && !entry.revoked) blobUrls += 1;
    }
    return {
      items: this.entries.size,
      warmItems,
      blobUrls,
      encodedBytes: this.totalEncodedBytes,
      decodedPixelBytes: this.totalDecodedPixelBytes,
    };
  }

  private makeHandle(entry: PreparedEntry, counted = true): RetainedPreparedMedia {
    let released = !counted;
    return {
      uri: entry.uri,
      release: () => {
        if (released) return;
        released = true;
        this.releaseEntry(entry);
      },
    };
  }

  private retireOrRemove(entry: PreparedEntry): void {
    if (entry.refCount <= 0) {
      this.removeEntry(entry, true);
      return;
    }
    if (this.entries.get(entry.mapKey) === entry) {
      this.entries.delete(entry.mapKey);
      this.totalEncodedBytes = Math.max(0, this.totalEncodedBytes - entry.encodedBytes);
      this.totalDecodedPixelBytes = Math.max(0, this.totalDecodedPixelBytes - entry.decodedPixelBytes);
    }
    entry.retired = true;
    this.retiredEntries.add(entry);
  }

  private releaseEntry(entry: PreparedEntry): void {
    if (entry.refCount > 0) entry.refCount -= 1;
    if (entry.retired) {
      if (entry.refCount === 0) this.removeEntry(entry, true);
      return;
    }
    if (
      !entry.revoked &&
      entry.refCount === 0 &&
      (entry.decodedPixelBytes > this.maxDecodedPixelBytes || entry.encodedBytes > this.maxEncodedBytes)
    ) {
      this.removeEntry(entry, true);
      return;
    }
    this.evictIfNeeded();
  }

  private insertEntry(entry: PreparedEntry): void {
    this.entries.set(entry.mapKey, entry);
    this.entriesByUri.set(entry.uri, entry);
    this.totalEncodedBytes += entry.encodedBytes;
    this.totalDecodedPixelBytes += entry.decodedPixelBytes;
  }

  private touch(entry: PreparedEntry): void {
    this.entries.delete(entry.mapKey);
    this.entries.set(entry.mapKey, entry);
  }

  private updateDecodedBytes(entry: PreparedEntry, width: number, height: number): void {
    const next = estimateDecodedPixelBytes(width, height, entry.encodedBytes);
    if (!entry.retired) {
      this.totalDecodedPixelBytes = Math.max(0, this.totalDecodedPixelBytes - entry.decodedPixelBytes + next);
    }
    entry.decodedPixelBytes = next;
  }

  private removeEntry(entry: PreparedEntry, revokeBlob: boolean): void {
    if (this.entries.get(entry.mapKey) === entry) {
      this.entries.delete(entry.mapKey);
      this.totalEncodedBytes = Math.max(0, this.totalEncodedBytes - entry.encodedBytes);
      this.totalDecodedPixelBytes = Math.max(0, this.totalDecodedPixelBytes - entry.decodedPixelBytes);
    }
    this.retiredEntries.delete(entry);
    if (this.entriesByUri.get(entry.uri) === entry) {
      this.entriesByUri.delete(entry.uri);
    }
    if (revokeBlob && entry.kind === 'blob' && !entry.revoked) {
      entry.revoked = true;
      try {
        this.revokeObjectURL(entry.uri);
      } catch {
        // Ignore teardown revocation failures in synthetic runtimes.
      }
    }
  }

  private evictIfNeeded(protect?: PreparedEntry): void {
    if (
      this.entries.size <= this.maxItems &&
      this.totalEncodedBytes <= this.maxEncodedBytes &&
      this.totalDecodedPixelBytes <= this.maxDecodedPixelBytes
    ) {
      return;
    }
    for (const entry of [...this.entries.values()]) {
      if (
        this.entries.size <= this.maxItems &&
        this.totalEncodedBytes <= this.maxEncodedBytes &&
        this.totalDecodedPixelBytes <= this.maxDecodedPixelBytes
      ) {
        break;
      }
      if (entry === protect || entry.refCount > 0) continue;
      this.removeEntry(entry, true);
    }
    if (
      protect &&
      protect.refCount === 0 &&
      !protect.revoked &&
      (this.entries.size > this.maxItems ||
        this.totalEncodedBytes > this.maxEncodedBytes ||
        this.totalDecodedPixelBytes > this.maxDecodedPixelBytes)
    ) {
      this.removeEntry(protect, true);
    }
  }
}

export const preparedMediaStore = new PreparedMediaStore();

export type PreparedMediaSessionContext = Readonly<{
  origin: string;
  principal: string;
  sessionEpoch: number;
}>;

let sessionContextReader: () => PreparedMediaSessionContext | null = () => null;
let openingRasterWarmLoader: ((attachment: AttachmentReference, signal: AbortSignal) => Promise<void>) | null = null;
const warmControllers = new Map<string, AbortController>();
const activeWarmKeys = new Set<string>();

function cancelAllWarming(): void {
  for (const controller of warmControllers.values()) controller.abort();
  warmControllers.clear();
  activeWarmKeys.clear();
}

/** Called by `artifact-byte-owner.ts` to bind session reads and purge/reset hooks without pulling native modules here. */
export function bindPreparedMediaSession(hooks: Readonly<{
  peekContext: () => PreparedMediaSessionContext | null;
}>): {
  onPurge(ids: ReadonlySet<string> | null): void;
  onDiskEvict(diskKeys: readonly string[] | null): void;
  onSessionBoundary(): void;
} {
  sessionContextReader = hooks.peekContext;
  return {
    onPurge(ids) {
      preparedMediaStore.purge(ids);
    },
    onDiskEvict(diskKeys) {
      preparedMediaStore.invalidateNativeDiskKeys(diskKeys);
    },
    onSessionBoundary() {
      cancelAllWarming();
      preparedMediaStore.purge(null);
    },
  };
}

/** Called by `artifact-link.ts` to register the non-blocking background raster warm loader. */
export function registerOpeningRasterWarmLoader(
  loader: ((attachment: AttachmentReference, signal: AbortSignal) => Promise<void>) | null,
): void {
  openingRasterWarmLoader = loader;
}

/** Build a synchronous key for an attachment against the active in-memory session. */
export function preparedMediaKeyForAttachment(
  attachment: AttachmentReference,
  options: Readonly<{ preview?: boolean; thumbnail?: boolean }> = {},
): PreparedMediaKey | null {
  if (attachment.expired) return null;
  const session = sessionContextReader();
  if (!session) return null;
  try {
    const target = resolveArtifactObjectTarget(attachment, options);
    return {
      origin: session.origin,
      principal: session.principal,
      sessionEpoch: session.sessionEpoch,
      objectId: target.targetId,
      variant: target.useThumbnail ? 'thumbnail' : 'original',
      version: target.version,
    };
  } catch {
    return null;
  }
}

/** O(1) synchronous lookup of a warm raster handle for Frame-1 mount without flicker. */
export function peekPreparedArtifactImage(
  attachment: AttachmentReference,
  options: Readonly<{ preview?: boolean; thumbnail?: boolean }> = {},
): PreparedMediaSource | null {
  const key = preparedMediaKeyForAttachment(attachment, options);
  return key ? preparedMediaStore.peekSync(key) : null;
}

/** Synchronously retain an already-warm raster handle during effect setup. */
export function retainPreparedArtifactImage(
  attachment: AttachmentReference,
  options: Readonly<{ preview?: boolean; thumbnail?: boolean }> = {},
): RetainedPreparedMedia | null {
  const key = preparedMediaKeyForAttachment(attachment, options);
  return key ? preparedMediaStore.retainSync(key) : null;
}

export function reportPreparedArtifactImageSize(uri: string, width: number, height: number): void {
  preparedMediaStore.reportDimensions(uri, width, height);
}

export function invalidatePreparedArtifactImageUri(uri: string): void {
  preparedMediaStore.invalidateUri(uri);
}

export type OpeningRasterCandidateMessage = Readonly<{
  id: string;
  deleted?: boolean;
  attachmentUploadPending?: boolean;
  attachments?: readonly AttachmentReference[];
}>;

export const OPENING_RASTER_WINDOW_RADIUS = 4;

/**
 * Pure computation of the opening `[anchor - 4 .. anchor + 4]` raster window.
 * Kept strictly isolated from `artifact-viewport.ts` so off-screen live
 * ComputerSession cards are never woken.
 */
export function openingRasterWindow(
  messages: readonly OpeningRasterCandidateMessage[],
  anchorMessageId?: string | null,
  radius: number = OPENING_RASTER_WINDOW_RADIUS,
): Readonly<{
  messageIds: ReadonlySet<string>;
  attachments: readonly AttachmentReference[];
}> {
  if (!messages.length) return { messageIds: new Set(), attachments: [] };
  let anchorIndex = messages.length - 1;
  if (anchorMessageId) {
    const found = messages.findIndex(message => message.id === anchorMessageId);
    if (found >= 0) anchorIndex = found;
  }
  const start = Math.max(0, anchorIndex - radius);
  const end = Math.min(messages.length - 1, anchorIndex + radius);
  const messageIds = new Set<string>();
  const attachments: AttachmentReference[] = [];
  const seenUrls = new Set<string>();
  for (let index = start; index <= end; index += 1) {
    const message = messages[index];
    if (!message || message.deleted || message.attachmentUploadPending || !message.attachments?.length) continue;
    for (const attachment of message.attachments) {
      if (attachment.expired || artifactFormat(attachment.mimeType) !== 'image') continue;
      messageIds.add(message.id);
      const dedupeKey = `${attachment.url}\0${attachment.thumbnailUrl ?? ''}\0${attachment.sha256 ?? ''}`;
      if (!seenUrls.has(dedupeKey)) {
        seenUrls.add(dedupeKey);
        attachments.push(attachment);
      }
    }
  }
  return { messageIds, attachments };
}

/**
 * Asynchronously pre-warm raster attachments in the opening window off the tap path.
 * Never blocks navigation or synchronous render.
 */
export function warmOpeningRasterAttachments(
  owner: string,
  attachments: readonly AttachmentReference[],
  warmOne: ((attachment: AttachmentReference, signal: AbortSignal) => Promise<void>) | null = openingRasterWarmLoader,
): () => void {
  warmControllers.get(owner)?.abort();
  if (!attachments.length || !warmOne) {
    warmControllers.delete(owner);
    return () => {};
  }
  const controller = new AbortController();
  warmControllers.set(owner, controller);
  const schedule = () => {
    if (controller.signal.aborted) return;
    for (const attachment of attachments) {
      if (controller.signal.aborted) break;
      if (peekPreparedArtifactImage(attachment, { preview: true })) continue;
      const warmKey = `${attachment.url}\0${attachment.thumbnailUrl ?? ''}\0${attachment.sha256 ?? ''}`;
      if (activeWarmKeys.has(warmKey)) continue;
      activeWarmKeys.add(warmKey);
      void warmOne(attachment, controller.signal)
        .catch(() => {
          // Best-effort warming never surfaces background errors to the user.
        })
        .finally(() => {
          activeWarmKeys.delete(warmKey);
        });
    }
  };
  queueMicrotask(schedule);
  return () => {
    controller.abort();
    if (warmControllers.get(owner) === controller) warmControllers.delete(owner);
  };
}
