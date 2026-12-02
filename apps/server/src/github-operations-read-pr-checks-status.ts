import { deleteCornerBranchBestEffort } from './corner-branch-cleanup.js';
import { closeCornerState } from './corner-close.js';
import { systemMessage } from '@beeline/api-contract/system-message-catalog';
import { cornerObjectiveSql } from './corner-objective.js';
import { cornerOwnerSql } from './corner-worker.js';
import { cornerRunOutcomeSql } from './corner-run.js';
import { cornerReviewerSql } from './corner-reviewer.js';
import { cornerFeatureBranchSql } from './corner-branch.js';
import { GitHubAppClient, GitHubHttpError, transientGitHubError } from '@beeline/auth/github';
import type { CornerLifecycleView } from '@beeline/api-contract/phone';
import type { CornerPullRequestResult } from '@beeline/api-contract/daemon';
import type { SqlDatabase } from './database.js';
import { GITHUB_SUBJECT, systemLine } from './system-line.js';
import { moveStoredCornerHead } from './github-operations-begin-identity.js';
import { CornerAccessDatabase } from './corner-access-database.js';
import { recordCornerGithubFact, advanceCorner, cornerReviewWokenSql, cornerReviewWakeCauseSql, confirmCornerMergeAuthority, lockCornerLifecycle, lockCornerArchivalAuthority, cornerMergeGate, cornerMergeability } from './corner-lifecycle.js';
import { queueCornerMergeConflict, reconcileCornerMergeBlockers } from './agent-command.js';
import { cachedZeroCheckSource, ciGateChecks, cornerCiGate, storedCornerCiGate, zeroCheckSource } from './corner-ci-gate.js';
import { GitHubOperations, Input, LandCornerOutcome, CornerWebhookTarget, record, mergeConflictKey, hash, text, sleepAbortable } from './github-operations.js';
import type { GitHubWebhookClaim } from './github-webhook-claim.js';



type ReviewerWakeStatus = 'unconfigured' | 'waiting' | 'dispatched';

/** Whether the configured reviewer can be / was woken for this corner's current check state. */
function reviewerWakeFromFacts(input: {
  configuredReviewerId: string | null;
  reviewerHandle: string | null;
  /** The live GitHub check verdict for this head, never the stored lifecycle. */
  checks: string | undefined;
  /** The live CI gate verdict for this head (equals `checks` when no base-branch rule exists). */
  gateChecks?: string | undefined;
  /** The live GitHub mergeability verdict for this head, when known. */
  mergeability?: string | undefined;
  /** A review request was dispatched to the configured reviewer for this head. */
  reviewWoken: boolean;
  /** The stored cause recorded on the review wake command, when known. */
  wakeCause?: string | null;
}): { status: ReviewerWakeStatus; detail: string } {
  const label = input.reviewerHandle ? `@${input.reviewerHandle}` : 'the configured reviewer';
  if (!input.configuredReviewerId) {
    return {
      status: 'unconfigured',
      detail: 'No reviewer is configured for this corner, so no agent is woken for review.',
    };
  }
  if (input.reviewWoken) {
    const cause = input.wakeCause ?? undefined;
    const causeClause =
      cause === 'checks-passed'
        ? `The checks-passed transition woke ${label}`
        : cause === 'required-checks-passed'
          ? `Required checks passing woke ${label}`
          : cause === 'no-required-checks'
            ? `Review started for ${label} without waiting on checks (no required checks)`
            : cause === 'brief-revised'
              ? `A brief revision woke ${label}`
              : `A review turn was dispatched to ${label}`;
    if (cause === 'checks-passed' && input.checks === 'passed') {
      return {
        status: 'dispatched',
        detail: `${causeClause}.`,
      };
    }
    const currentChecks =
      input.checks === 'passed'
        ? 'checks are currently passing'
        : input.checks === 'pending'
          ? 'checks are currently pending'
          : input.checks === 'failed'
            ? 'checks are currently failing'
            : 'current check state is unknown';
    return {
      status: 'dispatched',
      detail: `${causeClause}; ${currentChecks}.`,
    };
  }
  if (input.mergeability === 'dirty') {
    return {
      status: 'waiting',
      detail: `The pull request has merge conflicts, so ${label} has not been woken yet.`,
    };
  }
  const waitingChecks = input.gateChecks ?? input.checks;
  if (waitingChecks === 'pending' || input.checks === 'pending') {
    return {
      status: 'waiting',
      detail: `Checks are still pending, so ${label} has not been woken yet.`,
    };
  }
  if (waitingChecks === 'failed' || input.checks === 'failed') {
    return {
      status: 'waiting',
      detail: `Checks are failing, so ${label} has not been woken yet.`,
    };
  }
  return {
    status: 'waiting',
    detail: `A review turn has not been dispatched to ${label} yet.`,
  };
}

  export async function gitHubOperationsReadPrChecksStatus(ctx: GitHubOperations, input: { cornerId: string; pullRequest?: number | string }, confirmZeroChecks: boolean) {
    const corner = (
      await ctx.database.query<{
        parent_id: string;
        workspace_id: string;
        lifecycle: CornerLifecycleView;
        archived: boolean;
        review_woken: boolean;
        review_wake_cause: string | null;
        configured_reviewer_id: string | null;
        reviewer_handle: string | null;
        author_id: string;
        corner_name: string;
      }>(
        `SELECT r.parent_id,parent.workspace_id,f.lifecycle,
                COALESCE(${cornerOwnerSql('r.id')},r.created_by,parent.created_by) author_id,r.name corner_name,
                r.archived_at IS NOT NULL archived,
                ${cornerReviewWokenSql('r.id')} review_woken,
                ${cornerReviewWakeCauseSql('r.id')} review_wake_cause,
                ${cornerReviewerSql('r')} configured_reviewer_id,
                beeline_room_handle(reviewer_identity.id,$1) reviewer_handle
         FROM rooms r
         JOIN corner_github_cache f ON f.corner_id=r.id
         JOIN rooms parent ON parent.id=r.parent_id
         LEFT JOIN identities reviewer_identity ON reviewer_identity.id=${cornerReviewerSql('r')}
           AND reviewer_identity.kind='agent'
         WHERE r.id=$1`,
        [input.cornerId],
      )
    ).rows[0];
    if (!corner?.parent_id) throw new Error('thread not found');
    const target = await ctx.roomWorkflowTarget(corner.parent_id);
    const requested = input.pullRequest ?? corner.lifecycle.pr?.number;
    let number: number;
    if (typeof requested === 'number') number = requested;
    else if (typeof requested === 'string') {
      const match = requested.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)\/?$/i);
      if (!match || match[1]!.toLowerCase() !== target.repository.toLowerCase())
        throw new Error('pull request must belong to the thread chat repository');
      number = Number(match[2]);
    } else throw new Error('specify the pull request number or URL being reviewed');
    if (!Number.isSafeInteger(number) || number <= 0)
      throw new Error('invalid pull request number');
    // Always resolve the head: a force-push must never inherit a green predecessor.
    // An unavailable read (including a masked 404) cannot unlink a recorded PR.
    const fetchStartedAt = (await ctx.database.query<{ started_at: number }>(
      `SELECT extract(epoch FROM clock_timestamp())::double precision started_at`,
    )).rows[0]!.started_at;
    const pr = await ctx.app.readPullRequest(target.token, target.repository, number);
    // Explicit reconciliation also observes an unmerged close even when the
    // check verdict is unchanged. No clock scans for missed close webhooks.
    if (!corner.archived && pr.state === 'closed' && !pr.merged && corner.lifecycle.pr?.number === number) {
      await ctx.recordClosedCornerPullRequest(input.cornerId, number);
    }
    // A delayed landing wake may be the first observer of a missed merge webhook.
    // Reconcile the recorded PR through the same idempotent archival path.
    if (!corner.archived && pr.merged && pr.headRef && corner.author_id &&
      corner.lifecycle.pr?.number === number) {
      await ctx.mergeCorner({ ...target, corner_id: input.cornerId,
        parent_id: corner.parent_id, author_id: corner.author_id,
        corner_name: corner.corner_name, summary: '' }, {
        repository: target.repository, branch: pr.headRef, title: pr.title ?? `Pull request #${number}`,
        url: pr.url, number, targetBranch: pr.baseRef, headSha: pr.headSha,
        mergedAt: pr.mergedAt, mergeCommitSha: pr.mergeCommitSha, mergedBy: pr.mergedBy,
        commits: 0, files: 0,
      }, ctx.database, number);
    }
    // A missed push or synchronize webhook leaves the stored head behind GitHub.
    // This live read moves it, so the display and the gate below use GitHub's head.
    const storedHead = corner.lifecycle.pr?.headSha;
    if (!corner.archived && pr.state !== 'closed' && corner.lifecycle.pr?.number === number &&
      storedHead && storedHead !== pr.headSha) {
      await moveStoredCornerHead(ctx, input.cornerId, number, storedHead, pr.headSha);
      corner.lifecycle = await ctx.lifecycle(input.cornerId);
    }
    // Required checks override the head's full rollup.
    const baseBranch = pr.baseRef || corner.lifecycle.pr?.targetBranch || undefined;
    let rollup = await ctx.app.readCommitCheckRollup(
      target.token,
      target.repository,
      pr.headSha,
      baseBranch,
    );
    let zeroChecksConfirmed = false;
    if (confirmZeroChecks && rollup.total === 0 && rollup.state === 'pending') {
      const absent = await ctx.app.confirmNoChecks(target.token, target.repository, pr.headSha);
      // Re-read after registration evidence: neither a new head nor a newly
      // registered status context can inherit the earlier empty rollup.
      const latestPr = await ctx.app.readPullRequest(target.token, target.repository, number);
      rollup = await ctx.app.readCommitCheckRollup(target.token, target.repository, pr.headSha, baseBranch);
      // Required checks are the CI gate, so their absence never confirms a finished head.
      zeroChecksConfirmed = absent && !rollup.pendingRegistrations && latestPr.headSha === pr.headSha && rollup.total === 0 &&
        !rollup.required?.length;
    }
    const samePrHead = corner.lifecycle.pr?.number === number && corner.lifecycle.pr.headSha === pr.headSha;
    const source = zeroCheckSource(rollup, samePrHead ? corner.lifecycle : undefined);
    const noWorkflows = source === 'workflow-count';
    if (noWorkflows && !zeroChecksConfirmed) {
      const latestPr = await ctx.app.readPullRequest(target.token, target.repository, number);
      if (latestPr.headSha !== pr.headSha || latestPr.baseRef !== pr.baseRef ||
        latestPr.state !== pr.state || latestPr.merged !== pr.merged)
        throw new Error('GitHub pull request changed during the check read');
    }
    const checks = source ? ('passed' as const) : rollup.state;
    const gateChecks = rollup.required?.length ? ciGateChecks(rollup) : checks;
    const failedNames = rollup.checks.filter((check) => check.status === 'failed').slice(0, 10).map((check) => check.name);
    // A confirmed zero-check completion records its own green after this read.
    const observedGate = cornerCiGate(rollup, pr.headSha);
    const storedGate = storedCornerCiGate(corner.lifecycle, pr.headSha);
    const gateChanged = observedGate && !zeroChecksConfirmed &&
      (storedGate?.checks !== observedGate.checks || storedGate?.required !== observedGate.required);
    const summaryStatus = checks === 'passed' ? 'passing' : checks === 'failed' ? 'failing' : 'pending';
    const mergeabilityChanged = corner.lifecycle.pr?.mergeability !== pr.mergeability;
    const refreshEmptyGreen = corner.lifecycle.checks === 'passing' &&
      (mergeabilityChanged || (rollup.state === 'pending' && !source));
    // The live read and phone header must retain the same provider snapshot.
    // Reuse the event path, including its head/age guards and review transition,
    // without fetching GitHub again. Explicit reads of another PR cannot change
    // this corner. Worker completion can confirm a head whose workflows did not register.
    if (!corner.archived && !pr.merged && (rollup.total > 0 || noWorkflows || refreshEmptyGreen || gateChanged) && corner.author_id &&
      samePrHead &&
      (mergeabilityChanged || corner.lifecycle.checksSummary?.total !== rollup.total ||
        JSON.stringify(corner.lifecycle.checksSummary?.checks) !== JSON.stringify(rollup.checks) ||
        corner.lifecycle.checksSummary?.status !== summaryStatus || corner.lifecycle.checks !== summaryStatus ||
        cachedZeroCheckSource(corner.lifecycle) !== source || gateChanged)) {
      await ctx.refreshCheckRollup({ ...target, corner_id: input.cornerId,
        parent_id: corner.parent_id, author_id: corner.author_id, corner_name: corner.corner_name,
        summary: '', has_pr: true, pr_number: String(number) }, target.repository,
      { name: 'Pull request checks', status: 'pending', headSha: pr.headSha }, ctx.database,
      { quiet: true, snapshot: { rollup, pr, fetchStartedAt, token: target.token } });
      const refreshedWake = (await ctx.database.query<{ review_woken: boolean; review_wake_cause: string | null }>(
        `SELECT ${cornerReviewWokenSql('$1::uuid')} review_woken, ${cornerReviewWakeCauseSql('$1::uuid')} review_wake_cause`,
        [input.cornerId],
      )).rows[0];
      corner.review_woken = refreshedWake?.review_woken ?? false;
      corner.review_wake_cause = refreshedWake?.review_wake_cause ?? null;
    }
    // Live mergeability updates (including conflicts on zero-check PRs where
    // GitHub skips pull_request workflows) must persist and queue the conflict
    // wake directly, because refreshCheckRollup with options.snapshot skips
    // refreshStaleMergeability.
    let liveMergeability = pr.mergeability;
    if (
      !corner.archived &&
      !pr.merged &&
      pr.state !== 'closed' &&
      corner.author_id &&
      samePrHead &&
      pr.mergeability !== 'unknown' &&
      (mergeabilityChanged || pr.mergeability === 'dirty')
    ) {
      await ctx.refreshStaleMergeability(input.cornerId, pr);
      const updated = await ctx.lifecycle(input.cornerId);
      if (updated.pr?.number === number && updated.pr.headSha === pr.headSha && updated.pr.mergeability) {
        liveMergeability = updated.pr.mergeability;
      }
    }
    corner.archived = (await ctx.database.query<{ archived: boolean }>(
      `SELECT archived_at IS NOT NULL archived FROM rooms WHERE id=$1`, [input.cornerId],
    )).rows[0]?.archived ?? true;
    const configuredReviewerId = corner.configured_reviewer_id;
    // The same gate the server merges on (`cornerMergeGate`), for this exact head.
    const gate = await cornerMergeGate(ctx.database, input.cornerId, {
      number,
      headSha: pr.headSha,
    });
    const { reviewerExists } = gate;
    const reviewer = configuredReviewerId && corner.reviewer_handle ? `@${corner.reviewer_handle}` : null;
    let reviewerWake = reviewerWakeFromFacts({
      configuredReviewerId,
      reviewerHandle: corner.reviewer_handle,
      checks,
      gateChecks,
      mergeability: liveMergeability,
      reviewWoken: corner.review_woken,
      wakeCause: corner.review_wake_cause,
    });
    const mergeDecision = cornerMergeability({
      checks: gateChecks,
      failedCheckNames: rollup.required?.length === 0 ? failedNames : undefined,
      mergeability: liveMergeability,
      approved: gate.approved,
      reviewerExists: gate.reviewerExists,
      held: gate.held,
      holds: gate.holds,
      archived: corner.archived,
      merged: pr.merged,
      repositoryMatches: pr.url.toLowerCase() === `https://github.com/${target.repository}/pull/${number}`.toLowerCase(),
    });
    // Where the corner stands, from the live facts above: building ->
    // checking -> merged (or closed).
    const stage = pr.merged
      ? ('merged' as const)
      : corner.archived
        ? ('closed' as const)
        : checks === 'failed'
          ? ('building' as const)
          : ('checking' as const);
    return {
      ...(confirmZeroChecks ? { zeroChecksConfirmed } : {}),
      stage,
      checks,
      checkCount: rollup.total,
      checkStates: {
        passed: rollup.checks.filter((check) => check.status === 'passed').length,
        pending: rollup.checks.filter((check) => check.status === 'pending').length,
        failed: rollup.checks.filter((check) => check.status === 'failed').length,
        unlisted: Math.max(0, rollup.total - rollup.checks.length),
        pendingNames: rollup.checks
          .filter((check) => check.status === 'pending')
          .slice(0, 10)
          .map((check) => check.name),
        failedNames,
      },
      pullRequest: pr.url,
      headSha: pr.headSha,
      mergeability: liveMergeability,
      approved: gate.approved,
      reviewer,
      reviewerExists,
      reviewerWake,
      held: gate.held,
      holds: gate.holds,
      ...mergeDecision,
    };
  }


  /**
   * The one merge path. Squash-merges a corner at its exact head when
   * `pr_checks_status`'s `mergeAllowed` is true on GitHub's current head:
   * live green checks, any required reviewer approval on that head, and no hold. Called by
   * any member's `merge_thread`, a reviewer PASS, green checks,
   * or a hold release. No implementer turn is needed.
   * At most one attempt per head: the attempt is claimed under the run lock
   * before GitHub is called. Confirmation or the merge webhook
   * then lands the corner; a refusal returns GitHub's reason to the implementer.
   *
   */
  export async function gitHubOperationsLandCorner(ctx: GitHubOperations, cornerId: string): Promise<boolean> {
    return (await ctx.landCornerOutcome(cornerId)).status !== 'not-attempted';
  }


  /**
   * `landCorner`, telling a started merge apart from one GitHub refused, so
   * `merge_thread` can report the refusal instead of `merge-started`.
   */
  export async function gitHubOperationsLandCornerOutcome(ctx: GitHubOperations, cornerId: string, onBlocked?: (reason: string) => void): Promise<LandCornerOutcome> {
    const notAttempted = (reason: string) => {
      onBlocked?.(reason);
      return { status: 'not-attempted' } as const;
    };
    let status: Awaited<ReturnType<GitHubOperations['prChecksStatus']>>;
    try {
      status = await ctx.prChecksStatus({ cornerId });
    } catch (error) {
      console.error(
        `[server] thread ${cornerId} merge gate read failed:`,
        error instanceof Error ? error.message : String(error),
      );
      return notAttempted('GitHub merge gate read failed');
    }
    if (!status.mergeAllowed) return notAttempted(status.blockedReason ?? 'the merge gate is closed');
    const target = (
      await ctx.database.query<CornerWebhookTarget & {
        number: number;
        branch: string;
        full_name: string;
      }>(
        `SELECT (fact.lifecycle->'pr'->>'number')::int number,${cornerFeatureBranchSql('corner')} branch,
           repository.repository_id,repository.installation_id,repository.full_name,
           corner.id corner_id,parent.id parent_id,corner.name corner_name,
           COALESCE(${cornerOwnerSql('corner.id')},corner.created_by,parent.created_by) author_id,${cornerObjectiveSql('corner')} summary
         FROM rooms corner
         JOIN rooms parent ON parent.id=corner.parent_id
         JOIN corner_github_cache fact ON fact.corner_id=corner.id
         JOIN github_repositories repository ON repository.installation_id=parent.github_installation_id
           AND repository.active AND lower(repository.full_name)=lower(regexp_replace(regexp_replace(
             COALESCE(parent.repository_remote,parent.repository_key,''),
             '^(git://|https://)github.com/','','i'), '\\.git$','','i'))
         WHERE corner.id=$1 AND corner.archived_at IS NULL
           AND lower(fact.lifecycle->'pr'->>'url')=lower($2)
           AND lower($2)=lower('https://github.com/'||repository.full_name||'/pull/'||(fact.lifecycle->'pr'->>'number'))`,
        [cornerId, status.pullRequest],
      )
    ).rows[0];
    if (!target) return notAttempted('the merge target no longer matches the linked GitHub repository');
    if (!(await confirmCornerMergeAuthority(ctx.database, cornerId, status.headSha, onBlocked, true)))
      return { status: 'not-attempted' };
    try {
      const result = await ctx.app.mergePullRequest(
        Number(target.installation_id),
        Number(target.repository_id),
        target.full_name,
        target.number,
        status.headSha,
      );
      if (result === 'queued') {
        await recordCornerGithubFact(ctx.database, cornerId, { kind: 'merge-queued', headSha: status.headSha });
        await ctx.reconcileQueuedCorners(cornerId);
        ctx.onRoomChanged?.(cornerId);
        return { status: 'queued' };
      }
    } catch (error) {
      let pr: Awaited<ReturnType<GitHubAppClient['readPullRequest']>> | undefined;
      const queueAttempted = record(error)?.queueAttempted === true;
      // A REST 4xx rejected the operation. Unlike a lost response, it cannot
      // hide an accepted merge; still require the matching unmerged PR read.
      const definiteRefusal = !queueAttempted && record(error)?.mergeAttempted === true && error instanceof GitHubHttpError
        && error.status >= 400 && error.status < 500;
      let confirmedUnqueued = definiteRefusal;
      try {
        const token = await ctx.app.installationToken(Number(target.installation_id), {
          repositoryIds: [Number(target.repository_id)],
        });
        pr = await ctx.app.readPullRequest(token.token, target.full_name, target.number);
        if (!pr.merged) {
          const queue = await ctx.app.readPullRequestQueue(token.token, target.full_name, target.number);
          confirmedUnqueued = !queue.entry;
          if (queue.entry && queue.headSha === status.headSha) {
            await recordCornerGithubFact(ctx.database, cornerId, { kind: 'merge-queued', headSha: status.headSha });
            await ctx.reconcileQueuedCorners(cornerId);
            ctx.onRoomChanged?.(cornerId);
            return { status: 'queued' };
          }
        }
      } catch (readError) {
        console.error(`[server] merge outcome read failed for ${cornerId}:`, readError);
      }
      if (pr?.merged && pr.headSha === status.headSha && pr.headRef === target.branch) {
        await ctx.recordConfirmedCornerMerge(target, target.full_name, target.number, pr);
        return { status: 'started' };
      }
      const reason = error instanceof Error ? error.message : String(error);
      if (queueAttempted && !confirmedUnqueued) {
        // Enqueue acceptance cannot be read yet: inscribe no refusal. The
        // merge_group webhook, or the next hold or yes, reads the queue live.
        return { status: 'refused', reason };
      }
      await advanceCorner(ctx.database, cornerId, {
        kind: 'merge-refused',
        headSha: status.headSha,
        confirmedUnmerged: confirmedUnqueued && pr?.merged === false
          && pr.headSha === status.headSha && pr.headRef === target.branch,
        reason,
      });
      ctx.onRoomChanged?.(cornerId);
      return { status: 'refused', reason };
    }
    // Do not depend on delivery of the closed webhook after a successful
    // merge. A failed confirmation is settled by the merge webhook or merged-PR reconciliation.
    try {
      const token = await ctx.app.installationToken(Number(target.installation_id), {
        repositoryIds: [Number(target.repository_id)],
      });
      const pr = await ctx.app.readPullRequest(token.token, target.full_name, target.number);
      if (pr.merged && pr.headSha === status.headSha && pr.headRef === target.branch)
        await ctx.recordConfirmedCornerMerge(target, target.full_name, target.number, pr);
    } catch (error) {
      console.error(`[server] merged thread confirmation deferred for ${cornerId}:`, error);
    }
    return { status: 'started' };
  }


  /** Best-effort provider cleanup used by thread closure. */
  export async function gitHubOperationsCloseCornerPullRequest(ctx: GitHubOperations,
    cornerId: string,
  ): Promise<
    | { status: 'closed'; number: number; url: string; title: string }
    | { status: 'blocked'; blocker: string }
  > {
    const target = (
      await ctx.database.query<{
        number: number | null;
        url: string | null;
        title: string | null;
        repository_id: string | null;
        installation_id: string | null;
        full_name: string | null;
      }>(
        `SELECT (fact.lifecycle->'pr'->>'number')::int number,fact.lifecycle->'pr'->>'url' url,
           fact.lifecycle->'pr'->>'title' title,
           repository.repository_id,repository.installation_id,repository.full_name
         FROM rooms corner
         JOIN rooms parent ON parent.id=corner.parent_id
         JOIN corner_github_cache fact ON fact.corner_id=corner.id
         LEFT JOIN github_repositories repository ON repository.installation_id=parent.github_installation_id
           AND repository.active AND lower(repository.full_name)=lower(regexp_replace(regexp_replace(
             COALESCE(parent.repository_remote,parent.repository_key,''),
             '^(git://|https://)github.com/','','i'), '\\.git$','','i'))
         WHERE corner.id=$1 AND ${cornerRunOutcomeSql('corner.id')} IS DISTINCT FROM 'landed'`,
        [cornerId],
      )
    ).rows[0];
    if (!target) return { status: 'blocked', blocker: 'no thread found' };
    if (!target.number || !target.url)
      return { status: 'blocked', blocker: 'the thread has no pull request' };
    if (!target.repository_id || !target.installation_id || !target.full_name)
      return { status: 'blocked', blocker: 'the GitHub app cannot reach this repository' };
    await ctx.app.closePullRequest(
      Number(target.installation_id),
      Number(target.repository_id),
      target.full_name,
      target.number,
    );
    await ctx.recordClosedCornerPullRequest(cornerId, target.number);
    return {
      status: 'closed',
      number: target.number,
      url: target.url,
      title: target.title ?? `Pull request #${target.number}`,
    };
  }


  /** A confirmed unmerged close ends the linked work unless it is a locked standing thread. */
  export async function gitHubOperationsRecordClosedCornerPullRequest(ctx: GitHubOperations,
    cornerId: string, number: number, database: SqlDatabase = ctx.database,
    claim?: GitHubWebhookClaim,
  ): Promise<boolean> {
    let archived = false;
    const changed = await database.transaction(async db => {
      archived = false;
      await lockCornerLifecycle(db, cornerId);
      await lockCornerArchivalAuthority(db);
      if (claim) await claim.assertOwned(db);
      const removed = await recordCornerGithubFact(db, cornerId, { kind: 'pr-forgotten', number });
      if (!removed) return false;
      if (!removed.archived) {
        if (removed.locked) await advanceCorner(db, cornerId, { kind: 'reconcile' });
        else archived = (await closeCornerState(db, cornerId)).archived;
      }
      return true;
    });
    if (changed) {
      ctx.cancelMergeabilityFollowUp(cornerId);
      ctx.onRoomChanged?.(cornerId);
    }
    if (archived) await deleteCornerBranchBestEffort(cornerId, id => ctx.deleteCornerBranch(id));
    return changed;
  }


  /** Caller is authorized by DaemonService: it reaches the corner or parent chat. */
  export async function gitHubOperationsReadCornerPullRequest(
    ctx: GitHubOperations,
    cornerId: string,
    options?: { pullRequest?: number | string; callerId?: string },
  ): Promise<CornerPullRequestResult> {
    let parentId: string;
    let number: number;
    let target: Awaited<ReturnType<GitHubOperations['roomWorkflowTarget']>> | undefined;
    if (options?.pullRequest !== undefined) {
      const origin = (
        await ctx.database.query<{ parent_id: string }>(
          `SELECT COALESCE(parent_id,id) parent_id FROM rooms WHERE id=$1`,
          [cornerId],
        )
      ).rows[0];
      if (!origin) return { status: 'blocked', blocker: 'thread not found' };
      parentId = origin.parent_id;
      const requested = options.pullRequest;
      let requestedNumber: number | undefined;
      if (typeof requested === 'number') {
        if (!Number.isSafeInteger(requested) || requested <= 0)
          return { status: 'blocked', blocker: `pull request ${requested} is not a valid pull request number` };
        requestedNumber = requested;
      } else if (typeof requested === 'string') {
        const trimmed = requested.trim();
        const plain = trimmed.match(/^#?(\d+)$/);
        if (plain) {
          const parsed = Number(plain[1]);
          if (!Number.isSafeInteger(parsed) || parsed <= 0)
            return { status: 'blocked', blocker: `pull request ${requested} is not a valid pull request number` };
          requestedNumber = parsed;
        } else {
          const match = trimmed.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)\/?$/i);
          if (!match)
            return { status: 'blocked', blocker: `pull request ${requested} is not a valid pull request number or URL` };
          target = await ctx.roomWorkflowTarget(parentId);
          if (match[1]!.toLowerCase() !== target.repository.toLowerCase())
            return { status: 'blocked', blocker: `pull request ${requested} does not belong to this chat's repository` };
          const parsed = Number(match[2]);
          if (!Number.isSafeInteger(parsed) || parsed <= 0)
            return { status: 'blocked', blocker: `pull request ${requested} is not a valid pull request number` };
          requestedNumber = parsed;
        }
      } else {
        return { status: 'blocked', blocker: `pull request ${String(requested)} is not a valid pull request number` };
      }
      if (!options.callerId) {
        return { status: 'blocked', blocker: `no reachable thread in this chat has pull request #${requestedNumber}` };
      }
      const accessDb = new CornerAccessDatabase(ctx.database);
      const matched = (
        await accessDb.query<{ parent_id: string; number: number }>(
          `SELECT corner.parent_id,(fact.lifecycle->'pr'->>'number')::int number
           FROM rooms corner
           JOIN corner_github_cache fact ON fact.corner_id=corner.id
           WHERE corner.parent_id=$1
             AND fact.lifecycle->'pr'->>'number' ~ '^[1-9][0-9]*$'
             AND (fact.lifecycle->'pr'->>'number')::int=$2
             AND EXISTS(
               SELECT 1 FROM memberships member
               WHERE member.room_id IN (corner.id,corner.parent_id)
                 AND member.identity_id=$3
                 AND member.removed_at IS NULL
             )
           ORDER BY (corner.archived_at IS NULL) DESC, corner.created_at DESC, corner.id DESC
           LIMIT 1`,
          [parentId, requestedNumber, options.callerId],
        )
      ).rows[0];
      if (!matched) {
        return { status: 'blocked', blocker: `no reachable thread in this chat has pull request #${requestedNumber}` };
      }
      parentId = matched.parent_id;
      number = matched.number;
    } else {
      const corner = (
        await ctx.database.query<{ parent_id: string; number: number | null }>(
          `SELECT corner.parent_id,(fact.lifecycle->'pr'->>'number')::int number
           FROM rooms corner JOIN corner_github_cache fact ON fact.corner_id=corner.id
           WHERE corner.id=$1 AND corner.parent_id IS NOT NULL`,
          [cornerId],
        )
      ).rows[0];
      if (!corner) return { status: 'blocked', blocker: 'thread not found' };
      if (!corner.number) return { status: 'blocked', blocker: 'the thread has no pull request' };
      parentId = corner.parent_id;
      number = corner.number;
    }
    target ??= await ctx.roomWorkflowTarget(parentId);
    const [pr, discussion] = await Promise.all([
      ctx.app.readPullRequest(target.token, target.repository, number),
      ctx.app.readPullRequestDiscussion(target.token, target.repository, number),
    ]);
    return {
      status: 'ok',
      number: pr.number,
      url: pr.url,
      ...(pr.title ? { title: pr.title } : {}),
      headSha: pr.headSha,
      merged: pr.merged,
      ...discussion,
    };
  }


  /** A dirty verdict is already contained when the merge base is the current base tip. */
  export function headContainsCurrentMain(mergeability: string | undefined, mergeBase: string | undefined, mainHead: string | undefined): boolean {
    return mergeability === 'dirty' && Boolean(mergeBase && mainHead && mergeBase === mainHead);
  }

  function comparedMergeBase(compared: unknown): string | undefined {
    if (!compared || typeof compared !== 'object') return undefined;
    const base = (compared as { merge_base_commit?: { sha?: unknown } }).merge_base_commit;
    return typeof base?.sha === 'string' ? base.sha : undefined;
  }

  const MERGEABILITY_FOLLOW_UP_DELAYS_MS = [3_000, 10_000, 25_000] as const;

  type MergeabilityProbeOutcome = 'resolved' | 'unknown' | 'rate-limited' | 'transient-error' | 'error' | 'missing' | 'aborted';

  type ExpectedMergeabilityTarget = { number: number; headSha: string; baseSha: string | null };

  async function refreshStaleMergeabilityInternal(
    ctx: GitHubOperations,
    cornerId?: string,
    confirmedPr?: Awaited<ReturnType<GitHubAppClient['readPullRequest']>>,
    claim?: GitHubWebhookClaim,
    options?: {
      scheduleFollowUp?: boolean;
      expected?: ExpectedMergeabilityTarget;
      signal?: AbortSignal;
    },
  ): Promise<MergeabilityProbeOutcome> {
    const aborted = () => Boolean(options?.signal?.aborted);
    if (aborted()) return 'aborted';
    claim?.assertActive();
    const expected = options?.expected;
    const rows = await ctx.database.query<{
      corner_id: string;
      repository: string;
      repository_id: string;
      installation_id: string;
      number: number;
      head_sha: string;
      author_id: string;
      title: string;
      url: string;
      base_sha: string | null;
      target_branch: string;
    }>(
      `SELECT fact.corner_id,github.full_name repository,github.repository_id,
              github.installation_id,(fact.lifecycle->'pr'->>'number')::integer number,
              fact.lifecycle->'pr'->>'headSha' head_sha,
              COALESCE(${cornerOwnerSql('corner.id')},corner.created_by) author_id,
              fact.lifecycle->'pr'->>'title' title,fact.lifecycle->'pr'->>'url' url,
              fact.lifecycle->'pr'->>'baseSha' base_sha,
              fact.lifecycle->'pr'->>'targetBranch' target_branch
       FROM corner_github_cache fact JOIN rooms corner ON corner.id=fact.corner_id
       JOIN rooms parent ON parent.id=corner.parent_id
       JOIN github_repositories github ON github.installation_id=parent.github_installation_id
         AND github.active AND lower(github.full_name)=lower(regexp_replace(regexp_replace(
           COALESCE(parent.repository_remote,parent.repository_key,''),
           '^(git://|https://)github.com/','','i'), '\\.git$','','i'))
       WHERE corner.archived_at IS NULL AND parent.archived_at IS NULL
         AND COALESCE(${cornerOwnerSql('corner.id')},corner.created_by) IS NOT NULL
         AND ($1::uuid IS NOT NULL OR fact.lifecycle->'pr'->>'mergeability' IN ('unknown','dirty','draft'))
         AND fact.lifecycle->'pr'->>'number' ~ '^[0-9]+$'
         AND fact.lifecycle->'pr'->>'headSha' IS NOT NULL
         AND ($1::uuid IS NULL OR fact.corner_id=$1)`,
      [cornerId ?? null],
    );
    if (aborted()) return 'aborted';
    let lastOutcome: MergeabilityProbeOutcome = 'missing';
    for (const row of rows.rows) {
      if (aborted()) return 'aborted';
      claim?.assertActive();
      if (
        expected &&
        (row.number !== expected.number ||
          row.head_sha !== expected.headSha ||
          (row.base_sha ?? null) !== expected.baseSha)
      ) {
        return 'missing';
      }
      try {
        let cachedToken: string | undefined;
        const readToken = async () => {
          if (cachedToken) return cachedToken;
          cachedToken = (await ctx.app.installationToken(Number(row.installation_id), {
            repositoryIds: [Number(row.repository_id)],
          })).token;
          return cachedToken;
        };
        const pr = cornerId && confirmedPr?.number === row.number
          ? confirmedPr
          : await ctx.app.readPullRequest(await readToken(), row.repository, row.number);
        if (aborted()) return 'aborted';
        claim?.assertActive();
        if (expected && (pr.number !== expected.number || pr.headSha !== expected.headSha)) {
          return 'missing';
        }
        if (pr.state === 'closed' || pr.merged === true) {
          ctx.cancelMergeabilityFollowUp(row.corner_id, {
            number: row.number,
            headSha: row.head_sha,
            baseSha: row.base_sha,
          });
          lastOutcome = 'resolved';
          continue;
        }
        if (pr.mergeability === 'unknown') {
          lastOutcome = 'unknown';
          if (options?.scheduleFollowUp && cornerId && pr.headSha === row.head_sha) {
            ctx.scheduleMergeabilityFollowUp({
              cornerId: row.corner_id,
              number: row.number,
              headSha: row.head_sha,
              baseSha: row.base_sha,
            });
          }
          continue;
        }
        const staleBase = Boolean(
          row.base_sha &&
            row.base_sha !== pr.baseSha &&
            (!pr.baseSha ||
              (await ctx.app.readBranchHead(await readToken(), row.repository, row.target_branch)) !==
                pr.baseSha),
        );
        if (aborted()) return 'aborted';
        // GitHub can leave a conflicting PR's base sha behind the branch head
        // indefinitely. A conflict is still reported against the base already
        // recorded; any other verdict waits for GitHub to reach that base.
        if (staleBase && pr.mergeability !== 'dirty') {
          lastOutcome = 'unknown';
          continue;
        }
        const baseSha = staleBase ? row.base_sha! : pr.baseSha;
        let contained = false;
        if (pr.mergeability === 'dirty') {
          try {
            const branch = row.target_branch || 'main';
            const mainHead = await ctx.app.readBranchHead(await readToken(), row.repository, branch);
            if (aborted()) return 'aborted';
            const compared = await ctx.app.readRepositoryJson(await readToken(), row.repository, `compare/${branch}...${pr.headSha}`);
            contained = headContainsCurrentMain(pr.mergeability, comparedMergeBase(compared), mainHead);
          } catch { contained = false; }
        }
        if (aborted()) return 'aborted';
        claim?.assertActive();
        let committed = false;
        await ctx.database.transaction(async (tx) => {
          // Conflict dispatch advances the lifecycle in this transaction, like
          // check refresh. Take its lock before retaining the cache row.
          await lockCornerLifecycle(tx, row.corner_id);
          if (aborted()) return;
          if (claim) await claim.assertOwned(tx);
          const locked = (
            await tx.query<{ lifecycle: CornerLifecycleView; archived: boolean }>(
              `SELECT fact.lifecycle, (corner.archived_at IS NOT NULL OR parent.archived_at IS NOT NULL) archived
               FROM corner_github_cache fact
               JOIN rooms corner ON corner.id=fact.corner_id
               JOIN rooms parent ON parent.id=corner.parent_id
               WHERE fact.corner_id=$1 FOR UPDATE OF fact`,
              [row.corner_id],
            )
          ).rows[0];
          if (aborted()) return;
          const current = locked?.lifecycle;
          if (
            !locked ||
            locked.archived ||
            !current?.pr ||
            current.pr.number !== row.number ||
            current.pr.headSha !== pr.headSha ||
            (current.pr.baseSha ?? null) !== row.base_sha ||
            (expected &&
              (current.pr.number !== expected.number ||
                current.pr.headSha !== expected.headSha ||
                (current.pr.baseSha ?? null) !== expected.baseSha ||
                current.pr.mergeability !== 'unknown')) ||
            (!cornerId && current.pr.mergeability !== 'unknown' && current.pr.mergeability !== 'dirty' && current.pr.mergeability !== 'draft')
          )
            return;
          await ctx.updateLifecycle(
            row.corner_id,
            {
              pr: {
                ...current.pr,
                mergeability: contained ? 'clean' : pr.mergeability,
                ...(baseSha ? { baseSha } : {}),
              },
            },
            tx,
          );
          committed = true;
          if (pr.mergeability !== 'dirty' || contained) return;
          const conflictKey = mergeConflictKey(row.number, pr.headSha);
          const note = await systemLine(tx, {
            id: hash(`beeline:${row.corner_id}:github:${conflictKey}`),
            roomId: row.corner_id,
            authorId: row.author_id,
            subject: GITHUB_SUBJECT,
            verb: systemMessage('github-operations.merge-conflict'),
            object: {
              text: '1 merge conflict',
              url: row.url,
              headSha: pr.headSha,
            },
            cardType: 'github-corner-note',
          });
          await queueCornerMergeConflict(tx, row.corner_id, note.id);
          if (note.inserted) ctx.onRoomChanged?.(row.corner_id);
        });
        if (committed) {
          ctx.cancelMergeabilityFollowUp(row.corner_id, {
            number: row.number,
            headSha: row.head_sha,
            baseSha: row.base_sha,
          });
          lastOutcome = 'resolved';
        } else if (aborted()) {
          return 'aborted';
        } else if (expected) {
          lastOutcome = 'missing';
        }
      } catch (error) {
        if (aborted()) return 'aborted';
        if (claim?.signal.aborted) throw claim.signal.reason ?? error;
        if (error instanceof GitHubHttpError && (error.rateLimited || error.status === 429)) {
          lastOutcome = 'rate-limited';
        } else if (transientGitHubError(error)) {
          lastOutcome = 'transient-error';
        } else {
          lastOutcome = 'error';
        }
        console.error(`[server] mergeability refresh failed for thread ${row.corner_id}:`, error);
      }
    }
    return lastOutcome;
  }

  /**
   * Retry GitHub's asynchronous mergeability calculation for open corner PRs,
   * and re-read a stored 'dirty' PR so a conflict that GitHub has since
   * cleared stops re-firing the merge-conflict wake. An addressed refresh also
   * checks previously clean verdicts: checks can finish after the base moves
   * without a pull-request webhook carrying the new conflict.
   */
  export async function gitHubOperationsRefreshStaleMergeability(ctx: GitHubOperations,
    cornerId?: string,
    confirmedPr?: Awaited<ReturnType<GitHubAppClient['readPullRequest']>>,
    claim?: GitHubWebhookClaim,
    options?: { scheduleFollowUp?: boolean },
  ): Promise<void> {
    await refreshStaleMergeabilityInternal(ctx, cornerId, confirmedPr, claim, options);
  }

  /**
   * Bounded poke-then-collect follow-up when an immediate push/PR mergeability
   * read gets GitHub's lazy `unknown` answer. Stops immediately on any concrete
   * verdict, PR head/base change, thread archive/close, rate-limit cooldown,
   * server shutdown, or once the small retry cap is reached.
   */
  export async function gitHubOperationsRunMergeabilityFollowUp(
    ctx: GitHubOperations,
    input: { cornerId: string; number: number; headSha: string; baseSha: string | null },
    signal: AbortSignal,
  ): Promise<void> {
    for (const delayMs of MERGEABILITY_FOLLOW_UP_DELAYS_MS) {
      if (!(await sleepAbortable(delayMs, signal))) return;
      if (signal.aborted) return;
      const current = (
        await ctx.database.query<{
          archived: boolean;
          number: number | null;
          head_sha: string | null;
          base_sha: string | null;
          mergeability: string | null;
          retry_at: string | null;
        }>(
          `SELECT corner.archived_at IS NOT NULL OR parent.archived_at IS NOT NULL archived,
                  (fact.lifecycle->'pr'->>'number')::integer number,
                  fact.lifecycle->'pr'->>'headSha' head_sha,
                  fact.lifecycle->'pr'->>'baseSha' base_sha,
                  fact.lifecycle->'pr'->>'mergeability' mergeability,
                  install.api_retry_at::text retry_at
           FROM corner_github_cache fact
           JOIN rooms corner ON corner.id=fact.corner_id
           JOIN rooms parent ON parent.id=corner.parent_id
           LEFT JOIN github_installations install ON install.installation_id=parent.github_installation_id
           WHERE fact.corner_id=$1`,
          [input.cornerId],
        )
      ).rows[0];
      if (
        signal.aborted ||
        !current ||
        current.archived ||
        current.number !== input.number ||
        current.head_sha !== input.headSha ||
        (current.base_sha ?? null) !== input.baseSha ||
        current.mergeability !== 'unknown'
      )
        return;
      if (current.retry_at && Date.parse(current.retry_at) > Date.now()) return;
      const outcome = await refreshStaleMergeabilityInternal(ctx, input.cornerId, undefined, undefined, {
        expected: { number: input.number, headSha: input.headSha, baseSha: input.baseSha },
        signal,
      });
      if (outcome === 'resolved' || outcome === 'rate-limited' || outcome === 'error' || outcome === 'missing' || outcome === 'aborted')
        return;
    }
  }
