import { RESERVED_HANDLES } from '@beeline/api-contract/phone';
import { CommandRefusalError } from './command-refusal.js';
import { notifyLive } from './postgres-live.js';
import type { SqlDatabase } from './database.js';

export async function renameAgentAddress(
  db: SqlDatabase, agentId: string, handle: string, workspaceId?: string,
): Promise<void> {
  if (RESERVED_HANDLES.has(handle))
    throw new CommandRefusalError(`@${handle} is reserved by Beeline.`, 409);
  // Arrivals take a Workspace lock first. Keep that order, including for a
  // member installed in several Workspaces.
  const workspaces = (await db.query<{ id: string }>(`
    SELECT id FROM workspaces WHERE id=$2 OR id IN (
      SELECT workspace_id FROM workspace_handles WHERE identity_id=$1
    ) ORDER BY id FOR UPDATE`, [agentId, workspaceId ?? null])).rows;
  await db.query('SELECT agent_id FROM agents WHERE agent_id=$1 FOR UPDATE', [agentId]);
  await db.query('SELECT id FROM identities WHERE id=$1 FOR UPDATE', [agentId]);
  const addresses = (await db.query<{ workspace_id: string; handle: string }>(
    'SELECT workspace_id,handle FROM workspace_handles WHERE identity_id=$1 ORDER BY workspace_id', [agentId],
  )).rows;
  const places = [...new Set([...addresses.map(row => row.workspace_id), ...(workspaceId ? [workspaceId] : [])])];
  if (places.some(place => !workspaces.some(row => row.id === place)))
    throw new CommandRefusalError('Agent Workspaces changed. Try again.', 409);
  if (!places.length) throw new CommandRefusalError('Agent has no current Workspace.', 409);
  await db.query(`
    INSERT INTO identity_handle_counters(name,n)
    VALUES(regexp_replace($1,'_[0-9]+$',''),
      CASE WHEN $1 ~ '_[0-9]+$' THEN substring($1 from '([0-9]+)$')::numeric ELSE 1 END)
    ON CONFLICT(name) DO UPDATE SET n=greatest(identity_handle_counters.n,excluded.n)`, [handle]);
  const taken = await db.query(`
    SELECT 1 FROM workspace_handles address WHERE address.workspace_id=ANY($1::uuid[]) AND address.handle=$3 AND address.identity_id<>$2
    UNION ALL SELECT 1 FROM identities WHERE kind='human' AND lower(person_handle)=$3
    LIMIT 1`, [places, agentId, handle]);
  if (taken.rowCount) throw new CommandRefusalError(`@${handle} is already taken in this Workspace.`, 409);
  await db.query(`
    INSERT INTO workspace_handles(workspace_id,identity_id,handle)
    SELECT place,$1,$2 FROM unnest($3::uuid[]) place
    ON CONFLICT(workspace_id,identity_id) DO UPDATE SET handle=excluded.handle
    WHERE workspace_handles.handle IS DISTINCT FROM excluded.handle`, [agentId, handle, places]);
  let renamed = false;
  for (const address of addresses) {
    if (address.handle === handle) continue;
    renamed = true;
    await db.query('SELECT beeline_rewrite_agent_mentions($1,$2,$3,$4)',
      [address.workspace_id, agentId, address.handle, handle]);
  }
  if (renamed) await notifyLive(db, { table: 'identities', operation: 'UPDATE', roomId: '', identityId: agentId });
}
