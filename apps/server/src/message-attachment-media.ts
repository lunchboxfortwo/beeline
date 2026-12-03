import type { SqlDatabase } from './database.js';

/**
 * Messages store attachments as URLs only (`<origin>/v1/media/<objectId>` or
 * `/v1/media/<objectId>`). The function pulls the object ids out of those URLs
 * so a GIN index can answer "which messages attach this object" without
 * scanning every message. It matches the same URLs as
 * `url LIKE '%/v1/media/' || objectId` for uuid object ids.
 */
export const MESSAGE_ATTACHMENT_MEDIA_SCHEMA = `
CREATE OR REPLACE FUNCTION message_attachment_media_ids(attachments jsonb)
RETURNS text[] LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $media_ids$
  SELECT COALESCE(array_agg(media.id), '{}'::text[])
  FROM (
    SELECT substring(item->>'url' FROM '/v1/media/([0-9A-Fa-f-]{36})$') AS id
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(attachments)='array' THEN attachments ELSE '[]'::jsonb END
    ) item
  ) media
  WHERE media.id IS NOT NULL
$media_ids$;
CREATE INDEX CONCURRENTLY messages_attachment_media_idx
  ON messages USING GIN (message_attachment_media_ids(attachments))
  WHERE deleted_at IS NULL;
`;

export type BumpedMessage = { id: string; room_id: string };

/** How long to wait before the single retry of rows another writer held. */
const LOCKED_RETRY_MS = 100;

/**
 * Raise `version` on every live message that attaches `objectId`, so live
 * readers and watermark replay pick up new preview metadata.
 *
 * Rows are locked by primary key in id order with SKIP LOCKED, so two preview
 * workers never wait on each other. A row skipped twice is being updated by
 * another writer; its update raises `version` through the messages trigger
 * after this object's metadata has committed.
 */
export async function bumpMessagesAttachingObject(
  database: SqlDatabase,
  objectId: string,
  retryDelayMs = LOCKED_RETRY_MS,
): Promise<BumpedMessage[]> {
  const candidates = (
    await database.query<{ id: string }>(
      `SELECT id FROM messages
       WHERE deleted_at IS NULL
         AND message_attachment_media_ids(attachments) @> ARRAY[$1::text]`,
      [objectId],
    )
  ).rows.map((row) => row.id);
  if (candidates.length === 0) return [];
  const bumpLocked = async (ids: readonly string[]) =>
    (
      await database.query<BumpedMessage>(
        `UPDATE messages m
         SET version=m.version
         FROM (
           SELECT id FROM messages
           WHERE id = ANY($1::text[]) AND deleted_at IS NULL
           ORDER BY id
           FOR UPDATE SKIP LOCKED
         ) locked
         WHERE m.id=locked.id
         RETURNING m.id, m.room_id::text room_id`,
        [ids],
      )
    ).rows;
  const bumped = await bumpLocked(candidates);
  if (bumped.length === candidates.length) return bumped;
  const done = new Set(bumped.map((row) => row.id));
  const skipped = candidates.filter((id) => !done.has(id));
  await new Promise<void>((resolve) => setTimeout(resolve, retryDelayMs));
  return [...bumped, ...(await bumpLocked(skipped))];
}
