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
-- Set with an object's preview metadata; cleared once every message attaching
-- it has been bumped. A constant default adds the column without a rewrite.
ALTER TABLE objects ADD COLUMN IF NOT EXISTS message_bump_pending boolean NOT NULL DEFAULT false;
CREATE INDEX CONCURRENTLY objects_message_bump_pending_idx ON objects(id) WHERE message_bump_pending;
`;

/**
 * Bump the messages of up to 100 objects whose preview metadata is new: raise
 * each live attaching message's `version` and publish an `invalidate`, so live
 * readers and watermark replay pick up the preview. An object's pending flag
 * clears once all its messages are bumped. Answers true when none are left.
 *
 * Nothing here waits for a lock. A message update also writes its room's
 * `room_coverage` row (statement trigger), so room rows are locked first, and
 * objects, rooms and messages all use SKIP LOCKED. Whatever is skipped stays
 * pending for the caller's next pass, across restarts and servers.
 */
export async function flushPendingMessageBumps(database: SqlDatabase, live?: LiveHub): Promise<boolean> {
  const { rows } = await database.query<{ remaining: number; id: string | null; room_id: string }>(
    `WITH pending AS MATERIALIZED (
       SELECT id::text id FROM objects WHERE message_bump_pending
       ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED
     ), candidate AS MATERIALIZED (
       SELECT id, room_id, message_attachment_media_ids(attachments) media FROM messages
       WHERE deleted_at IS NULL
         AND message_attachment_media_ids(attachments) && ARRAY(SELECT id FROM pending)
     ), free_room AS (
       SELECT room_id FROM room_coverage
       WHERE room_id IN (SELECT room_id FROM candidate)
       FOR UPDATE SKIP LOCKED
     ), locked AS (
       SELECT m.id FROM messages m
       WHERE m.id IN (SELECT id FROM candidate) AND m.deleted_at IS NULL
         AND (m.room_id IN (SELECT room_id FROM free_room)
           OR NOT EXISTS (SELECT FROM room_coverage c WHERE c.room_id=m.room_id))
       ORDER BY m.id
       FOR UPDATE OF m SKIP LOCKED
     ), bumped AS (
       UPDATE messages m SET version=m.version FROM locked WHERE m.id=locked.id
       RETURNING m.id, m.room_id::text room_id
     ), cleared AS (
       UPDATE objects o SET message_bump_pending=false
       WHERE o.id::text IN (SELECT id FROM pending)
         AND NOT EXISTS (SELECT FROM candidate c
           WHERE c.media @> ARRAY[o.id::text] AND c.id NOT IN (SELECT id FROM bumped))
       RETURNING o.id
     )
     SELECT CASE WHEN (SELECT count(*) FROM pending) = 100 THEN 1
       ELSE (SELECT count(*) FROM pending) - (SELECT count(*) FROM cleared) END::int remaining,
       bumped.*
     FROM (SELECT) one LEFT JOIN bumped ON true`,
  );
  for (const row of rows) {
    if (row.id) live?.publish({ type: 'invalidate', roomId: row.room_id, reason: 'object-preview', messageId: row.id });
  }
  return rows[0]!.remaining === 0;
}
