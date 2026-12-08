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
 * Decides the reach of an Always on a command, inside the decision
 * transaction. The ask reaches the machine when the request recorded a proven
 * machine (`machineGrantEligibility`), the decider is the agent owner, that
 * machine and key are still the paired ones, and the command names no secret
 * or credential file. Then the approval is the one active row for its agent,
 * requester, machine and workspace, and covers any command or script there.
 * Otherwise it is an exact approval of this command. Locks the agent row
 * first, as pairing does, so a re-pair either lands first and makes this
 * exact, or revokes this row after it.
 */
export async function machineGrantDecision(database: SqlDatabase, grantId: string, viewerId: string):
  Promise<{ machine: false } | { machine: true; converged: string | undefined }> {
  const grant = (await database.query<{
    agent_id: string; workspace_id: string; kind: string; target: string; requested_by: string;
    machine_id: string | null; machine_key: string | null;
    owner_id: string; registered_machine_id: string | null; registered_machine_key: string | null;
  }>(
    `SELECT g.agent_id,g.workspace_id,g.kind,g.target,g.requested_by,g.machine_id,g.machine_key,
            a.owner_id,a.registered_machine_id,a.registered_machine_key
     FROM agent_grants g JOIN agents a ON a.agent_id=g.agent_id
     WHERE g.id::text=$1 FOR UPDATE OF a`,
    [grantId],
  )).rows[0];
  if (!grant || grant.kind !== 'command' || grant.owner_id !== viewerId) return { machine: false };
  if (!grant.machine_id || !grant.machine_key || grant.machine_id !== grant.registered_machine_id ||
      grant.machine_key !== grant.registered_machine_key) return { machine: false };
  let rule: CommandGrantRule;
  try { rule = parseCommandGrantTarget(grant.target); } catch { return { machine: false }; }
  if (!broadGrantMayCover(rule)) return { machine: false };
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
  const converged = (await database.query<{ id: string }>(
    `SELECT id::text FROM agent_grants WHERE agent_id=$1 AND requested_by=$2 AND machine_id=$3 AND workspace_id=$4
       AND scope='machine' AND status='approved' AND superseded_at IS NULL AND id::text<>$5 LIMIT 1`,
    [grant.agent_id, grant.requested_by, grant.machine_id, grant.workspace_id, grantId],
  )).rows[0]?.id;
  return { machine: true, converged };
}

/** Pairing replaced the machine, its key or the owner: earlier machine approvals end. */
export async function revokeReplacedMachineGrants(database: SqlDatabase, agentId: string) {
  await database.query(
    `UPDATE agent_grants g SET status='revoked',decided_at=now()
     FROM agents a WHERE a.agent_id=g.agent_id AND g.agent_id=$1 AND g.scope='machine' AND g.status='approved'
       AND (g.machine_id IS DISTINCT FROM a.registered_machine_id OR g.machine_key IS DISTINCT FROM a.registered_machine_key
         OR g.decided_by IS DISTINCT FROM a.owner_id)`,
    [agentId],
  );
}

/**
 * The requester's ID when this turn is provably that person's own request,
 * else undefined. Only then may an Always reach the machine, or a machine
 * approval match.
 *
 * The turn's stored root decides, never the event sender alone: the root
 * must be a message a person wrote (an agent-ordered or command-only root has
 * no person behind it), in this workspace, and that person must be the
 * requester. Delegated turns, schedules and GitHub wakes carry the saved root
 * of the person's command, so they inherit it. A saved run whose latest gate
 * another person answered resolves to that person (`grantRequester`), and
 * matches only that person's approvals.
 */
export async function daemonMachineGrantRequester(ctx: DaemonContext, agentId: string, roomId: string,
  grantRequesterId: string): Promise<string | undefined> {
  const command = ctx.authorizedCommand && await wakeSavedCommand(ctx.database, ctx.authorizedCommand);
  if (!command) return undefined;
  const resolved = await resourceRequester(ctx.database, command, { includeDeletedMessage: true });
  if (!resolved || !resolved.source.message_backed || resolved.source.agent_order) return undefined;
  if (resolved.requester.kind !== 'human' || resolved.requester.id !== grantRequesterId) return undefined;
  const inWorkspace = await ctx.database.query(
    `SELECT 1 FROM agents a JOIN rooms room ON room.id=$2 AND room.workspace_id=$3 WHERE a.agent_id=$1`,
    [agentId, roomId, resolved.source.workspace_id],
  );
  return inWorkspace.rowCount ? grantRequesterId : undefined;
}

const WAKE_REASONS = ['schedule', 'subscribed_event'];
/** How far back a turn's continuation chain is followed; a longer chain gets no machine match. */
export const MACHINE_AUTHORITY_CHAIN_LIMIT = 64;

/**
 * The command whose author a turn's machine authority rests on. A schedule or
 * subscription wake (or work it led to) rests only on the saved command
 * recorded on the wake when it was queued (`recordSavedWakeCommand`), so it
 * survives the definition being deleted. A wake with no saved command, which
 * otherwise inherits a thread's opening order, rests on nothing. A chain whose
 * start cannot be reached within the limit is not trusted either.
 */
async function wakeSavedCommand(database: SqlDatabase, command: CommandRow): Promise<CommandRow | undefined> {
  const chain = (await database.query<{ wakes_saved: boolean | null; complete: boolean | null }>(
    `WITH RECURSIVE chain AS (
       SELECT c.id,c.parent_command_id,c.reason,c.wake_context,0 depth FROM agent_commands c WHERE c.id=$1
       UNION ALL
       SELECT c.id,c.parent_command_id,c.reason,c.wake_context,chain.depth+1 FROM agent_commands c
       JOIN chain ON c.id=chain.parent_command_id WHERE chain.depth<$3
     )
     SELECT bool_and(reason<>ALL($2::text[]) OR COALESCE(parent_command_id IS NOT NULL
         AND wake_context->>'savedRequesterCommandId'=parent_command_id,false)) wakes_saved,
       bool_or(parent_command_id IS NULL) complete
     FROM chain`,
    [command.id, WAKE_REASONS, MACHINE_AUTHORITY_CHAIN_LIMIT],
  )).rows[0];
  return chain?.wakes_saved && chain.complete ? command : undefined;
}

/** The authenticated turn lookup both the request and the runner use. */
export async function daemonTurnScope(ctx: DaemonContext, agentId: string, roomId: string, requesterId: string,
  checkMachine = Boolean(ctx.helperConnection)) {
  const machineRequesterId = checkMachine ? await daemonMachineGrantRequester(ctx, agentId, roomId, requesterId) : undefined;
  return { roomId, requesterId, connection: ctx.helperConnection, ...(machineRequesterId ? { machineRequesterId } : {}) };
}

/**
 * Whether an Always on this command ask may reach the machine: the
 * requester's own turn, on a proven machine, for an ask that names no secret
 * or credential file. Also returns the turn scope for the live-grant lookup.
 */
export async function machineGrantEligibility(ctx: DaemonContext, agentId: string, roomId: string, requesterId: string,
  machine: { machine_name: string | null } | undefined, rule: Pick<CommandGrantRule, 'argv' | 'secrets'> | undefined) {
  const turnScope = await daemonTurnScope(ctx, agentId, roomId, requesterId, Boolean(machine && rule));
  const broad = rule ? broadGrantMayCover(rule) : false;
  const machineName = machine?.machine_name?.trim() || undefined;
  return { broad, machineName, machineEligible: Boolean(machine && turnScope.machineRequesterId && broad), turnScope };
}

/**
 * The live approval that already covers a command ask, if any. A thread or
 * machine approval (an Always on a proven machine) covers any argv and script, but never a secret or a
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
