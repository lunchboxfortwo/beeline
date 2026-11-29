import type { SystemEvent } from '@beeline/api-contract/phone';
import type { SqlDatabase } from './database.js';
import { composeSystemLine, systemLine } from './system-line.js';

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

type OpeningRow = { id: string; card: Record<string, unknown>; system_event: SystemEvent | null };

/** The rows Room reads project as openings (`phoneDecorateCornerOpenCards`),
 * including legacy openings an older server settled into completion cards. */
function isOpening(row: OpeningRow): boolean {
  return row.card.type === 'corner-open' || (row.card.type === 'corner-complete' &&
    (row.system_event?.kind === 'corner-opened' || Boolean(row.card.sourceMessageId)));
}

/**
 * Opening lines ("opened ↳name") follow the corner's current name. Only the
 * name changes: the stored opener label, lifecycle outcome and objective stay
 * historical, and Room reads already show the name in place of the objective.
 */
async function renameCornerOpenings(database: SqlDatabase, cornerId: string, title: string) {
  const rows = (await database.query<OpeningRow>(
    `SELECT id,card,system_event FROM messages
     WHERE card_type='daemon-fact' AND card->>'cornerId'=$1 AND deleted_at IS NULL`,
    [cornerId],
  )).rows.filter(row => isOpening(row) && row.card.name !== title);
  await systemLine(database, { operation: 'update', rows: rows.map(row => {
    const card = { ...row.card, name: title };
    // Openings written before the line grammar carry only the card.
    if (!row.system_event?.object) return { id: row.id, card };
    // Compose from the stored event so the opener keeps the label it had.
    const line = composeSystemLine({ ...row.system_event, object: { ...row.system_event.object, text: title } });
    return { id: row.id, card, text: line.text, event: line.event };
  }) });
}
