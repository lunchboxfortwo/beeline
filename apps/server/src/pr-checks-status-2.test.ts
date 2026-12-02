import { cornerFeatureBranch, describe, expect, it, R, C, A, AUTHOR, REVIEWER, URL, SHA, db, operations, daemon, head, rollupState, mergeableState, pullBaseSha, mainHead, failMergeabilityRead, workflowCount, registeredCount, onWorkflowRead, gate, graphqlRequests, ownPr, rootFixture, fixtureScope2 } from './test-support-pr-checks-status.test-support.js';

describe('zero-check worker completion', () => {
const scope2 = fixtureScope2();

  async function expectNoCiReview(reasons: string[]) {
    expect(reasons).toEqual(['corner_review_dispatch']);
    const reviews = (await rootFixture.db.query(
      `SELECT reason,review_context FROM agent_commands
       WHERE room_id=$1 AND agent_id=$2 AND state='pending'`, [C,REVIEWER],
    )).rows;
    expect(reviews).toEqual([expect.objectContaining({
      reason: 'corner_review_dispatch',
      review_context: expect.objectContaining({
        cornerId: C,headSha: SHA,pullRequest: 614,
        checks: {status:'passing',checks:null},
      }),
    })]);
  }



  it('finishes a head with workflows but no registered suites or runs in one explicit confirmation', async () => {
    rootFixture.rollupState = null;
    rootFixture.workflowCount = 2;
    rootFixture.registeredCount = 0;
    rootFixture.mergeableState = 'clean';
    rootFixture.pullBaseSha = rootFixture.mainHead;
    const after = await scope2.finishPrTurn(rootFixture.mainHead);
    expect(after.lifecycle).toMatchObject({ checks: 'passing', checksSummary: { total: 0 } });
    await expectNoCiReview(after.reviewer);
  }, 20_000);


  it('does not transfer absence evidence to a head pushed during confirmation', async () => {
    // Branch protection makes `test` the CI gate.
    rootFixture.requiredContexts = ['test'];
    rootFixture.rollupState = null;
    rootFixture.mergeableState = 'clean';
    rootFixture.pullBaseSha = rootFixture.mainHead;
    rootFixture.onWorkflowRead = async () => { rootFixture.head = 'f'.repeat(40); };
    const after = await scope2.finishPrTurn(rootFixture.mainHead);
    expect(after.lifecycle.checks).not.toBe('passing');
    expect(after.reviewer).toEqual([]);
  });


  it('does not overwrite a concurrent check webhook with an older empty read', async () => {
    // Branch protection makes `test` the CI gate.
    rootFixture.requiredContexts = ['test'];
    rootFixture.rollupState = null;
    rootFixture.mergeableState = 'clean';
    rootFixture.pullBaseSha = rootFixture.mainHead;
    rootFixture.onWorkflowRead = async () => {
      rootFixture.rollupState = 'PENDING';
      await rootFixture.operations.processWebhook('check_run', {
        installation: { id: 77 }, repository: { id: 101, full_name: 'owner/widgets' }, action: 'created',
        check_run: { id: 1, name: 'test', status: 'in_progress', conclusion: null,
          check_suite: { head_branch: cornerFeatureBranch(C), head_sha: SHA } },
      });
      // The next provider read lags the webhook's committed rollup.
      rootFixture.rollupState = null;
    };
    const after = await scope2.finishPrTurn(rootFixture.mainHead);
    expect(after.lifecycle).toMatchObject({ checks: 'pending', checksSummary: { total: 1 } });
    expect(after.reviewer).toEqual([]);
  });


  it.each([
    `PR: ${URL}\nReady for review.`,
    'Checks are still pending; nothing to push.',
    '@owner the change is ready for review.',
  ])('Reproduction ZC-2: dispatches no-CI review after reply %s', async (text) => {
    rootFixture.rollupState = null;
    rootFixture.mergeableState = 'clean';
    rootFixture.pullBaseSha = rootFixture.mainHead;
    const after = await scope2.finishPrTurn(rootFixture.mainHead, text);
    console.info(
      `Reproduction ZC-2: zero contexts, worker completed; reviewer commands=${JSON.stringify(after.reviewer)}`,
    );
    await expectNoCiReview(after.reviewer);
    expect(after.lifecycle).toMatchObject({ checks: 'passing', checksSummary: { total: 0 } });
    expect(after.worker).toEqual([]);
    expect(await gate()).toMatchObject({ approved: false, mergeAllowed: false });
  });


  it.each(['PENDING', 'FAILURE'])('keeps configured CI gated when checks are %s', async (state) => {
    // Branch protection makes `test` the CI gate.
    rootFixture.requiredContexts = ['test'];
    rootFixture.rollupState = state;
    rootFixture.mergeableState = 'clean';
    rootFixture.pullBaseSha = rootFixture.mainHead;
    const after = await scope2.finishPrTurn(rootFixture.mainHead, 'Ready for review.');
    expect(after.reviewer).toEqual([]);
    expect(after.lifecycle.checks).not.toBe('passing');
    expect(await gate()).toMatchObject({
      checks: state === 'PENDING' ? 'pending' : 'failed',
      checkCount: 1,
      mergeAllowed: false,
    });
  });


  it('keeps waiting when the live pull request read fails', async () => {
    rootFixture.rollupState = null;
    rootFixture.mergeableState = 'clean';
    rootFixture.pullBaseSha = rootFixture.mainHead;
    rootFixture.failMergeabilityRead = true;
    const after = await scope2.finishPrTurn(rootFixture.mainHead);
    expect(after.lifecycle.pr.mergeability).toBe('unknown');
    expect(after.lifecycle.checks).not.toBe('passing');
    expect(after.lifecycle.checksSummary).toBeUndefined();
    expect(after.reviewer).toEqual([]);
    expect(after.worker).toEqual([]);
  });
});


it('Reproduction idle-1: a lost completion waits for explicit operator reconciliation', async () => {
  await ownPr();
  await rootFixture.db.query('UPDATE rooms SET reviewer_agent_id=$2 WHERE id=$1',[R,REVIEWER]);
  rootFixture.rollupState='PENDING';
  expect(await gate(AUTHOR)).toMatchObject({checks:'pending'});
  const before=graphqlRequests().length;
  rootFixture.rollupState='SUCCESS';
  expect(graphqlRequests()).toHaveLength(before);
  expect((await rootFixture.db.query(`SELECT lifecycle->>'checks' checks FROM corner_facts WHERE corner_id=$1`,[AUTHOR])).rows[0]?.checks).toBe('pending');
  await rootFixture.operations.prChecksStatus({cornerId:AUTHOR});
  expect(graphqlRequests()).toHaveLength(before+1);
  expect((await rootFixture.db.query(`SELECT lifecycle->>'checks' checks FROM corner_facts WHERE corner_id=$1`,[AUTHOR])).rows[0]?.checks).toBe('passing');
  expect((await rootFixture.daemon.execute('getAgentCommands',{roomId:AUTHOR},REVIEWER)).commands).toHaveLength(1);
});

it('Reproduction R1: live prChecksStatus on a dirty PR with zero checks records conflict, wakes implementer, and reports conflict status', async () => {
  await ownPr();
  await rootFixture.db.query(`UPDATE rooms SET reviewer_agent_id=$2 WHERE id=$1`, [R, REVIEWER]);
  await rootFixture.db.query(
    `UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`,
    [
      AUTHOR,
      JSON.stringify({
        lifecycle: 'in-review',
        checks: 'unknown',
        pr: { number: 614, url: URL, headSha: SHA, title: 'Work', targetBranch: 'main', mergeability: 'unknown' },
      }),
    ],
  );
  rootFixture.rollupState = null;
  rootFixture.workflowCount = 1;
  rootFixture.mergeableState = 'dirty';
  rootFixture.pullBaseSha = rootFixture.mainHead;
  const pullReadsBefore = rootFixture.requests.filter((url) => url.endsWith('/pulls/614')).length;

  const status = await gate(AUTHOR);

  expect(rootFixture.requests.filter((url) => url.endsWith('/pulls/614'))).toHaveLength(pullReadsBefore + 1);
  expect(status).toMatchObject({
    checks: 'pending',
    checkCount: 0,
    mergeability: 'dirty',
    mergeAllowed: false,
    blockedReason: 'the pull request has merge conflicts; no yes on this head',
    reviewerWake: {
      status: 'waiting',
      detail: 'The pull request has merge conflicts, so @reviewer has not been woken yet.',
    },
  });
  expect(status.blockedReason).not.toContain('checks are pending');
  const stored = (
    await rootFixture.db.query<{ mergeability: string }>(
      `SELECT lifecycle->'pr'->>'mergeability' mergeability FROM corner_facts WHERE corner_id=$1`,
      [AUTHOR],
    )
  ).rows[0]?.mergeability;
  expect(stored).toBe('dirty');
  const conflictNotes = (
    await rootFixture.db.query(
      `SELECT id FROM messages WHERE room_id=$1 AND card_type='github-corner-note' AND system_event->'object'->>'text'='1 merge conflict'`,
      [AUTHOR],
    )
  ).rows;
  expect(conflictNotes).toHaveLength(1);
  const wakes = (
    await rootFixture.db.query<{ agent_id: string; reason: string }>(
      `SELECT agent_id,reason FROM agent_commands WHERE room_id=$1 AND reason='corner_merge_conflict'`,
      [AUTHOR],
    )
  ).rows;
  expect(wakes).toEqual([{ agent_id: A, reason: 'corner_merge_conflict' }]);

  // A repeat live read while still conflicted does not duplicate the note or wake.
  await gate(AUTHOR);
  expect(
    (
      await rootFixture.db.query(
        `SELECT 1 FROM messages WHERE room_id=$1 AND card_type='github-corner-note' AND system_event->'object'->>'text'='1 merge conflict'`,
        [AUTHOR],
      )
    ).rowCount,
  ).toBe(1);
  expect(
    (
      await rootFixture.db.query(
        `SELECT 1 FROM agent_commands WHERE room_id=$1 AND reason='corner_merge_conflict'`,
        [AUTHOR],
      )
    ).rowCount,
  ).toBe(1);
  console.info(`Reproduction R1 (zero-check live read): mergeability=${stored} blockedReason="${status.blockedReason}" reviewerWake="${status.reviewerWake.detail}"`);
});
