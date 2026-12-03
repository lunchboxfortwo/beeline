import type { SqlDatabase } from './database.js';
import type { LiveHub } from './live.js';

/**
 * Bump the messages of up to 100 objects whose preview metadata is new: raise
 * each live attaching message's `version` and publish an `invalidate`, so live
 * readers and watermark replay pick up the preview. Answers true when no
 * object, including ones locked elsewhere, is left pending.
 *
 * Nothing here waits for a lock. A message update also writes its room's
 * `room_coverage` row (statement trigger), so room rows are locked first, and
 * objects, rooms and messages all use SKIP LOCKED. An object this pass could
 * not finish moves behind the other pending objects, so one blocked room does
 * not hold back the rest; it stays pending, across restarts and servers.
 */
export async function flushPendingMessageBumps(database: SqlDatabase, live?: LiveHub): Promise<boolean> {
  const { done, bumped } = (await database.query(
    `WITH pending AS MATERIALIZED (
       SELECT id::text id FROM objects WHERE message_bump_pending_at IS NOT NULL
       ORDER BY message_bump_pending_at, id LIMIT 100 FOR UPDATE SKIP LOCKED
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
     ), touched AS (
       UPDATE objects o SET message_bump_pending_at = CASE
         WHEN EXISTS (SELECT FROM candidate c
           WHERE c.media @> ARRAY[o.id::text] AND c.id NOT IN (SELECT id FROM bumped))
         THEN clock_timestamp() END
       WHERE o.id::text IN (SELECT id FROM pending)
       RETURNING o.message_bump_pending_at
     )
     SELECT (SELECT count(*) FROM objects WHERE message_bump_pending_at IS NOT NULL)
         = (SELECT count(*) FROM touched WHERE message_bump_pending_at IS NULL) done,
       COALESCE((SELECT json_agg(bumped) FROM bumped), '[]') bumped`,
  )).rows[0]!;
  for (const row of bumped) live?.publish({ type: 'invalidate', roomId: row.room_id, reason: 'object-preview', messageId: row.id });
  return done;
}
