import type { SystemEvent } from '@beeline/api-contract/phone';
import type { SqlDatabase } from './database.js';
import { restateSystemLines, systemLine } from './system-line.js';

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
 * name changes; lifecycle outcomes and stored objectives stay historical, and
 * Room reads already show the name in place of the objective.
 */
async function renameCornerOpenings(database: SqlDatabase, cornerId: string, title: string) {
  const rows = (await database.query<{ id: string; card: Record<string, unknown>; system_event: SystemEvent | null }>(
    `SELECT id,card,system_event FROM messages
     WHERE card_type='daemon-fact' AND card->>'cornerId'=$1 AND deleted_at IS NULL`,
    [cornerId],
  )).rows.filter(row => row.card.type === 'corner-open' && row.card.name !== title);
  const card = (row: (typeof rows)[number]) => ({ ...row.card, name: title });
  await restateSystemLines(database, rows.flatMap(row => row.system_event?.object ? [{
    id: row.id,
    card: card(row),
    phrase: { ...row.system_event, object: { ...row.system_event.object, text: title } },
  }] : []));
  // Openings written before the line grammar carry only the card.
  await systemLine(database, { operation: 'update', rows: rows.flatMap(row =>
    row.system_event?.object ? [] : [{ id: row.id, card: card(row) }]) });
}
