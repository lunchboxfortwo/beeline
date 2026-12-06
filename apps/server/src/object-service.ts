/**
 * The server-side brain of the `objects` table: uploads, dedupe, finalize and
 * the read facts the media route turns into a 302.
 *
 * Two upload shapes (plan D-decision): artifacts (≤ `ARTIFACT_MAXIMUM_BYTES`)
 * stream through the server with `putObject` and land as `ready` in one step —
 * no pending state, no orphans. Large media mints a presigned POST policy with
 * an exact `content-length-range`; the client uploads directly to storage and
 * then calls `finalizeUpload`, which checks the stored size with one
 * `headObject` before flipping `pending → ready`.
 *
 * Dedupe is per owner+sha256: identical bytes from the same owner resolve onto
 * the existing row and restart its TTL window. A storage-less server (no S3
 * env) refuses every write with a clear error.
 */
import { createHash, randomUUID } from 'node:crypto';
import type {
  CreateUploadInput,
  CreateUploadResult,
  FinalizeUploadInput,
  FinalizeUploadResult,
} from '@beeline/api-contract/daemon';
import {
  ARTIFACT_MAXIMUM_BYTES,
  ARTIFACT_MIME_TYPES,
  type ArtifactMimeType,
} from '@beeline/api-contract/daemon';
import type { AppFile } from './composio-apps.js';
import type { SqlDatabase } from './database.js';
import { ARTIFACT_TTL_HOURS, mediaTtlHours } from './media-ttl.js';
import type { ObjectStorage } from './object-storage.js';
import { RUNNABLE_MIME } from './runnable-artifact.js';
import { artifactByteMetadata } from './artifact-byte-metadata.js';
import {
  contentDisposition,
  signMediaLinkToken,
  verifyMediaLinkToken,
} from './media-link.js';
import type { ObjectPreviewTrigger } from './object-preview-worker.js';

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
/** Rendered artifact MIME types that inert brief re-attachments (`text/plain`) must not downgrade. */
const ACTIVE_ARTIFACT_MIMES = new Set([
  'text/html',
  RUNNABLE_MIME,
  'image/svg+xml',
]);

/** Upload shape (a) — the mime types an artifact may carry. */
export function isArtifactMimeType(mime: string): mime is ArtifactMimeType {
  return (ARTIFACT_MIME_TYPES as readonly string[]).includes(mime);
}

/** Seconds a minted open link stays valid — the same window the storage GET keeps. */
export const MEDIA_LINK_EXPIRY_SECONDS = 600;

export interface UploadArtifactResult {
  objectId: string;
  url: string;
  title: string;
  mimeType: string;
  size: number;
  sha256: string;
}

export type MediaObjectRead =
  | { kind: 'redirect'; location: string }
  | { kind: 'expired'; ttlHours: number }
  | { kind: 'pending' };

export class ObjectService {
  /** Person-upload retention, kept public for diagnostics and tests. */
  readonly ttlHours: number;
  readonly artifactTtlHours: number;
  #previewScheduler?: ObjectPreviewTrigger;

  constructor(
    private readonly database: SqlDatabase,
    private readonly storage: ObjectStorage | undefined,
    private readonly publicOrigin: string,
    /** The large-media ceiling for mint-and-finalize uploads; artifacts are
     *  capped separately and more tightly by `uploadArtifact`. */
    private readonly maximumBytes: number = Number.MAX_SAFE_INTEGER,
    ttlHours: number = mediaTtlHours(),
    artifactTtlHours: number = ARTIFACT_TTL_HOURS,
    previewScheduler?: ObjectPreviewTrigger,
  ) {
    this.ttlHours = ttlHours;
    this.artifactTtlHours = artifactTtlHours;
    this.#previewScheduler = previewScheduler;
  }

  /** Attach or replace the off-critical-path background preview scheduler. */
  setPreviewScheduler(scheduler: ObjectPreviewTrigger | undefined): void {
    this.#previewScheduler = scheduler;
  }

  /**
   * Persist a generated preview image in `objects` under the original uploader's
   * ownership without mutating any existing uploaded object's metadata or
   * shortening its retention window, and without recursively scheduling previews.
   */
  async storePreviewObject(
    ownerId: string,
    bytes: Uint8Array,
    mimeType: 'image/webp',
    title: string,
    sourceKind: 'media' | 'artifact',
  ): Promise<{ objectId: string } | null> {
    const retentionHours = this.#retentionHours(sourceKind);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const storage = this.#requireStorage();
    const existing = await this.database.query<{
      id: string;
      key: string;
      mime: string;
      state: string;
    }>(`SELECT id,key,mime,state FROM objects WHERE owner_id=$1 AND sha256=$2`, [
      ownerId,
      digest,
    ]);
    if (existing.rows[0]) {
      const row = existing.rows[0];
      if (row.state !== 'ready') return null;
      const expired = await this.database.query<{ id: string }>(
        `DELETE FROM object_expirations WHERE id=$1 RETURNING id`,
        [row.id],
      );
      if (expired.rows.length > 0) {
        await storage.putObject(row.key, bytes, row.mime);
      }
      await this.database.query(
        `UPDATE objects
         SET expires_at=GREATEST(expires_at, now()+($2 || ' hours')::interval)
         WHERE id=$1`,
        [row.id, String(retentionHours)],
      );
      return { objectId: row.id };
    }
    const key = `preview/${ownerId}/${digest}`;
    await storage.putObject(key, bytes, mimeType);
    const id = randomUUID();
    const stored = await this.database.query<{
      id: string;
      key: string;
      mime: string;
      state: string;
    }>(
      `INSERT INTO objects(id,owner_id,kind,key,mime,title,size,sha256,state,expires_at)
       VALUES ($1,$2,'media',$3,$4,$5,$6,$7,'ready',now()+($8 || ' hours')::interval)
       ON CONFLICT(owner_id,sha256) DO UPDATE SET
         expires_at=GREATEST(objects.expires_at, EXCLUDED.expires_at)
       RETURNING id,key,mime,state`,
      [id, ownerId, key, mimeType, title.slice(0, 200), bytes.length, digest, String(retentionHours)],
    );
    const row = stored.rows[0];
    if (!row || row.state !== 'ready') return null;
    const expired = await this.database.query<{ id: string }>(
      `DELETE FROM object_expirations WHERE id=$1 RETURNING id`,
      [row.id],
    );
    if (expired.rows.length > 0 && row.key !== key) {
      await storage.putObject(row.key, bytes, row.mime);
    }
    return { objectId: row.id };
  }

  #retentionHours(kind: 'media' | 'artifact'): number {
    return kind === 'artifact' ? this.artifactTtlHours : this.ttlHours;
  }

  #requireStorage(): ObjectStorage {
    if (!this.storage) throw new Error('object storage is not configured');
    return this.storage;
  }

  /** Delete bytes while the account's object rows are still durable. A failed
   * delete aborts account deletion, so its next attempt can retry the key. */
  async deleteOwnedBytes(ownerIds: string[], database: SqlDatabase): Promise<void> {
    const keys = await database.query<{ key: string }>(
      `SELECT key FROM objects WHERE owner_id=ANY($1) ORDER BY key FOR UPDATE`,
      [ownerIds],
    );
    if (!keys.rows.length) return;
    const storage = this.#requireStorage();
    for (let offset = 0; offset < keys.rows.length; offset += 8) {
      const results = await Promise.allSettled(
        keys.rows.slice(offset, offset + 8).map((row) => storage.deleteObject(row.key)),
      );
      const failed = results.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    }
  }

  /**
   * Pass-through artifact upload: validate, stream to storage, write the row
   * as `ready` in one step. Identical bytes from the same owner restart the
   * existing row's TTL window and return it, exactly like a person file share.
   */
  async uploadArtifact(
    agentId: string,
    bytes: Uint8Array,
    mimeType: string,
    title: string,
    database: SqlDatabase = this.database,
  ): Promise<UploadArtifactResult> {
    if (!isArtifactMimeType(mimeType))
      throw new Error(`artifact mime must be one of ${ARTIFACT_MIME_TYPES.join(', ')}`);
    if (!bytes.length || bytes.length > ARTIFACT_MAXIMUM_BYTES)
      throw new Error(`artifact size must be between 1 and ${ARTIFACT_MAXIMUM_BYTES} bytes`);
    if (!title.trim()) throw new Error('artifact title is required');
    const metadata = artifactByteMetadata(bytes, mimeType, title);
    const result = await this.#putReadyObject(agentId, bytes, metadata.mimeType, metadata.title, 'artifact', database);
    this.#schedulePreview({
      objectId: result.objectId,
      ownerId: agentId,
      mimeType: result.mimeType,
      title: result.title,
      kind: 'artifact',
    }, database.inTransaction === true);
    return result;
  }

  /**
   * Person Room/corner file share: the same Tigris pass-through as artifacts,
   * any mime, capped at the media ceiling. Filename is stored as the title
   * so the card and capability link have a name.
   */
  async uploadSharedFile(
    ownerId: string,
    bytes: Uint8Array,
    mimeType: string,
    name: string,
  ): Promise<UploadArtifactResult> {
    if (!mimeType || mimeType.length > 255) throw new Error('upload mimeType is invalid');
    if (!bytes.length || bytes.length > this.maximumBytes)
      throw new Error(`upload size must be between 1 and ${this.maximumBytes} bytes`);
    const title = name.trim() || 'upload';
    const result = await this.#putReadyObject(ownerId, bytes, mimeType, title.slice(0, 200), 'media');
    this.#schedulePreview({
      objectId: result.objectId,
      ownerId,
      mimeType: result.mimeType,
      title: result.title,
      kind: 'media',
    }, false);
    return result;
  }

  #schedulePreview(
    job: {
      objectId: string;
      ownerId: string;
      mimeType: string;
      title: string;
      kind: 'media' | 'artifact';
    },
    inTransaction: boolean,
  ): void {
    if (inTransaction) return;
    this.#previewScheduler?.schedule(job);
  }

  /**
   * Bytes this owner uploaded, for the avatar promotion path. Missing or
   * pending objects return undefined so the caller can say "choose again".
   */
  async readOwnedBytes(
    ownerId: string,
    objectId: string,
    database: SqlDatabase = this.database,
  ): Promise<Uint8Array | undefined> {
    const row = (
      await database.query<{ key: string }>(
        `SELECT key FROM objects WHERE id=$1 AND owner_id=$2 AND state='ready'`,
        [objectId, ownerId],
      )
    ).rows[0];
    if (!row) return undefined;
    const bytes = await this.#requireStorage().getObject(row.key);
    return bytes ?? undefined;
  }

  /** A ready object's bytes, for a caller whose message read already authorized it. */
  async readReadyBytes(objectId: string): Promise<Uint8Array | undefined> {
    const row = (
      await this.database.query<{ key: string }>(
        `SELECT key FROM objects WHERE id=$1 AND state='ready'`,
        [objectId],
      )
    ).rows[0];
    if (!row) return undefined;
    return (await this.#requireStorage().getObject(row.key)) ?? undefined;
  }

  /**
   * A ready object this Room can see, for an app tool upload: attached to a
   * message in the Room, or queued there by this agent's `post_artifact`. An
   * object anywhere else answers undefined, the same as a missing one.
   */
  async readRoomObject(
    roomId: string,
    agentId: string,
    objectId: string,
    database: SqlDatabase = this.database,
  ): Promise<AppFile | undefined> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(objectId))
      return undefined;
    const row = (
      await database.query<{ key: string; mime: string; title: string | null; size: string }>(
        `SELECT o.key,o.mime,o.title,o.size FROM objects o
         WHERE o.id=$1::uuid AND o.state='ready' AND o.expires_at>now() AND (
           EXISTS (SELECT 1 FROM messages m CROSS JOIN LATERAL jsonb_array_elements(m.attachments) a
                   WHERE m.room_id=$2::uuid AND a->>'url' LIKE '%/v1/media/' || $1)
           OR EXISTS (SELECT 1 FROM agent_pending_attachments p
                      WHERE p.room_id=$2::uuid AND p.agent_id=$3 AND p.url LIKE '%/v1/media/' || $1))`,
        [objectId.toLowerCase(), roomId, agentId],
      )
    ).rows[0];
    if (!row) return undefined;
    const storage = this.#requireStorage();
    return {
      url: `${this.publicOrigin}/v1/media/${objectId.toLowerCase()}`,
      name: row.title ?? 'file',
      mimeType: row.mime,
      size: Number(row.size),
      read: async () => {
        const bytes = await storage.getObject(row.key);
        if (!bytes) throw new Error('Room file is no longer stored');
        return bytes;
      },
    };
  }

  async #putReadyObject(
    ownerId: string,
    bytes: Uint8Array,
    mimeType: string,
    title: string,
    kind: 'media' | 'artifact',
    database: SqlDatabase = this.database,
    retentionHoursOverride?: number,
  ): Promise<UploadArtifactResult> {
    const retentionHours = retentionHoursOverride ?? this.#retentionHours(kind);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const existing = await database.query<{
      id: string;
      kind: string;
      mime: string;
      title: string | null;
      size: string;
    }>(`SELECT id,kind,mime,title,size FROM objects WHERE owner_id=$1 AND sha256=$2`, [
      ownerId,
      digest,
    ]);
    if (existing.rows[0]) {
      // Same bytes again is an upload: restart the TTL window and clear any
      // tombstone so the read path's invariant holds. Keep active HTML/game/SVG
      // artifacts from being downgraded by inert brief text/plain re-uploads,
      // and clear stale preview metadata whenever MIME changes.
      const preserveActiveMime =
        existing.rows[0].kind === 'artifact' &&
        ACTIVE_ARTIFACT_MIMES.has(existing.rows[0].mime) &&
        mimeType === 'text/plain';
      const nextMime = preserveActiveMime ? existing.rows[0].mime : mimeType;
      const nextKind = preserveActiveMime ? existing.rows[0].kind : kind;
      await database.query(
        `UPDATE objects
         SET expires_at=now()+($2 || ' hours')::interval,
             title=$3,
             mime=$4,
             kind=$5,
             preview_object_id=CASE WHEN mime IS DISTINCT FROM $4 THEN NULL ELSE preview_object_id END,
             thumbhash=CASE WHEN mime IS DISTINCT FROM $4 THEN NULL ELSE thumbhash END,
             width=CASE WHEN mime IS DISTINCT FROM $4 THEN NULL ELSE width END,
             height=CASE WHEN mime IS DISTINCT FROM $4 THEN NULL ELSE height END,
             preview_failed_at=CASE WHEN mime IS DISTINCT FROM $4 THEN NULL ELSE preview_failed_at END
         WHERE id=$1`,
        [existing.rows[0].id, String(retentionHours), title, nextMime, nextKind],
      );
      await database.query(`DELETE FROM object_expirations WHERE id=$1`, [
        existing.rows[0].id,
      ]);
      return this.#result({ ...existing.rows[0], title, mime: nextMime, kind: nextKind }, ownerId, digest);
    }
    const storage = this.#requireStorage();
    const key = `${kind}/${ownerId}/${digest}`;
    await storage.putObject(key, bytes, mimeType);
    const id = randomUUID();
    const stored = await database.query<{
      id: string;
      kind: string;
      mime: string;
      title: string | null;
      size: string;
    }>(
      `INSERT INTO objects(id,owner_id,kind,key,mime,title,size,sha256,state,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'ready',now()+($9 || ' hours')::interval)
       ON CONFLICT(owner_id,sha256) DO UPDATE SET
         expires_at=EXCLUDED.expires_at,
         title=EXCLUDED.title,
         mime=CASE
           WHEN objects.kind='artifact'
             AND objects.mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml')
             AND EXCLUDED.mime='text/plain'
           THEN objects.mime
           ELSE EXCLUDED.mime
         END,
         kind=CASE
           WHEN objects.kind='artifact'
             AND objects.mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml')
             AND EXCLUDED.mime='text/plain'
           THEN objects.kind
           ELSE EXCLUDED.kind
         END,
         preview_object_id=CASE
           WHEN objects.mime IS DISTINCT FROM (
             CASE
               WHEN objects.kind='artifact'
                 AND objects.mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml')
                 AND EXCLUDED.mime='text/plain'
               THEN objects.mime
               ELSE EXCLUDED.mime
             END
           ) THEN NULL ELSE objects.preview_object_id END,
         thumbhash=CASE
           WHEN objects.mime IS DISTINCT FROM (
             CASE
               WHEN objects.kind='artifact'
                 AND objects.mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml')
                 AND EXCLUDED.mime='text/plain'
               THEN objects.mime
               ELSE EXCLUDED.mime
             END
           ) THEN NULL ELSE objects.thumbhash END,
         width=CASE
           WHEN objects.mime IS DISTINCT FROM (
             CASE
               WHEN objects.kind='artifact'
                 AND objects.mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml')
                 AND EXCLUDED.mime='text/plain'
               THEN objects.mime
               ELSE EXCLUDED.mime
             END
           ) THEN NULL ELSE objects.width END,
         height=CASE
           WHEN objects.mime IS DISTINCT FROM (
             CASE
               WHEN objects.kind='artifact'
                 AND objects.mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml')
                 AND EXCLUDED.mime='text/plain'
               THEN objects.mime
               ELSE EXCLUDED.mime
             END
           ) THEN NULL ELSE objects.height END,
         preview_failed_at=CASE
           WHEN objects.mime IS DISTINCT FROM (
             CASE
               WHEN objects.kind='artifact'
                 AND objects.mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml')
                 AND EXCLUDED.mime='text/plain'
               THEN objects.mime
               ELSE EXCLUDED.mime
             END
           ) THEN NULL ELSE objects.preview_failed_at END
       RETURNING id,kind,mime,title,size`,
      [id, ownerId, kind, key, mimeType, title, bytes.length, digest, String(retentionHours)],
    );
    await database.query(`DELETE FROM object_expirations WHERE id=$1`, [stored.rows[0]!.id]);
    return this.#result(stored.rows[0]!, ownerId, digest);
  }

  #result(
    row: { id: string; kind: string; mime: string; title: string | null; size: string },
    _ownerId: string,
    digest: string,
  ): UploadArtifactResult {
    return {
      objectId: row.id,
      url: `${this.publicOrigin}/v1/media/${row.id}`,
      title: row.title ?? 'artifact',
      mimeType: row.mime,
      size: Number(row.size),
      sha256: digest,
    };
  }

  /**
   * Upload shape (b): mint the presigned POST policy, record the pending row.
   * Dedupe on owner+sha256 returns the existing object with no upload field.
   */
  async createUpload(agentId: string, input: CreateUploadInput): Promise<CreateUploadResult> {
    if (input.kind !== 'media' && input.kind !== 'artifact')
      throw new Error("upload kind must be 'media' or 'artifact'");
    if (!input.mimeType || input.mimeType.length > 255)
      throw new Error('upload mimeType is invalid');
    if (
      !Number.isSafeInteger(input.size) ||
      input.size <= 0 ||
      input.size > this.maximumBytes
    )
      throw new Error(`upload size must be between 1 and ${this.maximumBytes} bytes`);
    if (!SHA256_PATTERN.test(input.sha256)) throw new Error('upload sha256 is not a hex digest');
    const digest = input.sha256.toLowerCase();
    const retentionHours = this.#retentionHours(input.kind);
    const existing = await this.database.query<{ id: string; state: string }>(
      `SELECT id,state FROM objects WHERE owner_id=$1 AND sha256=$2`,
      [agentId, digest],
    );
    const canonicalUrl = (id: string) => `${this.publicOrigin}/v1/media/${id}`;
    if (existing.rows[0]?.state === 'ready') {
      await this.database.query(
        `UPDATE objects SET expires_at=now()+($2 || ' hours')::interval,kind=$3 WHERE id=$1`,
        [existing.rows[0].id, String(retentionHours), input.kind],
      );
      await this.database.query(`DELETE FROM object_expirations WHERE id=$1`, [
        existing.rows[0].id,
      ]);
      return {
        objectId: existing.rows[0].id,
        deduped: true,
        url: canonicalUrl(existing.rows[0].id),
        expiresAt: Date.now() + retentionHours * 3_600_000,
      };
    }
    const key = `${input.kind}/${agentId}/${digest}`;
    const storage = this.#requireStorage();
    const upload = await storage.presignPost(key, {
      contentType: input.mimeType,
      size: input.size,
    });
    const expiresAt = Date.now() + retentionHours * 3_600_000;
    const objectId =
      existing.rows[0]?.id ??
      (
        await this.database.query<{ id: string }>(
          `INSERT INTO objects(id,owner_id,kind,key,mime,title,size,sha256,state,expires_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',now()+($9 || ' hours')::interval)
           ON CONFLICT(owner_id,sha256) DO UPDATE SET
             kind=EXCLUDED.kind,key=EXCLUDED.key,mime=EXCLUDED.mime,title=EXCLUDED.title,
             expires_at=EXCLUDED.expires_at,
             preview_object_id=CASE WHEN objects.mime IS DISTINCT FROM EXCLUDED.mime THEN NULL ELSE objects.preview_object_id END,
             thumbhash=CASE WHEN objects.mime IS DISTINCT FROM EXCLUDED.mime THEN NULL ELSE objects.thumbhash END,
             width=CASE WHEN objects.mime IS DISTINCT FROM EXCLUDED.mime THEN NULL ELSE objects.width END,
             height=CASE WHEN objects.mime IS DISTINCT FROM EXCLUDED.mime THEN NULL ELSE objects.height END,
             preview_failed_at=CASE WHEN objects.mime IS DISTINCT FROM EXCLUDED.mime THEN NULL ELSE objects.preview_failed_at END
           RETURNING id`,
          [
            randomUUID(),
            agentId,
            input.kind,
            key,
            input.mimeType,
            input.title ?? null,
            input.size,
            digest,
            String(retentionHours),
          ],
        )
      ).rows[0]!.id;
    return { objectId, deduped: false, url: canonicalUrl(objectId), upload, expiresAt };
  }

  /**
   * One `headObject`, one size comparison, then the flip. Anything else stays
   * pending with a reason until an explicit operation changes it.
   */
  async finalizeUpload(
    agentId: string,
    input: FinalizeUploadInput,
  ): Promise<FinalizeUploadResult> {
    const row = (
      await this.database.query<{
        id: string;
        key: string;
        kind: 'media' | 'artifact';
        mime: string;
        title: string | null;
        size: string;
        state: string;
      }>(
        `SELECT id,key,kind,mime,title,size,state FROM objects WHERE id=$1 AND owner_id=$2`,
        [input.objectId, agentId],
      )
    ).rows[0];
    if (!row) throw new Error('object not found');
    if (row.state === 'ready') return { state: 'ready' };
    const head = await this.#requireStorage().headObject(row.key);
    if (!head) return { state: 'pending', reason: 'not-found' };
    if (head.size !== Number(row.size)) return { state: 'pending', reason: 'size-mismatch' };
    await this.database.transaction(async (database) => {
      const retentionHours = this.#retentionHours(row.kind);
      await database.query(
        `UPDATE objects SET state='ready',expires_at=now()+($2 || ' hours')::interval WHERE id=$1`,
        [row.id, String(retentionHours)],
      );
      await database.query(`DELETE FROM object_expirations WHERE id=$1`, [row.id]);
    });
    this.#schedulePreview({
      objectId: row.id,
      ownerId: agentId,
      mimeType: row.mime,
      title: row.title ?? 'upload',
      kind: row.kind,
    }, false);
    return { state: 'ready' };
  }

  /**
   * The object branch of the media read: a ready object becomes a 10-minute
   * signed GET with the disposition inside the signature; a swept object is an
   * expired fact; a pending one never existed for readers.
   */
  async readMediaObject(mediaId: string): Promise<MediaObjectRead | undefined> {
    // The tombstone is the fact, not the absence of a row: a swept object
    // answers expired whether or not its row still exists.
    const expired = await this.database.query<{ retention_hours: number }>(
      `SELECT retention_hours FROM object_expirations WHERE id=$1`,
      [mediaId],
    );
    if (expired.rows[0])
      return { kind: 'expired', ttlHours: Number(expired.rows[0].retention_hours) };
    const row = (
      await this.database.query<{ key: string; state: string; mime: string }>(
        `SELECT key,state,mime FROM objects WHERE id=$1`,
        [mediaId],
      )
    ).rows[0];
    if (!row) return undefined;
    if (row.state !== 'ready') return { kind: 'pending' };
    const location = await this.#requireStorage().presignGet(row.key, {
      expiresIn: 600,
      responseContentType: row.mime === RUNNABLE_MIME ? 'text/plain' : row.mime,
    });
    return { kind: 'redirect', location };
  }

  /**
   * The `open in browser` link: a short-lived capability URL on OUR origin —
   * `/v1/media/<id>/open?expires=…&token=…` — minted at tap time because a
   * browser has no bearer token for `/v1/media/<id>`. The token is an HMAC
   * over the object id and expiry (see `media-link.ts`), so raw storage hosts
   * never appear in a shareable link; `openMediaLink` redeems it. Only stored
   * objects have a link; a missing or pending id answers undefined.
   */
  async runnableLink(mediaId: string, origin: string): Promise<{ url: string; expiresIn: number } | undefined> {
    const row = (await this.database.query<{ mime: string }>('SELECT mime FROM objects WHERE id=$1', [mediaId])).rows[0];
    if (row?.mime !== RUNNABLE_MIME) return undefined;
    const link = await this.mediaLink(mediaId);
    if (!link) return undefined;
    const capability = new URL(link.url);
    return { ...link, url: `${origin}/play/${mediaId}${capability.search}` };
  }

  async openRunnableArtifact(mediaId: string, expires: number, token: string): Promise<Uint8Array | undefined> {
    // Reuse media capability verification and expiry/tombstone checks. Neither
    // a caller-supplied URL nor an application session reaches the game host.
    const access = await this.openMediaLink(mediaId, expires, token);
    if (access.kind !== 'redirect') return undefined;
    const row = (await this.database.query<{ key: string; mime: string }>('SELECT key,mime FROM objects WHERE id=$1', [mediaId])).rows[0];
    if (row?.mime !== RUNNABLE_MIME) return undefined;
    return (await this.#requireStorage().getObject(row.key)) ?? undefined;
  }

  async mediaLink(mediaId: string): Promise<{ url: string; expiresIn: number } | undefined> {
    const row = (
      await this.database.query<{ key: string; mime: string; title: string | null; state: string }>(
        `SELECT key,mime,title,state FROM objects WHERE id=$1`,
        [mediaId],
      )
    ).rows[0];
    if (!row || row.state !== 'ready') return undefined;
    const expiresIn = MEDIA_LINK_EXPIRY_SECONDS;
    const expires = Math.floor(Date.now() / 1000) + expiresIn;
    const token = signMediaLinkToken(mediaId, expires);
    if (!token) throw new Error('media link signing key is not configured');
    return {
      url: `${this.publicOrigin}/v1/media/${mediaId}/open?expires=${expires}&token=${token}`,
      expiresIn,
    };
  }

  /**
   * Redeem an open link: verify the capability token and its expiry, then
   * re-mint the storage GET with the disposition inside the signature. The
   * same read facts as `readMediaObject` — tombstone wins, pending never
   * existed for readers — plus an `invalid` verdict for a bad or stale token.
   */
  async openMediaLink(
    mediaId: string,
    expires: number,
    token: string,
  ): Promise<
    | { kind: 'redirect'; location: string }
    | { kind: 'expired' }
    | { kind: 'pending' }
    | { kind: 'invalid' }
    | { kind: 'missing' }
  > {
    if (
      !Number.isSafeInteger(expires) ||
      !/^[0-9a-f]{64}$/.test(token) ||
      expires * 1000 < Date.now()
    ) {
      return { kind: 'invalid' };
    }
    if (!verifyMediaLinkToken(mediaId, expires, token)) return { kind: 'invalid' };
    const expired = await this.database.query(`SELECT 1 FROM object_expirations WHERE id=$1`, [
      mediaId,
    ]);
    if (expired.rows.length) return { kind: 'expired' };
    const row = (
      await this.database.query<{ key: string; mime: string; title: string | null; state: string }>(
        `SELECT key,mime,title,state FROM objects WHERE id=$1`,
        [mediaId],
      )
    ).rows[0];
    if (!row) return { kind: 'missing' };
    if (row.state !== 'ready') return { kind: 'pending' };
    const location = await this.#requireStorage().presignGet(row.key, {
      expiresIn: MEDIA_LINK_EXPIRY_SECONDS,
      responseContentDisposition: contentDisposition(row.title, row.mime),
      responseContentType: row.mime === RUNNABLE_MIME ? 'text/plain' : row.mime,
    });
    return { kind: 'redirect', location };
  }
}
