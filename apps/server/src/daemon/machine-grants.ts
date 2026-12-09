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
 * A secret, or a command that names a secret or credential file: Always and
 * Once both cover that one ask, so the next identical attempt shows a card.
 */
export function protectedGrantAsk(grant: { kind: string; target: string }): boolean {
  if (grant.kind === 'secret') return true;
  if (grant.kind !== 'command') return false;
  try { return !broadGrantMayCover(parseCommandGrantTarget(grant.target)); } catch { return false; }
}

/**
 * SQL: whether machine row `grant` came from an Always that reaches every
 * workspace. Its card in the asking room says so (`alwaysCoversMachine`, set
 * on the ask and stamped again when Always is decided). An "Allow on <machine>"
 * approval saved before Always reached every workspace lacks it and stays in
 * its own workspace until a new Always replaces it.
 */
export function machineGrantEveryWorkspaceSql(grant: string): string {
  return `EXISTS (SELECT 1 FROM messages reach_card
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(reach_card.card->'grants')='array'
      THEN reach_card.card->'grants' ELSE '[]'::jsonb END) reach_entry
    WHERE reach_card.room_id=${grant}.room_id AND reach_card.card_type='grant-request'
      AND reach_entry->>'grantId'=${grant}.id::text AND reach_entry->'alwaysCoversMachine'='true'::jsonb)`;
}

/**
 * Whether an Always decision becomes a machine approval, checked inside the
 * decision transaction. It does when the ask is a command that names no
 * secret or credential file, from a person, over a connection that proved
 * the agent's paired machine ID and key. Otherwise it returns undefined and
 * Always stays an approval of that exact command.
 *
 * A machine approval is the one active approval for its agent, requester and
 * machine, and reaches every workspace. Locks the agent row first, as pairing does, so a
 * re-pair either lands first and leaves this an exact approval, or revokes
 * this row after it.
 */
export async function prepareMachineGrantDecision(database: SqlDatabase, grantId: string) {
  const grant = (await database.query<{
    agent_id: string; workspace_id: string; kind: string; target: string; requested_by: string;
    requester_kind: string | null; machine_id: string | null; machine_key: string | null;
    registered_machine_id: string | null; registered_machine_key: string | null;
  }>(
    `SELECT g.agent_id,g.workspace_id,g.kind,g.target,g.requested_by,requester.kind requester_kind,g.machine_id,g.machine_key,
            a.registered_machine_id,a.registered_machine_key
     FROM agent_grants g JOIN agents a ON a.agent_id=g.agent_id
     LEFT JOIN identities requester ON requester.id=g.requested_by
     WHERE g.id::text=$1 FOR UPDATE OF a`,
    [grantId],
  )).rows[0];
  if (!grant) throw new Error('grant not found');
  if (grant.kind !== 'command' || grant.requester_kind !== 'human') return undefined;
  if (!grant.machine_id || !grant.machine_key || grant.machine_id !== grant.registered_machine_id ||
      grant.machine_key !== grant.registered_machine_key) return undefined;
  let rule: CommandGrantRule;
  try { rule = parseCommandGrantTarget(grant.target); } catch { return undefined; }
  if (!broadGrantMayCover(rule)) return undefined;
  // The request's own verdict that the requester's turn was proven: new cards
  // carry alwaysCoversMachine; a card from before this change carries the old
  // server's allowOnMachine. A card without either (an older "This thread"
  // offer, or an agent-only turn) gets an exact approval its turn can run.
  const verdict = await database.query(
    `SELECT 1 FROM messages card CROSS JOIN LATERAL jsonb_array_elements(card.card->'grants') entry
     WHERE card.card_type='grant-request' AND entry->>'grantId'=$1
       AND (entry->'alwaysCoversMachine'='true'::jsonb OR entry->'allowOnMachine'='true'::jsonb) LIMIT 1`,
    [grantId],
  );
  if (!verdict.rowCount) return undefined;
  // One approval, one revoke: an earlier approval for the same tuple bound to
  // a replaced key ends here, and so does an older approval that stayed in its
  // workspace, since this Always reaches every workspace. One on the current
  // key that already reaches every workspace stays the active row, so its ID
  // (and any Revoke already showing it) stays valid; this request converges
  // onto it and is recorded as superseded.
  await database.query(
    `UPDATE agent_grants g SET status='revoked',decided_at=now()
     WHERE g.agent_id=$1 AND g.requested_by=$2 AND g.machine_id=$3
       AND g.scope='machine' AND g.status='approved' AND g.id::text<>$4
       AND (g.machine_key IS DISTINCT FROM $5 OR NOT ${machineGrantEveryWorkspaceSql('g')})`,
    [grant.agent_id, grant.requested_by, grant.machine_id, grantId, grant.machine_key],
  );
  const converged = (await database.query<{ id: string }>(
    `SELECT id::text FROM agent_grants WHERE agent_id=$1 AND requested_by=$2 AND machine_id=$3
       AND scope='machine' AND status='approved' AND superseded_at IS NULL AND id::text<>$4 LIMIT 1`,
    [grant.agent_id, grant.requested_by, grant.machine_id, grantId],
  )).rows[0]?.id;
  return { converged };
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
 * else undefined. Only then may a machine approval be matched.
 *
 * The turn's stored root decides, never the event sender alone: the root must
 * be a message a person wrote (an agent-ordered or command-only root has no
 * person behind it), in this workspace, and that person must be the turn's
 * grant requester. Delegated turns, schedules and GitHub wakes carry the
 * saved root of the person's command, so they inherit it. A saved run whose
 * latest gate another person answered resolves to that person
 * (`grantRequester`); its machine approvals are that person's.
 */
export async function daemonMachineGrantRequester(ctx: DaemonContext, roomId: string,
  grantRequesterId: string): Promise<string | undefined> {
  const command = ctx.authorizedCommand && await wakeSavedCommand(ctx.database, ctx.authorizedCommand);
  if (!command) return undefined;
  const resolved = await resourceRequester(ctx.database, command, { includeDeletedMessage: true });
  if (!resolved || !resolved.source.message_backed || resolved.source.agent_order) return undefined;
  if (resolved.requester.kind !== 'human' || resolved.requester.id !== grantRequesterId) return undefined;
  const room = await ctx.database.query(`SELECT 1 FROM rooms WHERE id=$1 AND workspace_id=$2`,
    [roomId, resolved.source.workspace_id]);
  return room.rowCount ? grantRequesterId : undefined;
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
  const machineRequesterId = checkMachine ? await daemonMachineGrantRequester(ctx, roomId, requesterId) : undefined;
  return { roomId, requesterId, connection: ctx.helperConnection, ...(machineRequesterId ? { machineRequesterId } : {}) };
}

/**
 * The turn scope for the live-grant lookup on a command ask, whether a broad
 * approval may cover the ask (no secret, no credential file), and the name
 * the asking connection reported for its machine.
 */
export async function commandAskScope(ctx: DaemonContext, agentId: string, roomId: string, requesterId: string,
  machine: { machine_name: string | null } | undefined, rule: Pick<CommandGrantRule, 'argv' | 'secrets'> | undefined) {
  const turnScope = await daemonTurnScope(ctx, agentId, roomId, requesterId, Boolean(machine && rule));
  const broad = rule ? broadGrantMayCover(rule) : false;
  const machineName = machine?.machine_name?.trim() || undefined;
  return { broad, machineName, turnScope };
}

/**
 * The live approval that already covers a command ask, if any. A machine (or
 * an older thread) approval covers any argv and script, but never a secret or a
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
