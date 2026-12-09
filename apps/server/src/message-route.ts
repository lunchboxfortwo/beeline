import { SYSTEM_IDENTITY_ID } from '@beeline/api-contract/system-identity';
import { threadCommanderAddressSql } from './corner-commander.js';
import { reviewChecksSql } from './corner-lifecycle-values.js';
import { cornerOpeningSql } from './corner-opening.js';
import { cornerReviewerSql } from './corner-reviewer.js';
import { cornerImplementerSql } from './corner-worker.js';
import type { AgentCommand, DaemonAttachment, MessageAddress, MessageRoute } from '@beeline/api-contract/daemon';
import type { WorkflowWakeCard } from './agent-input-context.js';
import type { CommandRow } from './agent-command.js';
import type { SqlDatabase } from './database.js';
import { legacyMessageRoute } from './messaging-cutover.js';
import { hiddenWakeCardSql } from './hidden-wake-card.js';
import { visibleMessageSql, visiblePageStatusSql } from './read-cursor.js';

export type QueuedRoomRouting = { id: string; parent_id: string | null; archived: boolean; backlog: boolean; direct_participants: string[] | null;
  workflow_owner_id:string|null; owes_mention_reply: boolean;
  worker: string | null; source_member: boolean; source_archived: boolean; source_parent_id: string | null;
  members: {
    id: string; kind: 'human' | 'agent'; handle: string | null; name: string;
    callback: string | null; client_id: string | null; client_name: string | null;
    mcp: boolean; starter: string | null; owner_id: string | null; access_policy: unknown;
  }[];
  opening_root: { author_id: string; room_id: string } | null; opening: CommandRow | null;
  brief_revision: number | null;
  source: { text: string; author_id: string; room_id: string; system_event: AgentCommand['source']['systemEvent']; attachments?: readonly DaemonAttachment[]; presentation?: string; reply_to_message_id?: string | null; card_type?: string; card?: WorkflowWakeCard } | null;
  parent_source: { author_id: string; room_id: string } | null;
  review: {agentId:string;headSha:string;pullRequest:number;briefRevision:number;checks:unknown;cornerId:string} | null };

/** Read the destination audience, source route and owed-mention status in the message transaction. */
export function queuedRoomRoutingSql() {
  return `WITH audience AS MATERIALIZED (
         SELECT member.identity_id id,identity.kind,identity.name,
           beeline_workspace_handle(identity.id,member.workspace_id) handle,
           COALESCE(app.callback_url,client.callback_url) callback,client.id client_id,client.name client_name,app.member_id IS NOT NULL mcp,
           starter.starter_role starter,worker.owner_id,worker.access_policy
         FROM rooms room JOIN memberships member ON member.room_id=COALESCE(room.parent_id,room.id)
           AND member.removed_at IS NULL
         JOIN identities identity ON identity.id=member.identity_id
         LEFT JOIN agents worker ON worker.agent_id=identity.id
         LEFT JOIN rooms_mcp_members app ON app.member_id=identity.id
         LEFT JOIN rooms_mcp_clients client ON client.id=app.client_id
         LEFT JOIN free_agents starter ON starter.agent_id=identity.id AND starter.removed_at IS NULL
         WHERE room.id::text=$1 FOR SHARE OF room,member
       ) SELECT room.id,room.parent_id,room.archived_at IS NOT NULL archived,COALESCE(fact.machine->>'backlog','false')='true' backlog,
         room.direct_participants,
         CASE WHEN $6::text IS NOT NULL THEN EXISTS(SELECT 1 FROM rooms_mcp_mentions mention
           WHERE mention.room_id=room.id AND mention.member_id=$7 AND mention.message_id=$6) ELSE false END owes_mention_reply,
         ($4::text IS NULL OR $5='${SYSTEM_IDENTITY_ID}' OR EXISTS(SELECT 1 FROM rooms source JOIN memberships source_member
           ON source_member.room_id=COALESCE(source.parent_id,source.id)
           AND source_member.identity_id=$5 AND source_member.removed_at IS NULL
           WHERE source.id::text=$4)) source_member,
         COALESCE((SELECT archived_at IS NOT NULL FROM rooms WHERE id::text=$4),false) source_archived,
         (SELECT parent_id FROM rooms WHERE id::text=$4) source_parent_id,
         ${cornerImplementerSql('fact', 'room')} worker,
         (SELECT jsonb_build_object('agentId',${cornerReviewerSql('room','review_parent')},'cornerId',room.id,
           'headSha',gh.lifecycle->'pr'->>'headSha','pullRequest',gh.lifecycle->'pr'->'number',
           'briefRevision',COALESCE((SELECT max(revision) FROM corner_brief_revisions WHERE corner_id=room.id),0),
           'checks',${reviewChecksSql.replaceAll('lifecycle','gh.lifecycle')})
          FROM corner_github_cache gh JOIN rooms review_parent ON review_parent.id=room.parent_id
          WHERE gh.corner_id=room.id) review,
         COALESCE((SELECT jsonb_agg(audience) FROM audience),'[]'::jsonb) members,
         to_jsonb(initial) opening,
         (SELECT owner.id FROM messages workflow JOIN messages start ON start.id=workflow.card->>'runId'
           AND start.room_id=workflow.room_id JOIN identities owner ON owner.id=start.card->>'ownerId'
           AND owner.kind='human' WHERE workflow.id=$2 AND workflow.card_type='workflow-handoff') workflow_owner_id,
         (SELECT jsonb_build_object('author_id',author_id,'room_id',room_id) FROM messages
           WHERE id=initial.root_source_message_id) opening_root,
         (SELECT max(revision) FROM corner_brief_revisions WHERE corner_id=room.id) brief_revision,
         (SELECT jsonb_build_object('text',text,'author_id',author_id,'room_id',room_id,'system_event',system_event,'attachments',attachments,'presentation',presentation,'reply_to_message_id',reply_to_message_id,'card_type',card_type,'card',card)
           FROM messages WHERE id=$2) source,
         (SELECT jsonb_build_object('author_id',author_id,'room_id',room_id) FROM messages WHERE id=$3) parent_source
       FROM rooms room LEFT JOIN corner_facts fact ON fact.corner_id=room.id
       LEFT JOIN LATERAL (${cornerOpeningSql('room.id')}) initial ON true WHERE room.id::text=$1`;
}

export function queuedReplyTargetSql(command: string, explicit: string) {
  const quote = `COALESCE(${explicit},${command}.source_message_id,${command}.id)`;
  return `CASE WHEN EXISTS (SELECT 1 FROM messages wake WHERE wake.id=${quote} AND NOT (${hiddenWakeCardSql('wake')}))
    THEN (${visibleWakeLineageSql(command, 'source.id')}) ELSE ${quote} END`;
}

/** Quote rule for postMessage ($2 chat, $3 author, $13/$14 origin message and chat): an agent may quote any message in a chat it belongs to. */
export const replyParentSql = `(parent.room_id=$2 OR parent.id=$13 AND parent.room_id=$14
  OR EXISTS(SELECT 1 FROM room_access quoter JOIN identities agent ON agent.id=quoter.identity_id AND agent.kind='agent'
    WHERE quoter.room_id=parent.room_id AND quoter.identity_id=$3 AND quoter.removed_at IS NULL))`;

/** Undefined for ordinary wakes, null for hidden wakes with no visible ancestor. */
export async function visibleSourceForHiddenWake(db: SqlDatabase, item: CommandRow) {
  const projection = `jsonb_build_object('id',source.id,'address',jsonb_build_object('agent',source.author_id,'place',source.room_id))`;
  return (await db.query<{source: {id: string; address: MessageAddress} | null}>(`
    SELECT (${visibleWakeLineageSql('command', projection)}) source
    FROM agent_commands command JOIN messages wake ON wake.id=command.source_message_id
    WHERE command.id=$1 AND NOT (${hiddenWakeCardSql('wake')})`, [item.id])).rows[0]?.source;
}

function visibleWakeLineageSql(command: string, projection: string) {
  return `WITH RECURSIVE lineage AS (
    SELECT ${command}.id,${command}.parent_command_id,${command}.source_message_id,0 depth,ARRAY[${command}.id] visited
    UNION ALL
    SELECT parent.id,parent.parent_command_id,parent.source_message_id,child.depth+1,child.visited||parent.id
    FROM lineage child JOIN agent_commands parent ON parent.id=child.parent_command_id
    WHERE NOT parent.id=ANY(child.visited)
  )
  SELECT ${projection} FROM lineage JOIN messages source ON source.id=lineage.source_message_id
    WHERE source.room_id=${command}.room_id AND source.deleted_at IS NULL AND source.presentation<>'activity'
      AND ${visibleMessageSql('source')} AND ${visiblePageStatusSql('source', true)}
    ORDER BY lineage.depth LIMIT 1`;
}

/** A recorded message that can supply the quote and return route for a reply. */
export function replyableWake(item: CommandRow | undefined) {
  const wake = item?.message;
  const scheduleReplyFrom = item?.wake_context?.scheduleReplyFrom;
  if (wake && item?.reason === 'schedule' && scheduleReplyFrom) return { id: wake.id, from: scheduleReplyFrom };
  if (!wake?.route || wake.systemEvent || wake.type === 'system' ||
      wake.route.from.agent === SYSTEM_IDENTITY_ID || item?.private_payload?.kind === 'lifecycle') return undefined;
  return { id: wake.id, from: wake.route.from };
}

export function deliveredMessageRoute(db: SqlDatabase, item: CommandRow) {
  return item.message?.route ?? item.private_payload?.route ?? legacyMessageRoute(db,item);
}

/** Private wakes carry their own payload even when a transcript message is their provenance. */
export function deliveredTranscriptIdSql(command: 'item' | 'command' | 'agent_commands'): string {
  return `CASE WHEN ${command}.message->>'type' IS DISTINCT FROM 'private'
    AND (${command}.message->>'id'=${command}.source_message_id
      OR ${command}.message IS NULL AND ${command}.private_payload IS NULL)
    THEN ${command}.source_message_id END`;
}

/** Current messages carry their whole route. Only retained pre-cutover items need adaptation. */
export async function recordedMessageRoute(db:SqlDatabase,item:CommandRow):Promise<MessageRoute> {
  const route = await deliveredMessageRoute(db,item);
  const replyAddress = item.message?.replyAddress ?? item.private_payload?.replyAddress ??
    (item.reason === 'schedule' ? item.wake_context?.scheduleReplyFrom : undefined);
  return replyAddress ? {...route,from:replyAddress} : route;
}

/** Reports follow the recorded chain of command. An explicit question answers its visible issuer. */
export async function reportRecipient(db: SqlDatabase,item:CommandRow, reply?:MessageAddress):Promise<MessageAddress | undefined> {
  const source = await visibleSourceForHiddenWake(db,item);
  if (reply && source !== null) return source?.address ?? reply;
  const address = source === undefined ? (await recordedMessageRoute(db,item)).from : source?.address;
  const sender = source === undefined ? item.message?.route?.from ?? item.private_payload?.route?.from ?? address : address;
  // A system wake (a Sentry alert) records who it answers; that is the issuer, not the System.
  const issuer = sender?.agent === SYSTEM_IDENTITY_ID ? address : sender;
  const thread = (await db.query<{address:MessageAddress|null}>(`SELECT CASE
    WHEN room.id::text=$3 AND $2<>'${SYSTEM_IDENTITY_ID}' AND EXISTS(SELECT 1 FROM identities WHERE id=$2 AND kind='human')
      THEN jsonb_build_object('agent',$2::text,'place',room.id)
    ELSE COALESCE(${threadCommanderAddressSql('room.id')},jsonb_build_object('agent',room.created_by,'place',room.parent_id)) END address
    FROM rooms room JOIN rooms parent ON parent.id=room.parent_id
    WHERE room.id=$1`,[item.room_id,issuer?.agent ?? null,issuer?.place ?? null])).rows[0];
  return thread?.address ?? (address?.agent === SYSTEM_IDENTITY_ID ? {...address,place:item.room_id} : address);
}

/** Read the same root requester that cancelAgentTurn authorizes, including relayed turns. */
export function turnRootMessageSql(turn: 'turn' | 'written'): string {
  return `COALESCE((SELECT command.root_source_message_id FROM agent_commands command
    WHERE command.room_id=${turn}.room_id AND command.agent_id=${turn}.agent_id
      AND command.turn_request_id=${turn}.request_id
    ORDER BY command.created_at DESC,command.id DESC LIMIT 1),${turn}.request_id)`;
}
