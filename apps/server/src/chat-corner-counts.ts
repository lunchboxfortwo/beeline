import { permissionDeciderSql } from './permission-decider.js';
import { cornerWaitingSql } from './corner-waiting.js';
import { currentCornerCommandTargetSql } from './agent-command.js';
import type { CornerMachine } from './corner-lifecycle.js';
import { workingTurnFreshSql } from './agent-turn-end.js';
import { cornerReviewerSql } from './corner-reviewer.js';
import { cornerImplementerSql } from './corner-worker.js';
import { SYSTEM_IDENTITY_ID } from '@beeline/api-contract/system-identity';
import { cornerWaitingReportSql } from './corner-waiting-report.js';
import { createHash } from 'node:crypto';
import { threadDisplayState, threadState, type DerivedCornerState } from '@beeline/api-contract/phone';
import { followsCornerSql } from './corner-follow.js';
import { visibleChatMessageSql } from './read-cursor.js';
import type {
  ChatListCorner,
  CornerLifecycleView,
  CornerStateReason,
} from '@beeline/api-contract/phone';

/** Additional open-corner preview; every Mine and Needs you corner is always included. */
export const OPEN_CORNER_PREVIEW = 8;

/** Project active obligations and unread attention for a Room viewer. */
export function cornerOwedLookupSql(corner: string, viewerExpr: string): string {
  return `LEFT JOIN LATERAL (
    SELECT COALESCE(bool_or(true),false) owed,
      COALESCE(bool_or(owed_item.blocking),false) blocking,
      COALESCE(bool_or(owed_item.person_id=${viewerExpr}),false) owed_viewer,
      COALESCE(bool_or(owed_item.person_id=${viewerExpr} AND NOT EXISTS (
        SELECT 1 FROM room_read_marks seen
        WHERE seen.room_id=${corner}.id AND seen.identity_id=${viewerExpr}
          AND (seen.message_created_at,seen.message_id)>=(owed_item.created_at,owed_item.message_id)
      )),false) attention
    FROM corner_owed owed_item
    JOIN memberships current_member ON current_member.room_id=${corner}.parent_id
      AND current_member.identity_id=owed_item.person_id AND current_member.removed_at IS NULL
    WHERE owed_item.corner_id=${corner}.id
      AND (owed_item.expires_at IS NULL OR owed_item.expires_at>now())
  ) owed ON true`;
}

/** The facts every corner row derives its state and Mine flag from. */
export type CornerStateRow = {
  machine?: CornerMachine | null;
  waiting_kind?: 'message' | 'merge-hold' | 'report' | null;
  waiting_person_name?: string | null;
  archived_at: Date | null;
  lifecycle: CornerLifecycleView | null;
  running_turn_at?: Date | null;
  working_agent_name?: string | null;
  waiting_item_id?: string | null;
  waiting_reason?: CornerStateReason | null;
  waiting_person_id?: string | null;
  owed_viewer?: boolean | null;
  /** `followsCornerSql`: the push Followed rule for this viewer. */
  follows_viewer?: boolean | null;
};

/** Phone reads use the running turn for display. Workflow reads use the stored machine. */
export function cornerRowState(row: CornerStateRow, phoneDisplay = false): DerivedCornerState {
  const machine = row.machine ?? threadState({});
  const reason = machine.state === 'idle' ? machine.reason : undefined;
  const state = phoneDisplay ? threadDisplayState(machine.state, Boolean(row.running_turn_at), reason) : machine.state;
  if (state !== 'waiting' || !row.waiting_item_id || !row.waiting_reason)
    return reason ? { state, reason } : { state };
  return {
    state,
    reason: row.waiting_reason,
    itemId:
      row.waiting_kind === 'report'
        ? createHash('sha256').update(`agent-command-card:${row.waiting_item_id}`).digest('hex')
        : row.waiting_kind === 'merge-hold'
          ? createHash('sha256').update(`corner-hold:${row.waiting_item_id}`).digest('hex')
          : row.waiting_item_id,
    ...(row.waiting_kind
      ? {
          blocker: {
            kind: row.waiting_kind,
            ...(row.waiting_person_id ? { personId: row.waiting_person_id } : {}),
            ...(row.waiting_person_name ? { personName: row.waiting_person_name } : {}),
          },
        }
      : {}),
  };
}

/** Mine is followed or owed to this viewer. */
export function cornerRowMine(row: CornerStateRow): boolean {
  return Boolean(row.follows_viewer || row.owed_viewer);
}

/** An unexhausted agent schedule in `corner` that will still run. */
export function cornerScheduledWaitSql(corner: string): string {
  return `EXISTS(SELECT 1 FROM agent_schedules schedule WHERE schedule.room_id=${corner}.id
      AND schedule.next_run_at>now()
      AND (schedule.max_runs IS NULL OR schedule.run_count<schedule.max_runs))`;
}

/** Shared corner facts for `FROM rooms c`; `member` checks the viewer's membership. */
export function cornerFactsSql(viewerExpr: string): {
  columns: string;
  joins: string;
  member: string;
} {
  return {
    columns: `f.machine,gh.lifecycle,
      blocker.item_id waiting_item_id,blocker.reason waiting_reason,
      blocker.kind waiting_kind,blocker.person_name waiting_person_name,
      blocker.person_id waiting_person_id,
      CASE WHEN COALESCE(f.machine->>'state','idle') IN ('working','idle') OR turn.agent_id=f.machine->>'agent'
        THEN turn.name END working_agent_name,
      turn.created_at running_turn_at,
      lm.created_at latest_created_at,
      ${followsCornerSql('c', viewerExpr)} follows_viewer,
      owed.owed_viewer,owed.attention`,
    joins: `LEFT JOIN corner_facts f ON f.corner_id=c.id
    LEFT JOIN corner_github_cache gh ON gh.corner_id=c.id
    ${cornerBlockerSql('true', false, viewerExpr)}
    LEFT JOIN LATERAL (SELECT message.id,message.text,message.author_id,message.created_at,message.presentation FROM messages message WHERE message.room_id=c.id
      AND message.presentation IN ('message','system') AND ${visibleChatMessageSql('message')}
      ORDER BY created_at DESC,id DESC LIMIT 1) lm ON true
    LEFT JOIN LATERAL (
      SELECT running.agent_id,running.created_at,identity.name
      FROM agent_turns running LEFT JOIN identities identity ON identity.id=running.agent_id
      WHERE running.room_id=c.id AND ${workingTurnFreshSql('running')}
      ORDER BY (running.agent_id=f.machine->>'agent') DESC NULLS LAST,
        running.created_at DESC,running.agent_id,running.request_id LIMIT 1
    ) turn ON true
    ${cornerOwedLookupSql('c', viewerExpr)}`,
    member: `EXISTS (SELECT 1 FROM memberships corner_member WHERE corner_member.room_id=COALESCE(c.parent_id,c.id)
      AND corner_member.identity_id=${viewerExpr} AND corner_member.removed_at IS NULL)`,
  };
}

/** A pending command the helper will deliver. */
export function deliverableCommandSql(command: string): string {
  return `${command}.action='input'
    AND NOT ${command}.avatar_job
    AND ${command}.reason NOT IN ('computer_activity','report')
    AND ${command}.state='pending'`;
}

/** Whether a thread turn carries the review role: configured reviewer or dispatched review command. */
export function cornerReviewTurnSql(
  turn: string,
  corner: string,
  parent: string,
  githubCache: string,
): string {
  const reviewerAgent = `ANY(array_remove(ARRAY[${cornerReviewerSql(corner, parent)}],NULL))`;
  const checkPassed = (source: string) =>
    `${source}.system_event->>'kind'='check-passed'
      AND ${source}.system_event->'object'->>'headSha'=${githubCache}.lifecycle->'pr'->>'headSha'`;
  return `(${turn}.agent_id=${reviewerAgent}
    OR EXISTS(SELECT 1 FROM agent_commands dispatched
      WHERE dispatched.room_id=${turn}.room_id AND dispatched.agent_id=${turn}.agent_id
        AND dispatched.turn_request_id=${turn}.request_id
        AND ((dispatched.review_context IS NOT NULL AND dispatched.review_context->>'purpose' IS NULL)
          OR dispatched.reason='corner_review_dispatch'
          OR (dispatched.reason='subscribed_event' AND EXISTS(
            SELECT 1 FROM messages source WHERE source.id=dispatched.source_message_id AND ${checkPassed('source')})))))`;
}

/** A running turn, or a command still waiting for one, retains the review role recorded by its dispatch.
 * Another agent's running turn is peer activity: it only keeps an otherwise idle thread from idling. */
export function cornerWorkSql(): string {
  const implementer = cornerImplementerSql('f', 'c');
  const reviewerAgent = `ANY(array_remove(ARRAY[${cornerReviewerSql('c')}],NULL))`;
  const checkPassed = (source: string) =>
    `${source}.system_event->>'kind'='check-passed'
      AND ${source}.system_event->'object'->>'headSha'=gh.lifecycle->'pr'->>'headSha'`;
  const reviewerTurn = cornerReviewTurnSql('t', 'c', 'parent', 'gh');
  const reviewerCommand = `(command.agent_id=${reviewerAgent}
    OR (command.review_context IS NOT NULL AND command.review_context->>'purpose' IS NULL)
    OR command.reason='corner_review_dispatch'
    OR (command.reason='subscribed_event' AND EXISTS(
      SELECT 1 FROM messages source WHERE source.id=command.source_message_id AND ${checkPassed('source')})))`;
  const noLiveTurn = `NOT EXISTS (
            SELECT 1 FROM agent_turns live
            WHERE live.room_id=command.room_id AND live.agent_id=command.agent_id
              AND live.request_id=command.turn_request_id AND live.status='working'
              AND ${workingTurnFreshSql('live')})`;
  return `LEFT JOIN rooms parent ON parent.id=c.parent_id
    LEFT JOIN LATERAL (WITH activity_rows AS (
        SELECT ${reviewerTurn} AS review,NOT (t.agent_id=${implementer} OR ${reviewerTurn}) AS peer,t.agent_id
        FROM agent_turns t WHERE t.room_id=c.id AND t.status='working' AND ${workingTurnFreshSql('t')}
          AND NOT EXISTS(SELECT 1 FROM agent_commands notice WHERE notice.room_id=t.room_id
            AND notice.agent_id=t.agent_id AND notice.turn_request_id=t.request_id
            AND notice.reason='report' AND notice.private_payload->>'authorId'='${SYSTEM_IDENTITY_ID}')
        UNION ALL
        SELECT ${reviewerCommand},false,command.agent_id
        FROM agent_commands command
        WHERE command.room_id=c.id AND ${deliverableCommandSql('command')} AND ${currentCornerCommandTargetSql('command')}
          AND (command.agent_id=${implementer} OR ${reviewerCommand})
          AND ${noLiveTurn}
      )
      SELECT COALESCE(bool_or(NOT review AND NOT peer),false) worker_active,
        COALESCE(bool_or(review),false) reviewer_active,
        COALESCE(bool_or(peer),false) peer_active,
        (array_agg(agent_id) FILTER (WHERE review))[1] reviewer_agent_id,(array_agg(agent_id) FILTER (WHERE peer))[1] peer_agent_id
      FROM activity_rows
    ) activity ON true`;
}

/**
 * Blocking people and recorded commanders. Viewer reads prefer their own outstanding blocker;
 * within that selection, display picks the oldest and reminders retain newest-first selection.
 * Merge holds rank after other blockers within the selected person scope.
 */
export function cornerBlockerSql(
  sourcePredicate = 'true',
  newestFirst = false,
  viewerExpr?: string,
  corner = 'c',
): string {
  const direction = newestFirst ? 'DESC' : 'ASC';
  return `LEFT JOIN LATERAL (
    SELECT ranked.* FROM (
      SELECT blockers.*,person.name person_name
      FROM (
      SELECT waiting.item_id,waiting.person_id,waiting.created_at,waiting.reason,waiting.kind
      FROM (${cornerWaitingSql(corner)}) waiting WHERE NOT waiting.private
      UNION ALL
      SELECT hold.id::text,hold.actor_id,hold.set_at,'approve','merge-hold' FROM corner_merge_holds hold
      JOIN identities holder ON holder.id=hold.actor_id AND holder.kind='human'
      WHERE hold.corner_id=${corner}.id AND hold.released_at IS NULL
    ) blockers LEFT JOIN identities person ON person.id=blockers.person_id
    WHERE ${sourcePredicate}
    ) ranked ORDER BY ${viewerExpr ? `(ranked.person_id=${viewerExpr}) DESC NULLS LAST,` : ''}ranked.kind='merge-hold',ranked.created_at ${direction},ranked.item_id ${direction},ranked.person_id LIMIT 1
  ) blocker ON true`;
}

/** Open active member corners under `c.parent_id`, newest first (excludes threads parked in Backlog). */
export function openCornerFactsSql(parentPredicate: string, viewerExpr: string): string {
  const facts = cornerFactsSql(viewerExpr);
  return `SELECT c.id,c.name,c.parent_id,c.created_at,c.archived_at,${facts.columns}
    FROM rooms c ${facts.joins}
    WHERE c.parent_id ${parentPredicate} AND c.archived_at IS NULL
      AND COALESCE(f.machine->>'backlog','false')<>'true' AND ${facts.member}
    ORDER BY c.created_at DESC,c.id DESC`;
}

/** The viewer can decide a pending permission in a Room or any corner under it. */
export function roomNeedsYouSql(room: string, viewerExpr: string): string {
  return `EXISTS(SELECT 1 FROM permission_authority permission
    ${permissionCardSql()}
    WHERE permission.status='pending' AND (permission.room_id=${room}.id OR permission.room_id IN
      (SELECT id FROM rooms WHERE parent_id=${room}.id))
      AND ${permissionDeciderSql('permission', 'permission_card.card', `${room}.workspace_id`, viewerExpr)})`;
}

function permissionCardSql(): string {
  return `LEFT JOIN LATERAL (
      SELECT message.card FROM messages message
      WHERE message.room_id=permission.room_id AND message.card_type='permission'
        AND message.card->>'permissionId'=permission.permission_id
      ORDER BY message.created_at DESC,message.id DESC LIMIT 1
    ) permission_card ON true`;
}

/** A Room has a working turn, or an open corner under it is Working by its corner machine. */
export function roomWorkingSql(room: string): string {
  // Bound each turn lookup by Room before testing status. The OR/IN form
  // otherwise chooses a full turn-table scan once per visible Room.
  return `(EXISTS(SELECT 1 FROM rooms corner JOIN corner_facts fact ON fact.corner_id=corner.id
    WHERE corner.parent_id=${room}.id AND corner.archived_at IS NULL AND fact.machine->>'state'='working')
  OR EXISTS(SELECT 1 FROM (SELECT ${room}.id) scope(id) CROSS JOIN LATERAL (
    SELECT 1 FROM agent_turns t WHERE t.room_id=scope.id AND t.status='working' AND ${workingTurnFreshSql('t')}
    UNION ALL
    SELECT 1 FROM agent_commands command
    WHERE command.room_id=scope.id AND ${deliverableCommandSql('command')}
      AND NOT EXISTS (
        SELECT 1 FROM agent_turns live
        WHERE live.room_id=command.room_id AND live.agent_id=command.agent_id
          AND live.request_id=command.turn_request_id AND live.status='working'
              AND ${workingTurnFreshSql('live')})
    LIMIT 1 OFFSET 0
  ) working))`;
}

/** The agent on the newest pending permission the viewer can decide in a Room or its corners. */
export function roomAttentionActorSql(room: string, viewerExpr: string): string {
  return `(SELECT agent.name
    FROM permission_authority permission
    ${permissionCardSql()}
    LEFT JOIN identities agent ON agent.id=permission_card.card->'agent'->>'pubkey'
    WHERE permission.status='pending'
      AND ${permissionDeciderSql('permission', 'permission_card.card', `${room}.workspace_id`, viewerExpr)}
      AND (permission.room_id=${room}.id OR permission.room_id IN (
        SELECT id FROM rooms WHERE parent_id=${room}.id
      ))
    ORDER BY permission.updated_at DESC LIMIT 1)`;
}

export type ChatCornerSummary = {
  cornerCount: number;
  waitingCornerCount: number;
  mineCornerCount: number;
  openCorners: ChatListCorner[];
};

/**
 * Count every corner; include every Mine and Needs you corner alongside the newest others.
 * Needs you is per viewer. The thread's mark still shows Waiting for everyone.
 */
export function chatCornerCounts(
  rows: readonly (CornerStateRow & {
    id: string;
    name: string;
    parent_id: string;
    latest_created_at?: Date | null;
    attention?: boolean | null;
  })[],
  viewerId: string,
): Map<string, ChatCornerSummary> {
  const counts = new Map<string, ChatCornerSummary>();
  for (const row of rows) {
    const { state, reason, itemId, blocker } = cornerRowState(row, true);
    if (state === 'archived' || (state === 'idle' && reason === 'backlog')) continue;
    const count = counts.get(row.parent_id) ?? {
      cornerCount: 0,
      waitingCornerCount: 0,
      mineCornerCount: 0,
      openCorners: [],
    };
    counts.set(row.parent_id, count);
    count.cornerCount += 1;
    if (state === 'waiting') count.waitingCornerCount += 1;
    const mine = cornerRowMine(row);
    if (mine) count.mineCornerCount += 1;
    const lastActivityAt = row.latest_created_at
      ? Math.floor(row.latest_created_at.getTime() / 1000)
      : undefined;
    // The viewer's corner handing back is activity in its Room.
    const waitingSince = mine && state === 'waiting' ? lastActivityAt : undefined;
    count.openCorners.push({
      id: row.id,
      name: row.name,
      ...(row.working_agent_name ? { workingAgentName: row.working_agent_name } : {}),
      state,
      ...(reason ? { reason } : {}),
      ...(blocker ? { blocker } : {}),
      ...(itemId ? { itemId } : {}),
      ...(mine ? { mine: true } : {}),
      ...(waitingSince !== undefined ? { waitingSince } : {}),
      ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
      // Owed to the viewer and not seen since: only this opens their dropdown.
      ...(row.attention && state === 'waiting' ? { attention: true as const } : {}),
    });
  }
  for (const count of counts.values()) {
    let others = Math.max(0, OPEN_CORNER_PREVIEW - count.mineCornerCount);
    count.openCorners = count.openCorners.filter(
      // Every waiting thread stays listed, whoever it waits on.
      (corner) => corner.mine || corner.state === 'waiting' || others-- > 0,
    );
  }
  return counts;
}

/** One row of `openCornerFactsSql`. */
export type OpenCornerFactsRow = CornerStateRow & {
  id: string;
  name: string;
  parent_id: string;
  created_at: Date;
  latest_created_at: Date | null;
  attention: boolean | null;
};
