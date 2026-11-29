import { formatSystemLine, type SystemEvent } from '@beeline/api-contract/phone';
import type { SqlDatabase } from './database.js';

/**
 * The one corner-title write, shared by a person renaming a corner and by the
 * corner's agent retitling it once the topic is set.
 */
export async function writeCornerTitle(
  database: SqlDatabase,
  cornerId: string,
  title: string,
) {
  await database.query(`UPDATE rooms SET name=$2,updated_at=now() WHERE id=$1`, [cornerId, title]);
  await renameCornerOpenings(database, cornerId, title);
}

/**
 * Opening lines ("opened ↳name") follow the corner's current name. Only the
 * name changes: lifecycle outcomes stay historical, and an objective is
 * rewritten only where the card stored a copy of the old name.
 */
async function renameCornerOpenings(database: SqlDatabase, cornerId: string, title: string) {
  const openings = await database.query<{ id: string; system_event: SystemEvent | null }>(
    `SELECT id,system_event FROM messages
     WHERE card_type='daemon-fact' AND card->>'cornerId'=$1 AND card->>'type'='corner-open'
       AND deleted_at IS NULL AND card->>'name' IS DISTINCT FROM $2`,
    [cornerId, title],
  );
  for (const opening of openings.rows) {
    const event = opening.system_event?.object
      ? { ...opening.system_event, object: { ...opening.system_event.object, text: title } }
      : opening.system_event;
    await database.query(
      `UPDATE messages SET
         card=card || jsonb_build_object('name',$2::text)
           || CASE WHEN card->>'objective'=card->>'name' THEN jsonb_build_object('objective',$2::text) ELSE '{}'::jsonb END,
         system_event=$3::jsonb,
         text=COALESCE($4,text)
       WHERE id=$1`,
      [opening.id, title, event ? JSON.stringify(event) : null, event?.object ? formatSystemLine(event) : null],
    );
  }
}
