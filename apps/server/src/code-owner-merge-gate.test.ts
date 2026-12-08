import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitHubAppClient, type GitHubOAuthClient } from './auth/github.js';
import { cornerFeatureBranch } from './corner-branch.js';
import { GitHubOperations } from './github-operations.js';
import { LiveHub } from './live.js';
import { PhoneService } from './phone-service.js';
import { HelperDaemonService as DaemonService } from './test-fixtures/helper-daemon.js';
import { insertCornerFacts, migratedDatabase, type PgliteDatabase } from './test-support.js';

const W = '11111111-1111-4111-8111-111111111111';
const R = '22222222-2222-4222-8222-222222222222';
const C = '4c21aefc-a9e9-457b-918e-b26306253ac8';
const H = 'a'.repeat(64);
const A = 'b'.repeat(64);
const REVIEWER = 'c'.repeat(64);
const SHA = '8a706e8f' + '1'.repeat(32);
const BASE_SHA = 'd'.repeat(40);
const PR_NUMBER = 497;
const PR_URL = `https://github.com/owner/widgets/pull/${PR_NUMBER}`;
const DEFAULT_CODEOWNERS = [
  '# walls require owner approval',
  '/docs/walls.md @lunchboxfortwo',
  '/packages/scripts/check-walls.mjs @lunchboxfortwo',
].join('\n');

type ReviewRequestNode = {
  asCodeOwner: boolean;
  requestedReviewer:
    | { __typename: 'User'; login: string }
    | { __typename: 'Team'; combinedSlug?: string; slug: string }
    | { __typename: 'Bot'; login: string }
    | null;
};

type OpinionatedReviewNode = {
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'DISMISSED';
  commit?: { oid: string } | null;
  author: { login: string } | null;
  onBehalfOf?: { pageInfo?: { hasNextPage: boolean }; nodes: Array<{ combinedSlug?: string; slug: string }> };
};

describe('GitHub code-owner review in thread merge verdict', () => {
  let db: PgliteDatabase;
  let app: GitHubAppClient;
  let operations: GitHubOperations;
  let daemon: DaemonService;
  let phone: PhoneService;

  let reviewDecision: 'APPROVED' | 'REVIEW_REQUIRED' | 'CHANGES_REQUESTED' | null;
  let mergeableState: 'clean' | 'blocked';
  let reviewRequestNodes: ReviewRequestNode[];
  let opinionatedReviews: OpinionatedReviewNode[];
  let classicRequireCodeOwners: boolean | null;
  let rulesetRequireCodeOwners: boolean;
  let missingBaseRef: boolean;
  let prBaseSha: string;
  let baseRefTargetOid: string;
  let codeOwnersByCommit: Record<string, string | null | { isBinary: true }>;
  let codeOwnersText: string | null | { isBinary: true };
  let codeOwnersErrors: Array<{ line: number; column: number; kind: string; path?: string; source?: string }>;
  let codeOwnersErrorsByRef: Record<string, Array<{ line: number; column: number; kind: string; path?: string; source?: string }>>;
  let validationRefs: string[];
  let failCodeOwnersValidation: number | 'invalid' | undefined;
  let prFiles: Array<{ path: string; changeType?: string }>;
  let prFilesTotalCount: number | undefined;
  let prAuthorLogin: string;
  let failReviewQuery: number | 'graphql-error' | 'head-mismatch' | undefined;
  let mergeAttempts: number;
  let mergeRefusesWith405: boolean;

  const status = () => daemon.execute('getPrChecksStatus', { cornerId: C }, A);
  const merge = () => daemon.execute('mergeCorner', { cornerId: C }, A);

  beforeEach(async () => {
    db = await migratedDatabase();
    await db.query(
      `INSERT INTO identities(id,kind,name,handle)
       VALUES($1,'human','Owner','owner'),($2,'agent','Author','author'),($3,'agent','Reviewer','reviewer')`,
      [H, A, REVIEWER],
    );
    await db.query(
      `INSERT INTO agents(agent_id,owner_id,yolo_mode) VALUES($1,$3,false),($2,$3,false)`,
      [A, REVIEWER, H],
    );
    await db.query(`INSERT INTO workspaces(id,name) VALUES($1,'Hive')`, [W]);
    await db.query(
      `INSERT INTO memberships(workspace_id,identity_id,role)
       VALUES($1,$2,'owner'),($1,$3,'member'),($1,$4,'member')`,
      [W, H, A, REVIEWER],
    );
    await db.query(
      `INSERT INTO github_installations(installation_id,owner_id,account_login,account_type,status)
       VALUES(77,$1,'owner','User','active')`,
      [H],
    );
    await db.query(
      `INSERT INTO github_repositories(repository_id,installation_id,full_name,default_branch)
       VALUES(101,77,'owner/widgets','main')`,
    );
    await db.query(
      `INSERT INTO rooms(id,workspace_id,created_by,name,repository_remote,github_installation_id,reviewer_agent_id)
       VALUES($1,$2,$3,'General','https://github.com/owner/widgets.git',77,$4)`,
      [R, W, H, REVIEWER],
    );
    await db.query(
      `INSERT INTO rooms(id,workspace_id,parent_id,created_by,name) VALUES($1,$2,$3,$4,'Code-owner PR')`,
      [C, W, R, H],
    );
    await insertCornerFacts(db, {
      cornerId: C,
      ownerAgentId: A,
      lifecycle: JSON.stringify({
        lifecycle: 'in-review',
        checks: 'passing',
        pr: { number: PR_NUMBER, url: PR_URL, headSha: SHA, title: 'Touch walls', targetBranch: 'main', mergeability: 'clean' },
      }),
    });
    await db.query(
      `INSERT INTO memberships(room_id,identity_id,role,workspace_id)
       VALUES($1,$2,'member',$5),($1,$3,'member',$5),($1,$4,'owner',$5)`,
      [R, A, REVIEWER, H, W],
    );
    await db.query(
      `INSERT INTO corner_merge_approvals(corner_id,approved_by,pull_request_number,head_sha)
       VALUES($1,$2,$3,$4)`,
      [C, REVIEWER, PR_NUMBER, SHA],
    );

    reviewDecision = null;
    mergeableState = 'clean';
    reviewRequestNodes = [];
    opinionatedReviews = [];
    classicRequireCodeOwners = null;
    rulesetRequireCodeOwners = false;
    missingBaseRef = false;
    prBaseSha = BASE_SHA;
    baseRefTargetOid = BASE_SHA;
    codeOwnersByCommit = {};
    codeOwnersText = DEFAULT_CODEOWNERS;
    codeOwnersErrors = [];
    codeOwnersErrorsByRef = {};
    validationRefs = [];
    failCodeOwnersValidation = undefined;
    prFiles = [{ path: 'packages/scripts/check-walls.mjs', changeType: 'MODIFIED' }];
    prFilesTotalCount = undefined;
    prAuthorLogin = 'beeline-app';
    failReviewQuery = undefined;
    mergeAttempts = 0;
    mergeRefusesWith405 = false;

    app = new GitHubAppClient({
      appId: '1',
      privateKey: 'unused',
      slug: 'beeline',
      apiBaseUrl: 'https://api.github.test',
    });
    vi.spyOn(app, 'installationToken').mockResolvedValue({
      token: 'room-token',
      expiresAt: '2030-01-01T00:00:00Z',
    });

    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith('https://api.github.test/')) return realFetch(input, init);

      if (url.endsWith(`/pulls/${PR_NUMBER}`)) {
        return Response.json({
          number: PR_NUMBER,
          state: 'open',
          merged: false,
          head: { sha: SHA, ref: cornerFeatureBranch(C) },
          base: { ref: 'main', sha: prBaseSha },
          mergeable_state: mergeableState,
        });
      }
      if (url.endsWith(`/pulls/${PR_NUMBER}/merge`) && init?.method === 'PUT') {
        mergeAttempts++;
        if (mergeRefusesWith405) {
          return Response.json(
            { message: 'Pull Request is not mergeable: review is required by code owners' },
            { status: 405 },
          );
        }
        return Response.json({ merged: true, sha: 'e'.repeat(40) });
      }
      if (url.includes('/protection/required_status_checks')) {
        return new Response('not protected', { status: 404 });
      }
      if (url.includes('/codeowners/errors')) {
        const ref = new URL(url).searchParams.get('ref') ?? '';
        validationRefs.push(ref);
        if (typeof failCodeOwnersValidation === 'number') {
          return Response.json({ message: 'validation failed' }, { status: failCodeOwnersValidation });
        }
        if (failCodeOwnersValidation === 'invalid') {
          return Response.json({ errors: 'not-an-array' });
        }
        return Response.json({ errors: codeOwnersErrorsByRef[ref] ?? codeOwnersErrors });
      }
      if (url.includes('/check-suites?')) {
        return Response.json({ total_count: 1, check_suites: [{ status: 'completed', latest_check_runs_count: 1 }] });
      }
      if (url.includes('/actions/runs?')) {
        return Response.json({ total_count: 1, workflow_runs: [{ status: 'completed' }] });
      }
      if (url.endsWith('/graphql')) {
        const body = JSON.parse(String(init?.body)) as { query?: string; variables?: Record<string, unknown> };
        if (body.query?.includes('mergeQueue')) {
          return Response.json({ data: { repository: { mergeQueue: null } } });
        }
        if (body.query?.includes('PullRequestCodeOwnerReview')) {
          if (typeof failReviewQuery === 'number') {
            return Response.json({ message: 'upstream failed' }, { status: failReviewQuery });
          }
          if (failReviewQuery === 'graphql-error') {
            return Response.json({ errors: [{ message: 'Something went wrong' }] });
          }
          const ghExpr = String(body.variables?.gh ?? '');
          const exprCommit = ghExpr.split(':')[0] ?? '';
          const selectedCodeOwners = exprCommit in codeOwnersByCommit ? codeOwnersByCommit[exprCommit]! : codeOwnersText;
          const gh = selectedCodeOwners === null
            ? null
            : typeof selectedCodeOwners === 'string'
              ? { __typename: 'Blob', text: selectedCodeOwners, isBinary: false }
              : { __typename: 'Blob', text: null, isBinary: true };
          return Response.json({
            data: {
              repository: {
                gh,
                root: null,
                docs: null,
                pullRequest: {
                  headRefOid: failReviewQuery === 'head-mismatch' ? 'f'.repeat(40) : SHA,
                  baseRefName: 'main',
                  reviewDecision,
                  author: { login: prAuthorLogin },
                  baseRef: missingBaseRef
                    ? null
                    : {
                        target: { oid: baseRefTargetOid },
                        refUpdateRule: classicRequireCodeOwners === null
                          ? null
                          : { requiresCodeOwnerReviews: classicRequireCodeOwners },
                        branchProtectionRule: classicRequireCodeOwners === null
                          ? null
                          : { requiresCodeOwnerReviews: classicRequireCodeOwners },
                        rules: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: rulesetRequireCodeOwners
                            ? [{ type: 'PULL_REQUEST', parameters: { requireCodeOwnerReview: true } }]
                            : [],
                        },
                      },
                  reviewRequests: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: reviewRequestNodes,
                  },
                  latestOpinionatedReviews: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: opinionatedReviews.map((r) => ({
                      commit: { oid: SHA },
                      onBehalfOf: { pageInfo: { hasNextPage: false }, nodes: [] },
                      ...r,
                    })),
                  },
                  files: {
                    totalCount: prFilesTotalCount ?? prFiles.length,
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: prFiles,
                  },
                },
              },
            },
          });
        }
        return Response.json({
          data: {
            repository: {
              object: {
                oid: String(body.variables?.expression ?? SHA),
                statusCheckRollup: {
                  state: 'SUCCESS',
                  contexts: {
                    totalCount: 1,
                    nodes: [
                      {
                        __typename: 'CheckRun',
                        name: 'typecheck',
                        status: 'COMPLETED',
                        conclusion: 'SUCCESS',
                        checkSuite: { app: { databaseId: 15368 } },
                      },
                    ],
                  },
                },
              },
            },
          },
        });
      }
      throw new Error(`unexpected GitHub request: ${url}`);
    });

    operations = new GitHubOperations(db, {} as GitHubOAuthClient, app, 'secret');
    phone = new PhoneService(db, 'http://test', operations);
    daemon = new DaemonService(
      db,
      new LiveHub(),
      undefined,
      undefined,
      false,
      undefined,
      false,
      undefined,
      (input, confirmZeroChecks) => operations.prChecksStatus(input, confirmZeroChecks),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      (cornerId) => operations.refreshStaleMergeability(cornerId),
      (cornerId, onBlocked) => operations.landCornerOutcome(cornerId, onBlocked),
    );
    Object.assign(daemon, { github: operations });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await db.close();
  });

  it('Reproduction C1: blocks on GitHub null reviewDecision with pending code-owner review, then allows and merges after approval without any Beeline hold', async () => {
    // Matches the live GitHub response on PR #515: required_approving_review_count=0 +
    // require_code_owner_reviews=true yields reviewDecision=null, blocked merge state,
    // and a pending asCodeOwner review request for @lunchboxfortwo.
    reviewDecision = null;
    mergeableState = 'blocked';
    classicRequireCodeOwners = true;
    reviewRequestNodes = [
      { asCodeOwner: true, requestedReviewer: { __typename: 'User', login: 'lunchboxfortwo' } },
    ];
    mergeRefusesWith405 = true;

    const blocked = await status();
    expect(blocked).toMatchObject({
      checks: 'passed',
      approved: true,
      held: false,
      holds: [],
      mergeAllowed: false,
      blockedReason: 'code-owner review required on GitHub (@lunchboxfortwo)',
    });
    expect((await db.query('SELECT 1 FROM corner_merge_holds WHERE corner_id=$1', [C])).rowCount).toBe(0);

    // mergeCorner refuses without calling GitHub's merge endpoint (avoiding a 405).
    await expect(merge()).resolves.toMatchObject({
      status: 'blocked',
      blocker: 'code-owner review required on GitHub (@lunchboxfortwo)',
      holds: [],
    });
    expect(mergeAttempts).toBe(0);

    // Code owner approves on GitHub (with required_approving_review_count=0 GitHub still
    // reports reviewDecision=null, clears reviewRequests, and records the APPROVED review).
    reviewDecision = null;
    mergeableState = 'clean';
    reviewRequestNodes = [];
    opinionatedReviews = [{ state: 'APPROVED', author: { login: 'lunchboxfortwo' } }];
    mergeRefusesWith405 = false;

    const allowed = await status();
    expect(allowed).toMatchObject({
      checks: 'passed',
      approved: true,
      held: false,
      holds: [],
      mergeAllowed: true,
    });
    expect(allowed.blockedReason).toBeUndefined();

    await operations.processWebhook('pull_request_review', {
      action: 'submitted',
      installation: { id: 77 },
      repository: { id: 101, full_name: 'owner/widgets' },
      review: { state: 'approved', commit_id: SHA, user: { login: 'lunchboxfortwo' } },
      pull_request: {
        number: PR_NUMBER,
        head: { ref: cornerFeatureBranch(C), sha: SHA, repo: { full_name: 'owner/widgets' } },
      },
    });
    expect(mergeAttempts).toBe(1);
    expect((await db.query('SELECT 1 FROM corner_merge_holds WHERE corner_id=$1', [C])).rowCount).toBe(0);
  });

  it('enforces repository rulesets requiring code-owner review even without classic branch protection', async () => {
    classicRequireCodeOwners = null;
    rulesetRequireCodeOwners = true;
    reviewDecision = null;
    reviewRequestNodes = [
      { asCodeOwner: true, requestedReviewer: { __typename: 'User', login: 'lunchboxfortwo' } },
    ];

    expect(await status()).toMatchObject({
      mergeAllowed: false,
      blockedReason: 'code-owner review required on GitHub (@lunchboxfortwo)',
    });

    reviewRequestNodes = [];
    opinionatedReviews = [{ state: 'APPROVED', author: { login: 'lunchboxfortwo' } }];
    expect(await status()).toMatchObject({ mergeAllowed: true });
  });

  it('distinguishes optional auto-requests and non-code-owner changes-requested from unmet code-owner requirements', async () => {
    // Ordinary approval required (require_code_owner_reviews=false): GitHub still auto-requests
    // code owners and sets reviewDecision=REVIEW_REQUIRED, but code-owner review is NOT mandatory.
    classicRequireCodeOwners = false;
    reviewDecision = 'REVIEW_REQUIRED';
    reviewRequestNodes = [
      { asCodeOwner: true, requestedReviewer: { __typename: 'User', login: 'lunchboxfortwo' } },
    ];
    expect(await status()).toMatchObject({ checks: 'passed', approved: true, mergeAllowed: true });

    // Branch requires code-owner review, but PR touches no owned files and a non-owner requested changes.
    classicRequireCodeOwners = true;
    reviewDecision = 'CHANGES_REQUESTED';
    reviewRequestNodes = [];
    prFiles = [{ path: 'README.md', changeType: 'MODIFIED' }];
    opinionatedReviews = [{ state: 'CHANGES_REQUESTED', author: { login: 'outsider' } }];
    expect(await status()).toMatchObject({ checks: 'passed', approved: true, mergeAllowed: true });

    // PR touches an owned file and a non-owner requested changes: only the actual code owner can clear the gate.
    prFiles = [{ path: 'packages/scripts/check-walls.mjs', changeType: 'MODIFIED' }];
    expect(await status()).toMatchObject({
      mergeAllowed: false,
      blockedReason: 'code-owner review required on GitHub (@lunchboxfortwo)',
    });

    // Actual code owner submitted CHANGES_REQUESTED (removing them from reviewRequests): gate names that code owner.
    opinionatedReviews = [{ state: 'CHANGES_REQUESTED', author: { login: 'lunchboxfortwo' } }];
    expect(await status()).toMatchObject({
      mergeAllowed: false,
      blockedReason: 'code-owner review required on GitHub (@lunchboxfortwo)',
    });

    // Shared CODEOWNERS rule (@alice @bob): one owner's approval satisfies the rule even if the other stays requested.
    codeOwnersText = '/packages/scripts/check-walls.mjs @alice @bob\n';
    reviewDecision = null;
    reviewRequestNodes = [{ asCodeOwner: true, requestedReviewer: { __typename: 'User', login: 'bob' } }];
    opinionatedReviews = [{ state: 'APPROVED', author: { login: 'alice' } }];
    expect(await status()).toMatchObject({ mergeAllowed: true });

    // Two distinct CODEOWNERS rules: approving one leaves only the unmet rule's owner.
    codeOwnersText = '/docs/walls.md @alice\n/packages/scripts/check-walls.mjs @bob\n';
    prFiles = [
      { path: 'docs/walls.md', changeType: 'MODIFIED' },
      { path: 'packages/scripts/check-walls.mjs', changeType: 'MODIFIED' },
    ];
    expect(await status()).toMatchObject({
      mergeAllowed: false,
      blockedReason: 'code-owner review required on GitHub (@bob)',
    });
  });

  it('fails closed as unknown review state when GitHub or ownership evidence is unavailable', async () => {
    failReviewQuery = 502;
    const verdict = await status();
    expect(verdict).toMatchObject({
      checks: 'passed',
      approved: true,
      held: false,
      mergeAllowed: false,
      blockedReason: 'GitHub code-owner review state is unknown',
    });
    await expect(merge()).resolves.toMatchObject({
      status: 'blocked',
      blocker: 'GitHub code-owner review state is unknown',
    });
    expect(mergeAttempts).toBe(0);

    failReviewQuery = 'graphql-error';
    expect(await status()).toMatchObject({
      mergeAllowed: false,
      blockedReason: 'GitHub code-owner review state is unknown',
    });

    failReviewQuery = 'head-mismatch';
    expect(await status()).toMatchObject({
      mergeAllowed: false,
      blockedReason: 'GitHub code-owner review state is unknown',
    });

    // Missing effective base-branch policy fails closed.
    failReviewQuery = undefined;
    missingBaseRef = true;
    expect(await status()).toMatchObject({
      mergeAllowed: false,
      blockedReason: 'GitHub code-owner review state is unknown',
    });
    missingBaseRef = false;

    // Truncated PR file listing fails closed when policy requires code-owner review.
    classicRequireCodeOwners = true;
    prFilesTotalCount = 3001;
    expect(await status()).toMatchObject({
      mergeAllowed: false,
      blockedReason: 'GitHub code-owner review state is unknown',
    });
    prFilesTotalCount = undefined;

    // Binary/unreadable CODEOWNERS fails closed.
    codeOwnersText = { isBinary: true };
    expect(await status()).toMatchObject({
      mergeAllowed: false,
      blockedReason: 'GitHub code-owner review state is unknown',
    });
    codeOwnersText = DEFAULT_CODEOWNERS;

    // Unavailable CODEOWNERS owner-eligibility validation fails closed as unknown.
    failCodeOwnersValidation = 502;
    expect(await status()).toMatchObject({
      mergeAllowed: false,
      blockedReason: 'GitHub code-owner review state is unknown',
    });
    failCodeOwnersValidation = 'invalid';
    expect(await status()).toMatchObject({
      mergeAllowed: false,
      blockedReason: 'GitHub code-owner review state is unknown',
    });
  });

  it('preserves valid earlier code-owner approvals after a push when stale-review dismissal is disabled', async () => {
    const OLD_SHA = '7'.repeat(40);
    classicRequireCodeOwners = true;
    reviewDecision = 'APPROVED';
    reviewRequestNodes = [];
    // Code owner approved an older commit; another eligible reviewer approved the latest push.
    opinionatedReviews = [
      { state: 'APPROVED', commit: { oid: OLD_SHA }, author: { login: 'lunchboxfortwo' } },
      { state: 'APPROVED', commit: { oid: SHA }, author: { login: 'bob' } },
    ];
    expect(await status()).toMatchObject({
      checks: 'passed',
      approved: true,
      mergeAllowed: true,
    });

    // When stale-review dismissal IS enabled, GitHub marks the code owner's review DISMISSED.
    reviewDecision = 'REVIEW_REQUIRED';
    opinionatedReviews = [
      { state: 'DISMISSED', commit: { oid: OLD_SHA }, author: { login: 'lunchboxfortwo' } },
      { state: 'APPROVED', commit: { oid: SHA }, author: { login: 'bob' } },
    ];
    expect(await status()).toMatchObject({
      mergeAllowed: false,
      blockedReason: 'code-owner review required on GitHub (@lunchboxfortwo)',
    });
  });

  it('excludes invalid or ineligible code owners reported by GitHub validation', async () => {
    classicRequireCodeOwners = true;
    reviewDecision = null;
    reviewRequestNodes = [];
    opinionatedReviews = [];

    // Matching rule whose sole owner is nonexistent/ineligible: GitHub assigns no owner.
    codeOwnersText = '/packages/scripts/check-walls.mjs @nonexistent-user\n';
    codeOwnersErrors = [{ line: 1, column: 35, kind: 'Unknown owner', path: '.github/CODEOWNERS', source: '/packages/scripts/check-walls.mjs @nonexistent-user' }];
    expect(await status()).toMatchObject({ checks: 'passed', approved: true, mergeAllowed: true });

    // Matching rule with an invalid owner after an earlier catch-all rule: still unowned, no fallback.
    codeOwnersText = '* @alice\n/packages/scripts/check-walls.mjs @nonexistent-user\n';
    codeOwnersErrors = [{ line: 2, column: 35, kind: 'Unknown owner', path: '.github/CODEOWNERS', source: '/packages/scripts/check-walls.mjs @nonexistent-user' }];
    expect(await status()).toMatchObject({ checks: 'passed', approved: true, mergeAllowed: true });

    // Mixed rule with one invalid owner and one eligible owner: names only the eligible owner.
    codeOwnersText = '/packages/scripts/check-walls.mjs @nonexistent-user @lunchboxfortwo\n';
    codeOwnersErrors = [{ line: 1, column: 35, kind: 'Unknown owner', path: '.github/CODEOWNERS', source: '/packages/scripts/check-walls.mjs @nonexistent-user @lunchboxfortwo' }];
    expect(await status()).toMatchObject({
      mergeAllowed: false,
      blockedReason: 'code-owner review required on GitHub (@lunchboxfortwo)',
    });

    // Malformed syntax (Invalid owner such as docs@): skip the ENTIRE malformed rule so the earlier valid owner remains in effect.
    const attemptsBeforeMalformed = mergeAttempts;
    codeOwnersText = '* @lunchboxfortwo\n/packages/scripts/check-walls.mjs docs@\n';
    codeOwnersErrors = [{ line: 2, column: 35, kind: 'Invalid owner', path: '.github/CODEOWNERS', source: '/packages/scripts/check-walls.mjs docs@' }];
    expect(await status()).toMatchObject({
      mergeAllowed: false,
      blockedReason: 'code-owner review required on GitHub (@lunchboxfortwo)',
    });
    await expect(merge()).resolves.toMatchObject({
      status: 'blocked',
      blocker: 'code-owner review required on GitHub (@lunchboxfortwo)',
    });
    expect(mergeAttempts).toBe(attemptsBeforeMalformed);

    // Valid intentional ownerless override (no owners, no syntax errors): clears the earlier valid owner.
    codeOwnersText = '* @lunchboxfortwo\n/packages/scripts/check-walls.mjs\n';
    codeOwnersErrors = [];
    expect(await status()).toMatchObject({ checks: 'passed', approved: true, mergeAllowed: true });

    // Unmappable validation error fails closed as unknown.
    codeOwnersText = '/packages/scripts/check-walls.mjs @lunchboxfortwo\n';
    codeOwnersErrors = [{ line: 1, column: 1, kind: 'Unknown owner', path: '.github/CODEOWNERS', source: '/packages/scripts/check-walls.mjs @lunchboxfortwo' }];
    expect(await status()).toMatchObject({
      mergeAllowed: false,
      blockedReason: 'GitHub code-owner review state is unknown',
    });
  });

  it('pins CODEOWNERS and its validation to the same base commit and refuses merge on mismatched diagnostics', async () => {
    const OLD_BASE = '1'.repeat(40);
    const NEW_BASE = '2'.repeat(40);
    classicRequireCodeOwners = true;
    reviewDecision = null;
    reviewRequestNodes = [];
    opinionatedReviews = [];

    // Base branch moved from OLD_BASE (readPullRequest) to NEW_BASE (baseRef.target.oid):
    // both CODEOWNERS and codeowners/errors must be read at NEW_BASE.
    prBaseSha = OLD_BASE;
    baseRefTargetOid = NEW_BASE;
    codeOwnersByCommit = {
      [OLD_BASE]: '/packages/scripts/check-walls.mjs @nonexistent-user\n',
      [NEW_BASE]: '/packages/scripts/check-walls.mjs @lunchboxfortwo\n',
    };
    codeOwnersErrorsByRef = {
      [OLD_BASE]: [{ line: 1, column: 35, kind: 'Unknown owner', path: '.github/CODEOWNERS', source: '/packages/scripts/check-walls.mjs @nonexistent-user' }],
      [NEW_BASE]: [],
    };
    expect(await status()).toMatchObject({
      mergeAllowed: false,
      blockedReason: 'code-owner review required on GitHub (@lunchboxfortwo)',
    });
    expect(validationRefs.at(-1)).toBe(NEW_BASE);

    // Mismatched diagnostic (error source from a newer/different file at the same line/column as a valid owner):
    // must fail closed as unknown and send zero merge requests.
    codeOwnersErrorsByRef = {
      [NEW_BASE]: [{ line: 1, column: 35, kind: 'Unknown owner', path: '.github/CODEOWNERS', source: '/packages/scripts/check-walls.mjs @nonexistent-user' }],
    };
    expect(await status()).toMatchObject({
      mergeAllowed: false,
      blockedReason: 'GitHub code-owner review state is unknown',
    });
    await expect(merge()).resolves.toMatchObject({
      status: 'blocked',
      blocker: 'GitHub code-owner review state is unknown',
    });
    expect(mergeAttempts).toBe(0);
  });

  it('keeps person-set holds and GitHub code-owner review independent; clearing one leaves the other', async () => {
    classicRequireCodeOwners = true;
    reviewDecision = null;
    reviewRequestNodes = [
      { asCodeOwner: true, requestedReviewer: { __typename: 'User', login: 'lunchboxfortwo' } },
    ];
    const hold = await phone.execute('setCornerHold', { cornerId: C }, H);

    // Both blockers present simultaneously.
    const both = await status();
    expect(both.mergeAllowed).toBe(false);
    expect(both.held).toBe(true);
    expect(both.holds).toHaveLength(1);
    expect(both.blockedReason).toContain('a hold stands');
    expect(both.blockedReason).toContain('code-owner review required on GitHub (@lunchboxfortwo)');

    // GitHub approval arrives: code-owner blocker clears, person hold remains untouched.
    reviewRequestNodes = [];
    opinionatedReviews = [{ state: 'APPROVED', author: { login: 'lunchboxfortwo' } }];
    const onlyHold = await status();
    expect(onlyHold.mergeAllowed).toBe(false);
    expect(onlyHold.held).toBe(true);
    expect(onlyHold.holds).toHaveLength(1);
    expect(onlyHold.blockedReason).toContain('a hold stands');
    expect(onlyHold.blockedReason).not.toContain('code-owner review required on GitHub');

    // Code-owner review required again, and person releases the hold: hold clears, code-owner blocker remains.
    opinionatedReviews = [];
    reviewRequestNodes = [
      { asCodeOwner: true, requestedReviewer: { __typename: 'User', login: 'lunchboxfortwo' } },
    ];
    await phone.execute('setCornerHold', { cornerId: C, releaseHoldId: hold.holdId }, H);
    const onlyCodeOwner = await status();
    expect(onlyCodeOwner.mergeAllowed).toBe(false);
    expect(onlyCodeOwner.held).toBe(false);
    expect(onlyCodeOwner.holds).toEqual([]);
    expect(onlyCodeOwner.blockedReason).toBe('code-owner review required on GitHub (@lunchboxfortwo)');
    expect(onlyCodeOwner.blockedReason).not.toContain('a hold stands');

    // Finally GitHub approval arrives: merge is allowed.
    reviewRequestNodes = [];
    opinionatedReviews = [{ state: 'APPROVED', author: { login: 'lunchboxfortwo' } }];
    expect(await status()).toMatchObject({ mergeAllowed: true, held: false, holds: [] });
  });

  it('reports no blocker when no CODEOWNERS rule requires review', async () => {
    classicRequireCodeOwners = null;
    reviewDecision = null;
    reviewRequestNodes = [];
    expect(await status()).toMatchObject({ checks: 'passed', approved: true, mergeAllowed: true });

    // Auto-requested code owner on an unprotected branch: no blocker.
    reviewRequestNodes = [
      { asCodeOwner: true, requestedReviewer: { __typename: 'User', login: 'lunchboxfortwo' } },
    ];
    expect(await status()).toMatchObject({ checks: 'passed', approved: true, mergeAllowed: true });

    // Protected branch requiring code-owner review, but no CODEOWNERS file exists on base branch.
    classicRequireCodeOwners = true;
    codeOwnersText = null;
    reviewRequestNodes = [];
    expect(await status()).toMatchObject({ checks: 'passed', approved: true, mergeAllowed: true });
  });

  it('handles team code owners and fails closed when team approval membership is unproven', async () => {
    classicRequireCodeOwners = true;
    codeOwnersText = '/packages/scripts/ @owner/security\n';
    reviewDecision = null;
    reviewRequestNodes = [
      { asCodeOwner: true, requestedReviewer: { __typename: 'Team', combinedSlug: 'owner/security', slug: 'security' } },
    ];
    expect(await status()).toMatchObject({
      mergeAllowed: false,
      blockedReason: 'code-owner review required on GitHub (@owner/security)',
    });

    // Approval with onBehalfOf proves the team requirement is met.
    reviewRequestNodes = [];
    opinionatedReviews = [{
      state: 'APPROVED',
      author: { login: 'alice' },
      onBehalfOf: { pageInfo: { hasNextPage: false }, nodes: [{ combinedSlug: 'owner/security', slug: 'security' }] },
    }];
    expect(await status()).toMatchObject({ mergeAllowed: true });

    // Approval without onBehalfOf while reviewDecision is null cannot prove team membership: fail closed as unknown.
    opinionatedReviews = [{
      state: 'APPROVED',
      author: { login: 'alice' },
      onBehalfOf: { pageInfo: { hasNextPage: false }, nodes: [] },
    }];
    expect(await status()).toMatchObject({
      mergeAllowed: false,
      blockedReason: 'GitHub code-owner review state is unknown',
    });
  });
});
