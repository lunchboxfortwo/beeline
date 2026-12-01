import { createHash } from 'node:crypto';
import { SYSTEM_IDENTITY_ID } from '@beeline/api-contract/system-identity';
import type { AgentCommandInput, CommandRow, PrivateCommandPayload } from './agent-command.js';
import type { SqlDatabase } from './database.js';
import { isChannelMentionToken, typedMentionHandles } from './message-mentions.js';
import { modelText, SYSTEM_AUTHOR_ID, type Composed } from './message-origin.js';
import { recordedMessageRoute } from './message-route.js';
import { ensureSystemIdentity } from './system-line.js';

type Attachment = NonNullable<PrivateCommandPayload['attachments']>[number];

export type PeerReplyWakeOutput =
  | {
      kind: 'answer';
      outputId: string;
      text: string;
      attachments?: readonly Attachment[];
      batchCommandIds?: readonly string[];
      invocationId?: string;
      suppressCrossRoom?: boolean;
      allowPill?: boolean;
    }
  | { kind: 'failed'; outputId: string; text: Composed<'system'> };

export type PeerReplyCard = {
  kind: 'reply';
  text: string;
  recipient: {
    id: string;
    name: string;
    handle?: string;
    kind: 'agent';
  };
  placeName?: string;
};

export type PeerReplyPlan = {
  wake: AgentCommandInput & { audienceId: string; allowArchivedOrigin: true };
  pillCard?: PeerReplyCard;
};

/**
 * Derive batch-wide peer-reply safeguards once for a shared closing answer.
 * Mixed return rooms suppress automatic cross-room forwarding; mixed human or
 * multi-agent batches stay plain instead of folding into a single-agent pill.
 */
export async function peerReplyBatchFlags(
  db: SqlDatabase,
  items: readonly CommandRow[],
): Promise<{ suppressCrossRoom: boolean; allowPill: boolean }> {
  if (items.length <= 1) return { suppressCrossRoom: false, allowPill: true };
  const routes = await Promise.all(items.map((item) => recordedMessageRoute(db, item)));
  const returnRooms = new Set(
    items.map((item, index) => routes[index]!.from.place || item.return_room_id || item.room_id),
  );
  const senderIds = [...new Set(routes.map((route) => route.from.agent).filter((id): id is string => Boolean(id)))];
  const agentSenders = senderIds.length
    ? new Set(
        (await db.query<{ id: string }>(
          "SELECT id FROM identities WHERE id=ANY($1::text[]) AND kind='agent'",
          [senderIds],
        )).rows.map((row) => row.id),
      )
    : new Set<string>();
  const hasNonAgent = routes.some((route) => !route.from.agent || !agentSenders.has(route.from.agent));
  const allFromSameAgent = !hasNonAgent && senderIds.length === 1 && returnRooms.size === 1;
  return {
    suppressCrossRoom: returnRooms.size > 1,
    allowPill: allFromSameAgent,
  };
}

/**
 * Plan one informational `reply` wake (and optional pill metadata) for the
 * sending agent when a chat or thread turn triggered by another agent's
 * request (`message(type:"normal")`, incoming `blocked`, repo-less
 * `open_thread`, or a `reply` carrying an `ask`) finishes and did not already
 * reply back to that sender. Failures can also wake senders of legacy orders
 * and repository thread assignments.
 */
export async function planPeerReplyWake(
  db: SqlDatabase,
  item: CommandRow,
  output: PeerReplyWakeOutput,
): Promise<PeerReplyPlan | undefined> {
  const payload = item.private_payload;
  const isCornerObjective = item.reason === 'corner_objective';
  const isMessageRequest = (item.reason === 'message' || isCornerObjective) && payload?.kind === 'message';
  const isAskedReply = item.reason === 'reply' && payload?.kind === 'reply' && Boolean(payload.messageAsk);
  const failedOrder = output.kind === 'failed' && item.reason === 'order' && payload?.kind === 'order';
  if (
    (!isMessageRequest && !isAskedReply && !failedOrder) ||
    payload?.automatic ||
    payload?.selfWake ||
    item.review_context ||
    item.posted_reply_id
  ) {
    return undefined;
  }
  const sender = (await recordedMessageRoute(db, item)).from;
  if (
    !sender.agent ||
    !sender.place ||
    sender.agent === item.agent_id ||
    sender.agent === SYSTEM_IDENTITY_ID
  ) {
    return undefined;
  }
  if (output.kind === 'answer' && output.suppressCrossRoom && sender.place !== item.room_id) {
    return undefined;
  }
  const handles = output.kind === 'answer' ? [...typedMentionHandles(output.text)] : [];
  const channelTag = handles.some(isChannelMentionToken);
  const lowerHandles = handles.map((handle) => handle.toLowerCase());
  const batchIds = [
    ...new Set([item.id, ...(output.kind === 'answer' ? (output.batchCommandIds ?? []) : [])]),
  ];
  const invocationId = output.kind === 'answer' ? (output.invocationId ?? null) : null;
  const eligible = (await db.query<{
    ok: boolean;
    sender_name: string | null;
    sender_handle: string | null;
    destination_name: string | null;
    human_tagged: boolean;
  }>(
    `SELECT true ok,
       NULLIF(sender.name,'') sender_name,
       beeline_room_handle(sender.id,origin.id) sender_handle,
       CASE WHEN destination.id<>origin.id THEN NULLIF(destination.name,'') END destination_name,
       EXISTS(
         SELECT 1 FROM memberships hm
         JOIN identities hi ON hi.id=hm.identity_id AND hi.kind='human'
         WHERE hm.room_id=COALESCE(origin.parent_id,origin.id)
           AND hm.removed_at IS NULL
           AND lower(beeline_workspace_handle(hi.id,origin.workspace_id))=ANY($8::text[])
       ) human_tagged
     FROM rooms origin
     LEFT JOIN rooms parent ON parent.id=origin.parent_id
     JOIN rooms destination ON destination.id=$2 AND destination.archived_at IS NULL
     JOIN identities sender ON sender.id=$3 AND sender.kind='agent'
     JOIN memberships member
       ON member.room_id=COALESCE(destination.parent_id,destination.id)
       AND member.identity_id=sender.id
       AND member.removed_at IS NULL
     LEFT JOIN LATERAL (
       SELECT brief.approval_basis->>'repositoryWork' repository_work
       FROM corner_brief_revisions brief
       WHERE brief.corner_id=origin.id
       ORDER BY brief.revision DESC
       LIMIT 1
     ) latest_brief ON true
     WHERE origin.id=$1
       AND (
         NOT $7::boolean
         OR (
           origin.parent_id IS NOT NULL
           AND (
             latest_brief.repository_work='false'
             OR (
               COALESCE(latest_brief.repository_work,'')<>'true'
               AND origin.repository_key IS NULL
               AND parent.repository_key IS NULL
               AND parent.repository_resolution IS DISTINCT FROM 'repository'
             )
           )
         )
       )
       AND NOT EXISTS(
         SELECT 1 FROM agent_commands child
         WHERE child.agent_id=$3
           AND child.room_id=$2
           AND child.reason IN ('reply','message')
           AND (
             child.parent_command_id=ANY($4::text[])
             OR ($6::text IS NOT NULL AND EXISTS(
               SELECT 1 FROM agent_invocations inv
               WHERE inv.invocation_id=$6
                 AND (inv.command_id=$5 OR $5=ANY(inv.batched_command_ids))
                 AND (child.parent_command_id=inv.command_id OR child.parent_command_id=ANY(inv.batched_command_ids))
             ))
           )
       )
     LIMIT 1`,
    [item.room_id, sender.place, sender.agent, batchIds, item.id, invocationId,
      isCornerObjective && output.kind === 'answer', lowerHandles],
  )).rows[0];
  if (!eligible) return undefined;
  const tagsHuman = channelTag || Boolean(eligible.human_tagged);
  if (output.kind === 'answer' && payload?.reportStatus === 'blocked' && tagsHuman) {
    return undefined;
  }
  if (output.kind === 'failed') await ensureSystemIdentity(db);
  const from = {
    agent: output.kind === 'failed' ? SYSTEM_AUTHOR_ID : item.agent_id,
    place: item.room_id,
  };
  const voice = output.kind === 'failed'
    ? { authorId: SYSTEM_AUTHOR_ID, text: output.text }
    : { authorId: item.agent_id, text: modelText(output.text || '(shared attachments)') };
  const attachments = output.kind === 'answer' && output.attachments?.length
    ? [...output.attachments]
    : undefined;
  const wake: PeerReplyPlan['wake'] = {
    id: createHash('sha256')
      .update(`peer-reply:${sender.place}:${sender.agent}:${output.outputId}`)
      .digest('hex'),
    roomId: sender.place,
    agentId: sender.agent,
    sourceMessageId: null,
    audienceId: sender.agent,
    allowArchivedOrigin: true,
    reason: 'reply',
    parent: item,
    privatePayload: {
      kind: 'reply',
      ...voice,
      route: { from, to: sender },
      inReplyTo: item.id,
      fromRoomId: item.room_id,
      returnIdentityId: from.agent,
      ...(attachments ? { attachments } : {}),
    },
  };
  const pillCard: PeerReplyCard | undefined =
    output.kind === 'answer' &&
    output.allowPill !== false &&
    !tagsHuman &&
    !attachments?.length &&
    Boolean(output.text.trim())
      ? {
          kind: 'reply',
          text: output.text,
          recipient: {
            id: sender.agent,
            name: eligible.sender_name || eligible.sender_handle || sender.agent.slice(0, 8),
            ...(eligible.sender_handle ? { handle: eligible.sender_handle } : {}),
            kind: 'agent',
          },
          ...(eligible.destination_name ? { placeName: eligible.destination_name } : {}),
        }
      : undefined;
  return { wake, ...(pillCard ? { pillCard } : {}) };
}

/**
 * Build one informational `reply` wake for the sending agent when a turn
 * finishes with normal output or a failure.
 */
export async function peerReplyWakeInput(
  db: SqlDatabase,
  item: CommandRow,
  output: PeerReplyWakeOutput,
): Promise<(AgentCommandInput & { audienceId: string; allowArchivedOrigin: true }) | undefined> {
  return (await planPeerReplyWake(db, item, output))?.wake;
}
