import { parseHostGrantTarget, isCommandGrantScript, type AgentGrantKind, type CommandGrantScript } from '@beeline/api-contract/agent-grants';
import type { DaemonContext } from './context.js';
import { seconds } from './values.js';

/** Workspace-wide turn authority matching `daemonRequestAgentGrant` reuse. */
function grantsTurnWorkspaceCapability(row: {
  kind: AgentGrantKind;
  status: 'approved' | 'once';
  auto: boolean;
  target: string;
  scope: 'exact' | 'thread';
}): boolean {
  // A thread row is never workspace-wide; the SQL already bound it to this turn.
  if (row.kind === 'command') return row.scope === 'exact';
  if (row.status !== 'approved' || row.auto) return false;
  if (row.kind === 'host') return parseHostGrantTarget(row.target.trim()) !== undefined;
  return row.kind === 'path';
}

/** Every live rule for this agent: approved or once, unexpired, not revoked. */
export async function daemonListAgentGrants(ctx: DaemonContext, agentId: string, roomId?: string,
  options: { personDecidedOnly?: boolean; turnScope?: { roomId: string; requesterId: string } } = {}) {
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
    scope: 'exact' | 'thread';
  }>(
    `SELECT g.id,g.workspace_id,g.room_id,g.kind,g.target,g.status,g.auto,g.requested_by,
            requester.name requester_name,g.expires_at,g.script,g.capabilities,g.scope
     FROM agent_grants g LEFT JOIN identities requester ON requester.id=g.requested_by
     WHERE g.agent_id=$1 AND g.status IN ('approved','once')
       -- A thread row reaches only its own open thread, for its requester, on
       -- the machine it was asked from. Every other list leaves it out.
       AND (g.scope='exact' OR (g.kind='command' AND g.status='approved'
         AND g.room_id=$4::uuid AND g.requested_by=$5
         AND g.machine_id=(SELECT machine_id FROM agents WHERE agent_id=g.agent_id)
         AND EXISTS (SELECT 1 FROM rooms thread WHERE thread.id=g.room_id
           AND thread.parent_id IS NOT NULL AND thread.archived_at IS NULL)))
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
      options.turnScope?.roomId ?? null, options.turnScope?.requesterId ?? null],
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
      ...(row.scope === 'thread' ? { scope: 'thread' as const } : {}),
      ...(isCommandGrantScript(row.script) ? { script: row.script } : {}),
    })),
  };
}
