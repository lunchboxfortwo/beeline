import { hiddenWakeCardSql } from './hidden-wake-card.js';

/**
 * Highest tally the cursor reports. Past it the exact number is not something
 * any surface would say out loud, and counting further makes the scan behind a
 * long-abandoned mark grow with the whole backlog.
 */
export const UNREAD_COUNT_CAP = 99;

/** Shared transcript visibility, including legacy corner completion cards. */
export function visibleMessageSql(alias: string): string {
  // Keep the source-free Room record only when no other conversation has the
  // call site. Legacy servers may already have settled either opening card.
  // A schedule's run is kept in the routine's history, not the chat.
  return `${hiddenWakeCardSql(alias)}
      AND ${alias}.system_transcript->>'visibility' IS DISTINCT FROM 'hidden'
      AND NOT (${alias}.card_type IS NOT DISTINCT FROM 'repository-onboarding'
        AND ${alias}.card->>'kind' IS NOT DISTINCT FROM 'starters')
      AND NOT (${alias}.card_type IS NOT DISTINCT FROM 'github-corner-note'
        AND COALESCE(${alias}.system_event->>'verb','') IN ('opened a pull request','merged')
        AND EXISTS (SELECT 1 FROM rooms pr_thread
          WHERE pr_thread.id=${alias}.room_id AND pr_thread.parent_id IS NOT NULL))
      AND ${alias}.system_event->>'kind' IS DISTINCT FROM 'schedule-ran'
      AND NOT (${alias}.card_type IS NOT DISTINCT FROM 'daemon-fact'
        AND COALESCE(${alias}.card->>'type','') IN ('corner-open','corner-complete')
        AND ${alias}.card->>'sourceMessageId' IS NULL
        AND EXISTS (SELECT 1 FROM rooms opening_corner
          WHERE opening_corner.id::text=${alias}.card->>'cornerId'
            AND opening_corner.parent_id=${alias}.room_id)
        AND EXISTS (SELECT 1 FROM messages callsite
          WHERE callsite.room_id<>${alias}.room_id
            AND callsite.card_type='daemon-fact'
            AND callsite.card->>'cornerId'=${alias}.card->>'cornerId'
            AND callsite.card->>'type' IN ('corner-open','corner-complete')
            AND callsite.card->>'sourceMessageId' IS NOT NULL))
      AND NOT (${alias}.card_type IS NOT DISTINCT FROM 'daemon-fact'
        AND ${alias}.card->>'type' IS NOT DISTINCT FROM 'corner-complete'
        AND COALESCE(${alias}.system_event->>'kind','')<>'corner-opened'
        AND ${alias}.card->>'sourceMessageId' IS NULL
        AND EXISTS (SELECT 1 FROM rooms completed_corner
          WHERE completed_corner.id::text=${alias}.card->>'cornerId'
            AND completed_corner.parent_id=${alias}.room_id))`;
}

export function visiblePageStatusSql(alias: string, includeWorkflow = false): string {
  return `${alias}.system_transcript->>'visibility' IS DISTINCT FROM 'hidden'
    AND COALESCE(${alias}.system_event->>'kind','') NOT IN
      ('computer-session-activity','connector-offer-decided','squire-approval-decided','grant-decided')
    ${includeWorkflow ? '' : `AND (${alias}.system_event->>'kind' IS DISTINCT FROM 'workflow-handoff'
      OR ${alias}.card->>'status' IN ('failed','abandoned'))`}`;
}

function plainNoticeSql(alias: string): string {
  return `(${alias}.presentation='system' AND ${alias}.card_type IS NULL AND ${alias}.card IS NULL AND ${alias}.system_event IS NULL
    AND ${alias}.deleted_at IS NULL AND ${alias}.attachments='[]'::jsonb)`;
}

/** A representative is selected across the room before applying the page boundary. */
export function transcriptPageRowSql(alias: string, mode: 'history' | 'around' | 'full' = 'history',
  corner = '(SELECT root_id FROM authorized)<>$1'): string {
  const tool = (row: string) => `(COALESCE(${row}.turn_id,${row}.request_id) IS NOT NULL AND
    ${row}.activity @> '[{"kind":"tool"}]'::jsonb)`;
  const activity = `(${alias}.presentation<>'activity' OR ${alias}.durable_fact IS NOT NULL OR ((${corner}) AND ${tool(alias)}))`;
  // Keep the partial transcript index usable and probe the turn index only for named activity.
  return `${activity} AND ${visibleMessageSql(alias)} AND ${visiblePageStatusSql(alias, mode === 'full')}
    AND CASE
      ${mode === 'around' ? `WHEN ${alias}.presentation='activity' AND ${alias}.author_id=target.author_id
        AND COALESCE(${alias}.turn_id,${alias}.request_id)=target.activity_turn THEN ${alias}.id=target.id` : ''}
      WHEN ${alias}.presentation='activity' AND COALESCE(${alias}.turn_id,${alias}.request_id) IS NOT NULL THEN
        ${alias}.id=(SELECT newer.id FROM messages newer
          WHERE newer.room_id=${alias}.room_id AND newer.author_id=${alias}.author_id
            AND newer.presentation='activity'
            AND COALESCE(newer.turn_id,newer.request_id)=COALESCE(${alias}.turn_id,${alias}.request_id)
            AND (newer.durable_fact IS NOT NULL OR ((${corner}) AND ${tool('newer')}))
            AND ${visiblePageStatusSql('newer')}
          ORDER BY (newer.durable_fact IS NOT NULL) DESC,
            newer.created_at DESC,newer.id DESC LIMIT 1)
      WHEN ${plainNoticeSql(alias)} ${mode === 'around' ? `AND ${alias}.id<>$3` : ''} THEN
        NOT COALESCE((SELECT ${plainNoticeSql('following')} FROM messages following
          WHERE following.room_id=${alias}.room_id
            AND (following.created_at,following.id)>(${alias}.created_at,${alias}.id)
            AND (following.presentation<>'activity' OR following.durable_fact IS NOT NULL OR ((${corner}) AND ${tool('following')}))
            AND ${visiblePageStatusSql('following', mode === 'full')}
          ORDER BY following.created_at,following.id LIMIT 1),false)
      ELSE true END`;
}

/** A durable message that can represent activity in the Room list. */
export function visibleChatMessageSql(alias: string): string {
  return `${alias}.presentation IN ('message','system','card')
      AND ${alias}.deleted_at IS NULL
      AND ${visibleMessageSql(alias)}
      AND ${visiblePageStatusSql(alias)}`;
}

/** The stored metadata identifies a quiet agent-to-agent block or reply pill record. */
export function agentBlockSql(alias: string): string {
  return `((${alias}.card->>'reportStatus' IS NOT DISTINCT FROM 'blocked'
        OR (${alias}.card_type IS NULL AND ${alias}.card->>'kind' IS NOT DISTINCT FROM 'reply'))
      AND ${alias}.card->'recipient'->>'kind' IS NOT DISTINCT FROM 'agent')`;
}

/**
 * WHAT COUNTS AS UNREAD. One definition, and the only one.
 *
 * Three used to disagree: the read cursor took `presentation<>'activity'`, the
 * deck's boolean took the `('message','system','card')` allowlist, and the
 * phone's own queue counted every folded id with no presentation rule at all.
 * A Room could therefore report a first-unread row that the deck refused to
 * call unread. The closed preview allowlist excludes deleted and hidden rows,
 * and `IS DISTINCT FROM` wins over `<>` because a row with no author is
 * somebody else's, not nobody's.
 *
 * The phone's half of this same rule lives in
 * `apps/mobile/sources/buzz/room-new-message-boundary.ts` (`countsAsUnread`);
 * the two are pinned together by `read-cursor.test.ts`.
 *
 * `$2` is the viewer.
 */
export function unreadMessageSql(alias: string, viewer = '$2'): string {
  const column = (name: string) => `${alias}.${name}`;
  // An agent's order or report record is reference, not news: it never counts.
  return `${visibleChatMessageSql(alias)}
      AND ${column('card_type')} IS DISTINCT FROM 'agent-command'
      AND NOT ${agentBlockSql(alias)}
      AND ${column('author_id')} IS DISTINCT FROM ${viewer}`;
}

/**
 * One viewer's read boundary, correlated with the authorized Room (`room.id`)
 * and the viewer (`$2`): where they are, what the first thing they have not
 * read is, and how much of it there is. Both Room read paths project it from
 * here, so they can never disagree about where a reader is.
 *
 * `unreadCount` rides along because it answers the same question from the same
 * mark in the same pass — a surface that wants the number never costs a second
 * trip to get it.
 */
export function viewerReadCursorSql(): string {
  // Built on call: the corner idle reads import this module inside a cycle.
  return `(WITH mark AS (
    SELECT message_id,message_created_at FROM room_read_marks
    WHERE room_id=room.id AND identity_id=$2
  ), unread AS MATERIALIZED (
    SELECT message.id,message.created_at FROM messages message
    WHERE message.room_id=room.id
      AND ${unreadMessageSql('message')}
      AND (message.created_at,message.id)>(
        COALESCE((SELECT message_created_at FROM mark),'-infinity'::timestamptz),
        COALESCE((SELECT message_id FROM mark),'')
      )
    ORDER BY message.created_at,message.id LIMIT ${UNREAD_COUNT_CAP}
  ) SELECT jsonb_build_object(
    'messageId',(SELECT message_id FROM mark),
    'firstUnreadMessageId',(array_agg(id ORDER BY created_at,id))[1],
    'unreadCount',count(*)::int
  ) FROM unread)`;
}
