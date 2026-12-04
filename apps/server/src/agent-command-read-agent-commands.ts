import { connectorHostAcceptedSql } from './rooms-mcp-delivery.js';
import { legacyMessageBody } from './messaging-cutover.js';
import { publicMentionCommandSql } from './owed-mentions.js';
import type { AgentCommand,AgentPlaceReset,CornerListResult,OpenBacklogTask,RoomInboxResult } from '@beeline/api-contract/daemon';
import { OPERATOR_OWNER_ID } from '@beeline/api-contract/daemon';
import { cornerShortTitle, isResumeKind } from '@beeline/api-contract/phone';
import { SYSTEM_IDENTITY_ID } from '@beeline/api-contract/system-identity';
import type { CornerLifecycleView } from '@beeline/api-contract/phone';
import { CommandRow,createAgentCommand } from './agent-command.js';
import { checkFailureLogBody,reportedHeadBody } from './github-event-body.js';
import { advanceCorner } from './corner-lifecycle.js';
import { cornerLifecycleSql } from './corner-github-cache.js';
import { currentIdleReportSql } from './corner-idle.js';
import { cornerObjectiveSql } from './corner-objective.js';
import { cornerImplementerSql, cornerOwnerSql } from './corner-worker.js';
import type { SqlDatabase } from './database.js';
import { currentRoomHandleSql } from './message-mentions.js';
import { deliveredTranscriptIdSql } from './message-route.js';
import { savedScheduleCommand } from './scheduled-command-authority.js';
import { readAgentPlaceResets } from './agent-place-reset.js';

const AUTHORITATIVE_FETCH_REASONS = new Set([
  'corner_review_dispatch',
  'corner_review_needed',
  'corner_merge_conflict',
  'corner_land',
  'corner_merge_refused',
  'corner_check',
]);

const AUTHORITATIVE_FETCH_EVENTS = new Set([
  'check-passed',
  'check-failed',
  'merge-conflict',
  'review-requested',
  'pr-ready',
]);

type QueueSource = CommandRow & Record<'sender_handle' | 'sender_name', string | null>;

type ReviewRollup = Pick<CornerLifecycleView, 'checks' | 'checksSummary'>;

export function queuedWakeBody(item: CommandRow & { review_rollup?: ReviewRollup | null }, body: string): string {
  const rollup = item.review_rollup;
  if (!rollup) return legacyMessageBody(item, body);
  const kind = item.message?.systemEvent?.kind;
  if (kind === 'check-passed' || kind === 'check-failed') {
    // Replace the check announcement while retaining the prior reviewer note.
    const newline = body.indexOf('\n');
    body = newline < 0 ? '' : body.slice(newline + 1);
  }
  const checks = rollup.checksSummary?.checks ?? [];
  return [body, `Checks: ${rollup.checksSummary?.status ?? rollup.checks}`,
    ...checks.map(check => `- ${check.name}: ${check.status}`)].filter(Boolean).join('\n');
}

/** One durable queue read, shared by helper push and connected-app delivery. */
export async function readAgentQueueRows(db:SqlDatabase,agentId:string,options: { roomId?: string; pairedWithMentions?: boolean } = {}) {
  // Idle notices describe one episode, unlike accepted human work. Retire an
  // obsolete episode through the terminal owner before delivering the queue.
  // Retire unstarted notices for superseded PR targets before returning the queue.
  // Public tags and DMs with a mention record are delivered by message ID.
  // The queued command still owns the request and resolves its reply route.
  const wakeSource = options.pairedWithMentions ? `AND NOT (${publicMentionCommandSql('item')}
      AND EXISTS(SELECT 1 FROM rooms_mcp_mentions mention
        WHERE mention.member_id=item.agent_id AND mention.room_id=item.room_id
          AND mention.message_id=item.source_message_id))` : '';
  return db.query<QueueSource & { parent_room_id: string | null; room_name: string | null;
    return_room_name: string | null; offline_seconds: number | null; operator_agent:boolean;
    selected_model: string | null; selected_effort: string | null; fast_mode: boolean | null;
    review_rollup: ReviewRollup | null; observed_head_sha: string | null; delivered_message_id: string | null;
    thread_role: AgentCommand['threadRole'] | null }>(
    `WITH queued AS MATERIALIZED (
       SELECT * FROM agent_commands WHERE agent_id=$1 AND ($2::text IS NULL OR room_id::text=$2) AND state='pending' AND action<>'restart'
     ), obsolete AS MATERIALIZED (
       SELECT item.id,'complete' outcome,NULL reason,NULL result_id
       FROM queued item WHERE item.private_payload->>'authorId'='${SYSTEM_IDENTITY_ID}'
         AND item.private_payload->>'automatic'='true' AND item.private_payload->>'idleSince' IS NOT NULL
         AND NOT ${currentIdleReportSql('item')}
       UNION ALL
       SELECT item.id,'cancelled','stale_review_head',NULL FROM queued item
       WHERE ${stalePrNoticeSql('item')}
       UNION ALL
       SELECT item.id,'cancelled','corner_close',NULL FROM queued item
       JOIN rooms room ON room.id=item.room_id AND room.parent_id IS NOT NULL AND room.archived_at IS NOT NULL
       WHERE NOT EXISTS(
         SELECT 1 FROM agent_turns turn
         JOIN agent_commands first ON first.agent_id=item.agent_id AND first.room_id=item.room_id
           AND first.turn_request_id=turn.request_id
         JOIN agent_invocations inv ON inv.command_id=first.id AND inv.invocation_id=turn.invocation_id
         WHERE turn.agent_id=item.agent_id AND turn.room_id=item.room_id
           AND turn.status='working' AND NOT inv.ended
           AND (item.id=first.id OR item.id=ANY(inv.batched_command_ids))
       )
       UNION ALL
       SELECT item.id,'complete',NULL,report.id FROM queued item
       JOIN LATERAL (
         SELECT message.id FROM messages message
         WHERE item.reason='schedule' AND message.room_id=item.room_id AND message.author_id=item.agent_id
           AND message.deleted_at IS NULL
           AND (message.id=item.result_message_id OR
             (message.request_id=item.turn_request_id AND
               (message.card ? 'reportStatus' OR message.card->>'kind'='reply')))
         ORDER BY message.created_at DESC,message.id DESC LIMIT 1
       ) report ON true
     ), retired AS MATERIALIZED (
       SELECT obsolete.id FROM obsolete LEFT JOIN LATERAL
         beeline_finish_agent_command(obsolete.id,obsolete.outcome,obsolete.reason,obsolete.result_id) ended ON true
     ) SELECT item.*,${deliveredTranscriptIdSql('item')} delivered_message_id,
       room.parent_id parent_room_id,room.name room_name,return_room.name return_room_name,
       ${currentRoomHandleSql('sender.id','item.room_id')} sender_handle,
       sender.name sender_name,
       agent.owner_id='${OPERATOR_OWNER_ID}' operator_agent,
       agent.selected_model,agent.selected_effort,agent.fast_mode,
       CASE WHEN item.reason='corner_review_dispatch' AND corner_cache.corner_id IS NOT NULL
         AND corner_cache.lifecycle->'pr'->>'headSha'=item.review_context->>'headSha'
         AND corner_cache.lifecycle->'pr'->'number'=item.review_context->'pullRequest'
         THEN jsonb_build_object(
           'checks',corner_cache.lifecycle->'checks','checksSummary',corner_cache.lifecycle->'checksSummary') END review_rollup,
       CASE WHEN room.parent_id IS NOT NULL THEN COALESCE(
         NULLIF(item.review_context->>'headSha',''),
         NULLIF(corner_cache.lifecycle->'pr'->>'headSha','')
       ) END observed_head_sha,
       CASE WHEN thread.role IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object('role',thread.role,
         'implementerHandle',beeline_workspace_handle(thread.implementer_id,thread.workspace_id),
         'reviewerHandle',beeline_workspace_handle(thread.reviewer_id,thread.workspace_id),
         'review',CASE WHEN thread.role='reviewer' AND item.reason='corner_review_dispatch'
           AND corner_cache.lifecycle->'pr'->'number' IS NOT NULL AND NULLIF(corner_cache.lifecycle->'pr'->>'headSha','') IS NOT NULL
           THEN jsonb_build_object('pullRequestNumber',(corner_cache.lifecycle->'pr'->>'number')::int,
             'headSha',corner_cache.lifecycle->'pr'->>'headSha',
             'briefRevision',(SELECT max(revision)::int FROM corner_brief_revisions WHERE corner_id=item.room_id)) END)) END thread_role,
       CASE WHEN item.created_at<=connection.connected_at THEN
         EXTRACT(EPOCH FROM connection.connected_at-connection.offline_since)::double precision END offline_seconds
     FROM queued item
     LEFT JOIN rooms room ON room.id=item.room_id
     LEFT JOIN identities sender ON sender.id=COALESCE(item.private_payload->>'authorId',item.message->>'authorId')
       AND sender.id<>'${SYSTEM_IDENTITY_ID}'
     LEFT JOIN rooms return_room ON return_room.id=COALESCE(item.return_room_id,item.room_id)
     LEFT JOIN agent_connections connection ON connection.agent_id=item.agent_id
     LEFT JOIN agents agent ON agent.agent_id=item.agent_id
     LEFT JOIN corner_github_cache corner_cache ON room.parent_id IS NOT NULL AND corner_cache.corner_id=item.room_id
     LEFT JOIN LATERAL (
       SELECT ids.*,CASE WHEN item.agent_id=ids.implementer_id THEN 'implementer'
         WHEN item.agent_id=ids.reviewer_id THEN 'reviewer' END role FROM (
         SELECT ${cornerImplementerSql('fact', 'corner')} implementer_id,
           COALESCE(fact.reviewer_agent_id,parent.reviewer_agent_id) reviewer_id,corner.workspace_id
         FROM rooms corner JOIN rooms parent ON parent.id=corner.parent_id
         LEFT JOIN corner_facts fact ON fact.corner_id=corner.id
         WHERE corner.id=item.room_id) ids
     ) thread ON room.parent_id IS NOT NULL
     WHERE NOT EXISTS(SELECT 1 FROM retired WHERE retired.id=item.id)
       AND NOT ${connectorHostAcceptedSql('item')}
       ${wakeSource}
     ORDER BY item.inbox_sequence,item.created_at,item.id`, [agentId, options.roomId ?? null]);
 }

/** Retire unstarted PR notices at delivery. Reviewer requests also expire on approval or a revised brief. */
function stalePrNoticeSql(item: string): string {
  const corner = `COALESCE((${item}.review_context->>'cornerId')::uuid,${item}.room_id)`;
  const pr = `${cornerLifecycleSql(corner)}->'pr'`;
  // Older message-backed notices already carry the reported head on their source event.
  const noticeHead = `COALESCE(${item}.message#>>'{systemEvent,object,headSha}',${item}.review_context->>'headSha')`;
  return `(CASE
    WHEN ${item}.reason IN ('corner_review_dispatch','subscribed_event')
      AND ${item}.review_context->>'headSha' IS NOT NULL AND ${item}.review_context->>'purpose' IS NULL
      THEN (${item}.review_context->>'headSha' IS DISTINCT FROM ${pr}->>'headSha'
      OR ${item}.review_context->'pullRequest' IS DISTINCT FROM ${pr}->'number'
      OR (${item}.review_context->>'briefRevision')::int IS DISTINCT FROM
        COALESCE((SELECT max(revision) FROM corner_brief_revisions WHERE corner_id=${corner}),0)
      OR EXISTS(SELECT 1 FROM corner_merge_approvals approval WHERE approval.corner_id=${corner}
        AND approval.head_sha=${item}.review_context->>'headSha'
        AND approval.pull_request_number=(${item}.review_context->>'pullRequest')::int))
    WHEN ${item}.reason IN ('corner_check','corner_merge_conflict','corner_merge_refused','corner_land')
      OR (${item}.reason='report' AND ${item}.review_context->>'purpose'='approval')
      THEN ${noticeHead} IS NOT NULL AND ${pr}->>'headSha' IS NOT NULL
        AND (${noticeHead} <> ${pr}->>'headSha'
          OR ${item}.review_context->>'pullRequest' <> ${pr}->>'number')
        AND NOT EXISTS(SELECT 1 FROM agent_commands first_command
          JOIN agent_invocations inv ON inv.command_id=first_command.id
          WHERE first_command.room_id=${item}.room_id AND first_command.agent_id=${item}.agent_id
            AND ${item}.id=ANY(inv.batched_command_ids))
    ELSE false END
    AND NOT EXISTS(SELECT 1 FROM agent_turns started WHERE started.agent_id=${item}.agent_id
      AND started.request_id=${item}.turn_request_id))`;
}

/** Batch active thread summaries across places in one SQL round-trip. */
async function readBatchedActiveThreads(
  db: SqlDatabase,
  placeIds: readonly string[],
  agentId: string,
): Promise<Map<string, CornerListResult>> {
  const result = new Map<string, CornerListResult>(placeIds.map((id) => [id, { corners: [] }]));
  if (!placeIds.length) return result;
  const rows = await db.query<{
    place_id: string;
    id: string;
    parent_id: string;
    created_by: string | null;
    archived: boolean;
    closed_at: Date | null;
    lifecycle: CornerLifecycleView;
    name: string;
    objective: string;
  }>(
    `WITH requested AS (SELECT DISTINCT unnest($1::uuid[]) AS place_id)
     SELECT req.place_id,r.id,r.parent_id,r.name,r.archived_at closed_at,${cornerObjectiveSql('r')} objective,${cornerLifecycleSql('f.corner_id')},
            COALESCE(${cornerOwnerSql('r.id')},r.created_by) created_by,
            r.archived_at IS NOT NULL archived
     FROM requested req
     JOIN rooms r ON (r.parent_id=req.place_id OR (EXISTS(SELECT 1 FROM rooms dm WHERE dm.id=req.place_id AND dm.direct_participants IS NOT NULL)
       AND EXISTS(SELECT 1 FROM memberships target WHERE target.room_id=r.parent_id AND target.identity_id=$2 AND target.removed_at IS NULL)))
     JOIN corner_facts f ON f.corner_id=r.id
     WHERE r.archived_at IS NULL AND COALESCE(f.machine->>'backlog','false')<>'true'
       AND EXISTS(
         SELECT 1 FROM memberships m
         WHERE m.room_id=COALESCE(r.parent_id,r.id) AND m.identity_id=$2 AND m.removed_at IS NULL)`,
    [placeIds, agentId],
  );
  for (const row of rows.rows) {
    const entry = result.get(row.place_id);
    if (!entry) continue;
    (entry.corners as Array<CornerListResult['corners'][number]>).push({
      cornerId: row.id,
      parentRoomId: row.parent_id,
      createdBy: row.created_by ?? agentId,
      archived: row.archived,
      ...(row.closed_at ? { closedAt: Math.floor(new Date(row.closed_at).getTime() / 1_000) } : {}),
      ...(row.lifecycle?.pr?.number ? { pullRequestNumber: row.lifecycle.pr.number } : {}),
      ...(row.lifecycle?.pr?.mergeCommitSha ? { mergeCommitSha: row.lifecycle.pr.mergeCommitSha } : {}),
      name: row.name,
      objective: row.objective,
    });
  }
  return result;
}

/** Batch bounded open backlog tasks across places while preserving per-place limit and viewer scope. */
async function readBatchedOpenBacklogTasks(
  db: SqlDatabase,
  placeIds: readonly string[],
  agentId: string,
  limit = 15,
): Promise<Map<string, OpenBacklogTask[]>> {
  const result = new Map<string, OpenBacklogTask[]>(placeIds.map((id) => [id, []]));
  if (!placeIds.length) return result;
  const rows = await db.query<{
    place_id: string;
    id: string;
    chat_name: string;
    name: string;
    objective: string;
    assignee_handle: string | null;
    assignee_name: string | null;
  }>(
    `WITH chats AS (
       SELECT r.id AS place_id,r.workspace_id,r.name FROM rooms r
       JOIN room_access a ON a.room_id=r.id AND a.identity_id=$2 AND a.removed_at IS NULL
       WHERE r.id=ANY($1::uuid[]) AND r.parent_id IS NULL AND r.direct_participants IS NULL AND r.archived_at IS NULL
     ), backlog_rows AS (
       SELECT chat.place_id,w.id,chat.name chat_name,COALESCE(w.title,chat.name) name,COALESCE(w.objective,'') objective,
         w.assignee_id,w.updated_at,chat.workspace_id
       FROM chats chat
       JOIN work_items w ON w.room_id=chat.place_id AND w.source_message_id IS NULL
         AND (w.state='backlog' OR w.state IS NULL)
       UNION ALL
       SELECT chat.place_id,t.id::text id,chat.name chat_name,t.name,COALESCE(NULLIF(${cornerObjectiveSql('t')},''),w.objective,'') objective,
         COALESCE(w.assignee_id,${cornerImplementerSql('f', 't')}) assignee_id,
         GREATEST(w.updated_at,t.created_at) updated_at,chat.workspace_id
       FROM chats chat
       JOIN rooms t ON t.parent_id=chat.place_id AND t.archived_at IS NULL
       JOIN corner_facts f ON f.corner_id=t.id AND f.locked IS NOT TRUE AND f.machine->>'backlog'='true'
       LEFT JOIN work_items w ON w.id=t.id::text
     ), ranked AS (
       SELECT b.*,ROW_NUMBER() OVER (PARTITION BY b.place_id ORDER BY b.updated_at DESC,b.id) AS rn
       FROM backlog_rows b
     )
     SELECT r.place_id,r.id,r.chat_name,r.name,r.objective,
       CASE WHEN r.assignee_id IS NOT NULL THEN beeline_workspace_handle(r.assignee_id,r.workspace_id) END assignee_handle,
       assignee.name assignee_name
     FROM ranked r
     LEFT JOIN identities assignee ON assignee.id=r.assignee_id
     WHERE r.rn<=$3
     ORDER BY r.place_id,r.rn`,
    [placeIds, agentId, limit],
  );
  for (const row of rows.rows) {
    result.get(row.place_id)?.push({
      id: row.id,
      title: cornerShortTitle(row.chat_name, row.name, row.id),
      ...(row.objective ? { objective: row.objective } : {}),
      ...(row.assignee_handle ? { assigneeHandle: row.assignee_handle } : {}),
      ...(row.assignee_name ? { assigneeName: row.assignee_name } : {}),
    });
  }
  return result;
}

/** This agent's role in the thread and, on a reviewer's review wake, its exact review target. */
const threadRoleCommand = ({ thread_role }: { thread_role: AgentCommand['threadRole'] | null }) =>
  thread_role ? { threadRole: thread_role } : {};

function commandSource(
  { message, private_payload: payload, source_message_id, id, reason, sender_handle, sender_name }: QueueSource,
  createdAt: number,
): AgentCommand['source'] {
  const source = message ?? {
    createdAt,
    id: source_message_id ?? id, authorId: payload?.authorId ?? SYSTEM_IDENTITY_ID,
    body: payload?.text ?? reason,
    attachments: payload?.attachments ?? [], type: payload ? 'private' : 'system',
  };
  return { ...source, authorHandle: sender_handle ?? undefined, authorName: sender_name ?? undefined };
}

/** Every current pending item in one agent's queue, in append order.
 * Membership belongs to insertion and publication; accepted requests stay owed. */
export async function readAgentCommands(
  db: SqlDatabase,
  agentId: string,
  roomId?: string,
): Promise<{ commandProtocol: 2; commands: AgentCommand[]; resets?: AgentPlaceReset[] }> {
  const resets = await readAgentPlaceResets(db,agentId,roomId);
  const rows = await readAgentQueueRows(db,agentId,{roomId});
  const placeIds = [...new Set(rows.rows.map(item => item.parent_room_id ?? item.room_id))];
  const [threads, tasks] = await Promise.all([
    readBatchedActiveThreads(db, placeIds, agentId),
    readBatchedOpenBacklogTasks(db, placeIds, agentId, 15),
  ]);
  return {
    commandProtocol: 2,
    ...(resets.length ? { resets } : {}),
    commands: rows.rows.map(item => {
      const createdAt = Math.floor(new Date(item.created_at).getTime() / 1000);
      const source = commandSource(item, createdAt);
      // The reply lookup uses the saved ask ID while the prompt shows the occurrence.
      const promptId = item.wake_context?.scheduleReplyFrom ? item.source_message_id ?? source.id : source.id;
      const blockGuidance = 'If you cannot resolve this block, escalate with message(type:blocked).';
      const wakeContext = item.private_payload?.reportStatus === 'blocked' ? {
        conversationContext: [blockGuidance, source.conversationContext].filter(Boolean).join('\n\n'),
        ...(source.conversationWindow ? { conversationWindow: `${blockGuidance}\n\n${source.conversationWindow}` } : {}),
      } : {};
      const requiresAuthoritativeFetch = Boolean(
        item.parent_room_id && (
          AUTHORITATIVE_FETCH_REASONS.has(item.reason) ||
          AUTHORITATIVE_FETCH_EVENTS.has(source.systemEvent?.kind ?? '') ||
          Boolean(item.review_context?.headSha)
        ),
      );
      return {
        ...(item.offline_seconds != null ? { offlineSeconds: Math.max(0, item.offline_seconds) } : {}),
        ...(item.selected_model || item.selected_effort || item.fast_mode != null ? { modelSelection: {
          ...(item.selected_model ? { model: item.selected_model } : {}),
          ...(item.selected_effort ? { effort: item.selected_effort } : {}),
          ...(item.fast_mode != null ? { fastMode: item.fast_mode } : {}),
        } } : {}),
        threads: threads.get(item.parent_room_id ?? item.room_id),
        ...(tasks.get(item.parent_room_id ?? item.room_id)?.length ? { tasks: tasks.get(item.parent_room_id ?? item.room_id) } : {}),
        id: item.id, roomId: item.room_id, returnRoomId: item.return_room_id ?? item.room_id,
        ...(item.room_name ? { roomName: item.room_name } : {}),
        ...(item.return_room_name ? { returnRoomName: item.return_room_name } : {}),
        ...(item.parent_room_id ? {parentRoomId:item.parent_room_id} : {}),
        ...(item.observed_head_sha ? { observedHeadSha: item.observed_head_sha } : {}),
        ...threadRoleCommand(item),
        ...(requiresAuthoritativeFetch ? { requiresAuthoritativeFetch: true } : {}),
        agentId: item.agent_id, createdAt, sourceMessageId: source.id,
        from: source.route?.from ?? item.private_payload?.route?.from ?? {agent:source.authorId,
          place:item.private_payload?.fromRoomId ?? item.room_id},
        ...(item.operator_agent ? {operatorAgent:true} : {}),
        turnRequestId: item.turn_request_id, action: item.action,
        reason: item.reason === 'report' && item.private_payload?.automatic ? 'attention_report' : item.reason,
        ...(item.private_payload?.messageAsk ? {ask:item.private_payload.messageAsk} : {}),
        rootCommandId: item.root_command_id, rootSourceMessageId: item.root_source_message_id,
        ...(item.parent_command_id ? {parentCommandId:item.parent_command_id} : {}),
        agentDepth: item.agent_depth, ...(source.type === 'private' ? {private:true} : {}),
        ...(source.systemEvent?.scheduleId ? {scheduleId:source.systemEvent.scheduleId} : {}),
        source: { ...source, ...wakeContext, id: promptId, createdAt, body: queuedWakeBody(item, source.body) + (item.review_rollup ? '' : checkFailureLogBody(source.systemEvent ?? null)) + reportedHeadBody(source.systemEvent ?? null) },
      };
    }),
  };
}


/** Compatibility is a projection of durable commands, never a history query. */
export async function commandInbox(
  db: SqlDatabase,
  roomId: string,
  agentId: string,
): Promise<RoomInboxResult> {
  const { commands } = await readAgentCommands(db, agentId, roomId);
  return {
    dispatchVersion: 1,
    items: commands.map((c) => ({ ...c.source, id: c.sourceMessageId })),
  };
}


export async function routeSystemCommand(
  db: SqlDatabase,
  input: {
    roomId: string;
    sourceMessageId: string;
    kind?: string;
    targets: readonly string[];
    assignmentTargets?: readonly string[];
    requestId?: string;
    causeId?: string;
    commandId?: string;
  },
): Promise<void> {
  if (!input.kind) return;
  // A checks verdict in a corner is a corner lifecycle event: the transition
  // decides who wakes, exactly once.
  if (input.kind === 'check-passed' || input.kind === 'check-failed') {
    const corner = await db.query(`SELECT 1 FROM corner_facts WHERE corner_id=$1`, [input.roomId]);
    if (corner.rowCount) {
      await advanceCorner(db, input.roomId, {
        kind: 'checks',
        result: input.kind === 'check-passed' ? 'passing' : 'failing',
        sourceMessageId: input.sourceMessageId,
      });
      return;
    }
  }
  // A Stop cancels the stopped turn's pending items. A decision (approval,
  // connector, Squire) is a new item that continues its parent's turn; the
  // parent stays queued until it is answered.
  for (const agentId of new Set(input.targets)) {
    const cancel = input.kind === 'turn-cancelled';
    const resume = !cancel && isResumeKind(input.kind);
    let parent: CommandRow | undefined;
    if (cancel || resume) {
      parent = (await db.query<CommandRow>(
        `SELECT * FROM agent_commands WHERE room_id=$1 AND agent_id=$2 AND action='input'
           AND (($3::text IS NOT NULL AND turn_request_id=$3) OR ($4::text IS NOT NULL AND id=$4))
         ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [input.roomId, agentId, input.requestId ?? null, input.commandId ?? null])).rows[0];
      if (!parent) continue;
      if (cancel) {
        await db.query(`SELECT (terminal.ended).* FROM (SELECT beeline_finish_agent_command(id,'cancelled','stop',NULL) ended
          FROM agent_commands WHERE room_id=$1 AND agent_id=$2 AND turn_request_id=$3 AND state='pending') terminal`,
          [input.roomId, agentId, parent.turn_request_id]);
        continue;
      }
    } else if (input.kind.startsWith('agent:')) {
      parent = (await db.query<CommandRow>(
        `SELECT * FROM agent_commands WHERE room_id=$1 AND id=$2 ORDER BY created_at DESC LIMIT 1`,
        [input.roomId, input.commandId ?? null])).rows[0];
      if (!parent) continue;
    }
    if (!parent && input.kind === 'subscription-fired') {
      const definition = (await db.query<{ requester_command_id: string | null }>(
        `SELECT subscription.requester_command_id FROM messages source
         JOIN agent_subscriptions subscription ON subscription.id::text=source.system_event->>'subscriptionId'
         WHERE source.id=$1 AND source.room_id=$2 AND subscription.room_id=$2
           AND subscription.agent_id=$3 AND subscription.paused_at IS NULL`,
        [input.sourceMessageId, input.roomId, agentId],
      )).rows[0];
      parent = await savedScheduleCommand(db, definition?.requester_command_id, input.roomId, agentId);
    }
    await createAgentCommand(db, {
      roomId: input.roomId,
      agentId,
      sourceMessageId: input.sourceMessageId,
      workflowAssignment: input.assignmentTargets?.includes(agentId),
      reason: resume ? 'resume' : input.kind === 'schedule-ran' ? 'schedule' : input.kind === 'computer-session-activity' ? 'computer_activity' : 'subscribed_event',
      ...(parent ? { parent, retainDepth: resume || input.kind === 'subscription-fired', resume,
        // A person's grant decision supplies its own sender and return place.
        ...(input.kind === 'grant-decided' || input.kind === 'subscription-fired' ? { inheritPrivatePayload: false } : {}) } : {}),
    });
  }
}


/** Compatibility adapters: all admissions belong to the corner machine. */
export async function queueCornerMergeConflict(db: SqlDatabase, cornerId: string, sourceMessageId: string): Promise<boolean> {
  return Boolean((await advanceCorner(db, cornerId, { kind: 'merge-conflict', sourceMessageId })).wake?.queued);
}

export async function reconcileCornerMergeBlockers(db: SqlDatabase, cornerId?: string): Promise<number> {
  const rows = (await db.query<{ id: string }>(`SELECT id FROM rooms WHERE parent_id IS NOT NULL AND archived_at IS NULL
    AND ($1::uuid IS NULL OR id=$1)`, [cornerId ?? null])).rows;
  let commands = 0;
  for (const row of rows) if ((await advanceCorner(db, row.id, { kind: 'reconcile' })).wake?.queued) commands++;
  return commands;
}
