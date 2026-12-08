import type { GitHubAppClient, GitHubCheckRollup } from './auth/github.js';
import { nonBlockingCheckStates } from './auth/github.js';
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

const CODE_OWNER_REVIEW_QUERY = `query PullRequestCodeOwnerReview($owner:String!,$name:String!,$number:Int!,$reqAfter:String,$ruleAfter:String,$revAfter:String,$fileAfter:String,$gh:String!,$root:String!,$docs:String!){
  repository(owner:$owner,name:$name){
    gh:object(expression:$gh){__typename ... on Blob{text isBinary}}
    root:object(expression:$root){__typename ... on Blob{text isBinary}}
    docs:object(expression:$docs){__typename ... on Blob{text isBinary}}
    pullRequest(number:$number){
      headRefOid baseRefName reviewDecision author{login}
      baseRef{
        target{oid}
        refUpdateRule{requiresCodeOwnerReviews}
        branchProtectionRule{requiresCodeOwnerReviews}
        rules(first:100,after:$ruleAfter){pageInfo{hasNextPage endCursor} nodes{type parameters{... on PullRequestParameters{requireCodeOwnerReview}}}}
      }
      reviewRequests(first:100,after:$reqAfter){
        pageInfo{hasNextPage endCursor}
        nodes{asCodeOwner requestedReviewer{__typename ... on User{login} ... on Team{combinedSlug slug} ... on Bot{login}}}
      }
      latestOpinionatedReviews(first:100,after:$revAfter){
        pageInfo{hasNextPage endCursor}
        nodes{state author{login} onBehalfOf(first:100){pageInfo{hasNextPage} nodes{combinedSlug slug}}}
      }
      files(first:100,after:$fileAfter){totalCount pageInfo{hasNextPage endCursor} nodes{path changeType}}
    }
  }
}`;

type Page<T> = { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }; nodes?: T[] };
type Slug = { combinedSlug?: string; slug?: string };
type BlobObj = { __typename?: string; text?: string | null; isBinary?: boolean } | null;
type GraphPr = {
  headRefOid?: string; baseRefName?: string; reviewDecision?: string | null; author?: { login?: string } | null;
  baseRef?: {
    target?: { oid?: string } | null;
    refUpdateRule?: { requiresCodeOwnerReviews?: boolean } | null;
    branchProtectionRule?: { requiresCodeOwnerReviews?: boolean } | null;
    rules?: Page<{ type?: string; parameters?: { requireCodeOwnerReview?: boolean } | null }>;
  } | null;
  reviewRequests?: Page<{ asCodeOwner?: boolean; requestedReviewer?: ({ __typename?: string; login?: string } & Slug) | null }>;
  latestOpinionatedReviews?: Page<{ state?: string; author?: { login?: string } | null; onBehalfOf?: Page<Slug> }>;
  files?: Page<{ path?: string; changeType?: string }> & { totalCount?: number };
};
type ReviewGraphRepo = { gh?: BlobObj; root?: BlobObj; docs?: BlobObj; pullRequest?: GraphPr | null };
const SHA_RE = /^[a-f0-9]{40,64}$/i;

function fail(m: string): never { throw new Error(m); }

async function readPages<T>(first: Page<T> | undefined, next: (after: string) => Promise<Page<T> | undefined>): Promise<T[]> {
  if (!Array.isArray(first?.nodes)) fail('invalid code-owner review page');
  const out = [...first.nodes];
  const seen = new Set<string>();
  for (let p = first; p.pageInfo?.hasNextPage;) {
    const after = p.pageInfo.endCursor;
    if (!after || seen.has(after)) fail('incomplete code-owner review page');
    seen.add(after);
    p = (await next(after))!;
    if (!Array.isArray(p?.nodes) || !p.nodes.length) fail('incomplete code-owner review page');
    out.push(...p.nodes);
  }
  return out;
}

function codeOwnerRegex(raw: string): RegExp {
  const s = raw.replace(/\\ /g, ' ');
  const dir = s.endsWith('/');
  const t = dir ? s.slice(0, -1) : s;
  const b = t.startsWith('/') ? t.slice(1) : t;
  if (!dir && b === '*') return /^.+$/;
  const expr = b.replace(/\/\*\*\/|^\*\*\/|\/\*\*$|\*\*|\*|\?|[.+^$()|[\]{}\\]/g, (m) =>
    m === '/**/' ? '/(?:.+/)?' : m === '**/' ? '(?:.+/)?' : m === '/**' ? '/.+' :
    m === '**' ? '.*' : m === '*' ? '[^/]*' : m === '?' ? '[^/]' : `\\${m}`);
  return new RegExp(`${t.includes('/') ? '^' : '(?:^|/)'}${expr}${dir ? '/' : b.endsWith('/**') || /\*[^/]*$/.test(b) ? '$' : '(?:/|$)'}`);
}

/** Read live GitHub code-owner review state for one PR head; fails closed as 'unknown'. */
export async function readLiveCodeOwnerReview(
  app: GitHubAppClient, token: string, fullName: string, number: number,
  pr: { headSha: string; baseSha?: string; merged: boolean; state?: string }, baseBranch: string | undefined, cornerId: string,
): Promise<GitHubCodeOwnerReview> {
  if (pr.merged || pr.state === 'closed') return { status: 'not-required' };
  try {
    const [owner, name] = fullName.split('/');
    if (!owner || !name || !Number.isSafeInteger(number) || number <= 0 || !SHA_RE.test(pr.headSha))
      fail('invalid code-owner review target');
    const readRepo = async (commit: string, extra?: Record<string, string>): Promise<ReviewGraphRepo> => {
      const p = commit ? `${commit}:` : '';
      const data = await app.queueGraphql(token, CODE_OWNER_REVIEW_QUERY, {
        owner, name, number, gh: p && `${p}.github/CODEOWNERS`, root: p && `${p}CODEOWNERS`, docs: p && `${p}docs/CODEOWNERS`, ...extra,
      }, 'GitHub pull request code-owner review');
      const repo = data.repository as ReviewGraphRepo | undefined;
      if (!repo?.pullRequest || repo.pullRequest.headRefOid !== pr.headSha) fail('code-owner review head mismatch');
      return repo;
    };
    const initialCommit = pr.baseSha && SHA_RE.test(pr.baseSha) ? pr.baseSha : '';
    let repo = await readRepo(initialCommit);
    let live = repo.pullRequest!;
    const decision = live.reviewDecision;
    const base = live.baseRef;
    const lo = (s: string) => s.toLowerCase();
    if (decision !== null && (!decision || !['APPROVED', 'REVIEW_REQUIRED', 'CHANGES_REQUESTED'].includes(decision)))
      fail('invalid reviewDecision');
    if (baseBranch && live.baseRefName && live.baseRefName !== baseBranch) fail('code-owner review base mismatch');
    if (!base) fail('missing baseRef policy');
    const all = <T>(first: Page<T> | undefined, k: string, pick: (x: GraphPr) => Page<T> | undefined, commit = initialCommit) =>
      readPages(first, async (a) => pick((await readRepo(commit, { [k]: a })).pullRequest!));
    const ruleNodes = await all(base.rules, 'ruleAfter', (x) => x.baseRef?.rules);
    const classicRequired = base.branchProtectionRule?.requiresCodeOwnerReviews === true || base.refUpdateRule?.requiresCodeOwnerReviews === true;
    const rulesetRequired = ruleNodes.some((r) => r?.type === 'PULL_REQUEST' && r.parameters?.requireCodeOwnerReview === true);
    if (!classicRequired && !rulesetRequired) return { status: 'not-required' };

    const baseOid = base.target?.oid;
    if (!baseOid || !SHA_RE.test(baseOid)) fail('missing base commit');
    if (initialCommit !== baseOid) {
      repo = await readRepo(baseOid);
      live = repo.pullRequest!;
      if (live.baseRef?.target?.oid !== baseOid) fail('base commit moved');
    }
    const [requestNodes, reviewNodes, fileNodes] = await Promise.all([
      all(live.reviewRequests, 'reqAfter', (x) => x.reviewRequests, baseOid),
      all(live.latestOpinionatedReviews, 'revAfter', (x) => x.latestOpinionatedReviews, baseOid),
      all(live.files, 'fileAfter', (x) => x.files, baseOid),
    ]);
    if (typeof live.files?.totalCount === 'number' && fileNodes.length < live.files.totalCount) fail('truncated pull request files');

    let unknownPending = false;
    const pending = new Map<string, string>();
    for (const n of requestNodes) {
      if (!n?.asCodeOwner) continue;
      const r = n.requestedReviewer;
      const h = r?.__typename === 'Team' ? (r.combinedSlug || r.slug) : r?.login;
      if (!h) unknownPending = true;
      else if (!pending.has(lo(`@${h}`))) pending.set(lo(`@${h}`), `@${h}`);
    }

    // Keep latest-push approval separate from code-owner approval: GitHub itself
    // marks stale reviews DISMISSED when dismiss_stale_reviews is enabled.
    const approvedHandles = new Set<string>();
    let approvedReviews = 0;
    for (const r of reviewNodes) {
      if (r?.state !== 'APPROVED') continue;
      if (r.onBehalfOf?.pageInfo?.hasNextPage) fail('incomplete review onBehalfOf');
      approvedReviews++;
      if (r.author?.login) approvedHandles.add(lo(`@${r.author.login}`));
      for (const t of r.onBehalfOf?.nodes ?? []) {
        const s = t?.combinedSlug || t?.slug;
        if (s) approvedHandles.add(lo(`@${s}`));
      }
    }

    if (!['gh', 'root', 'docs'].every((k) => k in repo)) fail('missing CODEOWNERS evidence');
    const active = ([['.github/CODEOWNERS', repo.gh], ['CODEOWNERS', repo.root], ['docs/CODEOWNERS', repo.docs]] as const)
      .find(([, o]) => o && o.__typename !== 'Tree');
    if (!active) return pending.size || unknownPending ? { status: 'unknown' } : { status: 'not-required' };
    const [activePath, blob] = active;
    if (!blob || blob.isBinary || typeof blob.text !== 'string') fail('unreadable CODEOWNERS');

    const validation = await app.readRepositoryJson(token, fullName, `codeowners/errors?ref=${baseOid}`);
    if (!Array.isArray(validation.errors)) fail('invalid CODEOWNERS validation');

    const rawLines = blob.text.split(/\r?\n/);
    const byLine = new Map<number, { re: RegExp; tokens: { text: string; start: number; end: number }[] }>();
    const skipped = new Set<number>();
    rawLines.forEach((raw, idx) => {
      const m = /^(\s*)((?:\\ |[^\s#])+)(.*)$/.exec(raw);
      if (!m || m[2]![0] === '#') return;
      if (m[2]![0] === '!') {
        skipped.add(idx + 1);
        return;
      }
      const offset = m[1]!.length + m[2]!.length;
      const tokens: { text: string; start: number; end: number }[] = [];
      for (const tm of m[3]!.matchAll(/\S+/g)) {
        if (tm[0][0] === '#') break;
        const start = offset + tm.index + 1;
        tokens.push({ text: tm[0], start, end: start + tm[0].length - 1 });
      }
      byLine.set(idx + 1, { re: codeOwnerRegex(m[2]!), tokens });
    });
    for (const rawErr of validation.errors) {
      const { line, column, kind, path, source } = (rawErr && typeof rawErr === 'object' ? rawErr : {}) as Record<string, unknown>;
      if (typeof line !== 'number' || typeof column !== 'number' || !Number.isInteger(line) || !Number.isInteger(column) || typeof kind !== 'string')
        fail('invalid CODEOWNERS error');
      if (typeof path === 'string' && path.replace(/^\/+/, '') !== activePath) continue;
      const rawLine = rawLines[line - 1];
      if (rawLine === undefined || column < 1 || column > rawLine.length + 1)
        fail('CODEOWNERS diagnostic out of range');
      if (source !== undefined && (typeof source !== 'string' || source.replace(/\r$/, '') !== rawLine))
        fail('CODEOWNERS diagnostic mismatch');
      if (kind === 'Unreachable pattern') continue;
      const rule = byLine.get(line);
      if (!rule) {
        if (skipped.has(line)) continue;
        fail('CODEOWNERS diagnostic on non-rule line');
      }
      const ti = rule.tokens.findIndex((t) => column >= t.start && column <= t.end);
      if (/^(?:Unknown owner|Not a collaborator)$/i.test(kind)) {
        if (ti < 0) fail('unmapped CODEOWNERS owner error');
        rule.tokens.splice(ti, 1);
      } else if (/^(?:Invalid |Whitespace |Inconsistent |Unsupported |Negation)/i.test(kind)) {
        if (/^Invalid owner$/i.test(kind) && ti < 0) fail('unmapped CODEOWNERS syntax error');
        byLine.delete(line);
        skipped.add(line);
      } else {
        fail('unmapped CODEOWNERS validation error');
      }
    }

    const paths = fileNodes.flatMap((f) => (typeof f?.path === 'string' ? [f.path] : []));
    if (paths.length !== fileNodes.length) fail('invalid pull request files');
    if (fileNodes.some((f) => f?.changeType === 'RENAMED')) {
      const rest = await app.readPullRequestFiles(token, fullName, number);
      if (!rest.complete) fail('truncated renamed pull request files');
      paths.push(...rest.files.flatMap((f) => (f.previousFilename ? [f.filename, f.previousFilename] : [f.filename])));
    }

    const groups = new Map<string, string[]>();
    for (const path of new Set(paths)) {
      let matched: string[] | undefined;
      for (const rule of byLine.values()) if (rule.re.test(path)) matched = rule.tokens.map((t) => t.text);
      if (!matched?.length) continue;
      const key = [...new Set(matched.map(lo))].sort().join('\0');
      if (!groups.has(key)) groups.set(key, [...new Set(matched)]);
    }
    if (!groups.size) return unknownPending ? { status: 'unknown' } : pending.size ? { status: 'required', reviewers: [...pending.values()] } : { status: 'not-required' };

    const prAuthor = live.author?.login ? lo(`@${live.author.login}`) : undefined;
    const unmet = new Map<string, string>();
    for (const owners of groups.values()) {
      if (owners.some((o) => approvedHandles.has(lo(o)))) continue;
      const indirect = owners.filter((o) => o[0] !== '@' || o.includes('/'));
      if (!indirect.length || approvedReviews === 0 || indirect.every((o) => o[0] === '@' && pending.has(lo(o)))) {
        const filtered = prAuthor ? owners.filter((o) => lo(o) !== prAuthor) : owners;
        for (const o of filtered.length ? filtered : owners) if (!unmet.has(lo(o))) unmet.set(lo(o), o);
        continue;
      }
      if (classicRequired && !rulesetRequired && decision === 'APPROVED') continue;
      return { status: 'unknown' };
    }
    return unmet.size ? { status: 'required', reviewers: [...unmet.values()] } : { status: 'approved' };
  } catch (error) {
    console.error(`[server] thread ${cornerId} GitHub code-owner review read failed:`, error instanceof Error ? error.message : String(error));
    return { status: 'unknown' };
  }
}
