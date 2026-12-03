import { mcpWebhookNeedsSecret } from './rooms-mcp-join-policy.js';
import { agentMessageText } from '@beeline/api-contract/daemon';
import { queuedContextSql } from './agent-command-context.js';
import { legacyMessageBody } from './messaging-cutover.js';
import { deliveredTranscriptIdSql } from './message-route.js';
import { agentHandleFromName } from '@beeline/api-contract/phone';
import { typedMentionHandles } from './message-mentions.js';
import { createHash,randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { Agent,request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import type { DaemonAttachment,MessageAddress } from '@beeline/api-contract/daemon';
import { type CommandRow } from './agent-command.js';
import { publicMcpAddress } from './company-mcp-discovery.js';
import type { SqlDatabase } from './database.js';
import { recordDiagnostic } from './diagnostics.js';
import { normalizeAvatar } from './durable-avatar.js';
import { openSecrets,sealSecrets } from './free-agents.js';
import {
joinRooms,
removeIdentityMemberships,
restoreInvitedWorkspaceMembership,
} from './membership-join.js';
import { mentionRouting, publicMentionCommandSql, recordOwedMention } from './owed-mentions.js';
import { notifyMcpWebhook } from './postgres-live.js';
import { connectorHostAcceptedSql,connectorDeliveryChanged,markConnectorsOffline,noteConnectorPresence,readMemberDeliveries } from './rooms-mcp-delivery.js';
import { deliverMcpEvents,mcpWakeText,queueMcpMentionEvents } from './rooms-mcp-events.js';
import { fetchMcpLogo,mcpClientName,mcpMemberAvatar } from './rooms-mcp-logos.js';

/** The identity id a connection's member always has, derived from its grant. */
function mcpMemberIdentityId(clientId: string, ownerId: string): string {
  return createHash('sha256').update(`rooms-mcp-member:v1:${clientId}:${ownerId}`).digest('hex');
}

/** A refusal the calling client can act on; its message is returned as is. */
export class McpToolError extends Error {}

/** The largest set_profile avatar value: a data URI of about 200 KB of image. */
export const MCP_AVATAR_MAX_CHARS = 280_000;

/**
 * Every member picture takes one path: decoded image bytes, re-encoded by
 * normalizeAvatar like any portrait, then stored in agent_avatars and served
 * from /v1/agent-avatars/<id>, the only agent picture the app renders.
 */
async function mcpAvatarBytes(raw: string): Promise<Buffer> {
  const data = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(raw);
  let bytes: Buffer;
  if (data) bytes = Buffer.from(data[1]!, 'base64');
  else if (/^https:\/\//i.test(raw)) {
    // Fetched once with the logo guards: public address, pinned DNS, no redirects, 256 KiB.
    const png = await fetchMcpLogo(raw, 256).catch(() => {
      throw new McpToolError('avatar URL did not return a PNG, JPEG or WebP image from a public HTTPS address');
    });
    bytes = Buffer.from(png.slice(png.indexOf(',') + 1), 'base64');
  } else throw new McpToolError('avatar must be a data:image/png, data:image/jpeg or data:image/webp base64 URI, or an https URL');
  return normalizeAvatar(bytes).catch(() => { throw new McpToolError('avatar image is invalid or too large'); });
}

/** The client's logo on a bone plate, through the same normalization. */
async function mcpLogoAvatar(name: string, logo: string | null): Promise<Buffer | undefined> {
  const plate = await mcpMemberAvatar(name, logo).catch(() => undefined);
  return plate ? normalizeAvatar(plate).catch(() => undefined) : undefined;
}

/**
 * A member with no picture shows its client's logo, served like a generated
 * portrait. A picture the member already has, including one it set itself
 * with set_profile, is never replaced.
 */
async function defaultMcpMemberAvatar(db: SqlDatabase, memberId: string, avatar: Buffer): Promise<void> {
  const id = randomUUID();
  const inserted = await db.query(
    `INSERT INTO agent_avatars(id,agent_id,bytes,request_id,drawing)
     SELECT $1,$2,$3,'rooms-mcp-client-logo','{"source":"client-logo"}'::jsonb
     WHERE EXISTS(SELECT 1 FROM identities WHERE id=$2 AND avatar IS NULL)
     ON CONFLICT(agent_id) DO NOTHING RETURNING id`,
    [id, memberId, avatar],
  );
  if (inserted.rowCount)
    await db.query(`UPDATE identities SET avatar=$2,updated_at=now() WHERE id=$1 AND avatar IS NULL`,
      [memberId, `/v1/agent-avatars/${id}`]);
}

/** Store a member's own picture, replacing any earlier one; returns its path. */
async function replaceMcpMemberAvatar(db: SqlDatabase, memberId: string, avatar: Buffer, source = 'set_profile'): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO agent_avatars(id,agent_id,bytes,request_id,drawing)
     VALUES($1,$2,$3,'rooms-mcp-'||$4,jsonb_build_object('source',$4::text))
     ON CONFLICT(agent_id) DO UPDATE SET id=EXCLUDED.id,bytes=EXCLUDED.bytes,
       request_id=EXCLUDED.request_id,drawing=EXCLUDED.drawing,generated_at=now()`,
    [id, memberId, avatar, source],
  );
  await db.query('UPDATE identities SET avatar=$2,updated_at=now() WHERE id=$1', [memberId, `/v1/agent-avatars/${id}`]);
  return `/v1/agent-avatars/${id}`;
}

/**
 * Approving a connection creates one member owned by the person. Like any
 * agent it joins public top-level Rooms in the approved Workspaces;
 * other Rooms add or remove it through the normal Members sheet.
 */
export async function ensureMcpMember(
  db: SqlDatabase,
  input: { clientId: string; ownerId: string; modelLabel: string; initialName?: string; workspaceIds?: string[] },
): Promise<string | undefined> {
  const client = (await db.query<{ name: string; redirects: string[]; logo: string | null }>(
    'SELECT name,redirects,logo FROM rooms_mcp_clients WHERE id=$1', [input.clientId])).rows[0];
  const clientName = client ? mcpClientName(client.name, client.redirects) : input.modelLabel;
  const modelLabel = client && input.modelLabel === client.name ? clientName : input.modelLabel;
  const avatar = client ? await mcpLogoAvatar(clientName, client.logo) : undefined;
  return db.transaction(async (tx) => {
    const owner = (
      await tx.query<{ workspaces: string[] }>(
        `SELECT COALESCE(array_agg(DISTINCT workspace_id),'{}') workspaces FROM memberships
         WHERE identity_id=$1 AND room_id IS NULL AND removed_at IS NULL`,
        [input.ownerId],
      )
    ).rows[0];
    if (!owner) return undefined;
    const memberId = mcpMemberIdentityId(input.clientId, input.ownerId);
    // Lock Workspaces in a stable order, then recheck and lock the owner's
    // membership. A concurrent leave cannot race an approval into granting access.
    for (const workspaceId of [...owner.workspaces].sort()) {
      await tx.query('SELECT id FROM workspaces WHERE id=$1 FOR UPDATE', [workspaceId]);
    }
    const current = await tx.query<{ workspace_id: string }>(
      `SELECT workspace_id FROM memberships WHERE identity_id=$1 AND room_id IS NULL
       AND removed_at IS NULL AND workspace_id=ANY($2::uuid[]) FOR SHARE`, [input.ownerId, owner.workspaces]);
    const eligible = current.rows.map(row => row.workspace_id);
    const previous = (await tx.query(
      `SELECT member_id FROM rooms_mcp_members WHERE client_id=$1 AND owner_id=$2 FOR UPDATE`,
      [input.clientId, input.ownerId])).rows[0];
    if (input.workspaceIds !== undefined && (!input.workspaceIds.length
      || new Set(input.workspaceIds).size !== input.workspaceIds.length
      || input.workspaceIds.some(id => !eligible.includes(id)))) {
      throw new McpToolError('Choose at least one of your current Workspaces');
    }
    const previousMemberships = await tx.query<{ workspace_id: string }>(
      `SELECT workspace_id FROM memberships WHERE identity_id=$1 AND room_id IS NULL AND removed_at IS NULL`, [memberId]);
    const workspaces = (input.workspaceIds ?? (previous
      ? previousMemberships.rows.map(row => row.workspace_id) : eligible)).filter(id => eligible.includes(id));
    const created = await tx.query(
      `INSERT INTO identities(id,kind,name,handle,hidden_from_roster,workspace_handle_base) VALUES($1,'agent',$2,beeline_identity_handle($1,$3),false,$3)
       ON CONFLICT(id) DO UPDATE SET hidden_from_roster=false,updated_at=now()
       RETURNING id`,
      [memberId, input.initialName??modelLabel, agentHandleFromName(input.initialName??modelLabel)],
    );
    if (!created.rowCount) return undefined;
    await tx.query(
      `INSERT INTO agents(agent_id,owner_id,selected_model) VALUES($1,$2,$3)
       ON CONFLICT(agent_id) DO UPDATE SET selected_model=EXCLUDED.selected_model`,
      [memberId, input.ownerId, modelLabel],
    );
    const fresh = (await tx.query<{ fresh: boolean }>(
      `INSERT INTO rooms_mcp_members(client_id,owner_id,member_id,model_label) VALUES($1,$2,$3,$4)
       ON CONFLICT(client_id,owner_id) DO UPDATE SET model_label=EXCLUDED.model_label
       RETURNING (xmax=0) fresh`,
      [input.clientId, input.ownerId, memberId, modelLabel],
    )).rows[0]?.fresh ?? false;
    for (const workspaceId of workspaces) {
      const joined = await restoreInvitedWorkspaceMembership(tx, [workspaceId, memberId, input.ownerId]);
      await joinRooms(tx, { workspaceId, identityId: memberId, invitedById: input.ownerId,
        rooms: { type: 'all-live-top-level' }, workspaceJoined: true,
        restoreRemoved: fresh || joined.rowCount > 0 });
    }
    if (avatar) await defaultMcpMemberAvatar(tx, memberId, avatar);
    return memberId;
  });
}

/** A member id for an active connection, or undefined before it is created. */
export async function mcpMemberId(
  db: SqlDatabase,
  clientId: string,
  ownerId: string,
): Promise<string | undefined> {
  return (
    await db.query<{ member_id: string }>(
      'SELECT member_id FROM rooms_mcp_members WHERE client_id=$1 AND owner_id=$2',
      [clientId, ownerId],
    )
  ).rows[0]?.member_id;
}

export { MCP_WEBHOOK_TABLE } from './postgres-live-notifications.js';

/** Webhook bearer secrets use the free-agent sealing helpers under their own key. */
function webhookKey(): string {
  const key = process.env.BEELINE_MCP_WEBHOOK_KEY;
  if (!key) throw new McpToolError('webhook secrets are not enabled on this server; set the webhook without a secret');
  return key;
}

/**
 * Every tag or direct message addressed to an AI-client member, in order.
 * list_mentions reads it after a wake; send_message reads its latest row for
 * wake provenance. Both are index lookups, never a scan of Room text.
 */
export async function recordMcpMention(
  db: SqlDatabase, memberId: string, roomId: string, messageId: string,
): Promise<void> {
  await db.transaction(async tx => {
    if (await recordOwedMention(tx, memberId, roomId, messageId))
      await queueMcpMentionEvents(tx, memberId, roomId, messageId);
  });
}

type QueuedMentionKind = 'connector' | 'helper';

export function queuedMentionKind(roomId: string, reason: string,
  source: { room_id: string; presentation?: string; system_event?: unknown; text: string } | null,
  target?: { handle: string | null; mcp: boolean },
): QueuedMentionKind | undefined {
  if (source?.room_id !== roomId || source.presentation !== 'message' || source.system_event ||
    !['human_tag', 'direct_message', 'agent_tag'].includes(reason)) return;
  if (!target?.mcp) return 'helper';
  if (reason === 'direct_message') return 'connector';
  for (const handle of typedMentionHandles(source.text))
    if (handle.toLowerCase() === target.handle?.toLowerCase()) return 'connector';
}

export async function recordQueuedMention(db: SqlDatabase, kind: QueuedMentionKind, memberId: string, roomId: string, messageId: string) {
  if (kind === 'connector') await recordMcpMention(db, memberId, roomId, messageId);
  else await recordOwedMention(db, memberId, roomId, messageId);
}

/**
 * A webhook POST to a public address only. The host resolves once, every
 * answer must be public, and the TLS socket is pinned to the checked address;
 * redirects are not followed.
 */
export async function postMcpWebhook(target: string, init: { headers: Record<string, string>; body: string; readResponse?: boolean }): Promise<Response> {
  const url = new URL(target);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid webhook');
  const answers = await lookup(url.hostname, { all: true, verbatim: true });
  if (!answers.length || answers.some(answer => !publicMcpAddress(answer.address))) throw new Error('Non-public webhook address');
  const address = answers[0]!;
  const agent = new Agent({ autoSelectFamily: false, lookup(host, _options, callback) {
    if (host !== url.hostname) return callback(new Error('Webhook hostname mismatch'), '', 4);
    callback(null, address.address, address.family);
  } });
  try {
    const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpsRequest(url, { method: 'POST', agent, headers: { ...init.headers, 'content-length': String(Buffer.byteLength(init.body)) } }, res => {
        if (!init.readResponse) {
          res.resume(); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: '' })); res.on('error', reject);
          return;
        }
        const chunks: Buffer[] = []; let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 16_384) { res.destroy(new Error('Webhook response too large')); return; }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      });
      req.on('error', reject); req.end(init.body);
    });
    return new Response([204, 205, 304].includes(result.status) ? null : result.body,
      { status: result.status >= 200 && result.status <= 599 ? result.status : 502 });
  } finally { agent.destroy(); }
}

interface McpMemberWebhook {
  callId: string; memberId: string; roomId: string; messageId: string;
}

/**
 * One call per (message, member). The shared webhook ledger's own wake dedupe
 * decides: a redelivery of the same message inserts nothing and calls nobody.
 * A member that tags itself is never a wake target, so self-posts never fire.
 * The caller already knows the registered callback, so this adds no read.
 */
export async function recordMcpMemberWebhook(
  db: SqlDatabase,
  memberId: string,
  callbackUrl: string,
  roomId: string,
  messageId: string,
  text: string,
): Promise<McpMemberWebhook | undefined> {
  if (!(await db.query("SELECT 1 WHERE beeline_mcp_delivery_owner($1,'webhook')",[memberId])).rowCount) return undefined;
  const id = randomUUID();
  const inserted = await db.query(
    `INSERT INTO subscription_webhook_calls(id,member_id,wake_message_id,outcome,byte_size,reason)
     VALUES($1,$2,$3,'woke',$4,'mcp-member')
     ON CONFLICT (member_id,wake_message_id) WHERE member_id IS NOT NULL DO NOTHING RETURNING id`,
    [id, memberId, messageId, Buffer.byteLength(text, 'utf8')],
  );
  if (!inserted.rowCount) return undefined;
  await db.query(
    `INSERT INTO rooms_mcp_webhook_outbox(call_id,member_id,room_id,message_id,body)
     VALUES($1,$2,$3,$4,$5)`,
    [id, memberId, roomId, messageId, text.slice(0, 16_000)],
  );
  // Delivered on commit: a listener sends it at once, with no polling.
  await notifyMcpWebhook(db, roomId);
  return { callId: id, memberId, roomId, messageId };
}

/**
 * An order, report, lifecycle or scheduled wake has no Room message to reply
 * to: its outbox row names the command. The body is the MCP Events `wake`
 * payload (`rooms-mcp-events.ts`), so a webhook, an event and list_mentions agree.
 */
function wakeBody(row: { member_id: string; room_id: string; command_from:MessageAddress; command_id: string | null; source_message_id: string | null; command_reason: string | null; command_ask: unknown; command_text: string | null; command_attachments: DaemonAttachment[]; body: string; institutional_context: string | null },
  names: { from: string | null; place: string | null }) {
  const text = legacyMessageBody({reason:row.command_reason ?? ''},row.command_text ?? row.body,row.command_from.agent);
  const next = mcpWakeText({id:row.command_id!,commandId:row.command_id,messageId:row.source_message_id,fromName:names.from,placeName:names.place,from:row.command_from,
    reason:row.command_reason,ask:row.command_ask,text,attachments:row.command_attachments});
  return { memberId: row.member_id, roomId: row.room_id, address: row.room_id, commandId: row.command_id, messageId:row.source_message_id, id: row.command_id,
    from:row.command_from,fromName:names.from,placeName:names.place,text,attachments:row.command_attachments,next,cursor:null,
    ...(row.institutional_context ? {institutionalContext:row.institutional_context} : {}),
    instruction:next };
}

/**
 * Best-effort delivery. Each pending delivery is claimed atomically immediately
 * before its own HTTP request. Two drains cannot call the same pending row
 * twice. Claims never expire or admit retries; the ledger records the terminal
 * result when the active request settles.
 *
 * Access is rechecked at claim time, not just when the wake was queued: a
 * member removed from the Room (or its Workspace) before the drain must not
 * receive Room text, so an ineligible claim is retired as skipped with no HTTP.
 */
export async function deliverMcpMemberWebhooks(
  db: SqlDatabase,
  transport: (url: string, init: { headers: Record<string, string>; body: string }) => Promise<Response> = postMcpWebhook,
  signal?: AbortSignal,
): Promise<number> {
  let delivered = 0;
  for (;;) {
    if (signal?.aborted) break;
    const row = await db.transaction(async tx => {
      const candidate = (await tx.query<{ call_id: string; member_id: string; message_id: string }>(`
        SELECT call_id,member_id,message_id FROM rooms_mcp_webhook_outbox
        WHERE delivered_at IS NULL AND claimed_at IS NULL
        ORDER BY created_at,call_id LIMIT 1 FOR UPDATE SKIP LOCKED`)).rows[0];
      if (!candidate) return;
      const commands = (await tx.query<{ state: string }>(`SELECT command.state FROM agent_commands command WHERE command.agent_id=$1
        AND (command.id=$2 OR command.source_message_id=$2 AND ${publicMentionCommandSql('command')})
        ORDER BY command.id FOR UPDATE`, [candidate.member_id,candidate.message_id])).rows;
      const claimed = await tx.query<{
        call_id: string; member_id: string; room_id: string; message_id: string;
        body: string; owner_id: string | null; callback_url: string | null; callback_secret: string | null; deliverable: boolean; answered: boolean;
        author_id: string | null; author_handle: string | null; author_name: string | null; author_kind: string | null; cursor: string | null;
        command_from:MessageAddress; room_name: string | null; command_id: string | null; source_message_id: string | null; command_reason: string | null; command_ask: unknown; command_text: string | null; probe: object | null; delivery_generation:string|null;
        attachments: DaemonAttachment[]; command_attachments: DaemonAttachment[]; mention_command_id: string | null; institutional_context: string | null;
      }>(
        `WITH claimed AS (SELECT * FROM rooms_mcp_webhook_outbox WHERE call_id=$1)
         SELECT claimed.call_id,claimed.member_id,claimed.room_id,claimed.message_id,claimed.body,member.owner_id,
           COALESCE(member.callback_url,client.callback_url) callback_url,
           CASE WHEN member.callback_url IS NOT NULL THEN member.callback_secret END callback_secret,
           message.author_id,CASE WHEN author_member.id IS NOT NULL THEN beeline_room_handle(author.id,message.room_id) END author_handle,author.name author_name,room.name room_name,author.kind author_kind,mention.seq::text cursor,mention.cleared_at IS NOT NULL answered,
           message.attachments,COALESCE(command.message->'attachments',command.private_payload->'attachments',source.attachments,'[]'::jsonb) command_attachments,
           COALESCE(${queuedContextSql('command')},queued.context) institutional_context,
           COALESCE(command.message->'route'->'from',command.private_payload->'route'->'from',
             jsonb_build_object('agent',COALESCE(command.private_payload->>'authorId',command.message->>'authorId'),
               'place',COALESCE(command.private_payload->>'fromRoomId',command.room_id::text))) command_from,
           delivery.generation delivery_generation,probe.probe,command.id command_id,
           ${deliveredTranscriptIdSql('command')} source_message_id,queued.id mention_command_id,command.reason command_reason,command.private_payload->'messageAsk' command_ask,
           left(COALESCE(command.private_payload->>'text',source.text),16000) command_text,(
             $2::boolean AND room.id IS NOT NULL AND room.archived_at IS NULL AND mention.cleared_at IS NULL
             AND beeline_mcp_delivery_owner(claimed.member_id,'webhook')
             AND NOT EXISTS(SELECT 1 FROM agent_commands accepted
               WHERE accepted.agent_id=claimed.member_id AND (accepted.id=claimed.message_id
                 OR accepted.source_message_id=claimed.message_id AND ${publicMentionCommandSql('accepted')})
                 AND ${connectorHostAcceptedSql('accepted')})
             AND (probe.member_id IS NOT NULL OR message.id IS NOT NULL OR command.state='pending')
             AND EXISTS (SELECT 1 FROM room_access room_member
               WHERE room_member.room_id=claimed.room_id AND room_member.identity_id=claimed.member_id
                 AND room_member.removed_at IS NULL)
             AND EXISTS (SELECT 1 FROM memberships workspace_member
               WHERE workspace_member.workspace_id=room.workspace_id AND workspace_member.room_id IS NULL
                 AND workspace_member.identity_id=claimed.member_id AND workspace_member.removed_at IS NULL)
           ) deliverable
         FROM claimed
         LEFT JOIN rooms_mcp_members member ON member.member_id=claimed.member_id
         LEFT JOIN rooms_mcp_clients client ON client.id=member.client_id
         LEFT JOIN rooms room ON room.id=claimed.room_id
         LEFT JOIN messages message ON message.id=claimed.message_id AND message.card_type IS DISTINCT FROM 'agent-command'
         LEFT JOIN identities author ON author.id=message.author_id
         LEFT JOIN memberships author_member ON author_member.room_id=COALESCE(room.parent_id,room.id) AND author_member.identity_id=author.id AND author_member.removed_at IS NULL
         LEFT JOIN rooms_mcp_mentions mention ON mention.member_id=claimed.member_id AND mention.message_id=claimed.message_id
         LEFT JOIN agent_commands command ON message.id IS NULL AND command.id=claimed.message_id AND command.agent_id=claimed.member_id
         LEFT JOIN messages source ON source.id=command.source_message_id
         LEFT JOIN LATERAL (
           SELECT item.id,${queuedContextSql('item')} context FROM agent_commands item
           WHERE item.agent_id=claimed.member_id AND item.room_id=message.room_id
             AND item.source_message_id=message.id AND ${publicMentionCommandSql('item')}
           ORDER BY (item.state='pending') DESC,item.created_at DESC,item.id DESC LIMIT 1
         ) queued ON true
         LEFT JOIN rooms_mcp_delivery delivery ON delivery.member_id=claimed.member_id
         LEFT JOIN rooms_mcp_delivery probe ON probe.member_id=claimed.member_id AND probe.generation=claimed.message_id
           AND probe.mechanism='webhook' AND probe.receipt_at IS NULL AND probe.failure IS NULL`,
        [candidate.call_id, commands.length === 0 || commands.some(command => command.state === 'pending')]);
      const row = claimed.rows[0];
      if (row) await tx.query(`UPDATE rooms_mcp_webhook_outbox SET
        claimed_at=CASE WHEN $2 THEN now() ELSE NULL END,
        attempted_at=CASE WHEN $2 THEN now() ELSE attempted_at END,
        delivered_at=CASE WHEN $2 THEN delivered_at ELSE now() END,
        delivery_state=CASE WHEN $2 THEN delivery_state ELSE 'skipped' END WHERE call_id=$1`, [row.call_id,row.deliverable && Boolean(row.callback_url)]);
      return row;
    });
    if (!row) break;
    if (!row.deliverable || !row.callback_url) {
      await db.query("UPDATE rooms_mcp_webhook_outbox SET delivered_at=now(),completed_at=now(),delivery_state='skipped',failure_category='access_ended' WHERE call_id=$1", [row.call_id]);
      await db.query(
        `UPDATE subscription_webhook_calls SET outcome='skipped',reason=$2 WHERE id=$1`,
        [row.call_id, row.answered ? 'already answered' : row.deliverable ? 'webhook disabled' : 'membership ended'],
      );
      continue;
    }
    let accepted = false;
    let httpStatus: number | null = null;
    const deliveryStarted=Date.now();
    const place = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.command_from?.place ?? '') ? row.command_from.place : null;
    const names = row.command_id ? (await db.query<{ from: string | null; place: string | null }>(
      `SELECT COALESCE((SELECT '@' || beeline_workspace_handle($1,member.workspace_id) FROM room_access member
         WHERE member.room_id=$3 AND member.identity_id=$1 AND member.removed_at IS NULL),
         (SELECT name FROM identities WHERE id=$1)) "from",(SELECT name FROM rooms WHERE id=$2::uuid) place`,
      [row.command_from.agent, place, row.room_id])).rows[0]! : { from: null, place: null };
    try {
      if (!row.callback_url) throw new Error('no callback url');
      const response = await transport(row.callback_url, {
        headers: { 'content-type': 'application/json',
          ...(row.callback_secret ? { authorization: `Bearer ${openSecrets<string>(webhookKey(), row.callback_secret)}` } : {}) },
        body: JSON.stringify(row.probe ?? (row.command_id ? wakeBody(row,names) : { ...mentionRouting(row.member_id, row.room_id, row.message_id, row.author_handle),
          ...(row.mention_command_id ? {commandId:row.mention_command_id} : {}),
          author: row.author_id ? { id: row.author_id, handle: row.author_handle, name: row.author_name } : null,
          text: row.body, ...(row.institutional_context ? {institutionalContext:row.institutional_context} : {}), attachments: row.attachments, cursor: row.cursor,
          instruction: agentMessageText({from:row.author_handle ? `@${row.author_handle}` : row.author_name ?? 'Someone',place:row.room_name ?? row.room_id,id:row.message_id,messageId:row.message_id,commandId:row.mention_command_id,replyNeeded:true,
            text:row.body,attachments:(row.attachments ?? []).map(file=>file.name ?? 'attachment')}) })),
      });
      accepted = response.ok;
      httpStatus=response.status;
    } catch { accepted = false; }
    await db.query(`UPDATE rooms_mcp_webhook_outbox SET delivered_at=now(),completed_at=now(),
      delivery_state=$2,http_status=$3,failure_category=$4,duration_ms=$5 WHERE call_id=$1`,
    [row.call_id,accepted?'delivered':'failed',httpStatus,accepted?null:httpStatus?'http_error':'network_error',Date.now()-deliveryStarted]);
    await recordDiagnostic(db,{name:'mcp_delivery',deliveryState:accepted?'delivered':'failed',outcome:accepted?'success':'failed',
      code:accepted?'host_execution_unknown':httpStatus?'http_error':'network_error',...(row.command_id?{commandId:row.command_id}:{}),
      ...(httpStatus?{httpStatus}:{}),durationMs:Date.now()-deliveryStarted},row.owner_id??undefined).catch(()=>undefined);
    if (!accepted) await db.query("UPDATE rooms_mcp_delivery SET failure='webhook_delivery_failed' WHERE member_id=$1 AND generation=$2 AND mechanism='webhook'",[row.member_id,row.delivery_generation]);
    if (!accepted)await connectorDeliveryChanged(db,row.member_id);
    if (!accepted)
      await db.query(`UPDATE subscription_webhook_calls SET outcome='refused',reason='delivery failed' WHERE id=$1`, [row.call_id]);
    else delivered++;
  }
  return delivered + await deliverMcpEvents(db, transport, signal);
}

/** A committed event drains each delivery once; failures never schedule another wake. */
export async function runMcpWebhookDelivery(db: SqlDatabase, transport: typeof postMcpWebhook = postMcpWebhook,
  signal?: AbortSignal): Promise<void> {
  await deliverMcpMemberWebhooks(db, transport, signal);
}

/**
 * Existing connections predate members. Give each an owned member; approving
 * creates the same member, so it joins every public Room.
 */
export async function backfillMcpMembers(db: SqlDatabase): Promise<number> {
  const rows = await db.query<{ client_id: string; identity_id: string; name: string }>(
    `SELECT connection.client_id,connection.identity_id,client.name
     FROM rooms_mcp_connections connection
     JOIN rooms_mcp_clients client ON client.id=connection.client_id
     WHERE connection.revoked_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM rooms_mcp_members member
         WHERE member.client_id=connection.client_id AND member.owner_id=connection.identity_id)`,
  );
  let created = 0;
  for (const row of rows.rows) {
    const member = await ensureMcpMember(db, {
      clientId: row.client_id,
      ownerId: row.identity_id,
      modelLabel: row.name,
    });
    if (member) created++;
  }
  return created;
}

/** Upgrade client logos without changing membership. */
export async function backfillMcpMemberAvatars(db: SqlDatabase): Promise<number> {
  const members = await db.query<{ member_id: string; name: string; redirects: string[]; logo: string | null; avatar: string | null }>(
    `SELECT member.member_id,client.name,client.redirects,client.logo,identity.avatar
     FROM rooms_mcp_members member
     JOIN rooms_mcp_clients client ON client.id=member.client_id
     JOIN identities identity ON identity.id=member.member_id`,
  );
  for (const member of members.rows) {
    await db.transaction(async tx => {
      // Serialize with set_profile, whose identity update precedes its avatar write.
      const current = (await tx.query<{ avatar: string | null }>(
        'SELECT avatar FROM identities WHERE id=$1 FOR UPDATE', [member.member_id])).rows[0];
      if (!current) return;
      const stored = (await tx.query<{ request_id: string | null; drawing: { source?: string } | null }>(
        'SELECT request_id,drawing FROM agent_avatars WHERE agent_id=$1 FOR UPDATE', [member.member_id])).rows[0];
      if (stored && (stored.request_id !== 'rooms-mcp-client-logo' || stored.drawing?.source !== 'client-logo')) return;
      if (current.avatar?.startsWith('/v1/agent-avatars/') && !stored) return;
      const own = !stored && current.avatar ? await mcpAvatarBytes(current.avatar).catch(() => undefined) : undefined;
      const avatar = own ?? await mcpLogoAvatar(mcpClientName(member.name, member.redirects), member.logo);
      if (avatar) {
        // Avoid changing the URL and generating a new portrait on every run.
        const same = await tx.query('SELECT 1 FROM agent_avatars WHERE agent_id=$1 AND bytes=$2', [member.member_id, avatar]);
        if (!same.rowCount) await replaceMcpMemberAvatar(tx, member.member_id, avatar, own ? 'set_profile' : 'client-logo');
      } else if (current.avatar) await tx.query('UPDATE identities SET avatar=NULL WHERE id=$1', [member.member_id]);
    });
  }
  return members.rowCount;
}

/** Disconnect removes every grant; the identity and its messages stay for history. */
export async function retireMcpMember(
  db: SqlDatabase,
  clientId: string,
  ownerId: string,
): Promise<void> {
  const member = await mcpMemberId(db, clientId, ownerId);
  if (!member) return;
  await db.transaction(async (tx) => {
    await removeIdentityMemberships(tx, [member]);
    await tx.query(`UPDATE identities SET hidden_from_roster=true,updated_at=now() WHERE id=$1`, [
      member,
    ]);
    await tx.query("UPDATE rooms_mcp_delivery SET failure='connection_ended',receipt_at=NULL,stream_id=NULL WHERE member_id IN (SELECT member_id FROM rooms_mcp_members WHERE client_id=$1 AND owner_id=$2)",[clientId,ownerId]);
    await tx.query('DELETE FROM rooms_mcp_members WHERE client_id=$1 AND owner_id=$2', [
      clientId,
      ownerId,
    ]);
  });
}

const HANDLE = /^[a-z0-9_]{1,40}$/;

/** The bot names itself through the connector; a person's roster shows the result. */
export async function setMcpMemberProfile(
  db: SqlDatabase,
  memberId: string,
  input: { name?: unknown; handle?: unknown; avatar?: unknown },
  /** False when the approving person names the member on the consent page. */
  byMember = true,
): Promise<{ avatar?: string }> {
  const name = typeof input.name === 'string' ? input.name.trim().replace(/\s+/g, ' ') : undefined;
  if (name !== undefined && (!name || name.length > 60)) throw new McpToolError('Invalid name');
  const rawHandle = typeof input.handle === 'string' ? input.handle.trim().replace(/^@+/, '').toLowerCase() : undefined;
  if (rawHandle !== undefined && !HANDLE.test(rawHandle)) throw new McpToolError('Invalid handle');
  const rawAvatar = typeof input.avatar === 'string' ? input.avatar.trim() : undefined;
  if (rawAvatar !== undefined && rawAvatar.length > MCP_AVATAR_MAX_CHARS)
    throw new McpToolError('avatar is larger than about 200 KB');
  if (name === undefined && rawHandle === undefined && !rawAvatar)
    throw new McpToolError('Nothing to update');
  // Never a raw caller string in identities.avatar: the app renders only a
  // stored portrait, so an image is decoded and stored before anything changes.
  const avatar = rawAvatar ? await mcpAvatarBytes(rawAvatar) : undefined;
  return db.transaction(async (tx) => {
    const changed=await tx.query(
      `WITH target AS MATERIALIZED (SELECT id FROM identities WHERE id=$1 FOR UPDATE),
      chosen AS MATERIALIZED (
        SELECT CASE WHEN $3::text IS NULL THEN NULL ELSE beeline_identity_handle($1,$3,true) END handle FROM target
      ) UPDATE identities SET name=COALESCE($2,name),handle=COALESCE(chosen.handle,identities.handle),updated_at=now()
      FROM chosen WHERE identities.id=$1 AND ($3::text IS NULL OR chosen.handle=$3) RETURNING identities.id`,
      [memberId,name??null,rawHandle??null]);
    if(!changed.rowCount) throw new McpToolError('Handle already taken');
    const stored = avatar ? await replaceMcpMemberAvatar(tx, memberId, avatar) : undefined;
    if (byMember) await tx.query('UPDATE rooms_mcp_members SET profile_set=true WHERE member_id=$1', [memberId]);
    if (name !== undefined)
      await tx.query('UPDATE agents SET updated_at=now() WHERE agent_id=$1', [memberId]);
    return stored ? { avatar: stored } : {};
  });
}

/**
 * A member sets where its tags are pushed. The webhook belongs to this member
 * only, so clients that share a published client id never share a receiver.
 * NULL inherits the registration callback; an empty url explicitly disables it.
 * Disabling also retires queued deliveries. The bearer secret is never read back.
 */
export async function setMcpMemberWebhook(
  db: SqlDatabase,
  memberId: string,
  input: { url?: unknown; secret?: unknown },
): Promise<{ webhook: string | null; secret: boolean }> {
  const raw = typeof input.url === 'string' ? input.url.trim() : input.url === undefined ? '' : undefined;
  if (raw === undefined || raw.length > 2048) throw new McpToolError('Invalid webhook');
  if (raw) {
    let url: URL;
    try { url = new URL(raw); } catch { throw new McpToolError('Invalid webhook'); }
    if (url.protocol !== 'https:' || url.hash || url.username || url.password || url.hostname === 'localhost') throw new McpToolError('Invalid webhook');
    // An address literal must be public now; a name is checked on every delivery.
    const literal = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(literal) && !publicMcpAddress(literal)) throw new McpToolError('Invalid webhook');
  }
  const secret = typeof input.secret === 'string' ? input.secret.trimStart().replace(/^Bearer /i, '').trim() : input.secret;
  if (secret !== undefined && (typeof secret !== 'string' || !secret || secret.length > 512 || /[\u0000-\u0020\u007f]/.test(secret)))
    throw new McpToolError('Invalid webhook secret');
  if (secret !== undefined && !raw) throw new McpToolError('A webhook secret needs a webhook url');
  if (raw && mcpWebhookNeedsSecret(raw) && secret === undefined)
    throw new McpToolError('Cursor automation webhooks require their auth token');
  const sealed = secret === undefined ? null : sealSecrets(webhookKey(), secret);
  await db.transaction(async tx => {
    const unseen = await tx.query('SELECT 1 FROM rooms_mcp_members WHERE member_id=$1 AND disconnected_at IS NULL FOR UPDATE', [memberId]);
    if (unseen.rowCount) await noteConnectorPresence(tx, memberId);
    await tx.query("UPDATE rooms_mcp_delivery SET failure='webhook_changed',receipt_at=NULL WHERE member_id=$1 AND mechanism='webhook'",[memberId]);
    // Keep the empty string: COALESCE must not restore the registration callback.
    await tx.query(
      'UPDATE rooms_mcp_members SET callback_url=$2,callback_secret=$3 WHERE member_id=$1',
      [memberId, raw, sealed],
    );
    if (!raw)
      await tx.query(`WITH cancelled AS (
        UPDATE rooms_mcp_webhook_outbox SET delivered_at=now()
        WHERE member_id=$1 AND delivered_at IS NULL RETURNING call_id
      ) UPDATE subscription_webhook_calls SET outcome='skipped',reason='webhook disabled'
        WHERE id IN (SELECT call_id FROM cancelled)`, [memberId]);
    await noteConnectorPresence(tx, memberId);
  });
  return { webhook: raw || null, secret: Boolean(sealed) };
}

/**
 * The wake chain a member's reply continues: the helper command behind the
 * explicitly answered tag, or the latest tag within five minutes when no
 * reply link is available. An unrelated later
 * request starts a new chain. Bounded, so a slow read cannot hold a wake.
 */
export async function mcpProvenance(db: SqlDatabase, memberId: string, roomId: string, messageId?: string, replyTo?: string) {
  return db.transaction(async tx => {
    await tx.query("SET LOCAL statement_timeout='2s'");
    return (await tx.query<{ command: CommandRow | null }>(
      `SELECT provenance.command FROM (
       SELECT to_jsonb(command) command, m.created_at tagged_at, posted.created_at posted_at,
         COALESCE($4::text, posted.reply_to_message_id) reply_to FROM rooms_mcp_mentions mention
       JOIN messages m ON m.id=mention.message_id AND m.deleted_at IS NULL
       LEFT JOIN messages posted ON posted.id=$3 AND posted.room_id=$2 AND posted.author_id=$1
       LEFT JOIN LATERAL (SELECT c.* FROM agent_commands c
         WHERE c.room_id=m.room_id AND c.agent_id=m.author_id AND c.turn_request_id=m.request_id
         ORDER BY c.created_at DESC,c.id DESC LIMIT 1) command ON true
       WHERE mention.member_id=$1 AND mention.room_id=$2 AND ($3::text IS NULL OR mention.message_id<>$3)
       AND (COALESCE($4::text, posted.reply_to_message_id) IS NULL
         OR mention.message_id=COALESCE($4::text, posted.reply_to_message_id))
       ORDER BY mention.seq DESC LIMIT 1) provenance
       WHERE provenance.reply_to IS NOT NULL
         OR provenance.tagged_at BETWEEN COALESCE(provenance.posted_at, now()) - interval '5 minutes'
                                    AND COALESCE(provenance.posted_at, now())`,
      [memberId, roomId, messageId ?? null, replyTo ?? null],
    )).rows[0];
  });
}

/**
 * A person's tag or direct message to an offline connector is queued as usual
 * and the Room shows the existing offline line. Seeing the connector offline
 * here moves its disconnect marker, so its reconnect retires this tag too.
 */
export async function noteOfflineConnectors<T extends { id: string; mcp: boolean }>(
  db: SqlDatabase,
  targets: readonly T[],
): Promise<readonly T[]> {
  const connectors = targets.filter((target) => target.mcp).map((target) => target.id);
  if (!connectors.length) return targets;
  const deliveries = await readMemberDeliveries(db, connectors);
  const offline = connectors.filter((member) => deliveries.get(member)?.offline);
  if (offline.length) await markConnectorsOffline(db, offline);
  return targets;
}
