import { cornerFeatureBranchSql } from './corner-branch.js';
import { cornerRunOutcomeSql } from './corner-run.js';
import { withdrawPullRequestMergeApprovals } from './corner-merge-approval.js';
import { cornerOwnerSql } from './corner-worker.js';
import { CornerLifecycleView, threadState } from '@beeline/api-contract/phone';
import { SYSTEM_IDENTITY_ID } from '@beeline/api-contract/system-identity';
import { systemMessage } from '@beeline/api-contract/system-message-catalog';
import { createHash,randomBytes } from 'node:crypto';
import { createAgentCommand,currentCornerCommandTargetSql,hasPendingCornerReview,type CommandRow } from './agent-command.js';
import { activeClosingCornerCommands } from './agent-invocation.js';
import { notifyCommanderCornerClosed,reportAgentAttention } from './commander.js';
import { releaseArchivedCornerHolds } from './corner-holds.js';
import { alignProjectedIdle,cornerIdleSql,type CornerIdleRow } from './corner-idle.js';
import { CORNER_IDLE_REPORT_BUDGET } from './corner-idle-budget.js';
import { loadCorner,type CornerRow } from './corner-lifecycle-read-state.js';
import { cornerMergeGate,independentReviewerConfigured,loadCornerReviewState,lockCornerArchivalAuthority,lockCornerLifecycle,noteReviewDispatchFailure,reachableReviewer,reviewWakeText } from './corner-lifecycle-review-state.js';
import { OK,reviewChecksSql,type Applied,type CornerAdvance,type CornerClosedBy,type CornerEvent,type CornerGithubFact,type CornerMergeSummary,type RevisionWake } from './corner-lifecycle-values.js';
import { transitionCorner,type CornerMachine,type CornerMachineFacts } from './corner-machine.js';
import { deliverableCommandSql } from './chat-corner-counts.js';
import { loadCornerWaiting } from './corner-waiting.js';
import { deleteCornerWakeSources } from './corner-wake-cleanup.js';
import type { SqlDatabase } from './database.js';
import { GITHUB_SUBJECT,ensureSystemIdentity,systemLine } from './system-line.js';
import { abandonCornerWorkflowRuns } from './workflow-runs.js';
import { SYSTEM_AUTHOR_ID,systemText } from './message-origin.js';
import { fireThreadLifecycleSubscriptions } from './room-subscription-wake.js';

export const CORNER_GITHUB_CACHE_MIRROR_SQL = `
INSERT INTO corner_github_cache(corner_id,lifecycle)
  SELECT corner_id,lifecycle FROM corner_facts ON CONFLICT(corner_id) DO NOTHING;
CREATE OR REPLACE FUNCTION corner_facts_lifecycle_mirror() RETURNS trigger LANGUAGE plpgsql AS $mirror$
BEGIN
  INSERT INTO corner_github_cache(corner_id,lifecycle) VALUES(NEW.corner_id,NEW.lifecycle)
  ON CONFLICT(corner_id) DO UPDATE SET lifecycle=EXCLUDED.lifecycle
    WHERE corner_github_cache.lifecycle IS DISTINCT FROM EXCLUDED.lifecycle;
  RETURN NULL;
END $mirror$;
DROP TRIGGER IF EXISTS corner_facts_lifecycle_mirror ON corner_facts;
CREATE TRIGGER corner_facts_lifecycle_mirror AFTER INSERT OR UPDATE OF lifecycle ON corner_facts
  FOR EACH ROW EXECUTE FUNCTION corner_facts_lifecycle_mirror();
CREATE OR REPLACE FUNCTION corner_github_cache_mirror() RETURNS trigger LANGUAGE plpgsql AS $mirror$
BEGIN
  UPDATE corner_facts SET lifecycle=NEW.lifecycle
    WHERE corner_id=NEW.corner_id AND lifecycle IS DISTINCT FROM NEW.lifecycle;
  RETURN NULL;
END $mirror$;
DROP TRIGGER IF EXISTS corner_github_cache_mirror ON corner_github_cache;
CREATE TRIGGER corner_github_cache_mirror AFTER INSERT OR UPDATE OF lifecycle ON corner_github_cache
  FOR EACH ROW EXECUTE FUNCTION corner_github_cache_mirror();
`;

/**
 * The corner's own row: created once with the corner, then changed only by
 * this module (its lock, implementer and reviewer). Its GitHub display cache row starts
 * with it; every GitHub and helper observation is committed by this owner.
 * The machine starts idle; the opening order, if any, is its first event.
 */
export async function createCornerFacts(db: SqlDatabase, cornerId: string): Promise<void> {
  const inserted = await db.query(
    `INSERT INTO corner_facts(corner_id,lifecycle,machine)
     VALUES($1,'{"lifecycle":"working","checks":"unknown"}','{"state":"idle"}') ON CONFLICT(corner_id) DO NOTHING`,
    [cornerId],
  );
  await db.query(
    `INSERT INTO corner_github_cache(corner_id) VALUES($1) ON CONFLICT(corner_id) DO NOTHING`,
    [cornerId],
  );
  if (inserted.rowCount) await fireThreadLifecycleSubscriptions(db, cornerId, 'corner-opened');
}

/** Initialize once from the opening order or a human thread's first person tag. */
export async function initializeThreadImplementer(db: SqlDatabase, cornerId: string): Promise<void> {
  await db.query(`UPDATE corner_facts SET implementer_agent_id=${cornerOwnerSql('$1')}
    WHERE corner_id=$1 AND implementer_agent_id IS NULL`, [cornerId]);
}

/** Explicit agent takeover is the only write after initial assignment. */
export async function becomeThreadImplementer(db: SqlDatabase, cornerId: string, agentId: string | null): Promise<void> {
  await db.query('UPDATE corner_facts SET implementer_agent_id=$2 WHERE corner_id=$1', [cornerId, agentId]);
}

/** Freeze the pre-release derivation once, including its opener fallback. */
export async function backfillThreadImplementers(database: SqlDatabase): Promise<void> {
  await database.transaction(async db => {
    const inserted = await db.query(`INSERT INTO beeline_release_steps(name) VALUES('thread-implementer-v1')
      ON CONFLICT DO NOTHING RETURNING name`);
    if (!inserted.rowCount) return;
    await db.query(`UPDATE corner_facts fact SET implementer_agent_id=COALESCE(
      (SELECT assignment.agent_id FROM agent_commands assignment
       WHERE assignment.room_id=corner.id AND assignment.reason IN ('corner_objective','human_tag')
         AND assignment.agent_id IS DISTINCT FROM COALESCE(fact.reviewer_agent_id,
           (SELECT parent.reviewer_agent_id FROM rooms parent WHERE parent.id=corner.parent_id))
       ORDER BY assignment.inbox_sequence DESC LIMIT 1),corner.created_by)
      FROM rooms corner WHERE corner.id=fact.corner_id AND fact.implementer_agent_id IS NULL`);
  });
}

/** A person's lock: merges then keep the corner open (`corner lock`). */
export async function setCornerLockedFact(
  db: SqlDatabase,
  cornerId: string,
  locked: boolean,
): Promise<void> {
  await db.query(`UPDATE corner_facts SET locked=$2 WHERE corner_id=$1`, [cornerId, locked]);
}


/** Account deletion: corners whose own reviewer was a deleted agent fall back to their Room's. */
export async function clearCornerReviewers(db: SqlDatabase, agentIds: string[]): Promise<void> {
  await db.query(`UPDATE corner_facts SET reviewer_agent_id=NULL WHERE reviewer_agent_id=ANY($1)`, [
    agentIds,
  ]);
}


/** Internal relation of room_id/identity_id pairs whose reviewer assignment ends. */
export function clearCornerReviewersForMembershipsSql(members: string): string {
  return `UPDATE corner_facts fact SET reviewer_agent_id=NULL
    FROM rooms corner,${members} member
    WHERE corner.id=fact.corner_id AND corner.parent_id=member.room_id
      AND fact.reviewer_agent_id=member.identity_id`;
}


/** The corner's own reviewer; returns whether it changed. Callers check authority first. */
export async function setCornerReviewerFact(
  db: SqlDatabase,
  cornerId: string,
  reviewerId: string,
): Promise<boolean> {
  return (
    ((
      await db.query(
        `UPDATE corner_facts SET reviewer_agent_id=$2
     WHERE corner_id=$1 AND reviewer_agent_id IS DISTINCT FROM $2 RETURNING corner_id`,
        [cornerId, reviewerId],
      )
    ).rowCount ?? 0) > 0
  );
}


/**
 * Cancels every pending item for a corner, and any
 * turn still marked `working`, so a corner that just landed never leaves a
 * stale assignment behind. Shared by every path that archives a corner:
 * `closeCornerState` and the GitHub merge webhook.
 * Take command locks before the room's archival UPDATE/FOR UPDATE lock:
 * command output already holds its command when dispatch locks rooms FOR SHARE.
 */
export async function cancelCornerAgentCommands(
  database: SqlDatabase,
  cornerId: string,
  preserveTurn?: { agentId: string; requestId?: string },
): Promise<{ invocationId?: string; pendingIds: string[]; commandIds: string[] }> {
  await lockCornerArchivalAuthority(database);
  // Only the active invocation owned by an agent closing this thread mid-turn
  // may finish publishing its closing answer and queued attachments.
  const closing = preserveTurn ? await activeClosingCornerCommands(database, cornerId, preserveTurn) : [];
  const preserved = closing.filter(row => row.state === 'pending');
  const preservedIds = preserved.map(row => row.id);
  const preservedRequests = [...new Set(preserved.map(row => row.turn_request_id))];
  // Cancel pending server work. A helper with an active prompt drains it
  // before reclaiming the archived thread's local files.
  await database.query(
    `SELECT (terminal.ended).* FROM (
       SELECT beeline_finish_agent_command(agent_commands.id,'cancelled','corner_close',NULL) ended
       FROM agent_commands
       WHERE room_id=$1 AND state='pending' AND NOT (id=ANY($2::text[]))
       ORDER BY created_at DESC,id DESC
     ) terminal`,
    [cornerId, preservedIds],
  );
  await database.query(
    `DELETE FROM agent_pending_attachments
     WHERE room_id=$1
       AND NOT ($2::text IS NOT NULL AND agent_id=$2 AND request_id=ANY($3::text[]))`,
    [cornerId, preserved.length ? preserveTurn!.agentId : null, preservedRequests],
  );
  return {
    invocationId: closing[0]?.invocation_id,
    pendingIds: preservedIds,
    commandIds: closing.map(row => row.id),
  };
}

/** Startup/data migration admission uses committed facts only, never GitHub. */
export async function backfillCornerLifecycleRuns(db: SqlDatabase): Promise<number> {
  const rows = (
    await db.query<{ corner_id: string }>(
      'SELECT corner_id FROM corner_facts WHERE machine IS NULL',
    )
  ).rows;
  for (const row of rows) await advanceCorner(db, row.corner_id, { kind: 'reconcile' });
  return rows.length;
}

/** A confirmed merge is an event; callers never write archive state themselves. */
export async function archiveCornerState(
  database: SqlDatabase,
  cornerId: string,
  merge?: CornerMergeSummary,
): Promise<boolean> {
  return (await advanceCorner(database, cornerId, {
    kind: 'merged',
    contents: {},
    ...(merge ? { merge } : {}),
  })).archived === true;
}


export async function archiveCorner(
  database: SqlDatabase,
  cornerId: string,
  preserveTurn?: { agentId: string; requestId?: string },
  closeContext?: { outcome?: 'merged' | 'closed'; merge?: CornerMergeSummary; closedBy?: CornerClosedBy },
): Promise<boolean> {
  return database.transaction(async database => {
    await lockCornerLifecycle(database, cornerId);
    await lockCornerArchivalAuthority(database);
    if (!(await database.query(`SELECT 1 FROM rooms WHERE id=$1 AND parent_id IS NOT NULL FOR KEY SHARE`, [cornerId])).rowCount)
      throw new Error('thread not found');
    const preservedTurn = await cancelCornerAgentCommands(database, cornerId, preserveTurn);
    // An idle notice can already be in the helper's queue in the commander's place.
    await database.query(
      `SELECT beeline_finish_agent_command(id,'cancelled','corner_close',NULL) FROM agent_commands
       WHERE state='pending' AND room_id::text<>$1 AND private_payload->>'fromRoomId'=$1
         AND private_payload->>'authorId'='${SYSTEM_IDENTITY_ID}' AND private_payload->>'kind' IN ('report','message')
         AND private_payload->>'automatic'='true' AND private_payload->>'idleSince' IS NOT NULL
       ORDER BY created_at DESC,id DESC`,
      [cornerId],
    );
    // Match command output: command locks precede the Room archival write lock.
    const changed = await database.query(
      `UPDATE rooms SET archived_at=now(),updated_at=now() WHERE id=$1 AND archived_at IS NULL`, [cornerId]);
    await abandonCornerWorkflowRuns(database, cornerId);
    await deleteCornerWakeSources(database, [cornerId]);
    await releaseArchivedCornerHolds(database, [cornerId]);
    const archived = Boolean(changed.rowCount);
    if (archived) {
      await notifyCommanderCornerClosed(database, cornerId, {
        outcome: closeContext?.outcome ?? 'closed',
        merge: closeContext?.merge,
        closedBy: closeContext?.closedBy,
        preservedTurn,
      });
    }
    return archived;
  });
}


/** A caller's fact write (head, checks, approval, merge) runs under the corner
 * row lock, after the unlocked read. `project` is what that write will make
 * visible. `write` rechecks the head or authority and commits the fact.
 * False skips the machine write. A returned event replaces the projected one. */
export type CornerAdvanceCommit = {
  project(corner: CornerRow): {
    corner: CornerRow;
    facts?: Partial<CornerMachineFacts>;
    /** Null commits the fact and does not run the machine. */
    event?: CornerEvent | null;
  } | undefined;
  write(db: SqlDatabase): Promise<boolean | CornerEvent>;
};


/** Caller holds the lifecycle lock and has checked live merge authority.
 * Reuse the existing land receipt, including for a legacy corner whose machine
 * has not observed this PR yet. No second attempt is admitted for this target. */
export async function claimCornerLand(
  db: SqlDatabase, cornerId: string, headSha: string, pullRequest: number, machine: CornerMachine | null,
): Promise<boolean> {
  const sameTarget = machine?.headSha === headSha && machine.pullRequest === pullRequest;
  const effects = (machine?.effects ?? []).filter(key => sameTarget || key.startsWith('idle:'));
  const key = `land:${headSha}`;
  if (effects.includes(key)) return false;
  await db.query(`UPDATE corner_facts SET machine=$2::jsonb WHERE corner_id=$1`,
    [cornerId, JSON.stringify({ ...machine, state: machine?.state ?? 'idle', headSha, pullRequest, effects: [...effects, key] })]);
  return true;
}


export async function advanceCorner(
  database: SqlDatabase,
  cornerId: string,
  event: CornerEvent,
  commit?: CornerAdvanceCommit,
): Promise<CornerAdvance> {
  // The corner row lock covers only the compare-and-write below. Every fact is
  // read first without it, so events on one busy corner never queue behind
  // another event's slow reads. A commit to the row in between changes its
  // version; the write then reads the newer facts and compares again.
  if (commit) return advanceCornerCommitted(database, cornerId, event, commit);
  for (;;) {
    const read = await readCornerAdvance(database, cornerId, event);
    if (!read) return { accepted: false, state: undefined };
    const written = await database.transaction(async db => {
      const locked = await loadCorner(db, cornerId, event.kind === 'reconcile' ? 'skip-locked' : true);
      if (!locked) return { accepted: false, state: undefined };
      if (JSON.stringify(locked) !== JSON.stringify(read.corner)) return undefined;
      return writeCornerAdvance(db, cornerId, event, read);
    });
    if (written) return written;
  }
}


async function advanceCornerCommitted(
  database: SqlDatabase,
  cornerId: string,
  event: CornerEvent,
  commit: CornerAdvanceCommit,
): Promise<CornerAdvance> {
  for (;;) {
    const corner = await loadCorner(database, cornerId, false);
    if (!corner) return { accepted: false, state: undefined };
    const projected = commit.project(corner);
    if (!projected) return { accepted: false, state: corner.machine?.state };
    const chosen = projected.event === undefined ? event : projected.event;
    if (chosen === null) {
      const wrote = await database.transaction(async db => {
        const locked = await loadCorner(db, cornerId, true);
        if (!locked) return { accepted: false, state: undefined };
        if (JSON.stringify(locked) !== JSON.stringify(corner)) return undefined;
        await commit.write(db);
        return { accepted: false, state: locked.machine?.state };
      });
      if (wrote) return wrote;
      continue;
    }
    const read = await readCornerAdvance(database, cornerId, chosen, {
      corner: projected.corner, facts: projected.facts, before: corner.lifecycle,
    });
    if (!read) return { accepted: false, state: undefined };
    const written = await database.transaction(async db => {
      // The caller's fact write has to land. A reconcile event still waits:
      // the lock now covers only this compare-and-write, so a skip would drop
      // the check or head update while another event holds the row.
      const locked = await loadCorner(db, cornerId, true);
      if (!locked) return { accepted: false, state: undefined };
      if (JSON.stringify(locked) !== JSON.stringify(corner)) return undefined;
      const result = await commit.write(db);
      if (result === false) return { accepted: false, state: locked.machine?.state };
      return writeCornerAdvance(db, cornerId, result === true ? chosen : result, read);
    });
    if (written) return written;
  }
}


type CornerAdvanceRead = {
  corner: CornerRow;
  head: string | undefined;
  row: CornerIdleRow | undefined;
  checkSource: { id: string } | undefined;
  facts: CornerMachineFacts;
};


/** Every fact for one event, read without the corner row lock. */
async function readCornerAdvance(
  db: SqlDatabase,
  cornerId: string,
  event: CornerEvent,
  projected?: { corner: CornerRow; facts?: Partial<CornerMachineFacts>; before?: CornerLifecycleView },
): Promise<CornerAdvanceRead | undefined> {
    // The row is read first: a later commit to it makes the version differ at the write.
    const corner = projected?.corner ?? await loadCorner(db, cornerId, false);
    if (!corner) return undefined;
    const head = corner.lifecycle.pr?.headSha ?? (event.kind === 'push' ? event.headSha : undefined);
    // Explicit close is terminal regardless of review, checks, activity or
    // waiting. The machine still owns archival and all command/hold cleanup.
    if (event.kind === 'closed') return { corner, head, row: undefined, checkSource: undefined,
      facts: { archived: corner.archived, locked: corner.locked, lifecycle: corner.lifecycle,
        headSha: head, turnRunning: false } };
    await ensureSystemIdentity(db);
    // Named so each connection plans this large read once instead of on every event.
    const row = (await db.query<CornerIdleRow>(cornerIdleSql('$1'), [cornerId], 'corner-idle')).rows[0];
    const sourceHead =
      event.kind === 'checks' && event.sourceMessageId
        ? (
            await db.query<{ head: string | null }>(
              `SELECT system_event->'object'->>'headSha' head FROM messages WHERE id=$1 AND room_id=$2`,
              [event.sourceMessageId, cornerId],
            )
          ).rows[0]?.head
        : undefined;
    const checkSource = (
      await db.query<{ id: string }>(
        `SELECT id FROM messages WHERE room_id=$1
      AND system_event->>'kind'=$2 AND (system_event->'object'->>'headSha' IS NULL OR system_event->'object'->>'headSha'=$3)
      ORDER BY created_at DESC,id DESC LIMIT 1`,
        [
          cornerId,
          corner.lifecycle.checks === 'failing' ? 'check-failed' : 'check-passed',
          head ?? null,
        ],
      )
    ).rows[0];
    const review = await loadCornerReviewState(db,cornerId,head);
    // Completed commands still prove delivery; only missing IDs invalidate their receipts.
    const receipts = [...(corner.machine?.effects ?? []).filter(key => key.startsWith('command:red:')).map(marker => ({
      marker, key: marker.slice('command:'.length, marker.lastIndexOf(':')), id: marker.slice(marker.lastIndexOf(':') + 1),
    })), ...(corner.machine?.effects ?? []).filter(key => key.startsWith('review-failed:')).map(key => ({
      marker: key, key, id: reviewHandbackId(cornerId, key.split(':')[1]!, key.split(':')[2]!),
    }))];
    const active = (
      await db.query<{ worker: boolean; conflict: boolean; retained: string[] | null }>(
        `SELECT
      -- The pending work corner rows call active (cornerWorkSql): a computer
      -- activity notice or avatar job alone never makes the corner work.
      EXISTS(SELECT 1 FROM agent_commands WHERE room_id=$1 AND agent_id=$2
        AND ${deliverableCommandSql('agent_commands')} AND ${currentCornerCommandTargetSql('agent_commands')}) worker,
      EXISTS(SELECT 1 FROM agent_commands delivered LEFT JOIN messages source ON source.id=delivered.source_message_id
        WHERE delivered.room_id=$1 AND delivered.reason='corner_merge_conflict' AND delivered.cancellation_reason IS DISTINCT FROM 'stale_review_head'
          AND COALESCE(delivered.wake_context#>>'{prNotice,pullRequest}',delivered.review_context->>'pullRequest',$5::text)=$5
          AND COALESCE(delivered.wake_context#>>'{prNotice,headSha}',source.system_event->'object'->>'headSha',delivered.review_context->>'headSha')=$3) conflict,
      (SELECT array_agg(id) FROM agent_commands WHERE id=ANY($4::text[])) retained`,
        [
          cornerId,
          corner.worker_agent_id,
          head ?? null,
          receipts.map(receipt => receipt.id), corner.lifecycle.pr?.number ?? null,
        ],
      )
    ).rows[0];
    const waiting = await loadCornerWaiting(db,cornerId);
    const gate =
      head && corner.lifecycle.pr?.number
        ? await cornerMergeGate(db, cornerId, { number: corner.lifecycle.pr.number, headSha: head })
        : undefined;
    const facts: CornerMachineFacts = {
      archived: corner.archived,
      locked: corner.locked,
      lifecycle: corner.lifecycle,
      headSha: head,
      turnRunning: row?.worker_active === true || active?.worker === true,
      implementerActive: active?.worker === true,
      implementerId: corner.worker_agent_id ?? undefined,
      reviewerActive: row?.reviewer_active === true || review.pending,
      reviewerId: row?.reviewer_agent_id ?? reachableReviewer(corner),
      peerActive: row?.peer_active === true,
      peerId: row?.peer_agent_id ?? undefined,
      // Activity owns the displayed state. Only a request sent with passing
      // checks suppresses the first green-head review dispatch.
      reviewRequestActive: review.pending,
      reviewRequests: review.requests,
      approved: gate?.approved,
      reviewerRequired: gate?.reviewerExists,
      mergeHeld: gate?.held,
      mergeConflictDelivered: active?.conflict,
      lostEffects: receipts.filter(receipt => !active?.retained?.includes(receipt.id)).flatMap(receipt => [receipt.key, receipt.marker]),
      reviewerConfigured: independentReviewerConfigured(corner),
      ...(review.ended ? {reviewEnded:review.ended} : {}),
      ...(waiting ?? row?.waiting_item_id ? {blocker:{reason:waiting?.reason ?? row!.waiting_reason!,itemId:waiting?.item_id ?? row!.waiting_item_id!}} : {}),
      checkSourceId:
        sourceHead && sourceHead !== head
          ? 'stale'
          : event.kind === 'checks'
            ? event.sourceMessageId
            : checkSource?.id ?? (corner.lifecycle.checks === 'failing' && head && (!corner.lifecycle.checksSummary || (corner.lifecycle.checksSummary as {reportedFailing?:string[]}).reportedFailing?.length)
              ? `cache:${head}` : undefined),
      idleSince: row ? `${row.person_since}:${row.idle_report_count}` : undefined,
      idleEligible: row
        ? !row.suppressed && !row.worker_active && !row.reviewer_active && !row.peer_active && !row.blocking
          && !row.idle_report_pending && row.idle_report_count<CORNER_IDLE_REPORT_BUDGET
        : false,
    };
    if (projected?.before) alignProjectedIdle(row, facts, corner.lifecycle, projected.before);
    if (projected?.facts) Object.assign(facts, projected.facts);
    return { corner, head, row, checkSource, facts };
}

/** Holds the corner row lock: the machine transition and its effects only. */
async function writeCornerAdvance(
  db: SqlDatabase,
  cornerId: string,
  event: CornerEvent,
  { corner, head, row, checkSource, facts }: CornerAdvanceRead,
): Promise<CornerAdvance> {
    const prior: CornerMachine = corner.machine ?? threadState({});
    const plan = transitionCorner(prior, { facts, event });
    if (plan.suppression) return { state: prior.state, accepted: false };
    const isMerged = event.kind === 'merged' || corner.lifecycle.outcome === 'landed' || Boolean(corner.lifecycle.pr?.mergedAt);
    const archived = plan.state.state === 'archived' && !corner.archived && (event.kind === 'closed' || isMerged)
      ? await archiveCorner(db, cornerId, event.kind === 'closed' ? event.preserveTurn : undefined, {
          outcome: isMerged ? 'merged' : 'closed',
          ...(event.kind === 'merged' && event.merge ? { merge: event.merge } : {}),
          ...(event.kind === 'closed' && event.closedBy ? { closedBy: event.closedBy } : {}),
        })
      : false;
    if (archived && event.kind === 'closed') {
      await fireThreadLifecycleSubscriptions(db, cornerId, 'corner-closed');
    } else if (archived || (event.kind === 'merged' && corner.locked)) {
      const prNumber = (event.kind === 'merged' ? event.merge?.prNumber : undefined) ?? corner.lifecycle.pr?.number;
      await fireThreadLifecycleSubscriptions(db, cornerId, 'merged', prNumber);
    }
    if (event.kind === 'closed') await db.query(
      `UPDATE corner_github_cache SET lifecycle=lifecycle||'{"lifecycle":"done","checks":"unknown"}'::jsonb WHERE corner_id=$1`, [cornerId]);
    let wakeResult: RevisionWake | undefined;
    let queuedWork = false;
    const effects = [...(plan.state.effects ?? [])];
    for (const effect of plan.wakes) {
      let result: Applied = OK;
      const sourceId = event.kind === 'checks' ? event.sourceMessageId : checkSource?.id;
      switch (effect.kind) {
        case 'merge-conflict': {
          // The machine wakes this effect only for a live-read conflict event.
          if (event.kind !== 'merge-conflict') break;
          const command = corner.worker_agent_id
            ? await createAgentCommand(db, {
                roomId: cornerId,
                agentId: corner.worker_agent_id,
                sourceMessageId: event.sourceMessageId, id: randomBytes(32).toString('hex'),
                reason: 'corner_merge_conflict',
                prNotice: { headSha: head, pullRequest: corner.lifecycle.pr?.number },
              })
            : undefined;
          result = {
            ok: true,
            wake: { queued: Boolean(command), ...(command ? { agentId: command.agent_id } : {}) },
          };
          break;
        }
        case 'open': {
          const command =
            (event.kind === 'open' || (event.kind === 'backlog' && !event.backlog)) && event.command
              ? await createAgentCommand(db, event.command)
              : undefined;
          result = {
            ok: true,
            wake: { queued: Boolean(command), ...(command ? { agentId: command.agent_id } : {}) },
          };
          break;
        }
        case 'revision': {
          if (event.kind !== 'brief-revised') break;
          // The implementer skips its own revision only when it revised from inside
          // this thread. A revision it wrote from another place (its parent chat) is
          // news to its thread session, so that session is woken with it. The queued
          // command stays pending until the implementer's helper next connects.
          const agentId = corner.worker_agent_id !== event.command.agent_id || event.command.room_id !== cornerId ? corner.worker_agent_id : null;
          const selfInThread = Boolean(corner.worker_agent_id) && !agentId;
          const command = agentId
            ? await createAgentCommand(db, {
                roomId: cornerId,
                agentId,
                sourceMessageId: event.sourceMessageId,
                reason: 'corner_brief_revision',
                parent: event.command,
                retainDepth: true,
              })
            : undefined;
          result = {
            ok: true,
            wake: { queued: Boolean(command), ...(command ? { agentId: command.agent_id } : { reason: selfInThread
              ? 'The implementer revised its own brief from this thread'
              : 'The thread has no implementer to wake' }) },
          };
          break;
        }
        case 'checks-failed':
          if (!corner.worker_agent_id) {
            await noteReviewDispatchFailure(db, cornerId, head ?? 'checks', 'the thread has no implementer');
            result = { ok: true, wake: { queued: false, reason: 'the thread has no implementer' } };
          } else if (facts.checkSourceId && corner.worker_agent_id) {
            const command = await createAgentCommand(db, {
              roomId: cornerId,
              agentId: corner.worker_agent_id,
              sourceMessageId: sourceId ?? null,
              ...(!sourceId ? { id: createHash('sha256').update(`cached-checks:${cornerId}:${corner.lifecycle.pr?.number}:${head}`).digest('hex'),
                privatePayload: { kind: 'lifecycle' as const, authorId: SYSTEM_AUTHOR_ID, fromRoomId: cornerId,
                  text: systemText(`Failing checks on head ${head}: ${corner.lifecycle.checksSummary?.failing.length ? corner.lifecycle.checksSummary.failing.join(', ') : 'the recorded checks failed; read the current checks for details'}. Fix these recorded failures.`) } } : {}),
              reason: 'corner_check',
              prNotice: { headSha: head, pullRequest: corner.lifecycle.pr?.number },
            });
            if (command) effects.push(`command:${effect.key}:${command.id}`);
            result = {
              ok: true,
              wake: { queued: Boolean(command), ...(command ? { agentId: command.agent_id } : {}) },
            };
          }
          break;
        case 'review': {
          const reviewer = reachableReviewer(corner);
          if (!reviewer) {
            result = await noteReviewBlocked(
              db,
              cornerId,
              corner,
              head!,
              'the configured reviewer is unreachable',
            );
            break;
          }
          const source =
            event.kind === 'checks' && sourceId ? sourceId :
            (
              await systemLine(db, {
                roomId: cornerId,
                authorId: corner.worker_agent_id ?? SYSTEM_IDENTITY_ID,
                subject: GITHUB_SUBJECT,
                verb: systemMessage('github-operations.review-requested', corner.configured_reviewer_name ?? 'reviewer'),
                object: { text: corner.configured_reviewer_name ?? 'reviewer', id: reviewer, headSha: head },
              })
            ).id;
          const ciGate = (corner.lifecycle as { ciGate?: { required?: true; checks: string | null } }).ciGate;
          const wakeCause = event.kind === 'brief-revised' ? 'brief-revised'
            : corner.lifecycle.checks === 'passing' ? 'checks-passed'
            : ciGate?.required ? 'required-checks-passed' : 'review-dispatched';
          const queued = await queueReviewerCommand(db, {
            roomId: cornerId,
            agentId: reviewer,
            sourceMessageId: source,
            reason: 'corner_review_dispatch',
          }, wakeCause);
          if (queued.blocked || queued.command?.state === 'pending')
            delete plan.state.reviewDue;
          result = queued.command
            ? { ok: true, wake: { queued: true, agentId: reviewer } }
            : queued.blocked
              ? OK
              : await noteReviewBlocked(
                  db,
                  cornerId,
                  corner,
                  head!,
                  `the reviewer command could not be queued${queued.error ? `: ${queued.error}` : ''}`,
                );
          // Lost/cancelled unclaimed review commands are recoverable. Durable
          // command facts, rather than an effect receipt, suppress live reviews.
          break;
        }
        case 'review-gap':
          result = await noteMissingReviewer(
            db,
            cornerId,
            corner,
            `${corner.lifecycle.pr?.number}:${head}`,
          );
          break;
        case 'review-findings': {
          const { id, findings, messageId } = facts.reviewEnded!;
          const command = corner.worker_agent_id ? await createAgentCommand(db,{
            id:reviewHandbackId(cornerId, head!, id),
            roomId:cornerId,agentId:corner.worker_agent_id,sourceMessageId:null,reason:'corner_review_needed',
            omitFromConversation:messageId,privatePayload:{kind:'lifecycle',authorId:SYSTEM_AUTHOR_ID,fromRoomId:cornerId,text:systemText(reviewWakeText(findings!,cornerId,messageId))},
          }) : undefined;
          result={ok:true,wake:{queued:Boolean(command),...(command?{agentId:command.agent_id}:{})}};
          break;
        }
        case 'land':
          break;
        case 'merge-refused': {
          if (event.kind !== 'merge-refused') break;
          const command = corner.worker_agent_id
            ? await createAgentCommand(db, {
                roomId: cornerId,
                agentId: corner.worker_agent_id,
                sourceMessageId: null,
                privatePayload: { kind: 'lifecycle', authorId: SYSTEM_AUTHOR_ID, fromRoomId: cornerId, text: systemText(event.reason) },
                reason: 'corner_merge_refused',
                prNotice: { headSha: event.headSha, pullRequest: event.pullRequest },
              })
            : undefined;
          result = {
            ok: true,
            wake: { queued: Boolean(command), ...(command ? { agentId: command.agent_id } : {}) },
          };
          break;
        }
      }
      if (result.wake) wakeResult = result.wake;
      if (result.wake?.queued) queuedWork = true;
      if (!['review', 'command', 'land'].includes(effect.kind) && (result.wake?.queued || !result.wake))
        effects.push(effect.key);
    }
    // A wake that queued nothing (its command already ran, or no one can take it)
    // starts no work: the corner rests where it would without that wake.
    const status = plan.state.state === 'working' && !facts.turnRunning && !queuedWork
      ? transitionCorner({ ...prior, effects: [...(prior.effects ?? []), ...plan.wakes.map((wake) => wake.key)] },
        { facts, event }).state
      : plan.state;
    for (const notice of plan.notifications) {
      if (notice.kind === 'idle' && row) {
        if (plan.state.state === 'archived') continue;
        await reportAgentAttention(
          db,
          cornerId,
          SYSTEM_AUTHOR_ID,
          systemText(`blocked: Thread ${row.name} is idle. Resume it, set a hold, or close it.`),
          undefined,
          createHash('sha256').update(`idle:${cornerId}:${facts.idleSince}`).digest('hex'),
          { automatic: true, idleSince: row.idle_since },
        );
      }
      // Explicit reports, owed asks and action cards already deliver to their
      // commander. The machine records the wait; it never broadcasts to Room people.
      effects.push(notice.key);
    }
    const state = status === plan.state ? { ...plan.state, effects }
      : { ...plan.state, agent: undefined, reason: undefined, state: status.state, ...('agent' in status ? { agent: status.agent } : {}),
        ...('reason' in status ? { reason: status.reason } : {}), effects } as CornerMachine;
    // Any write here changes the row version, so an event that read before this
    // commit reads again. Only a write-free event leaves the version alone.
    const wrote = archived || event.kind === 'closed' || queuedWork ||
      plan.notifications.length > 0;
    await db.query(
      `UPDATE corner_facts SET machine=$2::jsonb WHERE corner_id=$1 AND ($3 OR machine IS DISTINCT FROM $2::jsonb)`,
      [cornerId, JSON.stringify(state), wrote],
    );
    return {
      state: state.state,
      accepted: true,
      ...(archived ? { archived: true } : {}),
      ...(plan.wakes.some(effect => effect.kind === 'land') ? { land: true } : {}),
      ...(wakeResult ? { wake: wakeResult } : {}),
    };
}


/** Every head without a reviewer uses the same review-gap handback. */
export async function noteMissingReviewer(
  db: SqlDatabase,
  cornerId: string,
  corner: CornerRow,
  headKey: string,
): Promise<Applied> {
  return noteReviewBlocked(
    db,
    cornerId,
    corner,
    headKey,
    systemMessage('corner-lifecycle.no-reviewer-is-configured'),
  );
}


/** The once-per-head-and-review handback command for review findings. */
const reviewHandbackId = (cornerId: string, head: string, reviewId: string) =>
  createHash('sha256').update(`review-failed:${cornerId}:${head}:${reviewId}`).digest('hex');

/**
 * One handback for every review gap, in the thread. The implementer owns
 * arranging another review or replying with the blocker to its commander; the
 * gap never starts a turn outside the thread. A stable episode key dedupes fact replays.
 */
export async function noteReviewBlocked(
  db: SqlDatabase,
  cornerId: string,
  corner: CornerRow,
  headKey: string,
  reason: string,
): Promise<Applied> {
  const episode = `${cornerId}:${headKey}:${reason}`;
  const command = corner.worker_agent_id
    ? await createAgentCommand(db, {
        id: createHash('sha256').update(`review-needed:${episode}`).digest('hex'),
        roomId: cornerId,
        agentId: corner.worker_agent_id,
        sourceMessageId: null,
        privatePayload: {
          text: systemText(`${corner.lifecycle.checks === 'passing' ? 'Checks passed; ' : ''}${reason}; arrange review or report the blocker to its commander`),
          authorId: SYSTEM_AUTHOR_ID,
          fromRoomId: cornerId,
          kind: 'lifecycle',
        },
        reason: 'corner_review_needed',
      })
    : undefined;
  const wakeResult = command
    ? { queued: true, agentId: corner.worker_agent_id! }
    : {
        queued: false,
        reason: systemMessage('corner-lifecycle.the-implementer-cannot-be-woken-to-arrange-review'),
      };
  if (!command) await noteReviewDispatchFailure(db, cornerId, headKey, wakeResult.reason!);
  return { ok: true, wake: wakeResult };
}


export async function queueReviewerCommand(
  db: SqlDatabase,
  input: Parameters<typeof createAgentCommand>[1],
  wakeCause?: string,
): Promise<{ command?: CommandRow; error?: string; blocked?: boolean }> {
  const brief = (
    await db.query<{ revision: number }>(
      `SELECT revision FROM corner_brief_revisions WHERE corner_id=$1 ORDER BY revision DESC LIMIT 1`,
      [input.roomId],
    )
  ).rows[0];
  const baseContext = (
    await db.query<{ context: Record<string, unknown> | null }>(
      `SELECT CASE WHEN lifecycle->'pr'->>'headSha' IS NOT NULL AND lifecycle->'pr'->>'number' IS NOT NULL
       THEN jsonb_build_object('cornerId',corner_id,'headSha',lifecycle->'pr'->>'headSha',
       'pullRequest',lifecycle->'pr'->'number','briefRevision',$2::int,
       'checks',${reviewChecksSql}) ELSE NULL END context
     FROM corner_github_cache WHERE corner_id=$1`,
      [input.roomId, brief?.revision ?? 0],
    )
  ).rows[0]?.context;
  const context = baseContext && wakeCause ? { ...baseContext, wakeCause } : baseContext;
  const headSha = typeof context?.headSha === 'string' ? context.headSha : undefined;
  const rawPull = context?.pullRequest;
  const pullRequest =
    typeof rawPull === 'number'
      ? rawPull
      : typeof rawPull === 'string' && /^\d+$/.test(rawPull)
        ? Number(rawPull)
        : null;
  if (
    headSha !== undefined &&
    (await hasPendingCornerReview(db, input.roomId, input.agentId, headSha, pullRequest))
  )
    return { blocked: true };
  const prior = (
    await db.query<{ text: string }>(
      `SELECT evidence.text FROM agent_commands command
       CROSS JOIN LATERAL (
         SELECT message.text,message.created_at FROM messages message
         WHERE message.author_id=command.agent_id AND message.deleted_at IS NULL
           AND (message.id=command.result_message_id OR message.id IN (
             SELECT jsonb_array_elements_text(COALESCE(command.review_context->'reportIds','[]'::jsonb))))
         UNION ALL
         SELECT report.private_payload->>'text',report.created_at FROM agent_commands report
         WHERE (report.id=command.result_message_id OR report.id IN (SELECT jsonb_array_elements_text(COALESCE(command.review_context->'reportIds','[]'::jsonb)))
           OR report.parent_command_id=command.id AND report.review_context->>'purpose'='repair')
           AND report.private_payload->>'authorId'=command.agent_id
       ) evidence
       WHERE command.room_id=$1 AND command.agent_id=$2 AND command.review_context IS NOT NULL
         AND command.state='complete'
       ORDER BY command.inbox_sequence DESC,evidence.created_at DESC LIMIT 1`,
      [input.roomId, input.agentId],
    )
  ).rows[0]?.text;
  // A rejected insert must leave this transaction usable so the failure line
  // can commit. A broken connection still propagates rather than pretending
  // the reviewer was woken.
  await db.query('SAVEPOINT corner_reviewer_dispatch');
  try {
    const command = await createAgentCommand(db, {
      ...input,id:input.id ?? randomBytes(32).toString('hex'),
      // The helper builds the head and newest brief revision at delivery.
      ...(prior ? { wakeNote: `Prior reviewer verdict and evidence (historical context):\n${prior}` } : {}),
    });
    if (command)
      await db.query('UPDATE agent_commands SET review_context=$2::jsonb WHERE id=$1', [
        command.id,
        context ? JSON.stringify(context) : null,
      ]);
    if (command) command.review_context = context as Record<string, unknown> | null;
    await db.query('RELEASE SAVEPOINT corner_reviewer_dispatch');
    return { command };
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT corner_reviewer_dispatch');
    await db.query('RELEASE SAVEPOINT corner_reviewer_dispatch');
    return {
      error:
        error instanceof Error
          ? error.message.slice(0, 160)
          : systemMessage('corner-lifecycle.unknown-dispatch-error'),
    };
  }
}
export { CORNER_LIFECYCLE_SLUG, CORNER_MACHINE_SCHEMA, type CornerEvent } from './corner-lifecycle-values.js';
export {
  lockCornerLifecycle,
  lockCornerArchivalAuthority,
  cornerReviewWokenSql,
  cornerReviewWakeCauseSql,
  cornerMergeability,
  cornerMergeGate,
  confirmCornerMergeAuthority,
  deleteStoredCornerWorkflows,
} from './corner-lifecycle-review-state.js';
export {
  type CornerMachine,
  type CornerMachineFacts,
  transitionCorner,
  planCornerCheckObservation,
  checksSettled,
  actionsJobId,
} from './corner-machine.js';

/** The one router for GitHub/helper facts. Callers retain their existing lifecycle
 * locks and emit observations; this owner decides the guarded cache transition.
 * A cache write mirrors into corner_facts by trigger, so it takes the lifecycle
 * lock first: every writer locks facts, then cache. */
export function recordCornerGithubFact(db: SqlDatabase, cornerId: string,
  fact: Extract<CornerGithubFact, { kind: 'pr-forgotten' }>,
): Promise<{ archived: boolean; locked: boolean } | undefined>;
export function recordCornerGithubFact(db: SqlDatabase, cornerId: string,
  fact: Exclude<CornerGithubFact, { kind: 'pr-forgotten' }>,
): Promise<boolean>;
export async function recordCornerGithubFact(db: SqlDatabase, cornerId: string,
  fact: CornerGithubFact,
): Promise<boolean | { archived: boolean; locked: boolean } | undefined> {
  return db.transaction(async tx => {
    await lockCornerLifecycle(tx, cornerId);
    return writeCornerGithubFact(tx, cornerId, fact);
  });
}

async function writeCornerGithubFact(db: SqlDatabase, cornerId: string,
  fact: CornerGithubFact,
): Promise<boolean | { archived: boolean; locked: boolean } | undefined> {
  switch (fact.kind) {
    case 'seeded':
      return Boolean((await db.query(`INSERT INTO corner_github_cache(corner_id,lifecycle)
        VALUES($1,COALESCE($2::jsonb,'{"lifecycle":"unknown","checks":"unknown"}'::jsonb))
        ON CONFLICT(corner_id) DO UPDATE SET lifecycle=EXCLUDED.lifecycle`,
        [cornerId, fact.lifecycleJson])).rowCount);
    case 'github-observed':
    case 'pr-opened': {
      const previous = (await db.query<{ lifecycle: CornerLifecycleView }>(
        `SELECT lifecycle-'branch' lifecycle FROM corner_github_cache WHERE corner_id=$1`, [cornerId],
      )).rows[0]?.lifecycle ?? { lifecycle: 'unknown', checks: 'unknown' };
      const patch = fact.kind === 'pr-opened' ? { lifecycle: 'in-review', pr: fact.pr } : fact.patch;
      const { branch: _branch, ...lifecycle } = { ...previous, ...patch };
      return Boolean((await db.query(`UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`,
        [cornerId, JSON.stringify(lifecycle)])).rowCount);
    }
    case 'helper-observed': {
      const lifecycle = { lifecycle: fact.remote.state === 'gone' ? 'unknown' : fact.remote.state,
        checks: fact.remote.checks, ...(fact.remote.pullRequest ? { pr: fact.remote.pullRequest } : {}) };
      // A restart heartbeat is lower authority than the complete GitHub PR/check facts.
      return Boolean((await db.query(`INSERT INTO corner_github_cache(corner_id,lifecycle) VALUES($1,$2::jsonb)
        ON CONFLICT(corner_id) DO UPDATE SET lifecycle=CASE
          WHEN EXCLUDED.lifecycle->>'lifecycle'='working' AND corner_github_cache.lifecycle ? 'pr'
            THEN corner_github_cache.lifecycle-'branch'
          ELSE (corner_github_cache.lifecycle-'branch') || EXCLUDED.lifecycle END`,
        [cornerId, JSON.stringify(lifecycle)])).rowCount);
    }
    case 'checks-unavailable':
      return Boolean((await db.query(`UPDATE corner_github_cache SET lifecycle=jsonb_set(
          jsonb_set(lifecycle,'{checks}','"pending"'::jsonb),
          '{checksSummary}',jsonb_build_object('total',0,'failing','[]'::jsonb,
            'checks','[]'::jsonb,'updatedAt',floor(extract(epoch FROM clock_timestamp()))) ||
            COALESCE(lifecycle->'checksSummary','{}'::jsonb) || '{"status":"pending"}'::jsonb)
        WHERE corner_id=$1 AND lifecycle->'pr'->>'headSha'=$2
          AND COALESCE((lifecycle->'checksSummary'->>'fetchStartedAt')::double precision,0)<=$3`,
        [cornerId, fact.headSha, fact.fetchStartedAt])).rowCount);
    case 'head-observed':
      return Boolean((await db.query(`UPDATE corner_github_cache SET lifecycle=jsonb_set(jsonb_set(
          jsonb_set(lifecycle-'checksSummary'-'ciGate','{pr,headSha}',to_jsonb($4::text)),
          '{pr,mergeability}','"unknown"'),'{checks}','"pending"')
        WHERE corner_id=$1 AND lifecycle->'pr'->>'number'=$2
          AND lifecycle->'pr'->>'headSha'=$3 RETURNING corner_id`,
        [cornerId, String(fact.number), fact.from, fact.to])).rowCount);
    case 'pr-discovered':
      return Boolean((await db.query(`UPDATE corner_github_cache fact SET lifecycle=lifecycle || $3::jsonb
        FROM rooms room WHERE fact.corner_id=$1 AND room.id=fact.corner_id AND room.archived_at IS NULL
          AND ${cornerFeatureBranchSql('room')}=$2 AND fact.lifecycle->'pr'->>'number' IS NULL`,
        [cornerId, fact.branch, JSON.stringify({ lifecycle: 'in-review', pr: fact.pr })])).rowCount);
    case 'pr-forgotten': {
      const removed = await db.query<{ archived: boolean; locked: boolean }>(
        `UPDATE corner_github_cache fact SET lifecycle=(fact.lifecycle-'pr'-'mergeQueue'-'checksSummary'-'ciGate')||'{"checks":"unknown"}'::jsonb
         FROM rooms corner,corner_facts state
         WHERE fact.corner_id=$1 AND corner.id=fact.corner_id AND state.corner_id=fact.corner_id
           AND ${cornerRunOutcomeSql('fact.corner_id')} IS DISTINCT FROM 'landed'
           AND (fact.lifecycle->'pr'->>'number')::int=$2
         RETURNING corner.archived_at IS NOT NULL archived,state.locked`, [cornerId, fact.number]);
      if (removed.rowCount) await withdrawPullRequestMergeApprovals(db, cornerId, fact.number);
      return removed.rows[0];
    }
    case 'merge-queued':
      return Boolean((await db.query(`UPDATE corner_github_cache SET lifecycle=jsonb_set(lifecycle,'{mergeQueue}',$3::jsonb)
        WHERE corner_id=$1 AND lifecycle->'pr'->>'headSha'=$2`, [cornerId, fact.headSha,
        JSON.stringify({ headSha: fact.headSha, ...(fact.combinedSha !== undefined ? { combinedSha: fact.combinedSha } : {}) })])).rowCount);
    case 'merge-queue-removed':
      return Boolean((await db.query(`UPDATE corner_github_cache SET lifecycle=lifecycle-'mergeQueue'
        WHERE corner_id=$1 AND COALESCE(lifecycle->'mergeQueue'->>'headSha',lifecycle->'pr'->>'headSha')=$2
        AND lifecycle->'pr'->>'number'=$3 RETURNING 1`, [cornerId, fact.headSha, String(fact.number)])).rowCount);
    case 'merged':
      return Boolean((await db.query(`UPDATE corner_github_cache SET lifecycle=((lifecycle-'mergeQueue') -
        CASE WHEN $3 THEN ARRAY['pr','outcome','checksSummary'] ELSE ARRAY[]::text[] END)||$2::jsonb WHERE corner_id=$1`,
        [cornerId, JSON.stringify({ lifecycle: fact.locked ? 'working' : 'done', checks: fact.locked ? 'unknown' : 'passing',
          ...(!fact.locked ? { outcome: 'landed' } : {}),
          ...(!fact.locked && fact.pr ? { pr: { ...fact.pr, mergedAt: fact.mergedAt ?? new Date().toISOString(),
            ...(fact.mergeCommitSha ? { mergeCommitSha: fact.mergeCommitSha } : {}),
            ...(fact.mergedBy ? { mergedBy: fact.mergedBy } : {}) } } : {}),
        }), fact.locked])).rowCount);
    case 'zero-checks-confirmed':
      return Boolean((await db.query(`UPDATE corner_github_cache SET lifecycle=lifecycle || $2::jsonb WHERE corner_id=$1`,
        [cornerId, JSON.stringify({ checks: 'passing', checksSummary: { status: 'passing', total: 0, failing: [], checks: [],
          zeroCheckSource: 'worker-completion',
          updatedAt: Math.floor((await db.query<{ now: number }>(`SELECT extract(epoch FROM clock_timestamp())::double precision now`)).rows[0]!.now),
          fetchStartedAt: fact.fetchStartedAt } })])).rowCount);
  }
}

/** Account deletion settles the deleted agents' corners with its explicit reason. */
export async function markOwnedCornersAbandoned(database: SqlDatabase, agentIds: string[], reason: string): Promise<void> {
  await database.query(`UPDATE corner_github_cache SET lifecycle=lifecycle||$2::jsonb
    WHERE ${cornerOwnerSql('corner_github_cache.corner_id')}=ANY($1)`,
    [agentIds, JSON.stringify({ lifecycle: 'done', outcome: 'abandoned', reason })]);
}
