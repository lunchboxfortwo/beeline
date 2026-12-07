import { authorizeCommandOutput, type CommandRow } from './agent-command.js';
import type { SqlDatabase } from './database.js';
import { resourceReadAuthority } from './resource-requester.js';

/** Capture only the command verified at save time, including command-only roots.
 * A worker's current owner or an event payload never supplies missing provenance. */
export async function verifiedScheduleCommand(
  db: SqlDatabase, roomId: string, agentId: string, requestId: unknown,
): Promise<CommandRow | undefined> {
  if (typeof requestId !== 'string') return undefined;
  const command = await authorizeCommandOutput(db, roomId, agentId, requestId);
  const authority = await resourceReadAuthority(db, command);
  if (!authority || (!authority.source.message_backed && !authority.source.agent_order)) return undefined;
  const human = await db.query(`SELECT 1 FROM identities WHERE id=$1 AND kind='human' AND NOT hidden_from_roster`,
    [authority.requester_identity_id]);
  return human.rowCount ? command : undefined;
}

/** Definition-owned provenance, scoped to its original agent and place. */
export async function savedScheduleCommand(
  db: SqlDatabase, commandId: string | null | undefined, roomId: string, agentId: string,
): Promise<CommandRow | undefined> {
  if (!commandId) return undefined;
  return (await db.query<CommandRow>(
    'SELECT * FROM agent_commands WHERE id=$1 AND room_id=$2 AND agent_id=$3',
    [commandId, roomId, agentId],
  )).rows[0];
}

/**
 * Records on a queued schedule or subscription wake the saved command it was
 * verified against, so "Allow on <machine>" can trust the wake after its
 * definition is edited or deleted (a final one-shot run deletes it).
 */
export async function recordSavedWakeCommand(db: SqlDatabase, wake: Pick<CommandRow, 'id'> | undefined,
  saved: Pick<CommandRow, 'id'> | undefined): Promise<void> {
  if (!wake || !saved) return;
  await db.query(
    `UPDATE agent_commands SET wake_context=COALESCE(wake_context,'{}'::jsonb)||jsonb_build_object('savedRequesterCommandId',$2::text)
     WHERE id=$1 AND parent_command_id=$2`,
    [wake.id, saved.id],
  );
}
