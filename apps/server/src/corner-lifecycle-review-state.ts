import { systemMessage } from '@beeline/api-contract/system-message-catalog';
import { createHash } from 'node:crypto';
import { reportAgentAttention } from './commander.js';
import { CornerAccessDatabase } from './corner-access-database.js';
import type { GitHubCodeOwnerReview } from './corner-ci-gate.js';
import type { activeCornerHolds } from './corner-holds.js';
import { cornerReviewerSql } from './corner-reviewer.js';
import { cornerImplementerSql } from './corner-worker.js';
import type { SqlDatabase } from './database.js';
import { ROUTER_AUTHORITY_LOCK_SQL } from './database-advisory-locks.js';
import { ROUTER_AUTHORITY_LOCK } from './router-authority-lock.js';

import { claimCornerLand } from './corner-lifecycle.js';
import { CornerRow,loadCorner } from './corner-lifecycle-read-state.js';
import { CORNER_LIFECYCLE_SLUG,greenReviewRequestSql } from './corner-lifecycle-values.js';
import type { CornerMachineFacts } from './corner-machine.js';
import { SYSTEM_AUTHOR_ID,systemText } from './message-origin.js';



export async function lockCornerLifecycle(db: SqlDatabase, cornerId: string): Promise<void> {
  await db.query('SELECT corner_id FROM corner_facts WHERE corner_id=$1 FOR UPDATE', [cornerId]);
}


/** Archival writers take lifecycle first, then authority before command or
 * Room/member locks. Acquiring only at the archival trigger is too late. */
export async function lockCornerArchivalAuthority(database: SqlDatabase): Promise<void> {
  await database.query(ROUTER_AUTHORITY_LOCK_SQL, [ROUTER_AUTHORITY_LOCK]);
}


/** Only a pending green-head request on the current brief revision suppresses another automatic review request. */
export async function hasPendingCornerReview(db: SqlDatabase, roomId: string, agentId: string,
  headSha: string, pullRequest?: number | null): Promise<boolean> {
  return (await db.query(`SELECT 1 FROM agent_commands command
    JOIN rooms corner ON corner.id=command.room_id JOIN rooms parent ON parent.id=corner.parent_id
    WHERE command.room_id=$1 AND command.agent_id=$2 AND command.agent_id=${cornerReviewerSql()}
      AND command.state='pending' AND ${greenReviewRequestSql('command')}
      AND command.review_context->>'headSha'=$3
      AND command.review_context->'pullRequest'=COALESCE($4::jsonb,
        (SELECT lifecycle->'pr'->'number' FROM corner_github_cache WHERE corner_id=$1)) AND (command.review_context->>'briefRevision')::int IS NOT DISTINCT FROM COALESCE((SELECT max(revision) FROM corner_brief_revisions WHERE corner_id=$1),0) LIMIT 1`,
    [roomId, agentId, headSha, pullRequest == null ? null : JSON.stringify(pullRequest)])).rowCount > 0;
}

/** Delivery diagnostic requires a green-head request, never a notice or the broad Review badge. */
export function cornerReviewWokenSql(cornerId: string): string {
  return `EXISTS(SELECT 1 FROM agent_commands review JOIN rooms corner ON corner.id=review.room_id
    JOIN rooms parent ON parent.id=corner.parent_id JOIN corner_github_cache cache ON cache.corner_id=corner.id WHERE corner.id=${cornerId}
      AND review.agent_id=${cornerReviewerSql()} AND ${greenReviewRequestSql('review')}
      AND review.reason='corner_review_dispatch' AND review.state IN ('pending','complete')
      AND review.review_context->>'headSha'=cache.lifecycle->'pr'->>'headSha'
      AND review.review_context->'pullRequest'=cache.lifecycle->'pr'->'number')`;
}


/** The stored wake cause recorded on the latest review dispatch for the current PR head. */
export function cornerReviewWakeCauseSql(cornerId: string): string {
  return `(SELECT COALESCE(review.review_context->>'wakeCause', review.reason)
    FROM agent_commands review JOIN rooms corner ON corner.id=review.room_id
    JOIN rooms parent ON parent.id=corner.parent_id JOIN corner_github_cache cache ON cache.corner_id=corner.id
    WHERE corner.id=${cornerId}
      AND review.agent_id=${cornerReviewerSql()} AND ${greenReviewRequestSql('review')}
      AND review.reason='corner_review_dispatch' AND review.state IN ('pending','complete')
      AND review.review_context->>'headSha'=cache.lifecycle->'pr'->>'headSha'
      AND review.review_context->'pullRequest'=cache.lifecycle->'pr'->'number'
    ORDER BY review.inbox_sequence DESC LIMIT 1)`;
}


export async function noteReviewDispatchFailure(
  db: SqlDatabase,
  cornerId: string,
  headSha: string,
  reason: string,
): Promise<void> {
  await reportAgentAttention(
    db,
    cornerId,
    SYSTEM_AUTHOR_ID,
    systemText(systemMessage('corner-lifecycle.blocked', reason)),
    undefined,
    createHash('sha256').update(`review-dispatch:${cornerId}:${headSha}:${reason}`).digest('hex'),
  );
}


/** Read recorded output from an ended review. Handback prefers findings already delivered. */
function reviewOutputSql(order: 'handback' | 'newest'): string {
  const recordedIds = `array_prepend(command.result_message_id,
    ARRAY(SELECT jsonb_array_elements_text(COALESCE(command.review_context->'reportIds','[]'::jsonb))))`;
  const priority = order === 'handback' ? `output.delivered DESC,
      (output.id IS NOT DISTINCT FROM command.result_message_id) DESC,` : '';
  return `(
    SELECT output.text,output.delivered,output.message_id,output.created_at,output.id FROM (
      SELECT repair.private_payload->>'text' text,true delivered,repair.created_at,repair.id,NULL::text message_id,true recorded
      FROM agent_commands repair
      WHERE repair.parent_command_id=command.id AND repair.reason IN ('order','message','reply')
        AND repair.private_payload->>'authorId'=command.agent_id
        AND repair.review_context->>'purpose'='repair'
      UNION ALL
      SELECT message.text,false,message.created_at,message.id,
        CASE WHEN message.room_id=command.room_id THEN message.id END,
        command.review_context->'reportIds' ? message.id
      FROM messages message
      WHERE message.author_id=command.agent_id AND message.deleted_at IS NULL
        -- Recorded IDs include shared answers and legacy reports. Older posts
        -- may only carry the request ID on the thread's conversation message.
        AND (message.id=ANY(${recordedIds})
          OR (message.request_id=command.turn_request_id AND message.room_id=command.room_id
            AND message.presentation='message' AND message.system_event IS NULL))
      UNION ALL
      SELECT report.private_payload->>'text',false,report.created_at,report.id,NULL::text,
        report.reason='report' OR command.review_context->'reportIds' ? report.id
      FROM agent_commands report
      WHERE report.id=ANY(${recordedIds})
        AND report.private_payload->>'authorId'=command.agent_id
    ) output
    WHERE command.state IN ('complete','cancelled') AND btrim(output.text)<>''
      -- A plain review answer needs a verdict marker alone or followed by punctuation.
      ${order === 'newest' ? `AND (output.recorded OR output.text ~* '^[[:space:]#*>_]*(verdict:[[:space:]*_]*)?(pass|fail)[*_]*[[:blank:]]*($|[\\r\\n:—–]|[-.]($|[[:space:]]))')` : ''}
    ORDER BY ${priority} output.created_at DESC,output.id DESC LIMIT 1
  )`;
}

/** Re-review follows the last posted verdict for the PR, across reviewer assignments. */
export async function latestCornerReviewVerdict(db: SqlDatabase, cornerId: string, pullRequest: number | string) {
  return (await db.query<{ text: string; head_sha: string }>(
    `SELECT verdict.text,command.review_context->>'headSha' head_sha
     FROM agent_commands command
     CROSS JOIN LATERAL ${reviewOutputSql('newest')} verdict
     WHERE command.room_id=$1 AND command.state='complete'
       AND command.review_context->>'pullRequest'=$2::text
       AND command.review_context->>'headSha' IS NOT NULL
       AND (command.reason='corner_review_dispatch' OR (${greenReviewRequestSql('command')})
         -- A request back to the reviewer can inherit its repair turn's purpose.
         OR (command.reason IN ('message','order') AND command.review_context->>'purpose'='repair'
           AND EXISTS (SELECT 1 FROM agent_commands parent WHERE parent.id=command.parent_command_id
             AND parent.review_context->>'purpose'='repair')))
     ORDER BY verdict.created_at DESC,command.inbox_sequence DESC,verdict.id DESC LIMIT 1`,
    [cornerId, pullRequest],
  )).rows[0];
}

export async function loadCornerReviewState(db: SqlDatabase, cornerId: string, headSha: string | undefined) {
  if (!headSha) return { pending: false, requests: 0, ended: undefined };
  const rows=(await db.query<{id:string;state:string;ended:boolean;findings:string|null;message_id:string|null;delivered:boolean;current:boolean}>(
    `SELECT command.id,command.state,
      (command.review_context->>'briefRevision')::int IS NOT DISTINCT FROM
        COALESCE((SELECT max(revision) FROM corner_brief_revisions WHERE corner_id=$1),0) current,
      command.state IN ('complete','cancelled') ended,
      verdict.text findings,verdict.message_id,COALESCE(verdict.delivered,false) delivered
     FROM agent_commands command JOIN rooms corner ON corner.id=command.room_id
     JOIN rooms parent ON parent.id=corner.parent_id
     LEFT JOIN LATERAL ${reviewOutputSql('handback')} verdict ON true
     WHERE command.room_id=$1 AND command.agent_id=${cornerReviewerSql()}
       AND (command.state<>'cancelled' OR EXISTS (SELECT 1 FROM agent_turns finished
         WHERE finished.room_id=command.room_id AND finished.agent_id=command.agent_id
           AND finished.request_id=command.turn_request_id AND finished.status<>'working'))
       AND ${greenReviewRequestSql('command')} AND command.review_context->>'headSha'=$2
       AND command.review_context->'pullRequest'=(SELECT lifecycle->'pr'->'number' FROM corner_github_cache WHERE corner_id=$1)
     ORDER BY command.inbox_sequence DESC`,
    [cornerId,headSha],
  )).rows;
  const latest=rows[0];
  // A request queued under an older brief revision is replaced, not awaited.
  return {pending:rows.some(row=>row.state==='pending'&&row.current),requests:rows.length,
    ended:latest?.ended ? {id:latest.id,findings:latest.findings??undefined,
      messageId:latest.message_id??undefined,delivered:latest.delivered}:undefined};
}

// External wake delivery caps the body at this length.
const REVIEW_WAKE_CHARS = 16_000;
const FINDING_HEADING = /^(?:(?:\d{1,9}[.)]|[-+*])\s+)?(?:#{1,6}\s+|\*\*)?(?:(?:Finding|Blocker)(?:\s+\d+\b|:)|\[P\d+\])/i;
const OTHER_HEADING = /^(?:#{1,6}\s+|\*\*[^*]+\*\*\s*$| {0,3}(?:=+|-+)[ \t]*$)/;
const LIST_ITEM = /^(?:\d{1,9}([.)])|([-+*]))\s/;

/** Keep complete findings in the wake and point to the full review. */
export function reviewWake(findings: string, cornerId: string, messageId: string, prefix = '') {
  if (prefix.length + findings.length <= REVIEW_WAKE_CHARS) return { text: systemText(prefix + findings) };
  const pointer = `Read the full review with read(facet:message, address:"${cornerId}", messageId:"${messageId}").`;
  const previewBudget = REVIEW_WAKE_CHARS - prefix.length - pointer.length - 2;
  const headings: number[] = [];
  const listItems: number[] = [];
  let listMarker: string | undefined;
  let hasOtherHeading = false;
  let fence: string | undefined;
  for (const { 0: line, index } of findings.matchAll(/[^\r\n]+/g)) {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) fence = undefined;
    } else if (marker) {
      fence = marker[1];
    } else if (FINDING_HEADING.test(line)) {
      headings.push(index);
    } else if (OTHER_HEADING.test(line)) {
      hasOtherHeading = true;
    } else {
      const item = LIST_ITEM.exec(line);
      if (!item) continue;
      const kind = item[1] ?? item[2];
      listMarker ??= kind;
      if (kind === listMarker) listItems.push(index);
    }
  }
  // In a heading-based review, lists can be evidence or steps inside a finding.
  // For an unrecognized heading structure, give the pointer without a preview.
  const starts = headings.length || hasOtherHeading ? headings : listItems;
  const end = starts.slice(1).filter(start => start <= previewBudget).at(-1);
  return {
    text: systemText((prefix ? `${prefix.slice(0, REVIEW_WAKE_CHARS - pointer.length - 1).trimEnd()}\n` : '')
      + (end ? `${findings.slice(0, end).trimEnd()}\n\n` : '') + pointer),
    // Keep the pointer on the private wake so transcript IDs cannot shadow it.
    fullReviewText: findings,
  };
}


/** Stable across retries for this review and head. */
export const reviewHandbackId = (cornerId: string, head: string, reviewId: string) =>
  createHash('sha256').update(`review-failed:${cornerId}:${head}:${reviewId}`).digest('hex');


export function reviewHandback(cornerId: string, head: string, review: NonNullable<CornerMachineFacts['reviewEnded']>) {
  const { findings, messageId } = review;
  const id = reviewHandbackId(cornerId, head, review.id);
  return {
    id, omitFromConversation: messageId,
    privatePayload: {
      kind: 'lifecycle' as const, authorId: SYSTEM_AUTHOR_ID, fromRoomId: cornerId,
      ...reviewWake(findings!, cornerId, id),
    },
  };
}


/** A reviewer is configured and is not the implementer it would review. */
export function independentReviewerConfigured(corner: CornerRow): boolean {
  return (
    Boolean(corner.configured_reviewer_id) &&
    corner.configured_reviewer_id !== corner.worker_agent_id
  );
}


/** Which reviewer a green head wakes: the corner's reviewer, unless it is the implementer. */
export function reachableReviewer(corner: CornerRow): string | undefined {
  const reviewerId = corner.configured_reviewer_id;
  return reviewerId && reviewerId !== corner.worker_agent_id ? reviewerId : undefined;
}


export type CornerMergeGate = {
  /** A reviewer is configured. */
  reviewerExists: boolean;
  /**
   * The configured reviewer's PASS on this exact head.
   */
  approved: boolean;
  held: boolean;
  holds: Awaited<ReturnType<typeof activeCornerHolds>>;
  /** Everything but checks: any required reviewer PASS and no hold. */
  open: boolean;
};


export type CornerMergeabilityInput = {
  checks: string;
  failedCheckNames?: readonly string[];
  mergeability?: 'clean' | 'dirty' | 'draft' | 'unknown' | 'other';
  approved: boolean;
  reviewerExists: boolean;
  held: boolean;
  holds: readonly { id: string; holderId?: string; holderName?: string | null }[];
  codeOwnerReview?: GitHubCodeOwnerReview;
  archived: boolean;
  merged?: boolean;
  repositoryMatches: boolean;
};


/** One verdict and refusal reason for both the checks read and merge command. */
export function cornerMergeability(input: CornerMergeabilityInput) {
  const reasons = [
    input.merged ? 'the pull request is already merged' : '',
    input.archived ? 'the corner is closed' : '',
    input.checks !== 'passed'
      ? input.mergeability === 'dirty' && input.checks === 'pending'
        ? 'the pull request has merge conflicts'
        : `checks are ${input.checks}${input.failedCheckNames?.length ? ` (${input.failedCheckNames.join(', ')})` : ''}`
      : '',
    !input.reviewerExists || input.approved ? '' : 'no yes on this head',
    input.held
      ? `a hold stands${input.holds.length ? `: ${input.holds.map((hold) => `${hold.id}${hold.holderName ? ` (${hold.holderName}, ${hold.holderId ?? ''})` : ''}`).join('; ')}` : ''}`
      : '',
    input.codeOwnerReview?.status === 'required' || input.codeOwnerReview?.status === 'unknown'
      ? input.codeOwnerReview.status === 'unknown'
        ? 'GitHub code-owner review state is unknown'
        : `code-owner review required on GitHub${input.codeOwnerReview.reviewers.length ? ` (${input.codeOwnerReview.reviewers.join(', ')})` : ''}`
      : '',
    input.repositoryMatches === false ? 'the merge target no longer matches the linked GitHub repository' : '',
  ].filter(Boolean);
  return {
    mergeAllowed: reasons.length === 0,
    ...(reasons.length ? { blockedReason: reasons.join('; ') } : {}),
  };
}


/**
 * The merge gate for one exact PR head, minus the checks verdict (the caller
 * supplies that live from GitHub). Shared by `pr_checks_status` and the server
 * merge, so the gate an agent reads is the gate `landCorner` merges on.
 */
export async function cornerMergeGate(
  db: SqlDatabase,
  cornerId: string,
  head: { number: number; headSha: string },
): Promise<CornerMergeGate> {
  db = new CornerAccessDatabase(db);
  const rows = await db.query<{
    configured_reviewer_id: string | null;
    approved: boolean;
    backlog: boolean;
    holds: CornerMergeGate['holds'];
  }>(
    `SELECT ${cornerReviewerSql()} configured_reviewer_id,
              COALESCE(fact.machine->>'backlog','false')='true' backlog,
              EXISTS (
                SELECT 1 FROM corner_merge_approvals approval
                WHERE approval.corner_id=fact.corner_id AND approval.pull_request_number=$2
                  AND approval.head_sha=$3
                  AND approval.approved_by=${cornerReviewerSql()}
                  AND approval.approved_by IS DISTINCT FROM ${cornerImplementerSql('fact', 'corner')}
              ) approved,
              COALESCE((SELECT jsonb_agg(jsonb_build_object('id',hold.id::text,'actorId',hold.actor_id,
                'holderId',COALESCE(hold.set_by_agent_id,hold.actor_id),'holderName',(SELECT name FROM identities WHERE id=COALESCE(hold.set_by_agent_id,hold.actor_id)),
                'sourceMessageId',hold.source_message_id,'sourceAuthorId',hold.source_author_id,
                'sourceAuthorName',(SELECT name FROM identities WHERE id=hold.source_author_id),'sourceText',hold.source_text,
                'standing',hold.standing,'setAt',hold.set_at::text) ORDER BY hold.set_at,hold.id)
                FROM corner_merge_holds hold WHERE hold.corner_id=fact.corner_id AND hold.released_at IS NULL),
                '[]'::jsonb) holds
       FROM corner_facts fact
       JOIN rooms corner ON corner.id=fact.corner_id
       JOIN rooms parent ON parent.id=corner.parent_id
       WHERE fact.corner_id=$1`,
    [cornerId, head.number, head.headSha],
  );
  const corner = rows.rows[0];
  if (!corner) throw new Error('corner not found');
  const held = corner.holds.length > 0;
  return {
    reviewerExists: Boolean(corner.configured_reviewer_id),
    approved: corner.approved,
    held,
    holds: corner.holds,
    open: (!corner.configured_reviewer_id || corner.approved) && !held && !corner.backlog,
  };
}


/**
 * Rechecks local merge authority under the run lock after the live gate read,
 * immediately before GitHub is asked to merge: the corner is open, any required
 * reviewer approved this head, and no hold stands. Landing claims the existing
 * head-scoped land effect. GitHub's expected-head merge
 * merges a pull request at most once; a concurrent second attempt reads the
 * live pull request and confirms the merge instead of reporting a refusal.
 */
export async function confirmCornerMergeAuthority(
  database: SqlDatabase,
  cornerId: string,
  headSha: string,
  onBlocked?: (reason: string) => void,
  claim = false,
): Promise<boolean> {
  const blocked = (reason: string) => {
    onBlocked?.(reason);
    return false;
  };
  return database.transaction(async (db) => {
    const corner = await loadCorner(db, cornerId, true);
    const pr = corner?.lifecycle.pr;
    if (!corner) return blocked('the corner no longer exists');
    if (corner.archived) return blocked('the corner is archived');
    if (corner.machine?.backlog) return blocked('the thread is in backlog');
    if (!pr?.number) return blocked('the corner has no pull request');
    const gate = await cornerMergeGate(db, cornerId, { number: pr.number, headSha });
    if (!gate.open)
      return blocked(
        gate.held ? 'a hold stands' : 'no yes on this head',
      );
    if (claim) return claimCornerLand(db, cornerId, headSha, pr.number, corner.machine);
    return true;
  });
}


export async function deleteStoredCornerWorkflows(database: SqlDatabase): Promise<number> {
  const deleted = await database.query(
    `DELETE FROM workspace_skills skill
     WHERE skill.slug=$1 AND skill.kind='workflow'
       AND EXISTS (
         SELECT 1 FROM workspace_skill_versions version
         WHERE version.skill_id=skill.id AND version.extractor_version='corner-workflow-v1'
       )`,
    [CORNER_LIFECYCLE_SLUG],
  );
  if (deleted.rowCount)
    console.log(
      `deleteStoredCornerWorkflows: deleted ${deleted.rowCount} stored corner workflow(s)`,
    );
  return deleted.rowCount;
}
