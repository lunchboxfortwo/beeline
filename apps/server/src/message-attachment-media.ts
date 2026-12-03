import type { SqlDatabase } from './database.js';
import type { LiveHub } from './live.js';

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

/**
 * Raise `version` on every live message that attaches `objectId` and publish
 * an `invalidate` for each, so live readers and watermark replay pick up new
 * preview metadata.
 *
 * Rows are locked by primary key in id order with SKIP LOCKED, so preview
 * workers never wait on each other. A skipped row's holder commits after this
 * object's metadata did, and its update raises `version` through the messages
 * trigger.
 */
export async function bumpMessagesAttachingObject(
  database: SqlDatabase,
  objectId: string,
  live?: LiveHub,
): Promise<void> {
  const { rows } = await database.query<{ id: string; room_id: string }>(
    `UPDATE messages m
     SET version=m.version
     FROM (
       SELECT id FROM messages
       WHERE deleted_at IS NULL
         AND message_attachment_media_ids(attachments) @> ARRAY[$1::text]
       ORDER BY id
       FOR UPDATE SKIP LOCKED
     ) locked
     WHERE m.id=locked.id
     RETURNING m.id, m.room_id::text room_id`,
    [objectId],
  );
  for (const row of rows) {
    live?.publish({ type: 'invalidate', roomId: row.room_id, reason: 'object-preview', messageId: row.id });
  }
}
