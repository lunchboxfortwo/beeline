import { commandGrantEscalations, parseCommandGrantTarget, type CommandGrantRule } from '@beeline/api-contract/agent-grants';
import type { SqlDatabase } from '../database.js';

/**
 * A command a broad approval may cover: it names no secret and no credential
 * file. Those asks always get their own card.
 */
export function broadGrantMayCover(rule: Pick<CommandGrantRule, 'argv' | 'secrets'>): boolean {
  return rule.secrets.length === 0 && !commandGrantEscalations(rule.argv).includes('credential');
}

/**
 * Validates an "Allow on <machine>" decision inside the decision transaction
 * and makes it the one active approval for its agent, requester, machine and
 * workspace. Locks the agent row first, as pairing does, so a re-pair either
 * lands first and is refused here, or revokes this row after it.
 */
export async function prepareMachineGrantDecision(database: SqlDatabase, grantId: string, viewerId: string) {
  const grant = (await database.query<{
    agent_id: string; workspace_id: string; kind: string; target: string; requested_by: string;
    machine_id: string | null; machine_key: string | null; status: string;
    owner_id: string; registered_machine_id: string | null; registered_machine_key: string | null;
  }>(
    `SELECT g.agent_id,g.workspace_id,g.kind,g.target,g.requested_by,g.machine_id,g.machine_key,g.status,
            a.owner_id,a.registered_machine_id,a.registered_machine_key
     FROM agent_grants g JOIN agents a ON a.agent_id=g.agent_id
     WHERE g.id::text=$1 FOR UPDATE OF a`,
    [grantId],
  )).rows[0];
  if (!grant) throw new Error('grant not found');
  if (grant.kind !== 'command') throw new Error('grant decision is invalid: "Allow on this machine" covers commands only');
  // Owner only: the person deciding is the agent owner, and the ask was theirs.
  if (grant.owner_id !== viewerId || grant.requested_by !== viewerId)
    throw new Error('grant decision is invalid: "Allow on this machine" covers only your own requests');
  if (!grant.machine_id || !grant.machine_key || grant.machine_id !== grant.registered_machine_id ||
      grant.machine_key !== grant.registered_machine_key)
    throw new Error('grant decision is invalid: "Allow on this machine" needs the paired machine the request came from');
  let rule: CommandGrantRule;
  try { rule = parseCommandGrantTarget(grant.target); } catch {
    throw new Error('grant decision is invalid: command target is invalid');
  }
  if (!broadGrantMayCover(rule))
    throw new Error('grant decision is invalid: a command that names a secret or credential file needs its own approval');
  // The same eligibility the card showed: the server offered it on this ask.
  const offered = await database.query(
    `SELECT 1 FROM messages card CROSS JOIN LATERAL jsonb_array_elements(card.card->'grants') entry
     WHERE card.card_type='grant-request' AND entry->>'grantId'=$1 AND entry->'allowOnMachine'='true'::jsonb
     LIMIT 1`, [grantId],
  );
  if (!offered.rowCount) throw new Error('grant decision is invalid: "Allow on this machine" was not offered for this request');
  // One approval, one revoke: an earlier machine approval for the same tuple,
  // including one bound to a replaced key, ends as this one starts.
  await database.query(
    `UPDATE agent_grants SET status='revoked',decided_by=$5,decided_at=now()
     WHERE agent_id=$1 AND requested_by=$2 AND machine_id=$3 AND workspace_id=$4
       AND scope='machine' AND status='approved' AND id::text<>$6`,
    [grant.agent_id, grant.requested_by, grant.machine_id, grant.workspace_id, viewerId, grantId],
  );
}

/** Pairing replaced the machine, its key or the owner: earlier machine approvals end. */
export async function revokeReplacedMachineGrants(database: SqlDatabase, agentId: string) {
  await database.query(
    `UPDATE agent_grants g SET status='revoked',decided_at=now()
     FROM agents a WHERE a.agent_id=g.agent_id AND g.agent_id=$1 AND g.scope='machine' AND g.status='approved'
       AND (g.machine_id IS DISTINCT FROM a.registered_machine_id OR g.machine_key IS DISTINCT FROM a.registered_machine_key
         OR g.requested_by<>a.owner_id)`,
    [agentId],
  );
}
