import { GitHubAppClient, GitHubHttpError } from './github.js';

export type GitHubCodeOwnerReview =
  | { readonly status: 'not-required' }
  | { readonly status: 'approved' }
  | { readonly status: 'required'; readonly reviewers: readonly string[] }
  | { readonly status: 'unknown' };

const CODE_OWNER_REVIEW_QUERY = `query PullRequestCodeOwnerReview($owner:String!,$name:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      headRefOid
      reviewDecision
      reviewRequests(first:100,after:$after){
        pageInfo{hasNextPage endCursor}
        nodes{
          asCodeOwner
          requestedReviewer{
            __typename
            ... on User{login}
            ... on Team{combinedSlug slug}
            ... on Bot{login}
          }
        }
      }
      latestOpinionatedReviews(first:100){
        nodes{
          state
          author{login}
        }
      }
    }
  }
}`;

function uniqueHandles(items: readonly (string | undefined)[]): string[] {
  return [...new Set(items.filter((value): value is string => Boolean(value)))];
}

function formatReviewer(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entry = raw as { __typename?: unknown; login?: unknown; combinedSlug?: unknown; slug?: unknown };
  const handle =
    entry.__typename === 'Team'
      ? (typeof entry.combinedSlug === 'string' && entry.combinedSlug) ||
        (typeof entry.slug === 'string' && entry.slug) ||
        ''
      : typeof entry.login === 'string'
        ? entry.login
        : '';
  return handle ? `@${handle}` : undefined;
}

async function baseBranchRequiresCodeOwnerReviews(
  app: GitHubAppClient,
  accessToken: string,
  fullName: string,
  baseBranch: string,
): Promise<boolean> {
  try {
    const protection = await app.readRepositoryJson(
      accessToken,
      fullName,
      `branches/${encodeURIComponent(baseBranch)}/protection/required_pull_request_reviews`,
    );
    return protection.require_code_owner_reviews === true;
  } catch (error) {
    if (error instanceof GitHubHttpError && error.status === 404) return false;
    if (
      error instanceof GitHubHttpError &&
      error.status === 403 &&
      (error.message.includes('Upgrade to GitHub Pro') ||
        error.message.includes('make this repository public'))
    ) {
      return false;
    }
    throw error;
  }
}

async function readPullRequestCodeOwnerReview(
  app: GitHubAppClient,
  accessToken: string,
  fullName: string,
  number: number,
  expectedHeadSha: string,
  baseBranch?: string,
): Promise<GitHubCodeOwnerReview> {
  const [owner, name] = fullName.split('/');
  if (!owner || !name || !Number.isSafeInteger(number) || number <= 0 || !/^[a-f0-9]{40,64}$/i.test(expectedHeadSha)) {
    throw new Error('invalid GitHub pull request code-owner review target');
  }
  const readPage = async (after?: string) => {
    const data = await app.queueGraphql(
      accessToken,
      CODE_OWNER_REVIEW_QUERY,
      { owner, name, number, after },
      'GitHub pull request code-owner review',
    );
    const pr = (data.repository as { pullRequest?: Record<string, unknown> | null } | undefined)?.pullRequest;
    if (!pr || typeof pr !== 'object' || pr.headRefOid !== expectedHeadSha) {
      throw new Error('GitHub pull request code-owner review head mismatch');
    }
    return pr;
  };
  const first = await readPage();
  const decision = first.reviewDecision;
  if (decision === null) return { status: 'not-required' };
  if (decision === 'APPROVED') return { status: 'approved' };
  if (decision !== 'REVIEW_REQUIRED' && decision !== 'CHANGES_REQUESTED') {
    throw new Error('GitHub pull request reviewDecision is invalid');
  }
  type RequestPage = { pageInfo?: { hasNextPage?: unknown; endCursor?: unknown }; nodes?: unknown };
  let page = first.reviewRequests as RequestPage | undefined;
  if (!Array.isArray(page?.nodes)) throw new Error('GitHub pull request review requests are invalid');
  const nodes: unknown[] = [...page.nodes];
  const cursors = new Set<string>();
  while (page.pageInfo?.hasNextPage === true) {
    const after = page.pageInfo.endCursor;
    if (typeof after !== 'string' || !after || cursors.has(after)) {
      throw new Error('GitHub pull request review requests are incomplete');
    }
    cursors.add(after);
    page = (await readPage(after)).reviewRequests as RequestPage | undefined;
    if (!Array.isArray(page?.nodes) || !page.nodes.length) {
      throw new Error('GitHub pull request review requests are incomplete');
    }
    nodes.push(...page.nodes);
  }
  const reviewers = uniqueHandles(
    nodes.map((raw) => {
      const node = raw && typeof raw === 'object' ? (raw as { asCodeOwner?: unknown; requestedReviewer?: unknown }) : undefined;
      return node?.asCodeOwner === true ? formatReviewer(node.requestedReviewer) : undefined;
    }),
  );
  if (reviewers.length > 0) return { status: 'required', reviewers };
  if (baseBranch && (await baseBranchRequiresCodeOwnerReviews(app, accessToken, fullName, baseBranch))) {
    const reviews = (first.latestOpinionatedReviews as { nodes?: unknown } | undefined)?.nodes;
    const requestedChanges =
      decision === 'CHANGES_REQUESTED' && Array.isArray(reviews)
        ? uniqueHandles(
            reviews.map((raw) => {
              const node = raw && typeof raw === 'object'
                ? (raw as { state?: unknown; author?: { login?: unknown } | null })
                : undefined;
              return node?.state === 'CHANGES_REQUESTED' && typeof node.author?.login === 'string' && node.author.login
                ? `@${node.author.login}`
                : undefined;
            }),
          )
        : [];
    return { status: 'required', reviewers: requestedChanges };
  }
  return { status: 'not-required' };
}

/** Read live GitHub code-owner review state for one PR head; fails closed as 'unknown'. */
export async function readLiveCodeOwnerReview(
  app: GitHubAppClient,
  accessToken: string,
  repository: string,
  number: number,
  pr: { headSha: string; merged: boolean; state?: string },
  baseBranch: string | undefined,
  cornerId: string,
): Promise<GitHubCodeOwnerReview> {
  if (pr.merged || pr.state === 'closed') return { status: 'not-required' };
  try {
    return await readPullRequestCodeOwnerReview(app, accessToken, repository, number, pr.headSha, baseBranch);
  } catch (error) {
    console.error(
      `[server] thread ${cornerId} GitHub code-owner review read failed:`,
      error instanceof Error ? error.message : String(error),
    );
    return { status: 'unknown' };
  }
}
