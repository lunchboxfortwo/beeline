import { describe, expect, it, vi, GitHubAppClient, GitHubOAuthClient, seedCornerOpening, insertCornerFacts, GitHubOperations, readAgentCommands, HUMAN, REVIEWER, fixtureScope1 } from './test-support-github-operations.test-support.js';

describe('GitHub phone operations', () => {
const scope1 = fixtureScope1();

  it("rejects the older overlapping webhook fetch and stores GitHub's latest rollup", async () => {
    const workspace = '11111111-1111-4111-8111-111111111111';
    const room = '22222222-2222-4222-8222-222222222222';
    const corner = '33333333-3333-4333-8333-333333333333';
    const headSha = '1'.repeat(40);
    await scope1.database.query(`INSERT INTO workspaces(id,name) VALUES($1,'Hive')`, [workspace]);
    await scope1.database.query(
      `INSERT INTO github_installations(
         installation_id,owner_id,account_id,account_login,account_type,repository_selection,status
       ) VALUES(77,$1,'42','owner','User','selected','active')`,
      [HUMAN],
    );
    await scope1.database.query(
      `INSERT INTO github_repositories(repository_id,installation_id,full_name,default_branch)
       VALUES(101,77,'owner/widgets','main')`,
    );
    await scope1.database.query(
      `INSERT INTO rooms(
         id,workspace_id,created_by,name,repository_key,repository_remote,
         repository_resolution,github_installation_id
       ) VALUES($1,$2,$3,'General','owner/widgets','https://github.com/owner/widgets.git','repository',77)`,
      [room, workspace, HUMAN],
    );
    await scope1.database.query(
      `INSERT INTO rooms(id,workspace_id,parent_id,created_by,name)
       VALUES($1,$2,$3,$4,'Checks')`,
      [corner, workspace, room, HUMAN],
    );
    await insertCornerFacts(scope1.database, { cornerId: corner, lifecycle: JSON.stringify({
          lifecycle: 'in-review',
          branch: 'feature/corner-333333333333',
          checks: 'unknown',
          pr: {
            number: 1,
            url: 'https://github.com/owner/widgets/pull/1',
            title: 'Fix checks',
            targetBranch: 'main',
            headSha,
            mergeability: 'clean',
          },
        }) });
    await scope1.database.query(`INSERT INTO identities(id,kind,name) VALUES($1,'agent','Reviewer')`, [
      REVIEWER,
    ]);
    await scope1.database.query(`UPDATE rooms SET reviewer_agent_id=$2 WHERE id=$1`, [room, REVIEWER]);
    for (const roomId of [room])
      await scope1.database.query(
        `INSERT INTO memberships(workspace_id,room_id,identity_id,role)
         VALUES($1,$2,$3,'member')`,
        [workspace, roomId, REVIEWER],
      );
    let started!: () => void;
    let release!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const releaseFirst = new Promise<void>((resolve) => {
      release = resolve;
    });
    const readCommitCheckRollup = vi
      .fn()
      .mockImplementationOnce(async () => {
        started();
        await releaseFirst;
        return { state: 'pending', total: 2, failing: [], checks: [] };
      })
      .mockResolvedValueOnce({
        state: 'passed',
        total: 2,
        failing: [],
        checks: [
          { name: 'lint', status: 'passed' },
          { name: 'typecheck', status: 'passed' },
        ],
      });
    const app = {
      installationToken: vi.fn(async () => ({
        token: 'room-token',
        expiresAt: '2030-01-01T00:00:00Z',
      })),
      readCommitCheckRollup,
      readPullRequest: vi.fn(async () => ({
        number: 1,
        url: 'https://github.com/owner/widgets/pull/1',
        headSha,
        mergeability: 'unknown' as const,
      })),
      readBranchHead: vi.fn(async () => '4'.repeat(40)),
    } as unknown as GitHubAppClient;
    const operations = new GitHubOperations(scope1.database, {} as GitHubOAuthClient, app, 'secret');
    const payload = (name: string, status: 'in_progress' | 'completed') => ({
      action: status === 'completed' ? 'completed' : 'in_progress',
      installation: { id: 77 },
      repository: { full_name: 'owner/widgets' },
      check_run: {
        name,
        status,
        ...(status === 'completed' ? { conclusion: 'success' } : {}),
        check_suite: { head_branch: 'feature/corner-333333333333', head_sha: headSha },
      },
    });
    const first = operations.processWebhook('check_run', payload('lint', 'completed'));
    await firstStarted;
    // The aggregate turns green on another delivery for the same check. The
    // first delivery already used its ordinary GitHub note's deterministic ID.
    // Local admission is serial; independent servers still overlap their fetches.
    const otherServer = new GitHubOperations(scope1.database, {} as GitHubOAuthClient, app, 'secret');
    const second = otherServer.processWebhook('check_run', payload('lint', 'completed'));
    try {
      await second;
      expect(readCommitCheckRollup).toHaveBeenCalledTimes(2);
    } finally { release(); await first; }

    expect(
      (
        await scope1.database.query<{ lifecycle: { checks: string; checksSummary: { status: string } } }>(
          `SELECT lifecycle FROM corner_facts WHERE corner_id=$1`,
          [corner],
        )
      ).rows[0]?.lifecycle,
    ).toMatchObject({
      checks: 'passing',
      checksSummary: {
        status: 'passing',
        total: 2,
        checks: [{ name: 'lint' }, { name: 'typecheck' }],
      },
    });
    expect(
      (
        await scope1.database.query<{ source_verb: string; agent_id: string }>(
          `SELECT command.agent_id,message.system_event->>'verb' source_verb
           FROM agent_commands command JOIN messages message ON message.id=command.source_message_id
           WHERE command.room_id=$1`,
          [corner],
        )
      ).rows,
    ).toEqual([{ agent_id: REVIEWER, source_verb: 'Review requested · Reviewer' }]);
    // A re-run on the same head reopens checks, and its green dispatches the
    // reviewer again even though this head's green note was already written.
    await scope1.database.query(`DELETE FROM agent_commands WHERE room_id=$1`, [corner]);
    readCommitCheckRollup.mockResolvedValue({
      state: 'pending',
      total: 2,
      failing: [],
      checks: [{ name: 'lint', status: 'pending' }],
    });
    await operations.processWebhook('check_run', payload('lint', 'completed'));
    readCommitCheckRollup.mockResolvedValue({
      state: 'passed',
      total: 2,
      failing: [],
      checks: [{ name: 'lint', status: 'passed' }],
    });
    await operations.processWebhook('check_run', payload('lint', 'completed'));
    expect(
      (
        await scope1.database.query<{ agent_id: string }>(
          `SELECT agent_id FROM agent_commands WHERE room_id=$1`,
          [corner],
        )
      ).rows,
    ).toEqual([{ agent_id: REVIEWER }]);
    await scope1.database.query(`DELETE FROM agent_commands WHERE room_id=$1`, [corner]);
    // The reviewer opened this corner, so it is the one woken for the conflict.
    await seedCornerOpening(scope1.database, { cornerId: corner, agentId: REVIEWER });
    await scope1.database.query(`UPDATE rooms SET created_by=$2 WHERE id=$1`, [corner, REVIEWER]);
    const dirty = {
      action: 'synchronize',
      installation: { id: 77 },
      repository: { full_name: 'owner/widgets' },
      pull_request: {
        number: 1,
        title: 'Fix checks',
        html_url: 'https://github.com/owner/widgets/pull/1',
        head: { ref: 'feature/corner-333333333333', sha: headSha },
        base: { ref: 'main' },
        mergeable_state: 'dirty',
        merged: false,
      },
    };
    // A webhook alone never wakes; the live read confirms the conflict.
    const readPullRequest = app.readPullRequest as ReturnType<typeof vi.fn>;
    const confirmDirty = {
      number: 1,
      url: dirty.pull_request.html_url,
      headSha,
      mergeability: 'dirty' as const,
    };
    readPullRequest.mockResolvedValueOnce(confirmDirty);
    await operations.processWebhook('pull_request', dirty);
    expect(
      (
        await scope1.database.query<{ reason: string }>(
          `SELECT reason FROM agent_commands WHERE room_id=$1 AND reason='corner_merge_conflict'`,
          [corner],
        )
      ).rows,
    ).toEqual([{ reason: 'corner_merge_conflict' }]);
    readPullRequest.mockResolvedValueOnce(confirmDirty);
    await operations.processWebhook('pull_request', dirty);
    expect(
      (await scope1.database.query(`SELECT 1 FROM agent_commands WHERE room_id=$1 AND reason='corner_merge_conflict'`, [corner])).rowCount,
    ).toBe(1);
    await scope1.database.query(`DELETE FROM agent_commands WHERE room_id=$1 AND reason<>'corner_objective'`, [corner]);
    readPullRequest.mockResolvedValueOnce(confirmDirty);
    await operations.processWebhook('pull_request', dirty);
    expect(
      (await scope1.database.query(`SELECT 1 FROM agent_commands WHERE room_id=$1 AND reason='corner_merge_conflict'`, [corner])).rowCount,
    ).toBe(1);
    readCommitCheckRollup.mockResolvedValue({
      state: 'failed',
      total: 1,
      failing: ['lint'],
      checks: [{ name: 'lint', status: 'failed' }],
    });
    const failed = payload('lint', 'completed');
    failed.check_run.conclusion = 'failure';
    await operations.processWebhook('check_run', failed);
    expect(
      (
        await scope1.database.query<{ reason: string }>(
          `SELECT reason FROM agent_commands WHERE room_id=$1 AND reason='corner_check'`,
          [corner],
        )
      ).rows,
    ).toEqual([{ reason: 'corner_check' }]);
    // A redelivered failure moves nothing: the one wake already went out with
    // the transition to implement.
    await operations.processWebhook('check_run', failed);
    expect(
      (
        await scope1.database.query<{ reason: string }>(
          `SELECT reason FROM agent_commands WHERE room_id=$1 AND reason='corner_check'`,
          [corner],
        )
      ).rows,
    ).toEqual([{ reason: 'corner_check' }]);
    const nextHead = '2'.repeat(40);
    const unknown = {
      ...dirty,
      pull_request: {
        ...dirty.pull_request,
        head: { ...dirty.pull_request.head, sha: nextHead },
        mergeable_state: 'unknown',
      },
    };
    readPullRequest.mockResolvedValueOnce({
      number: 1,
      url: dirty.pull_request.html_url,
      headSha: nextHead,
      mergeability: 'unknown',
    });
    await operations.processWebhook('pull_request', unknown);
    expect(
      (
        await scope1.database.query<{ lifecycle: { pr: { mergeability: string } } }>(
          `SELECT lifecycle FROM corner_facts WHERE corner_id=$1`,
          [corner],
        )
      ).rows[0]?.lifecycle.pr.mergeability,
    ).toBe('unknown');
    expect(
      (
        await scope1.database.query(
          `SELECT 1 FROM agent_commands WHERE room_id=$1 AND reason='corner_merge_conflict'
      AND source_message_id<>$2`,
          [
            corner,
            (
              await scope1.database.query<{ source_message_id: string }>(
                `SELECT source_message_id FROM agent_commands WHERE room_id=$1 AND reason='corner_merge_conflict' LIMIT 1`,
                [corner],
              )
            ).rows[0]?.source_message_id,
          ],
        )
      ).rowCount,
    ).toBe(0);
    readPullRequest.mockResolvedValueOnce({
      number: 1,
      url: dirty.pull_request.html_url,
      headSha: nextHead,
      mergeability: 'dirty',
    });
    await operations.refreshStaleMergeability(corner);
    expect(
      (
        await scope1.database.query<{ reason: string }>(
          `SELECT reason FROM agent_commands WHERE room_id=$1 AND reason='corner_merge_conflict'`,
          [corner],
        )
      ).rows,
    ).toEqual([{ reason: 'corner_merge_conflict' }, { reason: 'corner_merge_conflict' }]);
    await operations.processWebhook('pull_request', unknown);
    expect(
      (
        await scope1.database.query(
          `SELECT 1 FROM agent_commands WHERE room_id=$1
      AND reason='corner_merge_conflict'`,
          [corner],
        )
      ).rowCount,
    ).toBe(2);
    const newestHead = '3'.repeat(40);
    readPullRequest.mockResolvedValueOnce({
      number: 1,
      url: dirty.pull_request.html_url,
      headSha: nextHead,
      mergeability: 'dirty',
    });
    await operations.processWebhook('pull_request', {
      ...unknown,
      pull_request: {
        ...unknown.pull_request,
        head: { ...unknown.pull_request.head, sha: newestHead },
      },
    });
    expect(
      (
        await scope1.database.query<{ lifecycle: { pr: { headSha: string; mergeability: string } } }>(
          `SELECT lifecycle FROM corner_facts WHERE corner_id=$1`,
          [corner],
        )
      ).rows[0]?.lifecycle.pr,
    ).toMatchObject({ headSha: newestHead, mergeability: 'unknown' });
    expect(
      (
        await scope1.database.query(
          `SELECT 1 FROM agent_commands WHERE room_id=$1
      AND reason='corner_merge_conflict'`,
          [corner],
        )
      ).rowCount,
    ).toBe(2);
    readPullRequest.mockResolvedValueOnce({
      number: 1,
      url: dirty.pull_request.html_url,
      headSha: newestHead,
      mergeability: 'other',
    });
    await operations.refreshStaleMergeability(corner);
    expect(
      (
        await scope1.database.query<{ lifecycle: { pr: { mergeability: string } } }>(
          `SELECT lifecycle FROM corner_facts WHERE corner_id=$1`,
          [corner],
        )
      ).rows[0]?.lifecycle.pr.mergeability,
    ).toBe('other');
    const readsAfterSettlement = readPullRequest.mock.calls.length;
    await operations.refreshStaleMergeability(corner);
    // An addressed refresh also rechecks a settled verdict against live GitHub.
    expect(readPullRequest).toHaveBeenCalledTimes(readsAfterSettlement + 1);
    await operations.processWebhook('pull_request', {
      ...unknown,
      pull_request: {
        ...unknown.pull_request,
        head: { ...unknown.pull_request.head, sha: newestHead },
        mergeable_state: 'behind',
      },
    });
    expect(
      (
        await scope1.database.query<{ lifecycle: { pr: { mergeability: string } } }>(
          `SELECT lifecycle FROM corner_facts WHERE corner_id=$1`,
          [corner],
        )
      ).rows[0]?.lifecycle.pr.mergeability,
    ).toBe('other');
    // The synchronize webhook verifies its check verdict against the live PR
    // even though the mergeability verdict was already settled, in addition
    // to the explicit addressed refresh above.
    expect(readPullRequest).toHaveBeenCalledTimes(readsAfterSettlement + 2);
    const newBaseSha = '4'.repeat(40);
    readPullRequest.mockResolvedValueOnce({
      number: 1,
      url: dirty.pull_request.html_url,
      headSha: newestHead,
      baseSha: newBaseSha,
      mergeability: 'unknown',
    });
    const basePush = {
      installation: { id: 77 },
      repository: { full_name: 'owner/widgets' },
      ref: 'refs/heads/main',
      after: newBaseSha,
    };
    await operations.processWebhook('push', basePush);
    expect(
      (
        await scope1.database.query<{ lifecycle: { pr: { baseSha: string; mergeability: string } } }>(
          `SELECT lifecycle FROM corner_facts WHERE corner_id=$1`,
          [corner],
        )
      ).rows[0]?.lifecycle.pr,
    ).toMatchObject({ baseSha: newBaseSha, mergeability: 'unknown' });
    const readsBeforeLatePush = readPullRequest.mock.calls.length;
    const delayedOldBaseSha = '6'.repeat(40);
    await operations.processWebhook('push', { ...basePush, after: delayedOldBaseSha });
    expect(
      (
        await scope1.database.query<{ lifecycle: { pr: { baseSha: string; mergeability: string } } }>(
          `SELECT lifecycle FROM corner_facts WHERE corner_id=$1`,
          [corner],
        )
      ).rows[0]?.lifecycle.pr,
    ).toMatchObject({ baseSha: newBaseSha, mergeability: 'unknown' });
    expect(readPullRequest).toHaveBeenCalledTimes(readsBeforeLatePush);
    readPullRequest.mockResolvedValueOnce({
      number: 1,
      url: dirty.pull_request.html_url,
      headSha: newestHead,
      baseSha: newBaseSha,
      mergeability: 'unknown',
    });
    await operations.processWebhook('pull_request', {
      ...unknown,
      pull_request: {
        ...unknown.pull_request,
        head: { ...unknown.pull_request.head, sha: newestHead },
        mergeable_state: 'clean',
      },
    });
    expect(
      (
        await scope1.database.query<{ lifecycle: { pr: { mergeability: string } } }>(
          `SELECT lifecycle FROM corner_facts WHERE corner_id=$1`,
          [corner],
        )
      ).rows[0]?.lifecycle.pr.mergeability,
    ).toBe('unknown');
    readPullRequest.mockResolvedValueOnce({
      number: 1,
      url: dirty.pull_request.html_url,
      headSha: newestHead,
      baseSha: '5'.repeat(40),
      mergeability: 'clean',
    });
    await operations.refreshStaleMergeability(corner);
    expect(
      (
        await scope1.database.query<{ lifecycle: { pr: { mergeability: string } } }>(
          `SELECT lifecycle FROM corner_facts WHERE corner_id=$1`,
          [corner],
        )
      ).rows[0]?.lifecycle.pr.mergeability,
    ).toBe('unknown');
    readPullRequest.mockResolvedValueOnce({
      number: 1,
      url: dirty.pull_request.html_url,
      headSha: newestHead,
      baseSha: newBaseSha,
      mergeability: 'dirty',
    });
    await operations.refreshStaleMergeability(corner);
    expect(
      (
        await scope1.database.query<{ lifecycle: { pr: { mergeability: string } } }>(
          `SELECT lifecycle FROM corner_facts WHERE corner_id=$1`,
          [corner],
        )
      ).rows[0]?.lifecycle.pr.mergeability,
    ).toBe('dirty');
    expect(
      (
        await scope1.database.query(
          `SELECT 1 FROM agent_commands WHERE room_id=$1
      AND reason='corner_merge_conflict'`,
          [corner],
        )
      ).rowCount,
    ).toBe(3);
    const readsAfterRecovery = readPullRequest.mock.calls.length;
    await operations.processWebhook('push', basePush);
    expect(readPullRequest).toHaveBeenCalledTimes(readsAfterRecovery);

    const raceHead = '9'.repeat(40);
    await operations.processWebhook('pull_request', {
      ...unknown,
      pull_request: {
        ...unknown.pull_request,
        head: { ...unknown.pull_request.head, sha: raceHead },
        base: { ref: 'main', sha: newBaseSha },
        mergeable_state: 'clean',
      },
    });
    const readBranchHead = app.readBranchHead as ReturnType<typeof vi.fn>;
    const selectedBase = '7'.repeat(40);
    const advancedBase = '8'.repeat(40);
    readBranchHead.mockResolvedValueOnce(selectedBase).mockResolvedValueOnce(advancedBase);
    readPullRequest.mockResolvedValueOnce({
      number: 1,
      url: dirty.pull_request.html_url,
      headSha: raceHead,
      baseSha: advancedBase,
      mergeability: 'dirty',
    });
    await operations.processWebhook('push', { ...basePush, after: selectedBase });
    expect(
      (
        await scope1.database.query<{ lifecycle: { pr: { baseSha: string; mergeability: string } } }>(
          `SELECT lifecycle FROM corner_facts WHERE corner_id=$1`,
          [corner],
        )
      ).rows[0]?.lifecycle.pr,
    ).toMatchObject({ baseSha: advancedBase, mergeability: 'dirty' });
    expect(
      (
        await scope1.database.query(
          `SELECT 1 FROM agent_commands WHERE room_id=$1
      AND reason='corner_merge_conflict'`,
          [corner],
        )
      ).rowCount,
    ).toBe(4);

    let releaseOlderRead!: () => void;
    let olderReadStarted!: () => void;
    const olderRead = new Promise<void>((resolve) => {
      olderReadStarted = resolve;
    });
    const releaseOlder = new Promise<void>((resolve) => {
      releaseOlderRead = resolve;
    });
    const olderCandidate = 'a'.repeat(40);
    const newerCandidate = 'b'.repeat(40);
    readBranchHead
      .mockImplementationOnce(async () => {
        olderReadStarted();
        await releaseOlder;
        return olderCandidate;
      })
      .mockResolvedValueOnce(newerCandidate);
    readPullRequest.mockResolvedValueOnce({
      number: 1,
      url: dirty.pull_request.html_url,
      headSha: raceHead,
      baseSha: newerCandidate,
      mergeability: 'unknown',
    });
    const firstPush = operations.processWebhook('push', { ...basePush, after: olderCandidate });
    await olderRead;
    await otherServer.processWebhook('push', { ...basePush, after: newerCandidate });
    releaseOlderRead();
    await firstPush;
    expect(
      (
        await scope1.database.query<{ lifecycle: { pr: { baseSha: string; mergeability: string } } }>(
          `SELECT lifecycle FROM corner_facts WHERE corner_id=$1`,
          [corner],
        )
      ).rows[0]?.lifecycle.pr,
    ).toMatchObject({ baseSha: newerCandidate, mergeability: 'unknown' });
    readPullRequest.mockResolvedValueOnce({
      number: 1,
      url: dirty.pull_request.html_url,
      headSha: raceHead,
      baseSha: newerCandidate,
      mergeability: 'dirty',
    });
    await operations.refreshStaleMergeability(corner);
    // The same head is already woken; a later live read against a newer base
    // does not add a second conflict wake for it.
    expect(
      (
        await scope1.database.query(
          `SELECT 1 FROM agent_commands WHERE room_id=$1
      AND reason='corner_merge_conflict'`,
          [corner],
        )
      ).rowCount,
    ).toBe(4);
    await Promise.all([operations.stopCheckRefreshes(), otherServer.stopCheckRefreshes()]);
  });

  it("reconverges a stored-dirty PR to GitHub's cleared verdict and stops the conflict wake", async () => {
    const { corners, headSha, app } = await scope1.checksFixture();
    const corner = corners[0]!;
    await scope1.database.query(
      `UPDATE corner_github_cache SET lifecycle=jsonb_set(lifecycle,'{pr,mergeability}','"dirty"') WHERE corner_id=$1`,
      [corner],
    );
    const readPullRequest = app.readPullRequest as unknown as ReturnType<typeof vi.fn>;
    readPullRequest.mockResolvedValueOnce({
      number: 1,
      url: 'https://github.com/owner/widgets/pull/1',
      headSha,
      mergeability: 'clean',
    });
    const operations = new GitHubOperations(
      scope1.database, {} as GitHubOAuthClient, app as unknown as GitHubAppClient, 'secret',
    );
    await operations.refreshStaleMergeability(corner);
    expect(
      (
        await scope1.database.query<{ mergeability: string }>(
          `SELECT lifecycle->'pr'->>'mergeability' mergeability FROM corner_facts WHERE corner_id=$1`,
          [corner],
        )
      ).rows[0]?.mergeability,
    ).toBe('clean');
    expect(
      (
        await scope1.database.query(
          `SELECT 1 FROM agent_commands WHERE room_id=$1 AND reason='corner_merge_conflict'`,
          [corner],
        )
      ).rowCount,
    ).toBe(0);
  });

  it('keeps a still-conflicting PR dirty and does not duplicate the conflict wake', async () => {
    const { corners, headSha, app } = await scope1.checksFixture();
    const corner = corners[0]!;
    // The agent must be a corner member (not just a parent-Room member) for
    // the conflict wake's agent_commands row to be dispatchable.
    await scope1.database.query(
      `UPDATE corner_github_cache SET lifecycle=jsonb_set(lifecycle,'{pr,mergeability}','"dirty"') WHERE corner_id=$1`,
      [corner],
    );
    const readPullRequest = app.readPullRequest as unknown as ReturnType<typeof vi.fn>;
    readPullRequest.mockResolvedValue({
      number: 1,
      url: 'https://github.com/owner/widgets/pull/1',
      headSha,
      mergeability: 'dirty',
    });
    const operations = new GitHubOperations(
      scope1.database, {} as GitHubOAuthClient, app as unknown as GitHubAppClient, 'secret',
    );
    await operations.refreshStaleMergeability(corner);
    expect(
      (
        await scope1.database.query<{ mergeability: string }>(
          `SELECT lifecycle->'pr'->>'mergeability' mergeability FROM corner_facts WHERE corner_id=$1`,
          [corner],
        )
      ).rows[0]?.mergeability,
    ).toBe('dirty');
    expect(
      (
        await scope1.database.query(
          `SELECT 1 FROM agent_commands WHERE room_id=$1 AND reason='corner_merge_conflict'`,
          [corner],
        )
      ).rowCount,
    ).toBe(1);
    // A second periodic sweep over the same unresolved conflict must not fire again.
    await operations.refreshStaleMergeability(corner);
    expect(
      (
        await scope1.database.query(
          `SELECT 1 FROM agent_commands WHERE room_id=$1 AND reason='corner_merge_conflict'`,
          [corner],
        )
      ).rowCount,
    ).toBe(1);
  });

  it('Reproduction C1-1: a clean PR is never woken from a webhook payload alone', async () => {
    const { corners, headSha, app } = await scope1.checksFixture();
    const corner = corners[0]!;
    const readPullRequest = app.readPullRequest as unknown as ReturnType<typeof vi.fn>;
    readPullRequest.mockResolvedValue({
      number: 1,
      url: 'https://github.com/owner/widgets/pull/1',
      headSha,
      mergeability: 'clean',
    });
    const operations = new GitHubOperations(
      scope1.database, {} as GitHubOAuthClient, app as unknown as GitHubAppClient, 'secret',
    );
    await operations.processWebhook('pull_request', {
      action: 'synchronize',
      installation: { id: 77 },
      repository: { full_name: 'owner/widgets' },
      pull_request: {
        number: 1,
        title: 'Fix checks',
        html_url: 'https://github.com/owner/widgets/pull/1',
        head: { ref: 'feature/corner-333333330001', sha: headSha },
        base: { ref: 'main', sha: '4'.repeat(40) },
        mergeable_state: 'dirty',
        merged: false,
      },
    });
    const count = (
      await scope1.database.query(
        `SELECT 1 FROM agent_commands WHERE room_id=$1 AND reason='corner_merge_conflict'`,
        [corner],
      )
    ).rowCount;
    console.info(
      `Reproduction C1-1: wrong=1 conflict wake from a stale payload; right=0; observed=${count}`,
    );
    expect(count).toBe(0);
  });

  it('Reproduction C1-2: a new base does not wake the same head a second time', async () => {
    const { corners, headSha, app } = await scope1.checksFixture();
    const corner = corners[0]!;
    await scope1.database.query(
      `UPDATE corner_facts
       SET lifecycle=jsonb_set(
         jsonb_set(
           jsonb_set(lifecycle,'{pr,baseSha}',to_jsonb($2::text)),
           '{pr,mergeability}','"dirty"'),
         '{pr,targetBranch}','"main"')
       WHERE corner_id=$1`,
      [corner, '4'.repeat(40)],
    );
    const appWithHead = app as unknown as { readBranchHead: ReturnType<typeof vi.fn> };
    appWithHead.readBranchHead = vi.fn(async () => '4'.repeat(40));
    const readPullRequest = app.readPullRequest as unknown as ReturnType<typeof vi.fn>;
    readPullRequest.mockResolvedValue({
      number: 1,
      url: 'https://github.com/owner/widgets/pull/1',
      headSha,
      baseSha: '4'.repeat(40),
      mergeability: 'dirty',
    });
    const operations = new GitHubOperations(
      scope1.database, {} as GitHubOAuthClient, app as unknown as GitHubAppClient, 'secret',
    );
    // The live read confirms the conflict at the current base and wakes once.
    await operations.refreshStaleMergeability(corner);
    expect(
      (
        await scope1.database.query(
          `SELECT 1 FROM agent_commands WHERE room_id=$1 AND reason='corner_merge_conflict'`,
          [corner],
        )
      ).rowCount,
    ).toBe(1);
    // main advances; GitHub still reports the OLD dirty verdict for the same head.
    appWithHead.readBranchHead.mockResolvedValue('5'.repeat(40));
    await operations.processWebhook('push', {
      installation: { id: 77 },
      repository: { full_name: 'owner/widgets' },
      ref: 'refs/heads/main',
      after: '5'.repeat(40),
    });
    const count = (
      await scope1.database.query(
        `SELECT 1 FROM agent_commands WHERE room_id=$1 AND reason='corner_merge_conflict'`,
        [corner],
      )
    ).rowCount;
    console.info(`Reproduction C1-2: wrong=2 wakes for one head; right=1; observed=${count}`);
    expect(count).toBe(1);
  });

  it('Reproduction C2-1: a failing check wake names the failing check, not the passing trigger', async () => {
    const { corners, headSha, app } = await scope1.checksFixture();
    const corner = corners[0]!;
    await scope1.database.query(`DELETE FROM agent_commands WHERE room_id=$1`, [corner]);
    app.readCommitCheckRollup.mockResolvedValue({
      state: 'failed',
      total: 2,
      failing: ['typecheck'],
      checks: [
        { name: 'lint', status: 'passed' },
        { name: 'typecheck', status: 'failed' },
      ],
    });
    const operations = new GitHubOperations(
      scope1.database, {} as GitHubOAuthClient, app as unknown as GitHubAppClient, 'secret',
    );
    await operations.processWebhook('check_run', {
      action: 'completed',
      installation: { id: 77 },
      repository: { full_name: 'owner/widgets' },
      check_run: {
        name: 'lint',
        status: 'completed',
        conclusion: 'success',
        head_sha: headSha,
        check_suite: { head_branch: 'feature/corner-333333330001', head_sha: headSha },
      },
    });
    const command = (
      await scope1.database.query<{ body: string }>(
        `SELECT message.text body
         FROM agent_commands command JOIN messages message ON message.id=command.source_message_id
         WHERE command.room_id=$1 AND command.reason='corner_check'`,
        [corner],
      )
    ).rows[0];
    console.info(`Reproduction C2-1: failing wake body="${command?.body ?? ''}"`);
    expect(command?.body).toBe('Check failed · typecheck · 1111111');
    expect((await readAgentCommands(scope1.database, REVIEWER, corner)).commands[0]?.source.body).toContain('typecheck');
  });

  it('Reproduction R1: PR synchronize poke-then-collect resolves dirty after unknown, dedupes per (corner,head,base), and stops once concrete', async () => {
    const { corners, app } = await scope1.checksFixture();
    const corner = corners[0]!;
    const headSha = '2'.repeat(40);
    const baseSha = '4'.repeat(40);
    app.readCommitCheckRollup.mockResolvedValue({ state: 'pending', total: 0, failing: [], checks: [] });
    const readPullRequest = app.readPullRequest as ReturnType<typeof vi.fn>;
    readPullRequest
      .mockResolvedValueOnce({ number: 1, url: 'https://github.com/owner/widgets/pull/1', headSha, baseSha, mergeability: 'unknown' })
      .mockResolvedValueOnce({ number: 1, url: 'https://github.com/owner/widgets/pull/1', headSha, baseSha, mergeability: 'unknown' })
      .mockResolvedValueOnce({ number: 1, url: 'https://github.com/owner/widgets/pull/1', headSha, baseSha, mergeability: 'dirty' });
    const operations = new GitHubOperations(scope1.database, {} as GitHubOAuthClient, app as unknown as GitHubAppClient, 'secret');
    vi.useFakeTimers();
    try {
      const syncPayload = {
        action: 'synchronize', installation: { id: 77 }, repository: { full_name: 'owner/widgets' },
        pull_request: {
          number: 1, title: 'Fix checks', html_url: 'https://github.com/owner/widgets/pull/1',
          head: { ref: 'feature/corner-333333330001', sha: headSha }, base: { ref: 'main', sha: baseSha },
          mergeable_state: 'unknown', merged: false,
        },
      };
      const mergeability = async () => (await scope1.database.query<{ mergeability: string }>(
        `SELECT lifecycle->'pr'->>'mergeability' mergeability FROM corner_facts WHERE corner_id=$1`, [corner],
      )).rows[0]?.mergeability;
      await operations.processWebhook('pull_request', syncPayload, 'sync-1');
      expect(readPullRequest).toHaveBeenCalledTimes(1);
      // Duplicate webhook for the same (corner, head, base) pokes once but keeps only one follow-up.
      await operations.processWebhook('pull_request', syncPayload, 'sync-2');
      expect(readPullRequest).toHaveBeenCalledTimes(2);
      expect(await mergeability()).toBe('unknown');
      await vi.advanceTimersByTimeAsync(3_000);
      expect(readPullRequest).toHaveBeenCalledTimes(3);
      expect(await mergeability()).toBe('dirty');
      expect((await scope1.database.query(
        `SELECT 1 FROM messages WHERE room_id=$1 AND card_type='github-corner-note' AND system_event->'object'->>'text'='1 merge conflict'`,
        [corner],
      )).rowCount).toBe(1);
      expect((await scope1.database.query(
        `SELECT 1 FROM agent_commands WHERE room_id=$1 AND reason='corner_merge_conflict'`, [corner],
      )).rowCount).toBe(1);
      // Stops scheduling further reads once concrete.
      await vi.advanceTimersByTimeAsync(120_000);
      expect(readPullRequest).toHaveBeenCalledTimes(3);
    } finally {
      await operations.stopCheckRefreshes();
      vi.useRealTimers();
    }
  });

  it('Reproduction R1: base-branch push poke-then-collect resolves dirty, stops at hard cap when unknown, and respects rate-limit cooldown', async () => {
    const { corners, headSha, app } = await scope1.checksFixture();
    const corner = corners[0]!;
    await scope1.database.query(
      `UPDATE corner_github_cache SET lifecycle=jsonb_set(lifecycle,'{pr,targetBranch}','"main"') WHERE corner_id=$1`, [corner],
    );
    const readBranchHead = vi.fn();
    Object.assign(app, { readBranchHead });
    const readPullRequest = app.readPullRequest as ReturnType<typeof vi.fn>;
    const operations = new GitHubOperations(scope1.database, {} as GitHubOAuthClient, app as unknown as GitHubAppClient, 'secret');
    vi.useFakeTimers();
    try {
      const base1 = '4'.repeat(40);
      readBranchHead.mockResolvedValue(base1);
      readPullRequest
        .mockResolvedValueOnce({ number: 1, url: 'https://github.com/owner/widgets/pull/1', headSha, baseSha: base1, mergeability: 'unknown' })
        .mockResolvedValueOnce({ number: 1, url: 'https://github.com/owner/widgets/pull/1', headSha, baseSha: base1, mergeability: 'unknown' })
        .mockResolvedValueOnce({ number: 1, url: 'https://github.com/owner/widgets/pull/1', headSha, baseSha: base1, mergeability: 'dirty' });
      const pushBase = (after: string) => operations.processWebhook('push', {
        installation: { id: 77 }, repository: { full_name: 'owner/widgets' }, ref: 'refs/heads/main', after,
      });
      await pushBase(base1);
      expect(readPullRequest).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(readPullRequest).toHaveBeenCalledTimes(2);
      expect((await scope1.database.query(`SELECT 1 FROM agent_commands WHERE room_id=$1 AND reason='corner_merge_conflict'`, [corner])).rowCount).toBe(0);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(readPullRequest).toHaveBeenCalledTimes(3);
      expect((await scope1.database.query<{ mergeability: string }>(
        `SELECT lifecycle->'pr'->>'mergeability' mergeability FROM corner_facts WHERE corner_id=$1`, [corner],
      )).rows[0]?.mergeability).toBe('dirty');
      expect((await scope1.database.query(`SELECT 1 FROM agent_commands WHERE room_id=$1 AND reason='corner_merge_conflict'`, [corner])).rowCount).toBe(1);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(readPullRequest).toHaveBeenCalledTimes(3);

      // Hard cap: when GitHub stays unknown across all retries, stop after 1 poke + 3 follow-ups.
      const base2 = '5'.repeat(40);
      readBranchHead.mockResolvedValue(base2);
      readPullRequest.mockResolvedValue({ number: 1, url: 'https://github.com/owner/widgets/pull/1', headSha, baseSha: base2, mergeability: 'unknown' });
      const beforeCap = readPullRequest.mock.calls.length;
      await pushBase(base2);
      expect(readPullRequest).toHaveBeenCalledTimes(beforeCap + 1);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(readPullRequest).toHaveBeenCalledTimes(beforeCap + 2);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(readPullRequest).toHaveBeenCalledTimes(beforeCap + 3);
      await vi.advanceTimersByTimeAsync(25_000);
      expect(readPullRequest).toHaveBeenCalledTimes(beforeCap + 4);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(readPullRequest).toHaveBeenCalledTimes(beforeCap + 4);

      // Installation rate-limit cooldown suppresses follow-up reads.
      const base3 = '6'.repeat(40);
      readBranchHead.mockResolvedValue(base3);
      await scope1.database.query(
        `UPDATE github_installations SET api_retry_at=$2::timestamptz WHERE installation_id=$1`,
        [77, new Date(Date.now() + 300_000).toISOString()],
      );
      const beforeCooldown = readPullRequest.mock.calls.length;
      await pushBase(base3);
      expect(readPullRequest).toHaveBeenCalledTimes(beforeCooldown + 1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(readPullRequest).toHaveBeenCalledTimes(beforeCooldown + 1);
    } finally {
      await operations.stopCheckRefreshes();
      vi.useRealTimers();
    }
  });

  it('superseded follow-up probes cannot record for or cancel a replacement push between preflight and refresh or in flight', async () => {
    const { corners, app } = await scope1.checksFixture();
    const corner = corners[0]!;
    const [headA, headB, headC, headD, baseSha] = ['2', '3', '5', '6', '4'].map((c) => c.repeat(40)) as [string, string, string, string, string];
    app.readCommitCheckRollup.mockResolvedValue({ state: 'pending', total: 0, failing: [], checks: [] });
    const readPullRequest = app.readPullRequest as ReturnType<typeof vi.fn>;
    const operations = new GitHubOperations(scope1.database, {} as GitHubOAuthClient, app as unknown as GitHubAppClient, 'secret');
    const otherServer = new GitHubOperations(scope1.database, {} as GitHubOAuthClient, app as unknown as GitHubAppClient, 'secret');
    const sync = (sha: string) => ({
      action: 'synchronize', installation: { id: 77 }, repository: { full_name: 'owner/widgets' },
      pull_request: {
        number: 1, title: 'Fix checks', html_url: 'https://github.com/owner/widgets/pull/1',
        head: { ref: 'feature/corner-333333330001', sha }, base: { ref: 'main', sha: baseSha },
        mergeable_state: 'unknown', merged: false,
      },
    });
    const readPrState = async () => (await scope1.database.query<{ pr: { headSha: string; mergeability: string } }>(
      `SELECT lifecycle->'pr' pr FROM corner_facts WHERE corner_id=$1`, [corner],
    )).rows[0]!.pr;
    const conflictWakes = async () => (await scope1.database.query(
      `SELECT 1 FROM agent_commands WHERE room_id=$1 AND reason='corner_merge_conflict'`, [corner],
    )).rowCount;
    vi.useFakeTimers();
    try {
      // 1. Superseded between preflight and refresh (cross-replica so local signal is not aborted):
      readPullRequest
        .mockResolvedValueOnce({ number: 1, url: 'https://github.com/owner/widgets/pull/1', headSha: headA, baseSha, mergeability: 'unknown' })
        .mockResolvedValueOnce({ number: 1, url: 'https://github.com/owner/widgets/pull/1', headSha: headB, baseSha, mergeability: 'unknown' })
        .mockResolvedValueOnce({ number: 1, url: 'https://github.com/owner/widgets/pull/1', headSha: headB, baseSha, mergeability: 'dirty' });
      await operations.processWebhook('pull_request', sync(headA), 'sup-a');
      const rawQuery = scope1.database.query.bind(scope1.database);
      let injected = false;
      const querySpy = vi.spyOn(scope1.database, 'query').mockImplementation(async (...args: Parameters<typeof rawQuery>) => {
        const result = await rawQuery(...args);
        if (!injected && typeof args[0] === 'string' && args[0].includes('install.api_retry_at::text retry_at')) {
          injected = true;
          await otherServer.processWebhook('pull_request', sync(headB), 'sup-b');
        }
        return result;
      });
      await vi.advanceTimersByTimeAsync(3_000);
      querySpy.mockRestore();
      expect(readPullRequest).toHaveBeenCalledTimes(2);
      expect(await readPrState()).toMatchObject({ headSha: headB, mergeability: 'unknown' });
      expect(await conflictWakes()).toBe(0);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(readPullRequest).toHaveBeenCalledTimes(3);
      expect(await readPrState()).toMatchObject({ headSha: headB, mergeability: 'dirty' });
      expect(await conflictWakes()).toBe(1);

      // 2. Superseded while in flight inside readPullRequest (same-replica cancellation):
      let probeStarted!: () => void;
      let releaseProbe!: () => void;
      const inFlight = new Promise<void>((resolve) => { probeStarted = resolve; });
      const gateProbe = new Promise<void>((resolve) => { releaseProbe = resolve; });
      readPullRequest
        .mockResolvedValueOnce({ number: 1, url: 'https://github.com/owner/widgets/pull/1', headSha: headC, baseSha, mergeability: 'unknown' })
        .mockImplementationOnce(async () => {
          probeStarted();
          await gateProbe;
          return { number: 1, url: 'https://github.com/owner/widgets/pull/1', headSha: headC, baseSha, mergeability: 'dirty' };
        })
        .mockResolvedValueOnce({ number: 1, url: 'https://github.com/owner/widgets/pull/1', headSha: headD, baseSha, mergeability: 'unknown' })
        .mockResolvedValueOnce({ number: 1, url: 'https://github.com/owner/widgets/pull/1', headSha: headD, baseSha, mergeability: 'dirty' });
      await operations.processWebhook('pull_request', sync(headC), 'sup-c');
      const tickC = vi.advanceTimersByTimeAsync(3_000);
      await inFlight;
      await operations.processWebhook('pull_request', sync(headD), 'sup-d');
      releaseProbe();
      await tickC;
      expect(await readPrState()).toMatchObject({ headSha: headD, mergeability: 'unknown' });
      expect(await conflictWakes()).toBe(1);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await readPrState()).toMatchObject({ headSha: headD, mergeability: 'dirty' });
      expect(await conflictWakes()).toBe(2);
    } finally {
      await Promise.all([operations.stopCheckRefreshes(), otherServer.stopCheckRefreshes()]);
      vi.useRealTimers();
    }
  });
});
