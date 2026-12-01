import { SCHEDULE_RAN_VERB } from '@beeline/api-contract/scheduled-prompts';
import { systemLine } from './system-line.js';
import type { SqlDatabase } from './database.js';

/**
 * Scheduled-prompt lines predate the `kind` beside their verb. They are the one
 * shape a live subscriber can already be waiting on, so they are stamped; older
 * join/corner/check lines get nothing, because no subscriber can want an event
 * that already happened. Idempotent through the `IS NULL` guard.
 */
export async function backfillSystemEventKinds(database: SqlDatabase): Promise<void> {
  const batchSize = 200;
  for (;;) {
    const count = await database.transaction(async db => {
      await db.query("SET LOCAL statement_timeout='10000ms'");
      await db.query("SET LOCAL lock_timeout='500ms'");
      const { rows } = await db.query<{ id: string }>(
        `SELECT id FROM messages WHERE system_event->>'verb'=$1
         AND system_event->>'kind' IS NULL ORDER BY id LIMIT $2 FOR UPDATE`,
        [SCHEDULE_RAN_VERB, batchSize],
      );
      await systemLine(db, { operation: 'update', rows: rows.map(({ id }) => ({ id, eventKind: 'schedule-ran' as const })) });
      return rows.length;
    });
    if (count < batchSize) return;
  }
}
