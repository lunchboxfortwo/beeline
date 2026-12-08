import { githubProviderKey } from './providers/index.js';
import { beginGitHubStarAuthorization, completeGitHubStarAuthorization } from './github-star-authorization.js';
import { NotificationWork } from './notification-work.js';
import { OwnerScheduleClock } from './owner-schedule-clock.js';
import { setLiveCornerChecksReader } from './corner-live-checks.js';
import { CommandRefusalError } from './command-refusal.js';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { GitHubAppClient, GitHubOAuthClient, githubRetryDelay, transientGitHubError } from './auth/github.js';
import type { PhoneOperationMap } from '@beeline/api-contract/phone';
import type { SqlDatabase } from './database.js';
import { fireRepositorySubscriptions } from './agent-subscriptions.js';
import { gitHubOperationsBeginIdentity, gitHubOperationsCompleteIdentity, gitHubOperationsBeginInstallation, gitHubOperationsCompleteInstallation, gitHubOperationsRefresh, gitHubOperationsRepositoryStarred, gitHubOperationsStarRepository, gitHubOperationsCreateRepository, gitHubOperationsBootstrapEmptyRoomRepository, gitHubOperationsRoomAnchorTarget, gitHubOperationsRoomWorkflowTarget, gitHubOperationsAssertCornerReviewerNotAuthor, gitHubOperationsListRoomWorkflows, gitHubOperationsDispatchRoomWorkflow, gitHubOperationsDispatchProductionRelease, gitHubOperationsResolveUnregisteredCornerPullRequest, gitHubOperationsRefreshCornerReviewHead, gitHubOperationsPrChecksStatus } from './github-operations-begin-identity.js';
import { gitHubOperationsReadPrChecksStatus, gitHubOperationsLandCorner, gitHubOperationsLandCornerOutcome, gitHubOperationsCloseCornerPullRequest, gitHubOperationsRecordClosedCornerPullRequest, gitHubOperationsReadCornerPullRequest } from './github-operations-read-pr-checks-status.js';
import { gitHubOperationsRefreshStaleMergeability, MergeabilityFollowUpTracker, type ExpectedMergeabilityTarget, type MergeabilityFollowUpInput } from './github-operations-mergeability.js';
import { gitHubOperationsReconcileQueuedCorners, gitHubOperationsRecordConfirmedCornerMerge, gitHubOperationsProcessBaseBranchPush, gitHubOperationsProcessRepositoryEvent, gitHubOperationsProcessCornerEvent } from './github-operations-reconcile-queued-corners.js';
import { gitHubOperationsRefreshCheckRollup, gitHubOperationsLifecycle, gitHubOperationsUpdateLifecycle, gitHubOperationsSystemNote, gitHubOperationsMergeCorner, gitHubOperationsDeleteCornerBranch, gitHubOperationsSyncInstallation, gitHubOperationsListAdministeredInstallations, gitHubOperationsUserCanAdministerInstallation, gitHubOperationsAssertInstallationAccess } from './github-operations-refresh-check-rollup.js';
import { gitHubOperationsUserCredential, gitHubOperationsRotateUserCredential, gitHubOperationsStoreRepository } from './github-operations-user-credential.js';
import { repositoryIconPushTarget, resolveRepositoryIcons } from './repository-icons.js';
import type { GitHubWebhookClaim } from './github-webhook-claim.js';

type Tail<F extends (ctx: GitHubOperations, ...args: never[]) => unknown> =
  F extends (ctx: GitHubOperations, ...args: infer A) => unknown ? A : never;

export class GitHubOperations {

  readonly #key: Buffer;

  readonly #webhooks = new NotificationWork(1);

  readonly #checkWork = new Set<Promise<unknown>>();

  readonly #checkRetryAbort = new AbortController();

  readonly #webhookCheckDeliveries = new Set<string>();

  readonly #activeCheckRetries = new Map<string, Promise<void>>();

  readonly #mergeabilityFollowUps = new MergeabilityFollowUpTracker();

  #stoppingChecks = false;


  /** HTTP close cannot drain work left alive by a caller's transaction deadline. */
  async stopCheckRefreshes(): Promise<void> {
    this.#stoppingChecks = true;
    this.#checkRetryAbort.abort();
    this.#mergeabilityFollowUps.stopAll();
    await Promise.allSettled(this.#checkWork);
  }

  cancelMergeabilityFollowUp(cornerId: string, expected?: ExpectedMergeabilityTarget): void {
    this.#mergeabilityFollowUps.cancel(cornerId, expected);
  }

  scheduleMergeabilityFollowUp(input: MergeabilityFollowUpInput): void {
    if (!this.#stoppingChecks) this.#mergeabilityFollowUps.schedule(this, input, this.#checkRetryAbort.signal);
  }


   ownCheckWork<T>(run: () => Promise<T>): Promise<T> {
    if (this.#stoppingChecks)
      return Promise.reject(new CommandRefusalError('GitHub check service is shutting down', 409));
    const work = run();
    this.#checkWork.add(work);
    return work.finally(() => this.#checkWork.delete(work));
  }

  /**
   * Refreshes the commit check rollup for a webhook event. Transient GitHub
   * failures do not fail the webhook with 500; instead the server accepts the
   * delivery (202) and retries the rollup read in the background, deduplicated
   * per delivery and per corner head.
   */
  async refreshWebhookCheckRollup(
    target: CornerWebhookTarget & { has_pr?: boolean; pr_number?: string | null },
    repository: string,
    check: NonNullable<ReturnType<typeof checkFact>>,
    database: SqlDatabase,
    deliveryId?: string,
    claim?: GitHubWebhookClaim,
    options?: { skipMergeabilityRefresh?: boolean },
  ): Promise<void> {
    claim?.assertActive();
    const headSha = check.headSha;
    const deliveryKey = deliveryId && headSha ? `${deliveryId}:${target.corner_id}:${headSha}` : undefined;
    if (deliveryKey) {
      if (this.#webhookCheckDeliveries.has(deliveryKey)) return;
      this.#webhookCheckDeliveries.add(deliveryKey);
      if (this.#webhookCheckDeliveries.size > 1_024) {
        const oldest = this.#webhookCheckDeliveries.values().next().value;
        if (oldest !== undefined) this.#webhookCheckDeliveries.delete(oldest);
      }
    }
    try {
      await this.refreshCheckRollup(
        target,
        repository,
        check,
        database,
        claim || options?.skipMergeabilityRefresh
          ? { ...(claim ? { claim } : {}), ...(options?.skipMergeabilityRefresh ? { skipMergeabilityRefresh: true } : {}) }
          : undefined,
      );
      claim?.assertActive();
    } catch (error) {
      if (claim?.signal.aborted) {
        if (deliveryKey) this.#webhookCheckDeliveries.delete(deliveryKey);
        throw claim.signal.reason ?? error;
      }
      if (!transientGitHubError(error)) {
        if (deliveryKey) this.#webhookCheckDeliveries.delete(deliveryKey);
        throw error;
      }
      if (claim) {
        try {
          await claim.assertOwned(database);
        } catch (ownershipError) {
          if (deliveryKey) this.#webhookCheckDeliveries.delete(deliveryKey);
          throw ownershipError;
        }
      }
      const firstDelay = githubRetryDelay(error, WEBHOOK_CHECK_RETRY_DELAYS_MS[0]!);
      if (headSha) this.scheduleWebhookCheckRetry(target, repository, check, database, firstDelay);
    }
  }

  private scheduleWebhookCheckRetry(
    target: CornerWebhookTarget & { has_pr?: boolean; pr_number?: string | null },
    repository: string,
    check: NonNullable<ReturnType<typeof checkFact>>,
    database: SqlDatabase,
    firstDelayMs: number,
  ): void {
    if (this.#stoppingChecks) return;
    const retryKey = `${target.corner_id}:${check.headSha!}`;
    if (this.#activeCheckRetries.has(retryKey)) return;
    const work = this.ownCheckWork(async () => {
      let delayMs = firstDelayMs;
      for (let attempt = 0; attempt < WEBHOOK_CHECK_RETRY_DELAYS_MS.length; attempt++) {
        if (!(await sleepAbortable(delayMs, this.#checkRetryAbort.signal))) return;
        if (this.#stoppingChecks) return;
        try {
          await this.refreshCheckRollup(target, repository, check, database);
          return;
        } catch (error) {
          if (!transientGitHubError(error) || this.#stoppingChecks) {
            console.error(
              `[server] background check rollup refresh failed for thread ${target.corner_id}:`,
              error instanceof Error ? error.message : String(error),
            );
            return;
          }
          const nextBase = WEBHOOK_CHECK_RETRY_DELAYS_MS[attempt + 1];
          if (nextBase === undefined) {
            console.error(
              `[server] background check rollup refresh exhausted retries for thread ${target.corner_id}:`,
              error instanceof Error ? error.message : String(error),
            );
            return;
          }
          delayMs = githubRetryDelay(error, nextBase);
        }
      }
    }).catch((error) => {
      if (!this.#stoppingChecks) {
        console.error(
          `[server] background check rollup retry aborted for thread ${target.corner_id}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }).finally(() => {
      if (this.#activeCheckRetries.get(retryKey) === work) this.#activeCheckRetries.delete(retryKey);
    });
    this.#activeCheckRetries.set(retryKey, work);
  }


  readonly #roomTokens = new Map<string, { token: string; expiresAt: number }>();

  readonly #roomTokenMints = new Map<string, Promise<{ token: string; expiresAt: number }>>();

  constructor(
     readonly database: SqlDatabase,
     readonly oauth: GitHubOAuthClient,
     readonly app: GitHubAppClient,
    clientSecret: string,
     readonly resolveSealedUserToken?: (subject: string) => Promise<string | undefined>,
     readonly onRoomChanged?: (roomId: string) => void,
  ) {
    this.#key = createHash('sha256').update(clientSecret).digest();
    this.armRoomTokenCache();
    setLiveCornerChecksReader(this.database, cornerId => this.prChecksStatus({ cornerId }));
    this.app.setRateLimitStore?.({
      get: async installationId => {
        const row = (await this.database.query<{ retry_at: string | null }>(
          'SELECT api_retry_at::text retry_at FROM github_installations WHERE installation_id=$1', [installationId])).rows[0];
        return row?.retry_at ? Date.parse(row.retry_at) : 0;
      },
      set: async (installationId, retryAt) => {
        await this.database.query(`UPDATE github_installations SET api_retry_at=GREATEST(api_retry_at,$2::timestamptz)
          WHERE installation_id=$1`, [installationId, new Date(retryAt).toISOString()]);
      },
    });
  }
beginIdentity(...a: Tail<typeof gitHubOperationsBeginIdentity>) { return gitHubOperationsBeginIdentity(this, ...a); }
completeIdentity(...a: Tail<typeof gitHubOperationsCompleteIdentity>) { return gitHubOperationsCompleteIdentity(this, ...a); }
beginInstallation(...a: Tail<typeof gitHubOperationsBeginInstallation>) { return gitHubOperationsBeginInstallation(this, ...a); }
beginStarAuthorization(...a: Tail<typeof beginGitHubStarAuthorization>) { return beginGitHubStarAuthorization(this, ...a); }
completeInstallation(state: string, installationId?: number, code?: string, callbackUri?: string) {
  return state.startsWith('github_star_') ? completeGitHubStarAuthorization(this, state, code, callbackUri)
    : gitHubOperationsCompleteInstallation(this, state, installationId, code, callbackUri);
}
refresh(...a: Tail<typeof gitHubOperationsRefresh>) { return gitHubOperationsRefresh(this, ...a); }
/** Whether the viewer starred `fullName`; 'unknown' without a usable token or answer. */
repositoryStarred(...a: Tail<typeof gitHubOperationsRepositoryStarred>) { return gitHubOperationsRepositoryStarred(this, ...a); }
/** Star `fullName` with the viewer's own token. False when GitHub refuses. */
starRepository(...a: Tail<typeof gitHubOperationsStarRepository>) { return gitHubOperationsStarRepository(this, ...a); }
createRepository(...a: Tail<typeof gitHubOperationsCreateRepository>) { return gitHubOperationsCreateRepository(this, ...a); }
/** Seed an empty linked repository on GitHub so checkouts and PR threads have a base commit. */
bootstrapEmptyRoomRepository(...a: Tail<typeof gitHubOperationsBootstrapEmptyRoomRepository>) { return gitHubOperationsBootstrapEmptyRoomRepository(this, ...a); }


  /** Stores linked repositories' chat pictures: those not resolved yet, or `repositoryIds` again. The one
   * GitHub path for chat icons; chat reads and the icon endpoint only read the stored result. */
  async resolveRepositoryIcons(repositoryIds?: readonly string[]): Promise<void> {
    const changed = await resolveRepositoryIcons(this.database, async (repository, path) => {
      const token = await this.app.installationToken(Number(repository.installation_id), { repositoryIds: [Number(repository.repository_id)] });
      return this.app.issuesRequest(token.token, repository.full_name, 'GET', path);
    }, repositoryIds);
    for (const roomId of changed) this.onRoomChanged?.(roomId);
  }

  async roomToken(roomId: string) {
    const row = (
      await this.database.query<{ github_installation_id: string; repository_id: string }>(
        `SELECT r.github_installation_id,g.repository_id FROM rooms r
         JOIN github_repositories g ON g.installation_id=r.github_installation_id
           AND g.active AND lower(g.full_name)=lower(regexp_replace(regexp_replace(
             r.repository_remote,'^(git://|https://)github.com/','','i'), '\\.git$','','i'))
         JOIN github_installations i ON i.installation_id=g.installation_id
         WHERE r.id=$1 AND r.parent_id IS NULL AND r.archived_at IS NULL
           AND r.repository_resolution='repository' AND i.status='active'`,
        [roomId],
      )
    ).rows[0];
    if (!row) throw new Error('GitHub repository installation not found');
    const now = Date.now();
    for (const [key, value] of this.#roomTokens) {
      if (value.expiresAt - now <= 5 * 60_000) this.#roomTokens.delete(key);
    }
    const key = `${row.github_installation_id}:${row.repository_id}`;
    const cached = this.#roomTokens.get(key);
    if (cached) return { ...cached };
    const pending = this.#roomTokenMints.get(key);
    if (pending) return { ...await pending };
    const mint = (async () => {
      const value = await this.app.installationToken(Number(row.github_installation_id), {
        repositoryIds: [Number(row.repository_id)],
      });
      const token = { token: value.token, expiresAt: new Date(value.expiresAt).getTime() };
      if (token.expiresAt - Date.now() > 5 * 60_000) this.#roomTokens.set(key, token);
      return token;
    })();
    this.#roomTokenMints.set(key, mint);
    try {
      return { ...await mint };
    } finally {
      // A permission webhook may already have replaced this mint.
      if (this.#roomTokenMints.get(key) === mint) this.#roomTokenMints.delete(key);
    }
  }


  /**
   * Drop cached tokens for one installation. An in-flight mint still resolves
   * for its caller, but its cache write is ignored once the epoch has moved.
   */
   invalidateInstallationRoomTokens(installationId: number): void {
    bumpInstallationTokenEpoch(installationId);
    this.app.invalidateInstallationTokens?.(installationId);
    const prefix = `${installationId}:`;
    for (const key of [...this.#roomTokens.keys()]) {
      if (key.startsWith(prefix)) this.#roomTokens.delete(key);
    }
    for (const key of [...this.#roomTokenMints.keys()]) {
      if (key.startsWith(prefix)) this.#roomTokenMints.delete(key);
    }
  }


  /** See `wrapInstallationTokenMint`. The check lives on the map, not in `roomToken`. */
   armRoomTokenCache(): void {
    wrapInstallationTokenMint(this.app);
    const tokens = this.#roomTokens;
    const write = tokens.set.bind(tokens);
    tokens.set = (key, value) => {
      const installationId = Number(key.split(':')[0]);
      const started = installationTokenStamp;
      installationTokenStamp = undefined;
      if (started !== undefined && started !== installationTokenEpochNow(installationId)) return tokens;
      return write(key, value);
    };
  }
/**
 * The installation token, repository, and default branch behind a corner or
 * Room addressed by either id.
 *
 * A generated procedure's source Room is the CORNER it came out of, while an
 * installation token is minted for the top-level Room only, so the lookup
 * walks to the corner's parent — the same authority `roomToken` requires. It
 * deliberately does not filter archived Rooms: a code-anchor check runs long
 * after the corner that produced the procedure has been archived away.
 */
roomAnchorTarget(...a: Tail<typeof gitHubOperationsRoomAnchorTarget>) { return gitHubOperationsRoomAnchorTarget(this, ...a); }
roomWorkflowTarget(...a: Tail<typeof gitHubOperationsRoomWorkflowTarget>) { return gitHubOperationsRoomWorkflowTarget(this, ...a); }
/** Read every PR commit, including coauthors, using the repository installation. */
assertCornerReviewerNotAuthor(...a: Tail<typeof gitHubOperationsAssertCornerReviewerNotAuthor>) { return gitHubOperationsAssertCornerReviewerNotAuthor(this, ...a); }
listRoomWorkflows(...a: Tail<typeof gitHubOperationsListRoomWorkflows>) { return gitHubOperationsListRoomWorkflows(this, ...a); }
dispatchRoomWorkflow(...a: Tail<typeof gitHubOperationsDispatchRoomWorkflow>) { return gitHubOperationsDispatchRoomWorkflow(this, ...a); }
dispatchProductionRelease(...a: Tail<typeof gitHubOperationsDispatchProductionRelease>) { return gitHubOperationsDispatchProductionRelease(this, ...a); }
/** Repair the opened-webhook race before a worker's done report transaction. */
resolveUnregisteredCornerPullRequest(...a: Tail<typeof gitHubOperationsResolveUnregisteredCornerPullRequest>) { return gitHubOperationsResolveUnregisteredCornerPullRequest(this, ...a); }
/** Resolve handoffs against GitHub even when the synchronize webhook is late. */
refreshCornerReviewHead(...a: Tail<typeof gitHubOperationsRefreshCornerReviewHead>) { return gitHubOperationsRefreshCornerReviewHead(this, ...a); }
/** Caller is authorized by DaemonService against the requesting corner membership. */
prChecksStatus(...a: Tail<typeof gitHubOperationsPrChecksStatus>) { return gitHubOperationsPrChecksStatus(this, ...a); }
readPrChecksStatus(...a: Tail<typeof gitHubOperationsReadPrChecksStatus>) { return gitHubOperationsReadPrChecksStatus(this, ...a); }
/** The one merge path. Squash-merges a corner at its exact head when the gate is open. */
landCorner(...a: Tail<typeof gitHubOperationsLandCorner>) { return gitHubOperationsLandCorner(this, ...a); }
landCornerOutcome(...a: Tail<typeof gitHubOperationsLandCornerOutcome>) { return gitHubOperationsLandCornerOutcome(this, ...a); }
/** Provider cleanup used only by thread closure. */
closeCornerPullRequest(...a: Tail<typeof gitHubOperationsCloseCornerPullRequest>) { return gitHubOperationsCloseCornerPullRequest(this, ...a); }
/** PR association and run state move together for tool calls and GitHub facts. */
recordClosedCornerPullRequest(...a: Tail<typeof gitHubOperationsRecordClosedCornerPullRequest>) { return gitHubOperationsRecordClosedCornerPullRequest(this, ...a); }
/** Caller is authorized by DaemonService: it reaches the corner. */
readCornerPullRequest(...a: Tail<typeof gitHubOperationsReadCornerPullRequest>) { return gitHubOperationsReadCornerPullRequest(this, ...a); }


  async processWebhook(event: string, payload: unknown, deliveryId?: string, claim?: GitHubWebhookClaim) {
    if (this.#stoppingChecks)
      throw new CommandRefusalError('GitHub check service is shutting down', 409);
    const assertActive = () => {
      claim?.assertActive();
    };
    assertActive();
    let finish!: () => void;
    const work = new Promise<void>((resolve) => { finish = resolve; });
    this.#checkWork.add(work);
    let release: (() => void) | undefined;
    try {
      release = await this.#webhooks.acquire(claim?.signal);
      assertActive();
      const body = record(payload);
      if (!body) return;
      // The authenticated phone route uses this internal signal after a human message commits.
      // Retired: merge recovery no longer waits on a person's message.
      if (event === 'beeline:human-message') return;
      if (event === 'merge_group') {
        if (claim) await claim.assertOwned(this.database);
        await this.reconcileQueuedCorners();
        return;
      }
      const installationId = integer(record(body.installation)?.id);
      if (installationId === undefined) return;
      // Before any later return, so `new_permissions_accepted` drops stale tokens
      // even though this handler has no branch of its own for that action.
      if (event === 'installation' || event === 'installation_repositories') {
        this.invalidateInstallationRoomTokens(installationId);
      }
      const runClaimed = <T>(fn: (db: SqlDatabase) => Promise<T>) =>
        claim
          ? this.database.transaction(async (tx) => {
              await claim.assertOwned(tx);
              return fn(tx);
            })
          : fn(this.database);
      if (deliveryId) {
        const changed = await runClaimed((db) => fireRepositorySubscriptions(db, installationId, event, body, deliveryId));
        for (const roomId of new Set(changed)) this.onRoomChanged?.(roomId);
      }
      assertActive();
      if (['push', 'issues', 'pull_request', 'pull_request_review', 'check_run', 'check_suite', 'workflow_run', 'status'].includes(event)) {
        await this.processRepositoryEvent(event, body, installationId, claim);
        assertActive();
        await this.processCornerEvent(event, body, installationId, deliveryId, claim);
        assertActive();
        if (event === 'push') await this.processBaseBranchPush(body, installationId, claim);
        assertActive();
        if (event === 'push') {
          const iconRepository = await repositoryIconPushTarget(this.database, body);
          assertActive();
          if (iconRepository) {
            if (claim) await claim.assertOwned(this.database);
            await this.resolveRepositoryIcons([iconRepository]);
          }
        }
        assertActive();
        if (claim) await claim.assertOwned(this.database);
        await this.reconcileQueuedCorners();
        return;
      }
      // Only installation and repository lifecycle events change the catalog.
      // Other subscribed webhook types must not turn every delivery into a
      // full GitHub refresh and repository-change wake for every bound Room.
      if (event !== 'installation' && event !== 'installation_repositories' && event !== 'repository') return;
      if (event === 'installation' && body.action === 'deleted') {
        await runClaimed(async (db) => {
          await db.query(`UPDATE github_installations SET status='revoked',updated_at=now() WHERE installation_id=$1`, [installationId]);
          await db.query(`UPDATE github_repositories SET active=false,updated_at=now() WHERE installation_id=$1`, [installationId]);
        });
        return;
      }
      if (event === 'installation' && body.action === 'suspend') {
        await runClaimed((db) => db.query(
          `UPDATE github_installations SET status='suspended',updated_at=now() WHERE installation_id=$1 AND status<>'revoked'`,
          [installationId],
        ));
        return;
      }
      let owner = (
        await this.database.query<{ owner_id: string }>(
          `SELECT owner_id FROM github_installations WHERE installation_id=$1`,
          [installationId],
        )
      ).rows[0]?.owner_id;
      const senderId = !owner && event === 'installation' ? integer(record(body.sender)?.id) : undefined;
      if (senderId !== undefined)
        owner = (
          await this.database.query<{ identity_id: string }>(
            `SELECT identity_id FROM identity_external_links WHERE provider='${githubProviderKey}' AND subject=$1`,
            [String(senderId)],
          )
        ).rows[0]?.identity_id;
      if (!owner) return;
      assertActive();
      if (event === 'installation_repositories') {
        const removed = Array.isArray(body.repositories_removed) ? body.repositories_removed : [];
        const removedIds = removed.flatMap((entry) => {
          const id = integer(record(entry)?.id);
          return id !== undefined ? [id] : [];
        });
        if (removedIds.length) {
          await runClaimed((db) => db.query(
            `UPDATE github_repositories SET active=false,updated_at=now() WHERE installation_id=$1 AND repository_id=ANY($2::bigint[])`,
            [installationId, removedIds],
          ));
        }
      }
      assertActive();
      if (claim) await claim.assertOwned(this.database);
      await this.syncInstallation(owner, installationId);
    } finally {
      release?.();
      this.#checkWork.delete(work);
      finish();
    }
  }
/**
 * Retry GitHub's asynchronous mergeability calculation for open corner PRs,
 * and re-read a stored 'dirty' PR so a conflict that GitHub has since
 * cleared stops re-firing the merge-conflict wake. An addressed refresh also
 * checks previously clean verdicts: checks can finish after the base moves
 * without a pull-request webhook carrying the new conflict.
 */
refreshStaleMergeability(...a: Tail<typeof gitHubOperationsRefreshStaleMergeability>) { return gitHubOperationsRefreshStaleMergeability(this, ...a); }
reconcileQueuedCorners(...a: Tail<typeof gitHubOperationsReconcileQueuedCorners>) { return gitHubOperationsReconcileQueuedCorners(this, ...a); }
recordConfirmedCornerMerge(...a: Tail<typeof gitHubOperationsRecordConfirmedCornerMerge>) { return gitHubOperationsRecordConfirmedCornerMerge(this, ...a); }
processBaseBranchPush(...a: Tail<typeof gitHubOperationsProcessBaseBranchPush>) { return gitHubOperationsProcessBaseBranchPush(this, ...a); }
processRepositoryEvent(...a: Tail<typeof gitHubOperationsProcessRepositoryEvent>) { return gitHubOperationsProcessRepositoryEvent(this, ...a); }
processCornerEvent(...a: Tail<typeof gitHubOperationsProcessCornerEvent>) { return gitHubOperationsProcessCornerEvent(this, ...a); }
refreshCheckRollup(...args: Tail<typeof gitHubOperationsRefreshCheckRollup>) { return gitHubOperationsRefreshCheckRollup(this, ...args); }
lifecycle(...args: Tail<typeof gitHubOperationsLifecycle>) { return gitHubOperationsLifecycle(this, ...args); }
updateLifecycle(...args: Tail<typeof gitHubOperationsUpdateLifecycle>) { return gitHubOperationsUpdateLifecycle(this, ...args); }
systemNote(...args: Tail<typeof gitHubOperationsSystemNote>) { return gitHubOperationsSystemNote(this, ...args); }
mergeCorner(...args: Tail<typeof gitHubOperationsMergeCorner>) { return gitHubOperationsMergeCorner(this, ...args); }
/** One post-commit attempt; no persistent branch cleanup queue or retry. */
deleteCornerBranch(cornerId: string) { return gitHubOperationsDeleteCornerBranch(this, cornerId); }
syncInstallation(...args: Tail<typeof gitHubOperationsSyncInstallation>) { return gitHubOperationsSyncInstallation(this, ...args); }
/**
 * GET /user/installations is keyed to the OAuth lookup token's visibility:
 * user-owned installations always appear, but an unscoped OAuth token
 * generally cannot list ORGANIZATION installations. Production answered that
 * listing with HTTP 404. Treat 404 as unavailable (same as the install
 * callback), never as a throw that aborts refresh.
 */
listAdministeredInstallations(token: string) { return gitHubOperationsListAdministeredInstallations(this, token); }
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
userCanAdministerInstallation(...args: Tail<typeof gitHubOperationsUserCanAdministerInstallation>) { return gitHubOperationsUserCanAdministerInstallation(this, ...args); }
assertInstallationAccess(...args: Tail<typeof gitHubOperationsAssertInstallationAccess>) { return gitHubOperationsAssertInstallationAccess(this, ...args); }
userCredential(...args: Tail<typeof gitHubOperationsUserCredential>) { return gitHubOperationsUserCredential(this, ...args); }
rotateUserCredential(...args: Tail<typeof gitHubOperationsRotateUserCredential>) { return gitHubOperationsRotateUserCredential(this, ...args); }
storeRepository(...args: Tail<typeof gitHubOperationsStoreRepository>) { return gitHubOperationsStoreRepository(this, ...args); }

   seal(token: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), ciphertext]
      .map((value) => value.toString('base64url'))
      .join('.');
  }

   open(sealed: string) {
    const parts = sealed.split('.').map((value) => Buffer.from(value, 'base64url'));
    if (parts.length !== 3 || parts[0]!.length !== 12 || parts[1]!.length !== 16)
      throw new Error('stored GitHub token is invalid');
    const decipher = createDecipheriv('aes-256-gcm', this.#key, parts[0]!);
    decipher.setAuthTag(parts[1]!);
    return Buffer.concat([decipher.update(parts[2]!), decipher.final()]).toString('utf8');
  }
}



export type Input<Name extends keyof PhoneOperationMap> = PhoneOperationMap[Name]['input'];


export type GitHubRecord = Record<string, unknown>;


export function record(value: unknown): GitHubRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as GitHubRecord)
    : undefined;
}


export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}


export function integer(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}


export function githubUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'github.com' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}


export function repositoryName(body: GitHubRecord): string | undefined {
  return text(record(body.repository)?.full_name);
}


export function branchForEvent(event: string, body: GitHubRecord): string | undefined {
  if (event === 'push') {
    const ref = text(body.ref);
    return ref?.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : undefined;
  }
  if (event === 'pull_request' || event === 'pull_request_review') return text(record(record(body.pull_request)?.head)?.ref);
  if (event === 'check_run') return text(record(record(body.check_run)?.check_suite)?.head_branch);
  if (event === 'check_suite') return text(record(body.check_suite)?.head_branch);
  if (event === 'workflow_run') return text(record(body.workflow_run)?.head_branch);
  if (event === 'status') {
    const branches = Array.isArray(body.branches) ? body.branches : [];
    return branches.map((value) => text(record(value)?.name)).find(Boolean);
  }
  return undefined;
}


export function checksResult(event: string, body: GitHubRecord): 'passed' | 'failed' | undefined {
  let value: string | undefined;
  if (event === 'check_run') {
    const run = record(body.check_run);
    // GitHub can leave status in_progress after a run has a conclusion and finish time.
    if (body.action !== 'completed' && run?.status !== 'completed' && !run?.completed_at) return undefined;
    value = text(run?.conclusion);
  } else if (event === 'check_suite') {
    const suite = record(body.check_suite);
    if (body.action !== 'completed' && suite?.status !== 'completed') return undefined;
    value = text(suite?.conclusion);
  } else if (event === 'status') {
    value = text(body.state);
  }
  if (value === 'success' || value === 'neutral' || value === 'skipped') return 'passed';
  if (value && value !== 'pending') return 'failed';
  return undefined;
}


export function checkFact(event: string, body: GitHubRecord) {
  const details = (conclusion?: string, url?: string, headSha?: string) => ({
    ...(conclusion ? { conclusion } : {}),
    ...(url ? { url } : {}),
    ...(headSha ? { headSha } : {}),
  });
  if (event === 'workflow_run' && body.action === 'completed') {
    const run = record(body.workflow_run);
    // Completion is a refresh signal; only the head's rollup supplies a verdict.
    return { name: 'Pull request checks', status: 'pending' as const, ...details(undefined, undefined, text(run?.head_sha)) };
  }
  if (event === 'check_run') {
    const run = record(body.check_run);
    return {
      name: text(run?.name) ?? `Check run ${integer(run?.id) ?? ''}`.trim(),
      status: checksResult(event, body) ?? (body.action === 'completed' || run?.status === 'completed' ? 'failed' : 'pending'),
      ...details(text(run?.conclusion), text(run?.html_url), text(run?.head_sha) ?? text(record(run?.check_suite)?.head_sha)),
    } as const;
  }
  if (event === 'check_suite') {
    const suite = record(body.check_suite);
    const completed = body.action === 'completed' || suite?.status === 'completed';
    const appName = text(record(suite?.app)?.name);
    const headSha = text(suite?.head_sha);
    const repository = repositoryName(body);
    // check_suite.url is a GitHub API endpoint, not a page a person can use.
    const browserUrl =
      githubUrl(suite?.html_url) ??
      (repository && /^[^/]+\/[^/]+$/.test(repository) && headSha && /^[a-f0-9]{40}$/i.test(headSha)
        ? `https://github.com/${repository}/commit/${headSha}/checks`
        : undefined);
    return {
      name: appName ? `${appName} check suite` : `Check suite ${integer(suite?.id) ?? ''}`.trim(),
      status: completed ? (checksResult(event, body) === 'passed' ? 'passed' : 'failed') : 'pending',
      ...details(text(suite?.conclusion), browserUrl, headSha),
    } as const;
  }
  if (event === 'status') {
    const result = checksResult(event, body);
    return {
      name: text(body.context) ?? 'Commit status',
      status: result === 'passed' ? 'passed' : result === 'failed' ? 'failed' : 'pending',
      ...details(text(body.description), text(body.target_url), text(body.sha)),
    } as const;
  }
  return undefined;
}


export interface CornerWebhookTarget {
  corner_id: string;
  parent_id: string;
  author_id: string;
  corner_name: string;
  summary: string;
  repository_id: string;
  installation_id: string;
}


export function jobErrorLines(log: string): string {
  const lines = log.split(/\r?\n/);
  const picked = new Set<number>();
  for (let i = 0, errors = 0; i < lines.length && errors < 3; i++) {
    if (!/##\[error\]/i.test(lines[i]!)) continue;
    errors++;
    for (let j = Math.max(0, i - 3); j <= i; j++) picked.add(j);
  }
  return [...picked].map(i => lines[i]!.slice(0, 300)).join('\n').slice(0, 1_500);
}


export function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// One conflict wake per pull-request head. The base is deliberately absent:
// every new commit on main moved it, so a stale 'dirty' verdict produced a
// fresh key and a fresh wake for an unchanged head.
export function mergeConflictKey(number: number, headSha: string): string {
  return `merge-conflict:${number}:${headSha}`;
}

export function challenge(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}


const WEBHOOK_CHECK_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;

export function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const clock = new OwnerScheduleClock(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    });
    const onAbort = () => {
      clock.stop();
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    clock.arm(ms);
  });
}


/**
 * GitHub fixes an installation token's permissions at mint time. A mint notes
 * the epoch when its expiry is read; a cache write after an installation
 * webhook is ignored. That check stays on the token map: repository onboarding
 * hashes `roomToken`'s returned expressions. Pending-map cleanup drops only
 * the mint that started it, so an older mint cannot erase its replacement.
 */
export const installationTokenEpoch = new Map<number, number>();

export let installationTokenStamp: number | undefined;

export const wrappedInstallationTokens = new WeakSet<object>();


export function bumpInstallationTokenEpoch(installationId: number): void {
  installationTokenEpoch.set(installationId, (installationTokenEpoch.get(installationId) ?? 0) + 1);
}


export function installationTokenEpochNow(installationId: number): number {
  return installationTokenEpoch.get(installationId) ?? 0;
}


export function wrapInstallationTokenMint(app: GitHubAppClient): void {
  const current = app.installationToken;
  if (typeof current !== 'function' || wrappedInstallationTokens.has(current)) return;
  const wrapped = new Proxy(current, {
    apply(target, thisArg, args: unknown[]) {
      const installationId = typeof args[0] === 'number' ? args[0] : Number(args[0]);
      const epoch = installationTokenEpochNow(installationId);
      const result = Reflect.apply(target, thisArg, args) as Promise<{ expiresAt?: string | number }>;
      return Promise.resolve(result).then((value) => {
        if (!value || typeof value !== 'object') return value;
        const expiresAt = value.expiresAt;
        return {
          ...value,
          get expiresAt() {
            installationTokenStamp = epoch;
            return expiresAt;
          },
        };
      });
    },
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  wrappedInstallationTokens.add(wrapped);
  app.installationToken = wrapped as GitHubAppClient['installationToken'];
}


/** What one `landCornerOutcome` call did on GitHub. */
export type LandCornerOutcome =
  | { readonly status: 'not-attempted' }
  | { readonly status: 'started' }
  | { readonly status: 'queued' }
  | { readonly status: 'refused'; readonly reason: string };
