import { commandGrantEscalations, commandGrantMatches, grantScriptKey, parseCommandGrantTarget, type CommandGrantRule, type CommandGrantScript } from '@beeline/api-contract/agent-grants';
import type { AgentGrantListResult } from '@beeline/api-contract/agent-grant-views';
import type { SqlDatabase } from '../database.js';
import { resourceRequester } from '../resource-requester.js';
import type { DaemonContext } from './context.js';
import type { CommandRow } from '../agent-command.js';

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
  // One approval, one revoke: an earlier approval for the same tuple bound to
  // a replaced key ends here. One on the current key stays the active row, so
  // its ID (and any Revoke already showing it) stays valid; this request
  // converges onto it and is recorded as superseded.
  await database.query(
    `UPDATE agent_grants SET status='revoked',decided_by=$5,decided_at=now()
     WHERE agent_id=$1 AND requested_by=$2 AND machine_id=$3 AND workspace_id=$4
       AND scope='machine' AND status='approved' AND id::text<>$6 AND machine_key IS DISTINCT FROM $7`,
    [grant.agent_id, grant.requested_by, grant.machine_id, grant.workspace_id, viewerId, grantId, grant.machine_key],
  );
  return (await database.query<{ id: string }>(
    `SELECT id::text FROM agent_grants WHERE agent_id=$1 AND requested_by=$2 AND machine_id=$3 AND workspace_id=$4
       AND scope='machine' AND status='approved' AND superseded_at IS NULL AND id::text<>$5 LIMIT 1`,
    [grant.agent_id, grant.requested_by, grant.machine_id, grant.workspace_id, grantId],
  )).rows[0]?.id;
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

/**
 * The agent owner's ID when this turn is provably the owner's own request,
 * else undefined. Only then may an "Allow on <machine>" approval be offered
 * or matched.
 *
 * The turn's stored root decides, never the event sender or the current
 * owner alone: the root must be a message a person wrote (an agent-ordered or
 * command-only root has no person behind it), in this workspace, and that
 * person must be the agent's owner. Delegated turns, schedules and GitHub
 * wakes carry the saved root of the person's command, so they inherit it. A
 * saved run whose latest gate another person answered resolves to that
 * person (`grantRequester`), and gets no match.
 */
export async function daemonMachineGrantRequester(ctx: DaemonContext, agentId: string, roomId: string,
  grantRequesterId: string): Promise<string | undefined> {
  const command = ctx.authorizedCommand && await wakeSavedCommand(ctx.database, ctx.authorizedCommand);
  if (!command) return undefined;
  const resolved = await resourceRequester(ctx.database, command, { includeDeletedMessage: true });
  if (!resolved || !resolved.source.message_backed || resolved.source.agent_order) return undefined;
  if (resolved.requester.kind !== 'human' || resolved.requester.id !== grantRequesterId) return undefined;
  const owner = (await ctx.database.query<{ owner_id: string }>(
    `SELECT a.owner_id FROM agents a JOIN rooms room ON room.id=$2 AND room.workspace_id=$3
     WHERE a.agent_id=$1`,
    [agentId, roomId, resolved.source.workspace_id],
  )).rows[0];
  return owner?.owner_id === grantRequesterId ? grantRequesterId : undefined;
}

const WAKE_REASONS = ['schedule', 'subscribed_event'];

/**
 * The command whose author a turn's machine authority rests on. A schedule or
 * subscription wake (or work it led to) rests only on the saved command its
 * definition recorded: the wake's parent must be that saved command. A wake
 * with no saved command, which otherwise inherits a thread's opening order,
 * rests on nothing and gets no machine match.
 */
async function wakeSavedCommand(database: SqlDatabase, command: CommandRow): Promise<CommandRow | undefined> {
  const wakes = (await database.query<{ saved: boolean }>(
    `WITH RECURSIVE chain AS (
       SELECT c.*,0 depth FROM agent_commands c WHERE c.id=$1
       UNION ALL
       SELECT c.*,chain.depth+1 FROM agent_commands c JOIN chain ON c.id=chain.parent_command_id WHERE chain.depth<64
     )
     SELECT EXISTS (SELECT 1 FROM agent_commands saved WHERE saved.id=wake.parent_command_id
       AND saved.agent_id=wake.agent_id AND (
         EXISTS (SELECT 1 FROM messages source JOIN agent_subscriptions s ON s.id::text=source.system_event->>'subscriptionId'
           WHERE source.id=wake.source_message_id AND s.agent_id=wake.agent_id AND s.requester_command_id=saved.id)
         OR EXISTS (SELECT 1 FROM messages source JOIN agent_schedules s ON s.id::text=source.card->'trigger'->>'scheduleId'
           WHERE source.id=wake.source_message_id AND s.agent_id=wake.agent_id AND s.requester_command_id=saved.id)
         OR (wake.source_message_id IS NULL
           AND EXISTS (SELECT 1 FROM sentry_wake_state s WHERE s.requester_command_id=saved.id)))) saved
     FROM chain wake WHERE wake.reason=ANY($2::text[]) ORDER BY wake.depth`,
    [command.id, WAKE_REASONS],
  )).rows;
  if (!wakes.length) return command;
  return wakes.every(wake => wake.saved) ? command : undefined;
}

/** The authenticated turn lookup both the request and the runner use. */
export async function daemonTurnScope(ctx: DaemonContext, agentId: string, roomId: string, requesterId: string,
  checkMachine = Boolean(ctx.helperConnection)) {
  const machineRequesterId = checkMachine ? await daemonMachineGrantRequester(ctx, agentId, roomId, requesterId) : undefined;
  return { roomId, requesterId, connection: ctx.helperConnection, ...(machineRequesterId ? { machineRequesterId } : {}) };
}

/**
 * Whether a command ask may get "Allow on <machine>": the owner's own turn,
 * on a proven machine with a name, for an ask that names no secret or
 * credential file. Also returns the turn scope for the live-grant lookup.
 */
export async function machineGrantOffer(ctx: DaemonContext, agentId: string, roomId: string, requesterId: string,
  machine: { machine_name: string | null } | undefined, rule: Pick<CommandGrantRule, 'argv' | 'secrets'> | undefined) {
  const turnScope = await daemonTurnScope(ctx, agentId, roomId, requesterId, Boolean(machine && rule));
  const broad = rule ? broadGrantMayCover(rule) : false;
  const machineName = machine?.machine_name?.trim() || undefined;
  return { broad, machineName, offerMachine: Boolean(turnScope.machineRequesterId && machineName && broad), turnScope };
}

/**
 * The live approval that already covers a command ask, if any. A thread or
 * machine approval covers any argv and script, but never a secret or a
 * credential file (`broad` is false then): those still need their own
 * approval. An exact approval must match argv, stdin, secrets and script.
 */
export function standingCommandGrant(
  grants: AgentGrantListResult['grants'],
  rule: CommandGrantRule, script: CommandGrantScript | undefined, broad: boolean,
): string | undefined {
  const covering = broad ? grants.find(grant => grant.kind === 'command' && grant.status === 'approved' && grant.scope) : undefined;
  if (covering) return covering.grantId;
  for (const grant of grants) {
    if (grant.kind !== 'command' || grant.status !== 'approved' || grant.scope) continue;
    let approved: CommandGrantRule;
    try { approved = parseCommandGrantTarget(grant.target); } catch { continue; }
    if (!commandGrantMatches(approved, rule.argv) || approved.stdin !== rule.stdin ||
        approved.secrets.length !== rule.secrets.length ||
        approved.secrets.some(name => !rule.secrets.includes(name))) continue;
    if (grantScriptKey(script) !== grantScriptKey(grant.script)) continue;
    return grant.grantId;
  }
  return undefined;
}
