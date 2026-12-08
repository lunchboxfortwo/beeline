import { withdrawAgentMergeApprovals } from './corner-merge-approval.js';
import { setCornerReviewerFact } from './corner-lifecycle.js';
import { systemMessage } from '@beeline/api-contract/system-message-catalog';
import type { SqlDatabase } from './database.js';
import { CommandRefusalError } from './command-refusal.js';
import { cornerImplementerSql } from './corner-worker.js';
import { systemLine } from './system-line.js';

/**
 * A corner's reviewer: its override, else the parent Room's reviewer, while it
 * is a current agent member of the parent Room. Tags, review wakes, PASS, the
 * checks read and the merge gate all read this one list.
 */
export function cornerReviewerSql(corner = 'corner', parent = 'parent'): string {
  return `(SELECT reviewer.identity_id FROM memberships reviewer
    JOIN identities reviewer_agent ON reviewer_agent.id=reviewer.identity_id AND reviewer_agent.kind='agent'
    WHERE reviewer.room_id=${parent}.id AND reviewer.removed_at IS NULL
      AND reviewer.identity_id=COALESCE((SELECT reviewer_agent_id FROM corner_facts WHERE corner_id=${corner}.id),
        ${parent}.reviewer_agent_id) LIMIT 1)`;
}

export async function assertIndependentCornerReviewer(
  db: SqlDatabase, cornerId: string, agentId: string,
  checkAuthors: (cornerId: string, agentId: string) => Promise<void>,
): Promise<void> {
  const worker = (await db.query<{ implementer: string | null }>(
    `SELECT ${cornerImplementerSql('fact', 'corner')} implementer FROM rooms corner
     JOIN corner_facts fact ON fact.corner_id=corner.id WHERE corner.id=$1`, [cornerId],
  )).rows[0];
  if (worker?.implementer === agentId)
    throw new CommandRefusalError('reviewer must be independent: the corner implementer cannot review its own work', 409);
  await checkAuthors(cornerId, agentId);
}

/** Caller holds the lifecycle lock and has checked membership and command authority. */
export async function setCornerReviewer(
  db: SqlDatabase, cornerId: string, handle: string, actorId: string,
  checkAuthors: (cornerId: string, agentId: string) => Promise<void>,
): Promise<void> {
  const reviewer = (await db.query<{ id: string; name: string }>(
    `SELECT identity.id,identity.name FROM rooms corner
     JOIN room_access member ON member.room_id=corner.parent_id AND member.removed_at IS NULL
     JOIN identities identity ON identity.id=member.identity_id AND identity.kind='agent'
     WHERE corner.id=$1 AND beeline_workspace_handle(identity.id,corner.workspace_id)=$2`, [cornerId, handle],
  )).rows[0];
  if (!reviewer) throw new CommandRefusalError('reviewer must be an agent member of the parent Room', 409);
  await assertIndependentCornerReviewer(db, cornerId, reviewer.id, checkAuthors);
  if (!(await setCornerReviewerFact(db, cornerId, reviewer.id))) return;
  // A changed assignment must never inherit an earlier agent's PASS.
  await withdrawAgentMergeApprovals(db, cornerId);
  const actor = (await db.query<{ name: string }>(`SELECT name FROM identities WHERE id=$1`, [actorId])).rows[0]!;
  await systemLine(db, {
    roomId: cornerId, subject: { kind: 'agent', id: actorId, name: actor.name },
    verb: systemMessage("corner-reviewer.set-the-corner-reviewer"), object: { id: reviewer.id, text: reviewer.name },
  });
}

/** Whether the configured reviewer can be / was woken for this corner's current check state. */
export function reviewerWakeFromFacts(input: {
  configuredReviewerId: string | null;
  reviewerHandle: string | null;
  checks: string | undefined;
  gateChecks?: string | undefined;
  mergeability?: string | undefined;
  reviewWoken: boolean;
  wakeCause?: string | null;
}): { status: 'unconfigured' | 'waiting' | 'dispatched'; detail: string } {
  const label = input.reviewerHandle ? `@${input.reviewerHandle}` : 'the configured reviewer';
  const waiting = (detail: string) => ({ status: 'waiting' as const, detail });
  if (!input.configuredReviewerId)
    return { status: 'unconfigured', detail: 'No reviewer is configured for this corner, so no agent is woken for review.' };
  if (input.reviewWoken) {
    const cause = input.wakeCause ?? undefined;
    const causeClause =
      cause === 'checks-passed' ? `The checks-passed transition woke ${label}`
        : cause === 'required-checks-passed' ? `Required checks passing woke ${label}`
        : cause === 'no-required-checks' ? `Review started for ${label} without waiting on checks (no required checks)`
        : cause === 'brief-revised' ? `A brief revision woke ${label}`
        : `A review turn was dispatched to ${label}`;
    if (cause === 'checks-passed' && input.checks === 'passed') return { status: 'dispatched', detail: `${causeClause}.` };
    const currentChecks =
      input.checks === 'passed' ? 'checks are currently passing'
        : input.checks === 'pending' ? 'checks are currently pending'
        : input.checks === 'failed' ? 'checks are currently failing'
        : 'current check state is unknown';
    return { status: 'dispatched', detail: `${causeClause}; ${currentChecks}.` };
  }
  if (input.mergeability === 'dirty') return waiting(`The pull request has merge conflicts, so ${label} has not been woken yet.`);
  const waitingChecks = input.gateChecks ?? input.checks;
  if (waitingChecks === 'pending' || input.checks === 'pending') return waiting(`Checks are still pending, so ${label} has not been woken yet.`);
  if (waitingChecks === 'failed' || input.checks === 'failed') return waiting(`Checks are failing, so ${label} has not been woken yet.`);
  return waiting(`A review turn has not been dispatched to ${label} yet.`);
}
