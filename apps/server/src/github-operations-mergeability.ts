import { systemMessage } from '@beeline/api-contract/system-message-catalog';
import type { CornerLifecycleView } from '@beeline/api-contract/phone';
import { queueCornerMergeConflict } from './agent-command.js';
import { GitHubAppClient, GitHubHttpError, transientGitHubError } from './auth/github.js';
import { lockCornerLifecycle } from './corner-lifecycle.js';
import { cornerOwnerSql } from './corner-worker.js';
import { GitHubOperations, hash, mergeConflictKey, sleepAbortable } from './github-operations.js';
import type { GitHubWebhookClaim } from './github-webhook-claim.js';
import { GITHUB_SUBJECT, systemLine } from './system-line.js';

const MERGEABILITY_FOLLOW_UP_DELAYS_MS = [3_000, 10_000, 25_000] as const;

type MergeabilityProbeOutcome = 'resolved' | 'unknown' | 'rate-limited' | 'transient-error' | 'error' | 'missing' | 'aborted';

export type ExpectedMergeabilityTarget = { number: number; headSha: string; baseSha: string | null };

export type MergeabilityFollowUpInput = { cornerId: string; number: number; headSha: string; baseSha: string | null };

/** A dirty verdict is already contained when the merge base is the current base tip. */
export function headContainsCurrentMain(mergeability: string | undefined, mergeBase: string | undefined, mainHead: string | undefined): boolean {
  return mergeability === 'dirty' && Boolean(mergeBase && mainHead && mergeBase === mainHead);
}

function comparedMergeBase(compared: unknown): string | undefined {
  if (!compared || typeof compared !== 'object') return undefined;
  const base = (compared as { merge_base_commit?: { sha?: unknown } }).merge_base_commit;
  return typeof base?.sha === 'string' ? base.sha : undefined;
}

function targetKey(target: ExpectedMergeabilityTarget): string {
  return `${target.number}:${target.headSha}:${target.baseSha ?? ''}`;
}

/** Tracks bounded per-corner mergeability follow-up probes and fences cancellation by PR tuple. */
export class MergeabilityFollowUpTracker {
  readonly #entries = new Map<string, { key: string; abort: AbortController; work?: Promise<void> }>();

  stopAll(): void {
    for (const entry of this.#entries.values()) entry.abort.abort();
    this.#entries.clear();
  }

  cancel(cornerId: string, expected?: ExpectedMergeabilityTarget): void {
    const entry = this.#entries.get(cornerId);
    if (!entry) return;
    if (expected && entry.key !== targetKey(expected)) return;
    this.#entries.delete(cornerId);
    entry.abort.abort();
  }

  schedule(ctx: GitHubOperations, input: MergeabilityFollowUpInput, stopSignal: AbortSignal): void {
    const key = targetKey(input);
    const existing = this.#entries.get(input.cornerId);
    if (existing?.key === key) return;
    existing?.abort.abort();
    const abort = new AbortController();
    const onStop = () => abort.abort();
    stopSignal.addEventListener('abort', onStop, { once: true });
    const entry: { key: string; abort: AbortController; work?: Promise<void> } = { key, abort };
    this.#entries.set(input.cornerId, entry);
    entry.work = ctx.ownCheckWork(() => gitHubOperationsRunMergeabilityFollowUp(ctx, input, abort.signal))
      .catch((error) => {
        if (!stopSignal.aborted && !abort.signal.aborted) {
          console.error(
            `[server] mergeability follow-up failed for thread ${input.cornerId}:`,
            error instanceof Error ? error.message : String(error),
          );
        }
      })
      .finally(() => {
        stopSignal.removeEventListener('abort', onStop);
        if (this.#entries.get(input.cornerId) === entry) this.#entries.delete(input.cornerId);
      });
  }
}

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
export async function gitHubOperationsRefreshStaleMergeability(
  ctx: GitHubOperations,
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
async function gitHubOperationsRunMergeabilityFollowUp(
  ctx: GitHubOperations,
  input: MergeabilityFollowUpInput,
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
