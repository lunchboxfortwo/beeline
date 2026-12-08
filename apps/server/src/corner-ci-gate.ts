import { GitHubAppClient, GitHubHttpError, nonBlockingCheckStates, type GitHubCheckRollup } from './auth/github.js';
import type { CornerLifecycleView } from '@beeline/api-contract/phone';
import type { CornerCheckSummary } from './corner-machine.js';

/** A null verdict clears the required-check override. */
export type CornerCiGate = { headSha: string; checks: 'passing' | 'pending' | 'failing' | null; required?: true };

export function cachedZeroCheckSource(lifecycle: CornerLifecycleView): CornerCheckSummary['zeroCheckSource'] {
  const summary: CornerCheckSummary | undefined = lifecycle.checksSummary;
  if (lifecycle.checks !== 'passing' || summary?.total !== 0) return undefined;
  // Older passing empty summaries came from worker completion.
  return summary.zeroCheckSource ?? 'worker-completion';
}

export function zeroCheckSource(rollup: GitHubCheckRollup, lifecycle?: CornerLifecycleView): CornerCheckSummary['zeroCheckSource'] {
  if (rollup.total !== 0 || rollup.pendingRegistrations) return undefined;
  if (rollup.state === 'passed' && rollup.required?.length === 0) return 'workflow-count';
  if (rollup.state === 'pending' && lifecycle && cachedZeroCheckSource(lifecycle) === 'worker-completion')
    return 'worker-completion';
  return undefined;
}

/**
 * Required checks override the whole-rollup verdict when the base names any.
 */
export function ciGateChecks(rollup: GitHubCheckRollup): GitHubCheckRollup['state'] {
  const required = rollup.required;
  if (!required?.length) return rollup.state;
  const passed = rollup.passedContexts ??
    rollup.checks.filter((check) => nonBlockingCheckStates.includes(check.status)).map((check) => ({ name: check.name, appId: null }));
  let pending = false;
  for (const check of required) {
    if (passed.some((item) => item.name === check.name && (check.appId === null || item.appId === check.appId)))
      continue;
    if (rollup.checks.some((item) => item.name === check.name && item.status === 'failed')) return 'failed';
    pending = true;
  }
  return pending ? 'pending' : 'passed';
}

/** The stored gate for a rollup read with its base branch; none otherwise. */
export function cornerCiGate(rollup: GitHubCheckRollup, headSha: string): CornerCiGate | undefined {
  if (!rollup.required) return undefined;
  if (!rollup.required.length) return { headSha, checks: null };
  const checks = ciGateChecks(rollup);
  return { headSha, required: true, checks: checks === 'passed' ? 'passing' : checks === 'failed' ? 'failing' : 'pending' };
}

export function storedCornerCiGate(
  lifecycle: CornerLifecycleView | undefined,
  headSha: string | undefined,
) {
  const gate = (lifecycle as { ciGate?: CornerCiGate } | undefined)?.ciGate;
  return gate?.headSha === headSha ? gate : undefined;
}

export function cornerGateChecks(
  lifecycle: CornerLifecycleView | undefined,
  headSha: string | undefined,
  purpose: 'merge' | 'review' = 'merge',
): CornerLifecycleView['checks'] | undefined {
  const gate = storedCornerCiGate(lifecycle, headSha);
  return (gate?.required ? gate.checks : undefined) ?? (purpose === 'review'
    ? lifecycle?.checksSummary?.status ?? lifecycle?.checks
    : lifecycle?.checks ?? lifecycle?.checksSummary?.status);
}

/** Review follows the head's gate once branch protection has been read. */
export function cornerReviewChecksSql(lifecycle: string): string {
  return `COALESCE(CASE WHEN ${lifecycle}->'ciGate'->>'headSha'=${lifecycle}->'pr'->>'headSha'
    AND ${lifecycle}->'ciGate'->>'required'='true' THEN ${lifecycle}->'ciGate'->>'checks'
    END,${lifecycle}->'checksSummary'->>'status',${lifecycle}->>'checks')`;
}

export type GitHubCodeOwnerReview =
  | { readonly status: 'not-required' | 'approved' }
  | { readonly status: 'unknown' }
  | { readonly status: 'required'; readonly reviewers: readonly string[] };

const CODE_OWNER_REVIEW_QUERY = `query PullRequestCodeOwnerReview($owner:String!,$name:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      headRefOid reviewDecision
      reviewRequests(first:100,after:$after){
        pageInfo{hasNextPage endCursor}
        nodes{asCodeOwner requestedReviewer{__typename ... on User{login} ... on Team{combinedSlug slug} ... on Bot{login}}}
      }
      latestOpinionatedReviews(first:100){nodes{state author{login}}}
    }
  }
}`;

type ReviewGraphPr = {
  headRefOid?: string;
  reviewDecision?: string | null;
  reviewRequests?: {
    pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
    nodes?: { asCodeOwner?: boolean; requestedReviewer?: { __typename?: string; login?: string; combinedSlug?: string; slug?: string } | null }[];
  };
  latestOpinionatedReviews?: { nodes?: { state?: string; author?: { login?: string } | null }[] };
};

/** Read live GitHub code-owner review state for one PR head; fails closed as 'unknown'. */
export async function readLiveCodeOwnerReview(
  app: GitHubAppClient,
  token: string,
  fullName: string,
  number: number,
  pr: { headSha: string; merged: boolean; state?: string },
  baseBranch: string | undefined,
  cornerId: string,
): Promise<GitHubCodeOwnerReview> {
  if (pr.merged || pr.state === 'closed') return { status: 'not-required' };
  try {
    const [owner, name] = fullName.split('/');
    if (!owner || !name || !Number.isSafeInteger(number) || number <= 0 || !/^[a-f0-9]{40,64}$/i.test(pr.headSha))
      throw new Error('invalid code-owner review target');
    const readPage = async (after?: string): Promise<ReviewGraphPr> => {
      const data = await app.queueGraphql(token, CODE_OWNER_REVIEW_QUERY, { owner, name, number, after }, 'GitHub pull request code-owner review');
      const live = (data.repository as { pullRequest?: ReviewGraphPr | null } | undefined)?.pullRequest;
      if (!live || live.headRefOid !== pr.headSha) throw new Error('code-owner review head mismatch');
      return live;
    };
    const first = await readPage();
    const decision = first.reviewDecision;
    if (decision === null) return { status: 'not-required' };
    if (decision === 'APPROVED') return { status: 'approved' };
    if (decision !== 'REVIEW_REQUIRED' && decision !== 'CHANGES_REQUESTED') throw new Error('invalid reviewDecision');
    let page = first.reviewRequests;
    if (!Array.isArray(page?.nodes)) throw new Error('invalid reviewRequests');
    const nodes = [...page.nodes];
    const cursors = new Set<string>();
    while (page.pageInfo?.hasNextPage) {
      const after: string | null | undefined = page.pageInfo.endCursor;
      if (!after || cursors.has(after)) throw new Error('incomplete reviewRequests');
      cursors.add(after);
      page = (await readPage(after)).reviewRequests;
      if (!Array.isArray(page?.nodes) || !page.nodes.length) throw new Error('incomplete reviewRequests');
      nodes.push(...page.nodes);
    }
    const reviewers = [...new Set(nodes.flatMap((n) => {
      const r = n?.asCodeOwner ? n.requestedReviewer : undefined;
      const h = r?.__typename === 'Team' ? (r.combinedSlug || r.slug) : r?.login;
      return h ? [`@${h}`] : [];
    }))];
    if (reviewers.length) return { status: 'required', reviewers };
    if (!baseBranch) return { status: 'not-required' };
    try {
      const protection = await app.readRepositoryJson(token, fullName, `branches/${encodeURIComponent(baseBranch)}/protection/required_pull_request_reviews`);
      if (protection.require_code_owner_reviews !== true) return { status: 'not-required' };
    } catch (error) {
      if (error instanceof GitHubHttpError && (error.status === 404 || (error.status === 403 &&
        /Upgrade to GitHub Pro|make this repository public/.test(error.message)))) return { status: 'not-required' };
      throw error;
    }
    const requestedChanges = decision === 'CHANGES_REQUESTED' && Array.isArray(first.latestOpinionatedReviews?.nodes)
      ? [...new Set(first.latestOpinionatedReviews.nodes.flatMap((n) =>
          n?.state === 'CHANGES_REQUESTED' && n.author?.login ? [`@${n.author.login}`] : []))]
      : [];
    return { status: 'required', reviewers: requestedChanges };
  } catch (error) {
    console.error(`[server] thread ${cornerId} GitHub code-owner review read failed:`, error instanceof Error ? error.message : String(error));
    return { status: 'unknown' };
  }
}
