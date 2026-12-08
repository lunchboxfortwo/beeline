import { githubProviderKey } from './providers/index.js';
import { storeGitHubInstallations } from './github-installation-store.js';
import { systemMessage } from '@beeline/api-contract/system-message-catalog';
import { deleteArchivedCornerBranch } from './corner-branch-cleanup.js';
import { GitHubAppClient, GitHubHttpError, transientGitHubError } from './auth/github.js';
import type { CornerLifecycleView } from '@beeline/api-contract/phone';
import type { SqlDatabase } from './database.js';
import { GITHUB_SUBJECT, systemLine, type SystemPhrase } from './system-line.js';
import { archiveCornerState, lockCornerArchivalAuthority } from './corner-close.js';
import { recordCornerGithubFact, advanceCorner, planCornerCheckObservation, checksSettled, actionsJobId, lockCornerLifecycle, type CornerEvent } from './corner-lifecycle.js';
import { routeSystemCommand } from './agent-command.js';
import { cornerCiGate, cornerGateChecks, zeroCheckSource, type CornerCiGate } from './corner-ci-gate.js';
import { GitHubOperations, CornerWebhookTarget, checkFact, text, hash } from './github-operations.js';
import { summarizeCheckFailureAnnotations } from './github-event-body.js';
import type { GitHubWebhookClaim } from './github-webhook-claim.js';



  export async function gitHubOperationsRefreshCheckRollup(ctx: GitHubOperations,
    target: CornerWebhookTarget & { has_pr?: boolean; pr_number?: string | null }, repository: string,
    check: NonNullable<ReturnType<typeof checkFact>>, database: SqlDatabase,
    options?: { quiet?: boolean; claim?: GitHubWebhookClaim; skipMergeabilityRefresh?: boolean; snapshot?: {
      rollup: Awaited<ReturnType<GitHubAppClient['readCommitCheckRollup']>>;
      pr: Awaited<ReturnType<GitHubAppClient['readPullRequest']>>;
      fetchStartedAt: number;
      token: string;
    } },
  ) {
    const claim = options?.claim;
    claim?.assertActive();
    const checkHeadSha = check.headSha!;
    // An obsolete event cannot admit provider work for a head already replaced
    // in committed state. Later checks still fence a push during this read.
    const admitted = await ctx.lifecycle(target.corner_id, database);
    if (!admitted.pr || admitted.pr.headSha !== checkHeadSha) return;
    let fetchStartedAt = 0;
    let confirmedPr: Awaited<ReturnType<GitHubAppClient['readPullRequest']>> | undefined;
    try {
        claim?.assertActive();
        // Use the database clock across server instances, with subsecond precision
        // to order overlapping fetches while keeping updatedAt in epoch seconds.
        fetchStartedAt = options?.snapshot?.fetchStartedAt ?? (await database.query<{ started_at: number }>(
          `SELECT extract(epoch FROM clock_timestamp())::double precision started_at`,
        )).rows[0]!.started_at;
        const token = options?.snapshot ?? await ctx.app.installationToken(Number(target.installation_id), {
          repositoryIds: [Number(target.repository_id)],
        });
        claim?.assertActive();
        // Required checks override the head's full rollup.
        const rollup = options?.snapshot?.rollup ?? await ctx.app.readCommitCheckRollup(
          token.token, repository, checkHeadSha, admitted.pr.targetBranch || undefined);
        claim?.assertActive();
        const ciGate = cornerCiGate(rollup, checkHeadSha);
        // A push can move GitHub's PR head before either its push or synchronize
        // webhook reaches us. The stored head alone cannot authorize a verdict.
        // A cancelled job (GitHub cancelled it before a runner picked it up:
        // no steps, and its log answers 404) carries no code verdict, so it is
        // never a repair wake. `conclusion` is checked as well as `status` so a
        // provider read that still maps CANCELLED to failed is also excluded.
        const interruptedNames = new Set(
          rollup.checks
            .filter(
              item =>
                item.status === 'cancelled' ||
                String(item.conclusion ?? '').toUpperCase() === 'CANCELLED',
            )
            .map(item => item.name),
        );
        const failedChecks = rollup.checks.filter(
          item => item.status === 'failed' && !interruptedNames.has(item.name),
        );
        const interruptedOnly = failedChecks.length === 0 && interruptedNames.size > 0;
        const livePr = options?.snapshot?.pr ?? (target.pr_number && (rollup.state === 'passed' || rollup.state === 'failed' || failedChecks.length > 0)
          ? await ctx.app.readPullRequest(token.token, repository, Number(target.pr_number))
          : undefined);
        claim?.assertActive();
        confirmedPr = livePr;
        if (livePr?.state === 'closed' && !livePr.merged) {
          await ctx.recordClosedCornerPullRequest(target.corner_id, Number(target.pr_number), database, claim);
          return;
        }
        if (livePr?.merged) {
          // Checks can finish after the merge, before its closed webhook arrives.
          if (livePr.headRef) await ctx.mergeCorner(target, {
            repository, branch: livePr.headRef, title: livePr.title ?? `Pull request #${livePr.number}`,
            url: livePr.url, number: livePr.number, targetBranch: livePr.baseRef,
            headSha: livePr.headSha, mergedAt: livePr.mergedAt,
            mergeCommitSha: livePr.mergeCommitSha, mergedBy: livePr.mergedBy,
            commits: 0, files: 0,
          }, database, livePr.number, claim);
          return;
        }
        if (livePr && livePr.headSha !== checkHeadSha) return;
        const beforeFetch = await ctx.lifecycle(target.corner_id, database);
        if (beforeFetch.pr?.headSha && beforeFetch.pr.headSha !== checkHeadSha) return;
        const oldReport = beforeFetch.checksSummary as (typeof beforeFetch.checksSummary & {
          reportedHeadSha?: string; reportedFailing?: readonly string[];
        }) | undefined;
        const reported = oldReport?.reportedHeadSha === checkHeadSha && Boolean(oldReport.reportedFailing?.length);
        const jobLogs = await Promise.all((!reported && rollup.state !== 'pending' && checksSettled(rollup.checks)
          ? failedChecks.filter(item => !/check suite/i.test(item.name)) : []).map(async item => {
          const jobId = item.checkRunId ?? actionsJobId(item.url);
          if (!jobId) return { name: item.name, ...(item.url ? { url: item.url } : {}) };
          try {
            const details = summarizeCheckFailureAnnotations(await ctx.app.readCheckRunAnnotations(token.token, repository, jobId));
            return { name: item.name, url: item.url, jobId, ...(details ? { details } : {}) };
          } catch {
            return { name: item.name, url: item.url, jobId };
          }
        }));
        claim?.assertActive();
        const providerCheck = check;
        let noteInserted = false;
        // Each replay starts with the provider fact, not a label from an aborted attempt.
        const admits = (current: CornerLifecycleView) => {
          if (livePr && current.pr?.number !== livePr.number) return false;
          // GitHub may deliver a completed run for the previous branch head after a push.
          if (current.pr?.headSha && checkHeadSha !== current.pr.headSha) return false;
          // A PR removed during the fetch invalidates it; a pre-PR corner can record checks.
          if (target.has_pr && !current.pr?.headSha) return false;
          const latestFetch = current.checksSummary?.fetchStartedAt ?? current.checksSummary?.updatedAt ?? 0;
          return fetchStartedAt >= latestFetch;
        };
        const planCheckRefresh = (current: CornerLifecycleView) => {
          const source = zeroCheckSource(rollup, current);
          const summary = {
            status:
              failedChecks.length ? ('failing' as const) : source ? ('passing' as const) : rollup.total === 0 && rollup.state !== 'pending' ? ('unknown' as const) : rollup.state === 'passed'
                ? ('passing' as const)
                : rollup.state === 'failed' && interruptedOnly && checksSettled(rollup.checks)
                  ? ('unknown' as const)
                  : rollup.state === 'failed'
                    ? ('failing' as const)
                    : ('pending' as const),
            total: rollup.total,
            failing: failedChecks.length
              ? failedChecks.map(item => item.name)
              : rollup.failing.filter(name => !interruptedNames.has(name)),
            checks: rollup.checks,
            ...(source ? { zeroCheckSource: source } : {}),
            updatedAt: Math.floor(fetchStartedAt),
            fetchStartedAt,
          };
          const { sameReportedHead, newAttempt, reportFailure, storedSummary } =
            planCornerCheckObservation({
              headSha: checkHeadSha, previousHeadSha: current.pr?.headSha,
              prior: current.checksSummary, next: summary, settled: rollup.state !== 'pending',
            });
          const checksPending = (newAttempt && !checksSettled(summary.checks)) || (summary.status === 'pending' &&
            (current.checks === 'passing' || current.checks === 'failing'));
          const becamePassing = summary.status === 'passing' && (current.checks !== 'passing' || !sameReportedHead || newAttempt);
          const becameFailing = reportFailure;
          // A gate that opens before the displayed checks settle wakes review and
          // landing without a check note.
          const gateOpened = ciGate?.required && ciGate.checks === 'passing' && summary.status !== 'passing' &&
            cornerGateChecks(current, checkHeadSha, 'review') !== 'passing';
          const suite = /check suite/i.test(providerCheck.name);
          const failureName = becameFailing || suite
            ? failedChecks.find(item => !/check suite/i.test(item.name))?.name
            : providerCheck.name;
          const sha7 = checkHeadSha.slice(0, 7);
          const dedupe = becameFailing
            ? `github:checks:failed:${providerCheck.headSha}`
            : becamePassing ? `github:checks:passed:${checkHeadSha}`
            : `github:checks:${providerCheck.status}:${providerCheck.name}:${providerCheck.headSha ?? hash(JSON.stringify(providerCheck))}`;
          const phrase: SystemPhrase = {
            subject: GITHUB_SUBJECT,
            verb: becamePassing ? systemMessage('github-operations.checks-passed', sha7)
              : failureName ? systemMessage('github-operations.check-failed', failureName, sha7)
                : systemMessage('system-events.failed-check', sha7),
            ...(becameFailing ? { kind: 'check-failed' as const } : {}),
            object: {
              text: failureName ?? sha7,
              url: becameFailing
                ? failedChecks.find(item => item.name === failureName)?.url ?? (suite ? providerCheck.url : undefined) ?? current.pr?.url
                : providerCheck.url ?? current.pr?.url,
              headSha: checkHeadSha,
            },
            ...(becameFailing ? { payload: { failedJobs: jobLogs } } : {}),
          };
          const event: CornerEvent | null = becameFailing
            ? { kind: 'checks', result: 'failing', sourceMessageId: hash(`beeline:${target.corner_id}:${dedupe}`) }
            : becamePassing || gateOpened
              ? { kind: 'checks', result: 'passing' }
              : checksPending
              ? { kind: 'checks-pending' }
              : summary.status === 'failing' && !becameFailing
                ? { kind: 'reconcile' }
                : null;
          return { summary, storedSummary, event, wantsNote: becameFailing || becamePassing, phrase, dedupe };
        };
        // The head check and the machine write share one lock. The idle snapshot
        // and the other lifecycle reads run before that lock.
        const advanced = await advanceCorner(database, target.corner_id, { kind: 'reconcile' }, {
          project(corner) {
            claim?.assertActive();
            if (!admits(corner.lifecycle)) return undefined;
            const plan = planCheckRefresh(corner.lifecycle);
            const { branch: _branch, ...lifecycle } = {
              ...corner.lifecycle, checks: plan.summary.status, checksSummary: plan.storedSummary,
              ...(ciGate ? { ciGate } : {}),
              ...(livePr && corner.lifecycle.pr ? { pr: { ...corner.lifecycle.pr, mergeability: livePr.mergeability } } : {}),
            };
            return { corner: { ...corner, lifecycle }, event: plan.event };
          },
          async write(db) {
            if (claim) await claim.assertOwned(db);
            noteInserted = false;
            // Webhooks signal a refresh. Revalidate its head and age only after
            // the provider has replied, under the corner row lock.
            const currentRow = (
              await db.query<{ lifecycle: CornerLifecycleView & { checksSummary?: { fetchStartedAt?: number } } }>(
                `SELECT lifecycle FROM corner_github_cache WHERE corner_id=$1 FOR UPDATE`,
                [target.corner_id],
              )
            ).rows[0];
            if (!currentRow || !admits(currentRow.lifecycle)) return false;
            const plan = planCheckRefresh(currentRow.lifecycle);
            await ctx.updateLifecycle(target.corner_id, { checks: plan.summary.status, checksSummary: plan.storedSummary,
              ...(ciGate ? { ciGate } : {}),
              ...(livePr && currentRow.lifecycle.pr ? { pr: { ...currentRow.lifecycle.pr, mergeability: livePr.mergeability } } : {}),
            }, db);
            if (plan.wantsNote) {
              noteInserted = (await systemLine(db, {
                id: hash(`beeline:${target.corner_id}:${plan.dedupe}`),
                roomId: target.corner_id,
                authorId: target.author_id,
                ...plan.phrase,
                cardType: 'github-corner-note',
                routeCommands: false,
              })).inserted;
              // The head failure owns the repair wake; additional failed jobs
              // are individual display rows, never suite or duplicate notices.
              if (plan.event?.kind === 'checks' && plan.event.result === 'failing') {
                for (const job of jobLogs.filter(job => job.name !== jobLogs[0]?.name && !/check suite/i.test(job.name))) {
                  const note = await systemLine(db, {
                    id: hash(`beeline:${target.corner_id}:github:checks:failed:${checkHeadSha}:${job.name}`),
                    roomId: target.corner_id, authorId: target.author_id,
                    subject: GITHUB_SUBJECT,
                    verb: systemMessage('github-operations.check-failed', job.name, checkHeadSha.slice(0, 7)),
                    object: { text: job.name, url: job.url, headSha: checkHeadSha },
                    cardType: 'github-corner-note', routeCommands: false,
                  });
                  noteInserted ||= note.inserted;
                }
              }
            }
            return plan.event ?? false;
          },
        });
        if (advanced.land) {
          if (claim) await claim.assertOwned(database);
          await ctx.landCorner(target.corner_id);
        }
        if (noteInserted) ctx.onRoomChanged?.(target.corner_id);
    } catch (error) {
      if (claim?.signal.aborted) throw claim.signal.reason ?? error;
      if (transientGitHubError(error)) {
        await database.transaction(async (tx) => {
          await lockCornerLifecycle(tx, target.corner_id);
          if (claim) await claim.assertOwned(tx);
          await recordCornerGithubFact(tx, target.corner_id, {
            kind: 'checks-unavailable',
            headSha: checkHeadSha,
            fetchStartedAt,
          });
        });
      }
      throw error;
    }
    // A checks read repairs only its check snapshot; mergeability refreshes
    // retain their event path and must not reset a pending merge claim's age.
    if (!options?.snapshot && !(options?.skipMergeabilityRefresh && !confirmedPr)) {
      claim?.assertActive();
      await ctx.refreshStaleMergeability(target.corner_id, confirmedPr, claim);
    }
  }


  export async function gitHubOperationsLifecycle(ctx: GitHubOperations,
    cornerId: string,
    database: SqlDatabase = ctx.database,
  ): Promise<CornerLifecycleView> {
    return (
      (
        await database.query<{ lifecycle: CornerLifecycleView }>(
          `SELECT lifecycle-'branch' lifecycle FROM corner_github_cache WHERE corner_id=$1`,
          [cornerId],
        )
      ).rows[0]?.lifecycle ?? { lifecycle: 'unknown', checks: 'unknown' }
    );
  }


  export async function gitHubOperationsUpdateLifecycle(ctx: GitHubOperations,
    cornerId: string,
    patch: Partial<Pick<CornerLifecycleView, 'pr' | 'checks' | 'checksSummary'>> & { ciGate?: CornerCiGate },
    database: SqlDatabase = ctx.database,
  ) {
    await recordCornerGithubFact(database, cornerId, { kind: 'github-observed', patch });
  }


  export async function gitHubOperationsSystemNote(ctx: GitHubOperations,
    roomId: string,
    authorId: string,
    phrase: SystemPhrase,
    dedupe: string,
    database: SqlDatabase = ctx.database,
    deferNotification = false,
  ) {
    const note = await systemLine(database, {
      id: hash(`beeline:${roomId}:${dedupe}`),
      roomId,
      authorId,
      ...phrase,
      cardType: 'github-corner-note',
    });
    if (note.inserted && !deferNotification) ctx.onRoomChanged?.(roomId);
    // A previously written green fact can outlive a lost dispatch. Its note
    // remains idempotent, but the command routing must be retried.
    if (!note.inserted && (phrase.kind === 'check-passed' || phrase.kind === 'check-failed'))
      await routeSystemCommand(database, {
        roomId,
        sourceMessageId: note.id,
        kind: phrase.kind,
        targets: [],
      });
    return note.inserted;
  }


  export async function gitHubOperationsMergeCorner(ctx: GitHubOperations,
    target: CornerWebhookTarget,
    pullRequest: {
      repository: string;
      branch: string;
      title: string;
      url: string;
      number?: number;
      targetBranch?: string;
      headSha?: string;
      mergedAt?: string;
      mergeCommitSha?: string;
      mergedBy?: string;
      commits: number;
      files: number;
    },
    database: SqlDatabase = ctx.database,
    expectedPrNumber?: number,
    claim?: GitHubWebhookClaim,
  ) {
    claim?.assertActive();
    // Match webhook order: commit the repository fact before archival takes
    // any locks. Its message ID precedes the AFTER trigger's Workspace journal;
    // waiting for that ID while owning the journal forms a deadlock cycle.
    // A note failure leaves the corner open, so it cannot skip branch cleanup
    // for an already committed archival. Already archived corners can repair it.
    await ctx.processRepositoryEvent('pull_request', {
      action: 'closed', repository: { full_name: pullRequest.repository },
      ...(pullRequest.mergedBy ? { sender: { login: pullRequest.mergedBy } } : {}),
      pull_request: { merged: true, title: pullRequest.title, html_url: pullRequest.url,
        head: { ref: pullRequest.branch }, base: { ref: pullRequest.targetBranch } },
    }, Number(target.installation_id), claim);
    const mergeKey = `github:pull-request:merged:${pullRequest.url}`;
    let updated = false;
    let archived = false;
    await database.transaction(async (database) => {
      updated = false;
      archived = false;
      await lockCornerLifecycle(database, target.corner_id);
      await lockCornerArchivalAuthority(database);
      if (claim) await claim.assertOwned(database);
      const current = (
        await database.query<{ lifecycle: CornerLifecycleView; locked: boolean }>(
          `SELECT gh.lifecycle,fact.locked FROM corner_facts fact
           JOIN corner_github_cache gh ON gh.corner_id=fact.corner_id
           WHERE fact.corner_id=$1 FOR UPDATE OF gh,fact`,
          [target.corner_id],
        )
      ).rows[0];
      const currentLifecycle = current?.lifecycle;
      if (expectedPrNumber && currentLifecycle?.pr?.number !== expectedPrNumber) return;
      // The branch lookup runs outside this transaction, so a second pull
      // request on the same branch can be recorded between the lookup and this
      // lock. Never archive a corner for a number it has since replaced.
      const recordedPrNumber = currentLifecycle?.pr?.number;
      if (
        pullRequest.number !== undefined &&
        recordedPrNumber !== undefined &&
        recordedPrNumber !== pullRequest.number
      )
        return;
      const currentPr = currentLifecycle?.pr;
      const mergedPr =
        currentPr ??
        (pullRequest.number && pullRequest.targetBranch && pullRequest.headSha
          ? {
              number: pullRequest.number,
              url: pullRequest.url,
              title: pullRequest.title,
              targetBranch: pullRequest.targetBranch,
              headSha: pullRequest.headSha,
            }
          : undefined);
      if (!(await database.query(`SELECT 1 FROM rooms WHERE id=$1 AND archived_at IS NULL`,
        [target.corner_id])).rowCount) return;
      const locked = current?.locked === true;
      // Locked standing corners retain their active work and wake sources after a merge.
      if (!locked) {
        archived = await archiveCornerState(database, target.corner_id, {
          prNumber: mergedPr?.number ?? pullRequest.number,
          mergeCommitSha: pullRequest.mergeCommitSha,
          title: mergedPr?.title ?? pullRequest.title,
          url: mergedPr?.url ?? pullRequest.url,
        });
        if (!archived) return;
      }
      updated = true;
      await recordCornerGithubFact(database, target.corner_id, {
        kind: 'merged', locked, pr: mergedPr, mergedAt: pullRequest.mergedAt,
        mergeCommitSha: pullRequest.mergeCommitSha, mergedBy: pullRequest.mergedBy,
      });
      const merged: SystemPhrase = {
        subject: pullRequest.mergedBy
          ? { kind: githubProviderKey, name: pullRequest.mergedBy }
          : GITHUB_SUBJECT,
        verb: systemMessage("github-operations.merged"),
        kind: 'merged',
        object: { text: pullRequest.title, url: pullRequest.url },
      };
      await systemLine(database, {
        id: hash(`beeline:${target.corner_id}:${mergeKey}`),
        roomId: target.corner_id,
        authorId: target.author_id,
        ...merged,
        // Keep the kinded source for merge subscriptions without a thread card.
        presentation: 'activity',
        cardType: 'github-corner-note',
      });
      await advanceCorner(database, target.corner_id, {
        kind: 'merged',
        contents: { mergeVerdict: 'merged', pullRequestUrl: pullRequest.url },
      });
    });
    if (!updated) return;
    ctx.cancelMergeabilityFollowUp(target.corner_id);
    ctx.onRoomChanged?.(target.corner_id);
    ctx.onRoomChanged?.(target.parent_id);
    if (archived) await ctx.deleteCornerBranch(target.corner_id);
  }


  /** One post-commit attempt; no persistent branch cleanup queue or retry. */
  export async function gitHubOperationsDeleteCornerBranch(ctx: GitHubOperations, cornerId: string) {
    return deleteArchivedCornerBranch(ctx.database, ctx.app, cornerId);
  }


  export async function gitHubOperationsSyncInstallation(ctx: GitHubOperations, viewerId: string, installationId: number, transaction?: SqlDatabase) {
    const account=await ctx.app.installationAccount(installationId);
    const repositories=await ctx.app.listRepositories(installationId);
    await storeGitHubInstallations(transaction??ctx.database,viewerId,[{id:installationId,account,repositories}]);
  }

  /**
   * GET /user/installations is keyed to the OAuth lookup token's visibility:
   * user-owned installations always appear, but an unscoped OAuth token
   * generally cannot list ORGANIZATION installations. Production answered that
   * listing with HTTP 404. Treat 404 as unavailable (same as the install
   * callback), never as a throw that aborts refresh.
   */
  export async function gitHubOperationsListAdministeredInstallations(ctx: GitHubOperations, token: string): Promise<Set<number> | undefined> {
    try {
      return new Set(await ctx.app.listUserInstallationIds(token));
    } catch (error) {
      if (error instanceof GitHubHttpError && error.status === 404) return undefined;
      throw error;
    }
  }


  /**
   * GET /user/installations is keyed to the OAuth lookup token's visibility:
   * user-owned installations always appear, but an unscoped OAuth token
   * generally cannot list ORGANIZATION installations, so demanding a
   * positive match here strands every org install behind an exception or a
   * false negative. For an Organization target, GitHub's state-bound
   * redirect — only the installing admin's browser receives it, bound to
   * this flow's one-time state — is the authority; the listing still refuses
   * when it definitively denies access, and its failures are logged rather
   * than fatal. Canonical comment: apps/server/src/auth/server-context.ts.
   */
  export async function gitHubOperationsUserCanAdministerInstallation(ctx: GitHubOperations,
    token: string,
    installationId: number,
    accountType: 'User' | 'Organization',
  ): Promise<boolean | undefined> {
    try {
      return await ctx.app.userCanAccessInstallation(token, installationId);
    } catch (error) {
      if (accountType !== 'Organization') throw error;
      console.warn(
        `[server] GitHub installation listing unavailable for organization verification installation=${installationId}:`,
        error instanceof Error ? error.message : String(error),
      );
      return undefined;
    }
  }


  export async function gitHubOperationsAssertInstallationAccess(ctx: GitHubOperations,
    viewerId: string,
    installationId: number,
    database: SqlDatabase = ctx.database,
  ) {
    const account = await ctx.app.installationAccount(installationId);
    const credential = await ctx.userCredential(viewerId, database);
    if (!credential?.token) throw new Error('GitHub installation access denied');

    let accessible: boolean | undefined;
    try {
      accessible = await ctx.userCanAdministerInstallation(
        credential.token,
        installationId,
        account.type,
      );
    } catch (error) {
      const shouldRotate =
        Boolean(credential.refreshToken) &&
        error instanceof GitHubHttpError &&
        error.status === 401;
      if (!shouldRotate) throw error;
      const rotated = await ctx.rotateUserCredential(credential, database);
      if (!rotated) throw new Error('GitHub installation access denied');
      accessible = await ctx.userCanAdministerInstallation(rotated, installationId, account.type);
    }

    const accessConfirmed = account.type === 'User' ? accessible === true : accessible !== false;
    if (!accessConfirmed) throw new Error('GitHub installation access denied');
  }
