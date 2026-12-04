import { connectorHostAcceptedSql } from './rooms-mcp-delivery-schema.js';
import { cornerLifecycleSql } from './corner-github-cache.js';

export function isImplementerPrNoticeSql(item: string): string {
  return `(${item}.reason IN ('corner_check','corner_merge_conflict','corner_merge_refused','corner_land')
    OR (${item}.reason='report' AND (${item}.wake_context ? 'prNotice' OR ${item}.review_context->>'purpose'='approval')))`;
}

export function supersededNoticeTargetSql(item: string): string {
  const pr = `${cornerLifecycleSql(item + '.room_id')}->'pr'`;
  const head = `COALESCE(${item}.wake_context#>>'{prNotice,headSha}',${item}.message#>>'{systemEvent,object,headSha}',${item}.review_context->>'headSha')`;
  const number = `COALESCE(${item}.wake_context#>>'{prNotice,pullRequest}',${item}.review_context->>'pullRequest')`;
  return `(${head} IS NOT NULL AND ${pr}->>'headSha' IS NOT NULL
    AND (${head} <> ${pr}->>'headSha' OR COALESCE(${number} <> ${pr}->>'number',false)))`;
}

/** Retire unstarted PR notices at delivery. Reviewer requests also expire on approval or a revised brief. */
export function stalePrNoticeSql(item: string): string {
  const corner = `COALESCE((${item}.review_context->>'cornerId')::uuid,${item}.room_id)`;
  const pr = `${cornerLifecycleSql(corner)}->'pr'`;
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
    WHEN ${isImplementerPrNoticeSql(item)} THEN ${supersededNoticeTargetSql(item)}
        AND NOT ${connectorHostAcceptedSql(item)}
        AND NOT EXISTS(SELECT 1 FROM agent_commands first_command
          JOIN agent_invocations inv ON inv.command_id=first_command.id
          WHERE first_command.room_id=${item}.room_id AND first_command.agent_id=${item}.agent_id
            AND (inv.command_id=${item}.id OR ${item}.id=ANY(inv.batched_command_ids)))
    ELSE false END
    AND NOT EXISTS(SELECT 1 FROM agent_turns started WHERE started.agent_id=${item}.agent_id
      AND started.request_id=${item}.turn_request_id))`;
}

// The terminal owner rechecks eligibility under the command lock.
export function retireStalePrNoticeSql(item: string): string {
  return `CASE WHEN ${stalePrNoticeSql(item)} THEN EXISTS (
    SELECT 1 FROM beeline_finish_agent_command(${item}.id,'cancelled','stale_review_head',NULL)
  ) ELSE false END`;
}
