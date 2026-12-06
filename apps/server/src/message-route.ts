import { SYSTEM_IDENTITY_ID } from '@beeline/api-contract/system-identity';
import { threadCommanderAddressSql } from './corner-commander.js';
import type { MessageAddress, MessageRoute } from '@beeline/api-contract/daemon';
import type { CommandRow } from './agent-command.js';
import type { SqlDatabase } from './database.js';
import { legacyMessageRoute } from './messaging-cutover.js';
import { hiddenWakeCardSql } from './hidden-wake-card.js';
import { visibleMessageSql, visiblePageStatusSql } from './read-cursor.js';

export async function queuedReplyTarget(
  db: SqlDatabase, item: CommandRow & { source_hidden: boolean }, explicit?: string,
): Promise<string | null> {
  if (explicit !== undefined && !(await db.query(`SELECT 1 FROM messages quote
    WHERE quote.id=$1 AND NOT (${hiddenWakeCardSql('quote')})`, [explicit])).rowCount) return explicit;
  const source = await visibleSourceForHiddenWake(db,item,item.source_hidden);
  return source === undefined ? item.source_message_id ?? item.id : source?.id ?? null;
}

type VisibleWakeSource = { id: string; author_id: string; room_id: string };

/** Undefined for ordinary wakes, null for hidden wakes with no visible ancestor. */
export async function visibleSourceForHiddenWake(
  db: SqlDatabase, item: CommandRow, sourceHidden?: boolean,
): Promise<VisibleWakeSource | null | undefined> {
  const hidden = sourceHidden ?? (item.source_message_id && (await db.query(`SELECT 1 FROM messages wake
    WHERE wake.id=$1 AND NOT (${hiddenWakeCardSql('wake')})`, [item.source_message_id])).rowCount);
  if (!hidden) return undefined;
  if (!item.parent_command_id) return null;

  // A decision resumes its parent, which can itself be a decision or an opening command.
  const visible = await db.query<VisibleWakeSource>(`WITH RECURSIVE ancestors AS (
    SELECT id,parent_command_id,source_message_id,1 depth,ARRAY[$1,id] visited
    FROM agent_commands WHERE id=$2 AND id<>$1
    UNION ALL
    SELECT parent.id,parent.parent_command_id,parent.source_message_id,child.depth+1,child.visited||parent.id
    FROM ancestors child JOIN agent_commands parent ON parent.id=child.parent_command_id
    WHERE NOT parent.id=ANY(child.visited)
  )
  SELECT source.id,source.author_id,source.room_id FROM ancestors JOIN messages source ON source.id=ancestors.source_message_id
  WHERE source.room_id=$3 AND source.deleted_at IS NULL AND source.presentation<>'activity'
    AND ${visibleMessageSql('source')} AND ${visiblePageStatusSql('source', true)}
  ORDER BY ancestors.depth LIMIT 1`, [item.id, item.parent_command_id, item.room_id]);
  return visible.rows[0] ?? null;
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

/** Reports follow the session's recorded chain of command. */
export async function reportRecipient(db:SqlDatabase,item:CommandRow):Promise<MessageAddress | undefined> {
  const source = await visibleSourceForHiddenWake(db,item);
  const address = source === undefined ? (await recordedMessageRoute(db,item)).from
    : source ? { agent: source.author_id, place: source.room_id } : undefined;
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
