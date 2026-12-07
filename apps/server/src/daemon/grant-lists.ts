import { createPublicKey, verify } from 'node:crypto';
import { commandGrantEscalations, parseCommandGrantTarget, parseHostGrantTarget, isCommandGrantScript, type AgentGrantKind, type CommandGrantRule, type CommandGrantScript } from '@beeline/api-contract/agent-grants';
import { resourceRequester } from '../resource-requester.js';
import type { DaemonContext } from './context.js';
import { seconds } from './values.js';
import type { SqlDatabase } from '../database.js';

/** Runs after DATABASE_SCHEMA_AGENT_GRANTS and agent_connections exist. */
export const DATABASE_SCHEMA_AGENT_GRANT_SCOPE = `-- A "This thread" approval: 'thread' rows cover any command in their room
-- for the same agent, requester and machine until the thread closes.
-- machine_id is the machine of the helper connection that asked.
ALTER TABLE agent_grants ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'exact';
ALTER TABLE agent_grants ADD COLUMN IF NOT EXISTS machine_id text;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='agent_grants'::regclass
      AND conname='agent_grants_scope_check') THEN
    ALTER TABLE agent_grants ADD CONSTRAINT agent_grants_scope_check
      CHECK (scope IN ('exact','thread') AND (scope='exact' OR (kind='command' AND machine_id IS NOT NULL))) NOT VALID;
  END IF;
END $$;
ALTER TABLE agent_grants VALIDATE CONSTRAINT agent_grants_scope_check;
CREATE INDEX IF NOT EXISTS agent_grants_thread_scope_idx ON agent_grants(room_id)
  WHERE scope='thread' AND status='approved';
-- An "Allow on <machine>" approval: 'machine' rows cover any command from this
-- agent for the owner who asked and approved it, in every room of the
-- workspace, while a live connection proves the same paired machine ID and key.
ALTER TABLE agent_grants ADD COLUMN IF NOT EXISTS machine_key text;
ALTER TABLE agent_grants ADD COLUMN IF NOT EXISTS machine_name text;
-- The CHECK above is created only when missing, so an installed one is
-- replaced here once: it must admit 'machine', bound to an ID and key, with no expiry.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='agent_grants'::regclass
      AND conname='agent_grants_scope_check' AND pg_get_constraintdef(oid) LIKE '%machine_key%') THEN
    ALTER TABLE agent_grants DROP CONSTRAINT IF EXISTS agent_grants_scope_check;
    ALTER TABLE agent_grants ADD CONSTRAINT agent_grants_scope_check
      CHECK (scope IN ('exact','thread','machine') AND (scope='exact' OR (kind='command' AND machine_id IS NOT NULL))
        AND (scope<>'machine' OR (machine_key IS NOT NULL AND expires_at IS NULL))) NOT VALID;
  END IF;
END $$;
ALTER TABLE agent_grants VALIDATE CONSTRAINT agent_grants_scope_check;
-- One active machine approval per agent, requester, machine and workspace, so one revoke ends it.
CREATE UNIQUE INDEX IF NOT EXISTS agent_grants_machine_scope_one ON agent_grants(agent_id,requested_by,machine_id,workspace_id)
  WHERE scope='machine' AND status='approved';
-- The machine a live helper connection reported over itself. A reconnect
-- clears it until the new connection reports, so it names that session only.
ALTER TABLE agent_connections ADD COLUMN IF NOT EXISTS machine_id text;
-- The machine recorded when the owner paired the agent, and that machine's
-- public key. Only pairing writes them; a live socket must prove the key.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS registered_machine_id text;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS registered_machine_key text;
-- The paired machine key this live connection proved; a reconnect clears it.
ALTER TABLE agent_connections ADD COLUMN IF NOT EXISTS verified_machine_key text;
ALTER TABLE agent_connections ADD COLUMN IF NOT EXISTS machine_name text;
`;

export type HelperConnection = { connectionId: string; epoch: number; machineChallenge?: string };

/** An Ed25519 public key (SPKI DER, base64) a pairing may register, or undefined. */
export function registeredMachineKey(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 200) return undefined;
  try {
    return createPublicKey({ key: Buffer.from(value, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType === 'ed25519'
      ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The key a machine socket proved by signing its challenge, or undefined. */
function verifiedMachineProof(challenge: string, frame: Record<string, unknown>): string | undefined {
  const key = registeredMachineKey(frame.publicKey);
  if (!key || typeof frame.signature !== 'string') return undefined;
  try {
    const publicKey = createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(`beeline-machine-proof-v1\n${challenge}`), publicKey, Buffer.from(frame.signature, 'base64'))
      ? key : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Records one machine report on its live connection in a single write: the
 * ID, the name, and the paired key only when this same report names the
 * paired machine ID and signs this socket's challenge with that key. An
 * overlapping unsigned report replaces all three and clears the proof.
 */
export async function recordConnectionMachine(database: SqlDatabase, agentId: string, connection: HelperConnection,
  report: { machineId: string; machineName: string; machineProof?: Record<string, unknown> }) {
  const proven = connection.machineChallenge && report.machineProof
    ? verifiedMachineProof(connection.machineChallenge, report.machineProof) : undefined;
  await database.query(
    `UPDATE agent_connections c SET machine_id=$4,machine_name=$5,verified_machine_key=(
       SELECT a.registered_machine_key FROM agents a WHERE a.agent_id=c.agent_id
         AND a.registered_machine_key=$6 AND a.registered_machine_id=$4)
     WHERE c.agent_id=$1 AND c.connection_id=$2 AND c.epoch=$3 AND c.released_at IS NULL`,
    [agentId, connection.connectionId, connection.epoch, report.machineId, report.machineName, proven ?? null],
  );
}

/**
 * The paired machine, when the calling live connection proved that machine's
 * key; the name is the one that connection reported, for display only.
 */
export async function connectionMachine(database: SqlDatabase, agentId: string, connection?: HelperConnection) {
  if (!connection) return undefined;
  return (await database.query<{ machine_id: string; machine_key: string; machine_name: string | null }>(
    `SELECT a.registered_machine_id machine_id,a.registered_machine_key machine_key,c.machine_name FROM agent_connections c
     JOIN agents a ON a.agent_id=c.agent_id AND a.registered_machine_id=c.machine_id
       AND a.registered_machine_key=c.verified_machine_key
     WHERE c.agent_id=$1 AND c.connection_id=$2 AND c.epoch=$3 AND c.released_at IS NULL`,
    [agentId, connection.connectionId, connection.epoch],
  )).rows[0];
}

/** Workspace-wide turn authority matching `daemonRequestAgentGrant` reuse. */
function grantsTurnWorkspaceCapability(row: {
  kind: AgentGrantKind;
  status: 'approved' | 'once';
  auto: boolean;
  target: string;
  scope: 'exact' | 'thread' | 'machine';
}): boolean {
  // A thread row is never workspace-wide. A machine row is, but the SQL
  // already bound it to this workspace, the owner's turn and the proven machine.
  if (row.kind === 'command') return row.scope !== 'thread';
  if (row.status !== 'approved' || row.auto) return false;
  if (row.kind === 'host') return parseHostGrantTarget(row.target.trim()) !== undefined;
  return row.kind === 'path';
}

/** Every live rule for this agent: approved or once, unexpired, not revoked. */
export async function daemonListAgentGrants(ctx: DaemonContext, agentId: string, roomId?: string,
  options: { personDecidedOnly?: boolean; turnScope?: {
    roomId: string; requesterId: string; connection?: HelperConnection;
    /** Set only when the turn's verified root is the agent owner's own request (`daemonMachineGrantRequester`). */
    machineRequesterId?: string;
  } } = {}) {
  const rows = await ctx.database.query<{
    id: string;
    workspace_id: string;
    room_id: string;
    kind: AgentGrantKind;
    target: string;
    status: 'approved' | 'once';
    auto: boolean;
    requested_by: string;
    requester_name: string | null;
    expires_at: Date | null;
    script: CommandGrantScript | null;
    capabilities: string | null;
    scope: 'exact' | 'thread' | 'machine';
  }>(
    `SELECT g.id,g.workspace_id,g.room_id,g.kind,g.target,g.status,g.auto,g.requested_by,
            requester.name requester_name,g.expires_at,g.script,g.capabilities,g.scope
     FROM agent_grants g LEFT JOIN identities requester ON requester.id=g.requested_by
     WHERE g.agent_id=$1 AND g.status IN ('approved','once')
       -- A thread row reaches only its own open thread, for its requester, from a
       -- live helper connection on the machine it was asked from. Other lists leave it out.
       AND (g.scope='exact' OR (g.scope='thread' AND g.kind='command' AND g.status='approved'
         AND g.room_id=$4::uuid AND g.requested_by=$5
         AND EXISTS (SELECT 1 FROM agent_connections c JOIN agents a ON a.agent_id=c.agent_id
           WHERE c.agent_id=g.agent_id AND c.connection_id=$6 AND c.epoch=$7 AND c.released_at IS NULL
             AND c.verified_machine_key=a.registered_machine_key AND c.machine_id=g.machine_id
             AND a.registered_machine_id=g.machine_id)
         AND EXISTS (SELECT 1 FROM rooms thread WHERE thread.id=g.room_id
           AND thread.parent_id IS NOT NULL AND thread.archived_at IS NULL))
       -- A machine row reaches any room of its workspace, only for the owner's
       -- own turn, from a live connection proving the paired ID and key it was approved for.
       OR (g.scope='machine' AND g.kind='command' AND g.status='approved' AND g.expires_at IS NULL
         AND g.requested_by=$8 AND g.decided_by=$8
         AND g.workspace_id=(SELECT workspace_id FROM rooms WHERE id=$4::uuid)
         AND EXISTS (SELECT 1 FROM agent_connections c JOIN agents a ON a.agent_id=c.agent_id
           WHERE c.agent_id=g.agent_id AND c.connection_id=$6 AND c.epoch=$7 AND c.released_at IS NULL
             AND a.owner_id=$8 AND c.verified_machine_key=a.registered_machine_key
             AND a.registered_machine_key=g.machine_key AND c.machine_id=g.machine_id
             AND a.registered_machine_id=g.machine_id)))
       AND (g.expires_at IS NULL OR g.expires_at>now())
       AND (NOT g.auto OR EXISTS (
         SELECT 1 FROM agents a JOIN workspaces w ON w.id=g.workspace_id
         WHERE a.agent_id=g.agent_id AND a.yolo_mode AND w.visibility<>'public'
           AND (g.kind<>'mcp' OR g.target<>'wallet' OR g.requested_by=a.owner_id)
           AND (g.app_id IS NULL OR EXISTS (SELECT 1 FROM workspace_apps app
             WHERE app.id=g.app_id AND app.state='active' AND app.owner_identity_id=a.owner_id))
       ))
       AND g.kind<>'shared_asset'
       AND NOT (g.kind='host' AND g.auto)
       AND (g.kind IN ('repository','shared_asset') OR g.auto OR g.decided_by=(
         SELECT owner_id FROM agents WHERE agent_id=g.agent_id
       ) OR (g.app_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM workspace_apps app WHERE app.id=g.app_id
           AND app.state='active' AND g.decided_by=app.owner_identity_id
       )))
       AND ($2::uuid IS NULL OR g.workspace_id=(SELECT workspace_id FROM rooms WHERE id=$2))
       AND NOT ($3::boolean AND g.auto)
     ORDER BY g.created_at DESC,g.id`,
    [agentId, roomId ?? null, options.personDecidedOnly === true,
      options.turnScope?.roomId ?? null, options.turnScope?.requesterId ?? null,
      options.turnScope?.connection?.connectionId ?? null, options.turnScope?.connection?.epoch ?? null,
      options.turnScope?.machineRequesterId ?? null],
  );
  const turnScope = options.turnScope;
  const matched = turnScope
    ? rows.rows.filter(
        (row) =>
          grantsTurnWorkspaceCapability(row) ||
          (row.room_id === turnScope.roomId && row.requested_by === turnScope.requesterId),
      )
    : rows.rows;
  return {
    grants: matched.filter(row => row.kind !== 'host' || parseHostGrantTarget(row.target)).map((row) => ({
      grantId: row.id,
      workspaceId: row.workspace_id,
      roomId: row.room_id,
      kind: row.kind,
      target: row.target,
      ...(row.capabilities ? { capabilities: row.capabilities } : {}),
      status: row.status,
      requestedBy: row.requested_by,
      ...(row.requester_name ? { requestedByName: row.requester_name } : {}),
      ...(row.expires_at ? { expiresAt: seconds(row.expires_at) } : {}),
      ...(row.scope !== 'exact' ? { scope: row.scope } : {}),
      ...(isCommandGrantScript(row.script) ? { script: row.script } : {}),
    })),
  };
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
  const command = ctx.authorizedCommand;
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
