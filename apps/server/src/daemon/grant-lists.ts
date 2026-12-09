import { createPublicKey, verify } from 'node:crypto';
import { parseHostGrantTarget, isCommandGrantScript, type AgentGrantKind, type CommandGrantScript } from '@beeline/api-contract/agent-grants';
import type { DaemonContext } from './context.js';
import { machineGrantEveryWorkspaceSql, protectedGrantAsk } from './machine-grants.js';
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
  WHERE scope='machine' AND status='approved' AND superseded_at IS NULL;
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
  // already bound it to this workspace, its requester's turn and the proven machine.
  if (row.kind === 'command') return row.scope !== 'thread';
  if (row.status !== 'approved' || row.auto) return false;
  if (row.kind === 'host') return parseHostGrantTarget(row.target.trim()) !== undefined;
  return row.kind === 'path';
}

/** Every live rule for this agent: approved or once, unexpired, not revoked. */
export async function daemonListAgentGrants(ctx: DaemonContext, agentId: string, roomId?: string,
  options: { personDecidedOnly?: boolean; turnScope?: {
    roomId: string; requesterId: string; connection?: HelperConnection;
    /** Set only when the turn's verified root is the requester's own message (`daemonMachineGrantRequester`). */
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
    turn_workspace_id: string | null;
  }>(
    `SELECT g.id,g.workspace_id,g.room_id,g.kind,g.target,g.status,g.auto,g.requested_by,
            requester.name requester_name,g.expires_at,g.script,g.capabilities,g.scope,
            (SELECT workspace_id FROM rooms WHERE id=$4::uuid) turn_workspace_id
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
       -- A machine row reaches every chat and thread in every workspace, only for
       -- its requester's own turn, from a live connection proving the paired ID and
       -- key it was approved for. The owner decided it (checked for every row below).
       OR (g.scope='machine' AND g.kind='command' AND g.status='approved' AND g.expires_at IS NULL AND g.superseded_at IS NULL
         AND g.requested_by=$8
         -- An "Allow on <machine>" approval saved before Always reached every
         -- workspace keeps the reach it was given: its own workspace.
         AND (g.workspace_id=(SELECT workspace_id FROM rooms WHERE id=$4::uuid) OR ${machineGrantEveryWorkspaceSql('g')})
         AND EXISTS (SELECT 1 FROM agent_connections c JOIN agents a ON a.agent_id=c.agent_id
           WHERE c.agent_id=g.agent_id AND c.connection_id=$6 AND c.epoch=$7 AND c.released_at IS NULL
             AND c.verified_machine_key=a.registered_machine_key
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
       AND ($2::uuid IS NULL OR g.scope='machine' OR g.workspace_id=(SELECT workspace_id FROM rooms WHERE id=$2))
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
    // A person's standing exact approval of a secret or credential-file ask,
    // saved before Always covered that ask only, is never reused
    // (`protectedGrantAsk`). A thread row keeps covering ordinary commands.
    grants: matched.filter(row => (row.kind !== 'host' || parseHostGrantTarget(row.target)) &&
      (row.auto || row.status !== 'approved' || row.scope !== 'exact' || !protectedGrantAsk(row))).map((row) => ({
      grantId: row.id,
      // A machine row is reported in the turn's workspace, so every runner,
      // including one from before cross-workspace reach, accepts it there.
      workspaceId: row.scope === 'machine' && row.turn_workspace_id ? row.turn_workspace_id : row.workspace_id,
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
