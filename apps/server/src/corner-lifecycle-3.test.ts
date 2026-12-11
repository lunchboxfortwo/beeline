import { randomUUID, describe, expect, it, vi, migrateData, SYSTEM_IDENTITY_ID, PhoneService, DaemonService, LiveHub, systemLine, GitHubHttpError, advanceCorner, cornerMergeGate, CORNER_LIFECYCLE_CARD_TYPE, H, A, B, W, R, db, phone, daemon, github, githubRollupState, githubHead, githubApp, implementersMerge, cards, currentState, brief, open, claim, pushToCorner, greenHead, redHead, commands, result, SHA, branchOf, reasons, projected, inReview, approve, approved, mergedWebhook, say, revise, rootFixture, fixtureScope20, fixtureScope24, fixtureScope26 } from './test-support-corner-lifecycle.test-support.js';

describe('a person hands the corner to another agent (the implementer follows the tag)', () => {
const scope20 = fixtureScope20();


  it('a corner nobody redirected still wakes its opener', async () => {
    const cornerId = await open('owner/widgets');
    await redHead(cornerId, 3, SHA);
    expect((await reasons(cornerId, A)).filter((reason) => reason === 'corner_check')).toHaveLength(1);
    expect((await reasons(cornerId, B)).filter((reason) => reason === 'corner_check')).toHaveLength(0);
  });
});
describe('CI never escalates to a human', () => {
  it('keeps waking the implementer after more than 100 failing rounds', async () => {
    const cornerId = await open('owner/widgets');
    await pushToCorner(cornerId, '0'.repeat(40));
    for (let round = 1; round <= 101; round += 1) {
      const headSha = round.toString(16).padStart(40, '0');
      if (round > 1) await advanceCorner(rootFixture.db, cornerId, { kind: 'push', headSha, contents: { headSha } });
      await rootFixture.db.query(`UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`, [
        cornerId,
        JSON.stringify({ checks: 'failing', lifecycle: 'in-review', pr: { number: 4, url: 'https://github.com/owner/widgets/pull/4', headSha } }),
      ]);
      await systemLine(rootFixture.db, { roomId: cornerId, authorId: H, subject: { kind: 'github', name: 'GitHub' }, verb: 'found failing checks on', kind: 'check-failed' });
      expect(await currentState(cornerId)).toBe('working');
    }
    expect((await reasons(cornerId, A)).filter((reason) => reason === 'corner_check')).toHaveLength(101);
    const line = (
      await rootFixture.db.query<{ system_event: { subject: { id?: string } } }>(
        `SELECT system_event FROM messages WHERE room_id=$1 AND card_type='corner-checks-blocked'`,
        [cornerId],
      )
    ).rows;
    expect(line).toHaveLength(0);
    await pushToCorner(cornerId, 'f'.repeat(40));

  }, 60_000);
});
describe("the configured reviewer's verdict (AC-4)", () => {
  it('records PASS from a reviewer turn that was not the review dispatch (the Sol case)', async () => {
    const cornerId = await inReview();
    // Goosy is asked something by a person in the corner: its session never
    // booted as the reviewer, and the server alone decides the verdict.
    await rootFixture.db.query(`DELETE FROM agent_commands WHERE room_id=$1`, [cornerId]);
    await say(cornerId, '@goosy what do you think?');
    const [asked] = await commands(B, cornerId);
    expect(asked?.reason).not.toBe('subscribed_event');
    await claim(asked!);
    await expect(approve(cornerId)).resolves.toMatchObject({ headSha: SHA });
    await result(asked!, `approved ${SHA}`);
    expect(await currentState(cornerId)).toBe('idle');
    expect(await cornerMergeGate(rootFixture.db, cornerId, { number: 7, headSha: SHA })).toMatchObject({ approved: true });
    expect(await reasons(cornerId, A)).not.toContain('corner_land');
  });


  it('rejects a caller who is not the configured reviewer and a stale head by name; a brief revision does not stale it', async () => {
    const cornerId = await inReview();
    await expect(approve(cornerId, SHA, A)).rejects.toThrow(/^NOT_CONFIGURED_REVIEWER:/);
    await expect(approve(cornerId, '9'.repeat(40))).rejects.toThrow(/^STALE_HEAD:/);
    expect(await currentState(cornerId)).toBe('review');
    expect((await rootFixture.db.query(`SELECT 1 FROM corner_merge_approvals WHERE corner_id=$1`, [cornerId])).rowCount).toBe(0);
    await revise(cornerId);
    await expect(approve(cornerId)).resolves.toMatchObject({ headSha: SHA });
    expect(await cornerMergeGate(rootFixture.db, cornerId, { number: 7, headSha: SHA })).toMatchObject({ approved: true, open: true });
  });
});
describe('the implementer merges when the gate opens (AC-5)', () => {
  it('approval, landing and hold release remain separate server operations', async () => {
    const cornerId = await inReview();
    const land = vi.fn(async () => true);
    const wired = new DaemonService(rootFixture.db, new LiveHub(), undefined, undefined, false, undefined, false, undefined,
      (input, confirm) => rootFixture.github.prChecksStatus(input, confirm), undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, land);
    await expect(wired.execute('mergeCorner', { cornerId }, A)).resolves.toMatchObject({ status: 'blocked' });
    expect((await rootFixture.db.query(`SELECT 1 FROM corner_merge_approvals WHERE corner_id=$1`, [cornerId])).rowCount).toBe(0);
    const hold = await rootFixture.phone.execute('setCornerHold', { cornerId }, H);
    await approve(cornerId);
    expect(land).not.toHaveBeenCalled();
    expect(await rootFixture.github.prChecksStatus({ cornerId })).toMatchObject({ approved: true, held: true, mergeAllowed: false });
    await expect(wired.execute('mergeCorner', { cornerId }, A)).resolves.toMatchObject({ status: 'blocked', blocker: expect.stringContaining('hold') });
    expect(land).not.toHaveBeenCalled();
    expect((await rootFixture.db.query(`SELECT released_at FROM corner_merge_holds WHERE id=$1`, [hold.holdId])).rows[0]).toEqual({ released_at: null });
    expect((await rootFixture.db.query(`SELECT archived_at FROM rooms WHERE id=$1`, [cornerId])).rows[0]).toEqual({ archived_at: null });
  });


  it('opens the gate only for a yes from the configured reviewer only, on the current head with no hold', async () => {
    const peer = 'f'.repeat(64);
    await rootFixture.db.query(`INSERT INTO identities(id,kind,name) VALUES($1,'human',$1) ON CONFLICT DO NOTHING`, [peer]);
    await rootFixture.db.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,NULL,$2,'member') ON CONFLICT DO NOTHING`, [W, peer]);
    const reviewerYes = await approved();
    const briefEdited = await approved();
    const workerYoloOff = await approved();
    const personYes = await approved();
    const held = await approved();
    const unapproved = await approved();
    const staleHead = await approved();
    const authorYes = await approved();
    const memberYes = await approved();
    await revise(briefEdited);
    await rootFixture.db.query(`UPDATE agents SET yolo_mode=false WHERE agent_id=$1`, [A]);
    await rootFixture.db.query(`UPDATE corner_merge_approvals SET approved_by=$2 WHERE corner_id=$1`, [personYes, H]);
    await rootFixture.phone.execute('setCornerHold', { cornerId: held }, H);
    await rootFixture.db.query(`DELETE FROM corner_merge_approvals WHERE corner_id=$1`, [unapproved]);
    await rootFixture.db.query(`UPDATE corner_merge_approvals SET head_sha=$2 WHERE corner_id=$1`, [staleHead, '9'.repeat(40)]);
    await rootFixture.db.query(`UPDATE corner_merge_approvals SET approved_by=$2 WHERE corner_id=$1`, [authorYes, A]);
    await rootFixture.db.query(`UPDATE corner_merge_approvals SET approved_by=$2 WHERE corner_id=$1`, [memberYes, peer]);
    const opened = [reviewerYes, briefEdited, workerYoloOff];
    for (const cornerId of [...opened, held, unapproved, staleHead, authorYes, memberYes]) {
      const gate = await cornerMergeGate(rootFixture.db, cornerId, { number: 7, headSha: SHA });
      expect(gate.open).toBe(opened.includes(cornerId));
      expect(gate.approved).toBe(cornerId !== unapproved && cornerId !== staleHead && cornerId !== authorYes && cornerId !== memberYes && cornerId !== personYes);
      expect(gate).not.toHaveProperty('isWorkerYolo');
      expect(gate).not.toHaveProperty('expressMergeOrdered');
      expect(gate).not.toHaveProperty('approvalPending');
    }
    const status = await rootFixture.github.prChecksStatus({ cornerId: reviewerYes });
    expect(status).toMatchObject({ stage: 'checking', approved: true, held: false, mergeAllowed: true });
    expect(status).not.toHaveProperty('rule');
    expect(status).not.toHaveProperty('recordedChecks');
  });


  it('Reproduction R5c: a departed self-reviewer cannot call merge; the gate no longer requires a reviewer', async () => {
    const cornerId = await open('owner/widgets');
    // Seed a legacy inherited conflict to exercise departure after assignment.
    await rootFixture.db.query('UPDATE rooms SET reviewer_agent_id=$2 WHERE id=$1', [R, A]);
    await greenHead(cornerId, 7, SHA);
    await rootFixture.db.query(`UPDATE memberships SET removed_at=now() WHERE room_id=$1 AND identity_id=$2`, [R, A]);
    rootFixture.githubHead = SHA;
    rootFixture.githubRollupState = 'passed';
    // One reviewer list: a reviewer who left the parent Room is no reviewer.
    expect(await cornerMergeGate(rootFixture.db, cornerId, { number: 7, headSha: SHA }))
      .toMatchObject({ reviewerExists: false, approved: false, open: true });
    await advanceCorner(rootFixture.db, cornerId, { kind: 'reconcile' });
    expect((await rootFixture.db.query(`SELECT text FROM messages WHERE room_id=$1 AND text LIKE '%could not be reached%'`, [cornerId])).rows)
      .toHaveLength(0);
    await expect(rootFixture.daemon.execute('mergeCorner', { cornerId }, A)).rejects.toThrow();
    expect(rootFixture.githubApp.mergePullRequest).not.toHaveBeenCalled();
  });

  it('after green checks and PASS, merge_thread merges the exact head, then lands on the merge webhook', async () => {
    const cornerId = await inReview();
    const implementerBefore = await reasons(cornerId, A);
    const [review] = await commands(B, cornerId);
    await claim(review!);
    await approve(cornerId);
    await result(review!, '');
    expect(await currentState(cornerId)).toBe('idle');
    expect(await reasons(cornerId, A)).toEqual(implementerBefore);
    rootFixture.githubHead = SHA;
    rootFixture.githubRollupState = 'passed';
    // Nothing merges until the implementer asks.
    expect(rootFixture.githubApp.mergePullRequest).not.toHaveBeenCalled();
    // Archival stops queue items directly, without enqueueing a second Stop command.
    const wiredDaemon = new DaemonService(rootFixture.db, new LiveHub(), undefined, undefined, false, undefined, false, undefined,
      (input, confirmZeroChecks) => rootFixture.github.prChecksStatus(input, confirmZeroChecks), undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, (id: string) => rootFixture.github.landCornerOutcome(id));
    await expect(wiredDaemon.execute('mergeCorner', { cornerId }, A))
      .resolves.toEqual({ status: 'merge-started', headSha: SHA });
    expect(rootFixture.githubApp.mergePullRequest).toHaveBeenCalledTimes(1);
    expect(rootFixture.githubApp.mergePullRequest).toHaveBeenCalledWith(77, 101, 'owner/widgets', 7, SHA);
    expect(rootFixture.githubApp.deleteBranch).not.toHaveBeenCalled();
    await mergedWebhook(cornerId, 7, SHA);
    expect(rootFixture.githubApp.deleteBranch).toHaveBeenCalledWith(77, 101, 'owner/widgets', branchOf(cornerId));
    expect(await currentState(cornerId)).toBe('archived');
    expect(await projected(cornerId)).toBe('archived');
    expect((await reasons(cornerId, A)).filter(reason => reason !== 'corner_close'))
      .toEqual(implementerBefore);
    expect((await rootFixture.db.query(`SELECT 1 FROM agent_commands
      WHERE room_id=$1 AND agent_id=$2 AND action='stop' AND reason='corner_close'`, [cornerId, A])).rowCount)
      .toBe(0);
    expect(
      (await rootFixture.db.query(`SELECT 1 FROM rooms WHERE id=$1 AND archived_at IS NOT NULL`, [cornerId])).rowCount,
    ).toBe(1);
    expect((await rootFixture.db.query(`SELECT 1 FROM agent_commands WHERE room_id=$1
      AND action IN ('input','resume') AND state IN ('pending','claimed')`, [cornerId])).rowCount).toBe(0);
    expect((await rootFixture.db.query(`SELECT 1 FROM agent_turns WHERE room_id=$1
      AND status='working'`, [cornerId])).rowCount).toBe(0);
  });


  it.each(['agent', 'phone'] as const)('R1 %s close closes the PR and archives a held corner', async path => {
    const cornerId = await inReview();
    const hold = await rootFixture.phone.execute('setCornerHold', { cornerId }, H);
    const wiredDaemon = new DaemonService(rootFixture.db, new LiveHub(), undefined, undefined, false, undefined, false, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, id => rootFixture.github.closeCornerPullRequest(id));
    const wiredPhone = new PhoneService(rootFixture.db, 'http://test', rootFixture.github);
    if (path === 'agent') await wiredDaemon.execute('archiveCorner', { cornerId }, A);
    else await wiredPhone.execute('requestCornerClose', { roomId: cornerId }, H);
    expect(rootFixture.githubApp.closePullRequest).toHaveBeenCalledWith(77, 101, 'owner/widgets', 7);
    expect((await rootFixture.db.query(`SELECT archived_at IS NOT NULL archived FROM rooms WHERE id=$1`, [cornerId])).rows[0]!.archived).toBe(true);
    expect(await currentState(cornerId)).toBe('archived');
    expect((await rootFixture.db.query(`SELECT lifecycle->'pr' pr FROM corner_facts WHERE corner_id=$1`, [cornerId])).rows[0]!.pr).toBeNull();
    expect((await rootFixture.db.query(`SELECT released_at FROM corner_merge_holds WHERE id=$1`, [hold.holdId])).rows[0]!.released_at).not.toBeNull();
    console.log(`R1 Demonstrated: ${path} close closes the PR, archives the held corner and releases its hold.`);
  });


  it.each(['agent', 'phone'] as const)('R1 %s close still archives when GitHub fails', async path => {
    const cornerId = await inReview();
    rootFixture.githubApp.closePullRequest.mockRejectedValueOnce(new Error('GitHub unavailable'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const wiredDaemon = new DaemonService(rootFixture.db, new LiveHub(), undefined, undefined, false, undefined, false, undefined,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, id => rootFixture.github.closeCornerPullRequest(id));
      if (path === 'agent') await wiredDaemon.execute('archiveCorner', { cornerId }, A);
      else await new PhoneService(rootFixture.db, 'http://test', rootFixture.github).execute('requestCornerClose', { roomId: cornerId }, H);
      expect((await rootFixture.db.query(`SELECT archived_at IS NOT NULL archived FROM rooms WHERE id=$1`, [cornerId])).rows[0]!.archived).toBe(true);
      expect(await currentState(cornerId)).toBe('archived');
      expect(log).toHaveBeenCalledWith(expect.stringContaining('closing thread anyway'), expect.any(Error));
    } finally {
      log.mockRestore();
    }
  });



  it('does not close or alter a merged corner PR', async () => {
    const cornerId = await inReview();
    await mergedWebhook(cornerId, 7, SHA);
    const before = (await rootFixture.db.query(`SELECT lifecycle FROM corner_facts WHERE corner_id=$1`, [cornerId])).rows[0]!.lifecycle;
    await expect(rootFixture.github.closeCornerPullRequest(cornerId)).resolves.toMatchObject({ status: 'blocked' });
    expect(rootFixture.githubApp.closePullRequest).not.toHaveBeenCalled();
    expect((await rootFixture.db.query(`SELECT lifecycle FROM corner_facts WHERE corner_id=$1`, [cornerId])).rows[0]!.lifecycle).toEqual(before);
    expect(await currentState(cornerId)).toBe('archived');
  });



  it.each(['checks', 'implement'])('closing a PR from %s archives the run and cancels its yes', async state => {
    const cornerId = await inReview();
    await rootFixture.db.query(`UPDATE corner_github_cache SET lifecycle=jsonb_set(lifecycle,'{checks}',to_jsonb($2::text)) WHERE corner_id=$1`,
      [cornerId, state === 'checks' ? 'pending' : 'failing']);
    if (state === 'checks') await advanceCorner(rootFixture.db, cornerId, { kind: 'checks-pending' });
    else await systemLine(rootFixture.db, { roomId: cornerId, authorId: H, subject: { kind: 'github', name: 'GitHub' },
      verb: 'failed a check', kind: 'check-failed' });
    expect(await currentState(cornerId)).toBe(state === 'checks' ? 'review' : 'working');
    await rootFixture.db.query(`INSERT INTO corner_merge_approvals(corner_id,approved_by,pull_request_number,head_sha) VALUES($1,$2,7,$3)`,
      [cornerId, B, SHA]);
    await rootFixture.github.closeCornerPullRequest(cornerId);
    expect(await currentState(cornerId)).toBe('archived');
    expect(await projected(cornerId)).toBe('archived');
    expect((await rootFixture.db.query(`SELECT 1 FROM corner_merge_approvals WHERE corner_id=$1`, [cornerId])).rowCount).toBe(0);
    expect(rootFixture.githubApp.deleteBranch).toHaveBeenCalled();
  });


  it('a delayed close result does not remove a replacement PR', async () => {
    const cornerId = await inReview();
    rootFixture.githubApp.closePullRequest.mockImplementationOnce(async () => {
      await rootFixture.db.query(`UPDATE corner_github_cache SET lifecycle=jsonb_set(lifecycle,'{pr,number}','8'::jsonb) WHERE corner_id=$1`, [cornerId]);
    });
    await rootFixture.github.closeCornerPullRequest(cornerId);
    expect((await rootFixture.db.query(`SELECT (lifecycle->'pr'->>'number')::int number FROM corner_facts WHERE corner_id=$1`, [cornerId])).rows[0]!.number).toBe(8);
    expect(await currentState(cornerId)).toBe('review');
  });


  it('an unmerged GitHub close archives a legacy waiting corner, once', async () => {
    const cornerId = await inReview();
    await rootFixture.db.query(`UPDATE messages SET card=card||'{"toState":"ask_human","outcome":"changes_requested"}'::jsonb
      WHERE id=(SELECT id FROM messages WHERE room_id=$1 AND card_type=$2 ORDER BY (card->>'seq')::int DESC LIMIT 1)`,
      [cornerId, CORNER_LIFECYCLE_CARD_TYPE]);
    const event = {
      action: 'closed', installation: { id: 77 }, repository: { id: 101, full_name: 'owner/widgets' },
      pull_request: { number: 7, html_url: 'https://github.com/owner/widgets/pull/7', title: 'Widget', merged: false,
        head: { ref: branchOf(cornerId), sha: SHA }, base: { ref: 'main' } },
    };
    await rootFixture.github.processWebhook('pull_request', event);
    expect(await currentState(cornerId)).toBe('archived');
    expect(await projected(cornerId)).toBe('archived');
    expect((await rootFixture.db.query(`SELECT lifecycle->'pr' pr FROM corner_facts WHERE corner_id=$1`, [cornerId])).rows[0]!.pr).toBeNull();
    const count = (await cards(cornerId)).length;
    await rootFixture.github.processWebhook('pull_request', event);

    expect(rootFixture.githubApp.closePullRequest).not.toHaveBeenCalled();
    expect(rootFixture.githubApp.deleteBranch).toHaveBeenCalledTimes(1);
  });


  it('recovers a missed unmerged close on an explicit check command', async () => {
    const cornerId = await inReview();
    // Cache the same check verdict first: closure must not depend on a check change.
    await rootFixture.github.prChecksStatus({ cornerId, pullRequest: 7 });
    rootFixture.githubApp.readPullRequest.mockResolvedValue({ number: 7, url: 'https://github.com/owner/widgets/pull/7',
      headSha: SHA, headRef: branchOf(cornerId), merged: false, state: 'closed', mergeability: 'unknown' });
    await rootFixture.github.prChecksStatus({ cornerId, pullRequest: 7 });
    expect(await currentState(cornerId)).toBe('archived');
    expect((await rootFixture.db.query(`SELECT lifecycle->'pr' pr FROM corner_facts WHERE corner_id=$1`, [cornerId])).rows[0]!.pr).toBeNull();
    expect(rootFixture.githubApp.deleteBranch).toHaveBeenCalledTimes(1);
  });


  it('Reproduction REACH-1: a parent chat agent outside the thread closes, renames, steers, reads, revises and posts to it; an outsider cannot', async () => {
    const cornerId = await inReview();
    const wiredDaemon = new DaemonService(rootFixture.db, new LiveHub(), undefined, undefined, false, undefined, false, undefined,
      (input, confirmZeroChecks) => rootFixture.github.prChecksStatus(input, confirmZeroChecks), undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, (id: string) => rootFixture.github.landCornerOutcome(id),
      (id: string) => rootFixture.github.closeCornerPullRequest(id),
      (id: string, options?: { pullRequest?: number | string; callerId?: string }) =>
        rootFixture.github.readCornerPullRequest(id, options));
    // B reaches every corner through the parent Room, with no copied row.
    const outsider = '3'.repeat(64);
    await rootFixture.db.query(`INSERT INTO identities(id,kind,name,handle) VALUES($1,'agent','Outsider','outsider') ON CONFLICT DO NOTHING`, [outsider]);
    await rootFixture.db.query(`INSERT INTO agents(agent_id,owner_id) VALUES($1,$2) ON CONFLICT DO NOTHING`, [outsider, H]);
    await rootFixture.db.query(
      `INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,NULL,$2,'member') ON CONFLICT DO NOTHING`,
      [W, outsider],
    );

    // Reads.
    await expect(wiredDaemon.execute('getCornerRestoreState', { cornerId }, B)).resolves.toBeDefined();
    await expect(wiredDaemon.execute('listCornerBriefRevisions', { cornerId }, B)).resolves.toBeDefined();
    await expect(wiredDaemon.execute('getRoomConversation', { roomId: cornerId, limit: 5 }, B)).resolves.toBeDefined();
    const members = await wiredDaemon.execute('listRoomMembers', { roomId: cornerId }, B);
    expect(members.members.map((member) => member.id)).toEqual(expect.arrayContaining([A, H]));
    expect(members.members.map((member) => member.id)).toContain(B);
    expect((await wiredDaemon.execute('listRoomCorners', { roomId: R }, B)).corners).toHaveLength(1);
    expect((await wiredDaemon.execute('listReachableCorners', { roomId: R }, B)).corners)
      .toEqual([expect.objectContaining({ cornerId, pullRequestNumber: 7, archived: false })]);
    await expect(wiredDaemon.execute('readCornerPullRequest', { cornerId, roomId: R }, B)).resolves.toMatchObject({
      status: 'ok', number: 7, files: [{ filename: 'widget.ts', additions: 3, deletions: 1 }],
      reviews: [{ author: 'speedy', body: 'Looks close' }],
    });
    for (const [operation, input] of [
      ['getCornerRestoreState', { cornerId }],
      ['listCornerBriefRevisions', { cornerId }],
      ['getRoomConversation', { roomId: cornerId, limit: 5 }],
      ['listRoomMembers', { roomId: cornerId }],
      ['readCornerPullRequest', { cornerId }],
      ['archiveCorner', { cornerId }],
    ] as const)
      await expect(wiredDaemon.execute(operation, input as never, outsider)).rejects.toThrow(/access denied/);

    // Writes from B's own Room turn.
    await say(R, '@goosy look after the widget corner');
    const turn = (await commands(B, R)).at(-1)!;
    await claim(turn);
    const authority = { roomId: R, requestId: turn.turnRequestId };
    await wiredDaemon.postCornerMessage({ ...authority, cornerId, text: 'A note from the Room' }, B);
    expect((await rootFixture.db.query(`SELECT author_id FROM messages WHERE room_id=$1 AND text='A note from the Room'`, [cornerId])).rows)
      .toEqual([{ author_id: B }]);
    await wiredDaemon.execute('renameCorner', { ...authority, cornerId, name: 'Renamed-widget' }, B);
    expect((await rootFixture.db.query(`SELECT name FROM rooms WHERE id=$1`, [cornerId])).rows[0]).toEqual({ name: 'Renamed-widget' });
    await wiredDaemon.execute('message', {
      ...authority, text: 'Pick this up', type:'normal',address:`${A}@${cornerId}`,
    }, B);
    expect((await commands(A, cornerId)).at(-1)?.reason).toBe('message');
    await expect(wiredDaemon.execute('reviseCornerBrief', {
      ...authority, cornerId, expectedRevision: 1,
      brief: { ...brief(turn.sourceMessageId), spec: 'Revised from the Room\n\n## Checklist\n- Ship it', change: 'Room revision' },
    }, B)).resolves.toMatchObject({ revision: 2 });
    await wiredDaemon.execute('archiveCorner', { cornerId, roomId: R }, B);
    expect((await rootFixture.db.query(`SELECT archived_at IS NOT NULL archived FROM rooms WHERE id=$1`, [cornerId])).rows[0])
      .toEqual({ archived: true });
  });


  it('resolves readCornerPullRequest(pullRequest: N) among reachable threads in the same parent chat and refuses missing or unreachable PRs naming N', async () => {
    const threadA = await inReview();
    const threadB = await open('owner/widgets');
    await rootFixture.db.query(
      `UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`,
      [
        threadB,
        JSON.stringify({
          lifecycle: 'in-review',
          checks: 'passing',
          pr: {
            number: 88,
            url: 'https://github.com/owner/widgets/pull/88',
            title: 'Other thread PR',
            targetBranch: 'main',
            headSha: '8'.repeat(40),
          },
        }),
      ],
    );
    // An unreachable thread in a different parent chat linked to the same GitHub repository.
    const privateRoom = randomUUID();
    const privateThread = randomUUID();
    await rootFixture.db.query(
      `INSERT INTO rooms(id,workspace_id,name,created_by,repository_key,repository_remote,repository_resolution,github_installation_id)
       VALUES($1,$2,'private-chat',$3,'owner/widgets','https://github.com/owner/widgets.git','repository',77)`,
      [privateRoom, W, H],
    );
    await rootFixture.db.query(
      `INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,$2,$3,'owner') ON CONFLICT DO NOTHING`,
      [W, privateRoom, H],
    );
    await rootFixture.db.query(
      `INSERT INTO rooms(id,workspace_id,parent_id,name,created_by) VALUES($1,$2,$3,'Secret-thread',$4)`,
      [privateThread, W, privateRoom, H],
    );
    await rootFixture.db.query(
      `INSERT INTO corner_facts(corner_id,lifecycle) VALUES($1,$2::jsonb)`,
      [
        privateThread,
        JSON.stringify({
          lifecycle: 'in-review',
          checks: 'passing',
          pr: {
            number: 101,
            url: 'https://github.com/owner/widgets/pull/101',
            title: 'Secret PR',
            targetBranch: 'main',
            headSha: '9'.repeat(40),
          },
        }),
      ],
    );
    const outsider = '3'.repeat(64);
    await rootFixture.db.query(`INSERT INTO identities(id,kind,name,handle) VALUES($1,'agent','Outsider','outsider') ON CONFLICT DO NOTHING`, [outsider]);
    await rootFixture.db.query(`INSERT INTO agents(agent_id,owner_id) VALUES($1,$2) ON CONFLICT DO NOTHING`, [outsider, H]);
    await rootFixture.db.query(
      `INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,NULL,$2,'member') ON CONFLICT DO NOTHING`,
      [W, outsider],
    );

    const readPrSpy = vi.spyOn(rootFixture.githubApp, 'readPullRequest');
    const wiredDaemon = new DaemonService(rootFixture.db, new LiveHub(), undefined, undefined, false, undefined, false, undefined,
      (input, confirmZeroChecks) => rootFixture.github.prChecksStatus(input, confirmZeroChecks), undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, (id: string) => rootFixture.github.landCornerOutcome(id),
      (id: string) => rootFixture.github.closeCornerPullRequest(id),
      (id: string, options?: { pullRequest?: number | string; callerId?: string }) =>
        rootFixture.github.readCornerPullRequest(id, options));

    // 1. Match: from threadA, pullRequest: 88 resolves threadB's PR #88 (not threadA's PR #7).
    await expect(
      wiredDaemon.execute('readCornerPullRequest', { cornerId: threadA, pullRequest: 88 }, B),
    ).resolves.toMatchObject({ status: 'ok', number: 88 });
    // Also works from the parent chat directly and with a string number.
    await expect(
      wiredDaemon.execute('readCornerPullRequest', { cornerId: R, pullRequest: '88' }, B),
    ).resolves.toMatchObject({ status: 'ok', number: 88 });
    // Without pullRequest, still reads threadA's own PR #7.
    await expect(
      wiredDaemon.execute('readCornerPullRequest', { cornerId: threadA }, B),
    ).resolves.toMatchObject({ status: 'ok', number: 7 });

    // 2. No match: refuses with a message naming 999 and makes no GitHub call.
    readPrSpy.mockClear();
    const missing = await wiredDaemon.execute('readCornerPullRequest', { cornerId: threadA, pullRequest: 999 }, B);
    expect(missing).toEqual({
      status: 'blocked',
      blocker: 'no reachable thread in this chat has pull request #999',
    });
    expect(readPrSpy).not.toHaveBeenCalled();

    // 3. Unreachable thread: PR #101 exists in another chat on the same repo, and outsider cannot reach PR #7 in R.
    const otherChat = await wiredDaemon.execute('readCornerPullRequest', { cornerId: threadA, pullRequest: 101 }, B);
    expect(otherChat).toEqual({
      status: 'blocked',
      blocker: 'no reachable thread in this chat has pull request #101',
    });
    const outsiderLookup = await rootFixture.github.readCornerPullRequest(threadA, {
      pullRequest: 7,
      callerId: outsider,
    });
    expect(outsiderLookup).toEqual({
      status: 'blocked',
      blocker: 'no reachable thread in this chat has pull request #7',
    });
    expect(readPrSpy).not.toHaveBeenCalled();
  });


  it('Reproduction R1: leaving the parent chat removes access to its threads', async () => {
    const cornerId = await inReview();
    const wiredDaemon = new DaemonService(rootFixture.db, new LiveHub(), undefined, undefined, false, undefined, false, undefined,
      (input, confirmZeroChecks) => rootFixture.github.prChecksStatus(input, confirmZeroChecks));
    // A loses corner access as soon as the parent membership ends.
    await rootFixture.db.query(`UPDATE memberships SET removed_at=now() WHERE room_id=$1 AND identity_id=$2`, [R, A]);
    try {
      await expect(wiredDaemon.execute('listReachableCorners', { roomId: R }, A)).rejects.toThrow(/access denied/);
      await expect(wiredDaemon.execute('getCornerRestoreState', { cornerId }, A))
        .rejects.toThrow(/access denied/);
      await expect(wiredDaemon.execute('getPrChecksStatus', { cornerId, pullRequest: 7 }, A)).rejects.toThrow(/access denied/);
      await expect(wiredDaemon.execute('getRoomConversation', { roomId: cornerId, limit: 9, window: 'earliest' }, A))
        .rejects.toThrow(/access denied/);

      const outsider = '3'.repeat(64);
      await rootFixture.db.query(`INSERT INTO identities(id,kind,name,handle) VALUES($1,'agent','Outsider','outsider') ON CONFLICT DO NOTHING`, [outsider]);
      await rootFixture.db.query(`INSERT INTO agents(agent_id,owner_id) VALUES($1,$2) ON CONFLICT DO NOTHING`, [outsider, H]);
      for (const [operation, input] of [
        ['getCornerRestoreState', { cornerId }],
        ['getPrChecksStatus', { cornerId, pullRequest: 7 }],
        ['getRoomConversation', { roomId: cornerId, limit: 9, window: 'earliest' }],
      ] as const)
        await expect(wiredDaemon.execute(operation, input as never, outsider)).rejects.toThrow(/access denied/);
    } finally {
      await rootFixture.db.query(`UPDATE memberships SET removed_at=NULL WHERE room_id=$1 AND identity_id=$2`, [R, A]);
    }
  });


  it('Reproduction R4-TARGET-READ: an unrelated roomId never opens a thread read', async () => {
    const cornerId = await inReview();
    const wiredDaemon = new DaemonService(rootFixture.db, new LiveHub(), undefined, undefined, false, undefined, false, undefined,
      (input, confirmZeroChecks) => rootFixture.github.prChecksStatus(input, confirmZeroChecks));
    const unrelated = randomUUID();
    await rootFixture.db.query(`INSERT INTO rooms(id,workspace_id,name) VALUES($1,$2,'Unrelated')`, [unrelated, W]);
    await rootFixture.db.query(
      `INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,$2,$3,'member'),($1,$2,$4,'member')`,
      [W, unrelated, A, B],
    );
    // B leaves the corner and its parent Room but stays in the unrelated Room.
    await rootFixture.db.query(`UPDATE memberships SET removed_at=now() WHERE room_id IN ($1,$2) AND identity_id=$3`, [cornerId, R, B]);
    try {
      const reads = [
        ['getCornerRestoreState', { roomId: unrelated, cornerId }],
        ['getPrChecksStatus', { roomId: unrelated, cornerId, pullRequest: 7 }],
        ['listCornerBriefRevisions', { roomId: unrelated, cornerId }],
      ] as const;
      for (const [operation, input] of reads)
        await expect(wiredDaemon.execute(operation, input as never, B), operation).rejects.toThrow(/access denied/);
      // A, who reaches the corner, still reads it with the same unrelated roomId.
      for (const [operation, input] of reads)
        await expect(wiredDaemon.execute(operation, input as never, A), operation).resolves.toBeDefined();
    } finally {
      await rootFixture.db.query(`UPDATE memberships SET removed_at=NULL WHERE room_id IN ($1,$2) AND identity_id=$3`, [cornerId, R, B]);
      await rootFixture.db.query(`DELETE FROM memberships WHERE room_id=$1`, [unrelated]);
      await rootFixture.db.query(`DELETE FROM rooms WHERE id=$1`, [unrelated]);
    }
  });


  it('Reproduction REACH-2: a Room and all its corners read each other with inherited membership', async () => {
    const cornerId = await open();
    const cornerOnly = '5'.repeat(64);
    const roomOnly = '6'.repeat(64);
    await rootFixture.db.query(
      `INSERT INTO identities(id,kind,name) VALUES($1,'human','Corner only'),($2,'human','Room only') ON CONFLICT DO NOTHING`,
      [cornerOnly, roomOnly],
    );
    await rootFixture.db.query(
      `INSERT INTO memberships(workspace_id,room_id,identity_id,role)
       VALUES($1,$2,$3,'member'),($1,$4,$5,'member') ON CONFLICT DO NOTHING`,
      [W, R, cornerOnly, R, roomOnly],
    );
    try {
      await say(R, 'Room fact: the widget ships blue');
      const roomMessage = (await rootFixture.db.query<{ id: string }>(`SELECT id FROM messages WHERE room_id=$1 AND text LIKE 'Room fact%'`, [R])).rows[0]!.id;
      await say(cornerId, 'Corner fact: the widget ships on Friday');
      const cornerMessage = (await rootFixture.db.query<{ id: string }>(`SELECT id FROM messages WHERE room_id=$1 AND text LIKE 'Corner fact%'`, [cornerId])).rows[0]!.id;

      await say(cornerId, '@hoots what colour is the widget?');
      const inCorner = (await commands(A, cornerId)).at(-1)!;
      await claim(inCorner);
      await expect(rootFixture.daemon.execute('getRoomMessage', { roomId: cornerId, requestId: inCorner.turnRequestId, messageId: roomMessage }, A)).resolves.toMatchObject({ body: expect.stringContaining('ships blue') });
      // Sibling corners share the same current Room audience.
      const sibling = await open();
      await say(sibling, 'Sibling fact: the widget is heavy');
      const siblingMessage = (await rootFixture.db.query<{ id: string }>(`SELECT id FROM messages WHERE room_id=$1 AND text LIKE 'Sibling fact%'`, [sibling])).rows[0]!.id;
      await expect(rootFixture.daemon.execute('getRoomMessage', { roomId: cornerId, requestId: inCorner.turnRequestId, messageId: siblingMessage }, A)).resolves.toMatchObject({ body: expect.stringContaining('heavy') });

      await say(R, '@hoots when does the widget ship?');
      const inRoom = (await commands(A, R)).at(-1)!;
      await claim(inRoom);
      await expect(rootFixture.daemon.execute('getRoomMessage', { roomId: R, requestId: inRoom.turnRequestId, messageId: cornerMessage }, A)).resolves.toMatchObject({ body: expect.stringContaining('on Friday') });
    } finally {
      await rootFixture.db.query(`DELETE FROM memberships WHERE identity_id IN ($1,$2)`, [cornerOnly, roomOnly]);
    }
  });


  it('Reproduction SR-1: a legacy self-review assignment receives the existing missing-reviewer handback', async () => {
    const cornerId = await open('owner/widgets');
    await rootFixture.db.query('UPDATE rooms SET reviewer_agent_id=$2 WHERE id=$1', [R, A]);
    await greenHead(cornerId, 7, SHA);
    expect(await currentState(cornerId)).toBe('working');

    const pending = await commands(A, cornerId);
    expect(pending.some(command => command.reason === 'corner_review_needed')).toBe(true);
    expect(pending.some(command => command.reason === 'subscribed_event' || command.reason === 'corner_review_dispatch')).toBe(false);
    rootFixture.githubHead = SHA;
    rootFixture.githubRollupState = 'passed';
    expect(await rootFixture.github.prChecksStatus({ cornerId })).toMatchObject({
      stage: 'checking', approved: false, mergeAllowed: false,
    });
    expect(rootFixture.githubApp.mergePullRequest).not.toHaveBeenCalled();
  });
});
describe('GitHub refusing the merge (AC-6)', () => {
  it('drops the refusal if a different PR takes over the same commit during merge', async () => {
    const cornerId = await approved();
    rootFixture.githubApp.mergePullRequest.mockImplementationOnce(async () => {
      await rootFixture.db.query(`UPDATE corner_github_cache SET lifecycle=jsonb_set(lifecycle,'{pr,number}','8') WHERE corner_id=$1`, [cornerId]);
      throw new Error('Base branch was modified');
    });
    await implementersMerge();
    expect(rootFixture.githubApp.mergePullRequest).toHaveBeenCalledTimes(1);
    expect((await commands(A, cornerId)).filter(command => command.reason === 'corner_merge_refused')).toEqual([]);
  });

  it.each([405, 409])('HTTP %i returns the corner to implement and wakes the implementer with the reason', async (status) => {
    const cornerId = await approved();
    const reason = `GitHub pull request merge failed: HTTP ${status}: Base branch was modified`;
    rootFixture.githubApp.mergePullRequest.mockRejectedValue(new Error(reason));
    await implementersMerge();
    expect(await currentState(cornerId)).toBe('working');

    expect((await reasons(cornerId, A)).filter((r) => r === 'corner_merge_refused')).toHaveLength(1);
    const lines = (
      await rootFixture.db.query<{ text: string }>(`SELECT text FROM messages WHERE room_id=$1 AND text LIKE '%refused to merge%'`, [
        cornerId,
      ])
    ).rows;
    expect(lines).toEqual([]);
    expect((await rootFixture.db.query(`SELECT private_payload->>'text' text FROM agent_commands WHERE room_id=$1 AND reason='corner_merge_refused'`, [cornerId])).rows).toEqual([{ text: reason }]);
    // The existing head receipt prevents another attempt or repeated refusal wake.
    await implementersMerge();
    expect(rootFixture.githubApp.mergePullRequest).toHaveBeenCalledTimes(1);
    expect(await currentState(cornerId)).toBe('working');
    expect((await reasons(cornerId, A)).filter((r) => r === 'corner_merge_refused')).toHaveLength(1);
    expect((await rootFixture.db.query(`SELECT 1 FROM messages WHERE room_id=$1 AND text LIKE '%refused to merge%'`, [cornerId])).rowCount)
      .toBe(0);
    // The recovery command is queued and the phone stays idle until pickup.
    const listed = (await rootFixture.phone.readCorners(R, H))!.corners.find((row) => row.corner.id === cornerId);
    expect(listed).toMatchObject({ state: 'idle' });
  });
});
describe('MERGE-LIVE: live facts and one attempt per head', () => {
const scope26 = fixtureScope26();


  it('a successful gated merge archives without the closed webhook, once', async () => {
    const cornerId = await approved();
    rootFixture.githubApp.readPullRequest.mockResolvedValue(scope26.providerPr(cornerId, false));
    rootFixture.githubApp.mergePullRequest.mockImplementationOnce(async () => {
      rootFixture.githubApp.readPullRequest.mockResolvedValue(scope26.providerPr(cornerId, true));
    });
    expect(await implementersMerge()).toBe(1);
    await scope26.landing(cornerId);
    await rootFixture.github.prChecksStatus({ cornerId, pullRequest: 7 });
    await scope26.landing(cornerId);
    expect(rootFixture.githubApp.mergePullRequest).toHaveBeenCalledTimes(1);
  });


  it('a lost merge response is settled by the live pull request read: merged lands, no refusal', async () => {
    const cornerId = await approved();
    rootFixture.githubApp.readPullRequest.mockResolvedValue(scope26.providerPr(cornerId, false));
    rootFixture.githubApp.mergePullRequest.mockImplementationOnce(async () => {
      rootFixture.githubApp.readPullRequest.mockResolvedValue(scope26.providerPr(cornerId, true));
      throw new TypeError('fetch failed');
    });
    expect(await rootFixture.github.landCornerOutcome(cornerId)).toEqual({ status: 'started' });
    await scope26.landing(cornerId);
    expect(await reasons(cornerId, A)).not.toContain('corner_merge_refused');
  });


  it('an unreadable outcome is settled later by the merge webhook without another attempt', async () => {
    const cornerId = await approved();
    expect(await currentState(cornerId)).toBe('idle');
    rootFixture.githubApp.mergePullRequest.mockImplementationOnce(async () => {
      rootFixture.githubApp.readPullRequest.mockRejectedValue(new Error('temporary GitHub outage'));
    });
    expect(await implementersMerge()).toBe(1);
    await expect(advanceCorner(rootFixture.db, cornerId, { kind: 'reconcile' })).resolves.toMatchObject({ accepted: true });
    expect(await projected(cornerId)).toBe('idle');
    await mergedWebhook(cornerId, 7, SHA);
    expect(await currentState(cornerId)).toBe('archived');
    expect(rootFixture.githubApp.mergePullRequest).toHaveBeenCalledTimes(1);
  });
});
describe('at most one merge per head (AC-7)', () => {
  it('concurrent sweeps, direct lands and a redelivered verdict merge once, with no refusal', async () => {
    const cornerId = await approved();
    const merged = {
      number: 7, url: 'https://github.com/owner/widgets/pull/7', title: 'Ship the widget',
      headSha: SHA, headRef: branchOf(cornerId), baseRef: 'main', merged: true, mergeability: 'clean',
      mergedAt: '2026-01-01T00:00:00Z', mergeCommitSha: '8'.repeat(40),
    };
    let landedOnGitHub = false;
    // GitHub merges a pull request once; a later attempt on that head is refused.
    rootFixture.githubApp.mergePullRequest.mockImplementation(async () => {
      if (landedOnGitHub) throw new GitHubHttpError('Pull Request is not mergeable', 405);
      landedOnGitHub = true;
      rootFixture.githubApp.readPullRequest.mockResolvedValue(merged);
    });
    await Promise.all([
      implementersMerge(),
      implementersMerge(),
      rootFixture.github.landCorner(cornerId),
      rootFixture.github.landCorner(cornerId),
      approve(cornerId),
    ]);
    await implementersMerge();
    expect(landedOnGitHub).toBe(true);
    expect(await currentState(cornerId)).toBe('archived');
    expect(await reasons(cornerId, A)).not.toContain('corner_merge_refused');
  });
});
describe('the gate stays shut (AC-8)', () => {
  it('Reproduction R4: a negated proceed instruction cannot release a hold', async () => {
    const cornerId = await approved();
    await rootFixture.phone.execute('setCornerHold', { cornerId }, H);
    await say(cornerId, 'hold');
    await say(cornerId, 'Do not proceed until I check this');
    expect(await cornerMergeGate(rootFixture.db, cornerId, { number: 7, headSha: SHA })).toMatchObject({ held: true, open: false });
    expect(await rootFixture.github.prChecksStatus({ cornerId })).toMatchObject({ held: true, mergeAllowed: false });
  });

  it('after a push following PASS', async () => {
    const cornerId = await approved();
    const next = '8'.repeat(40);
    await pushToCorner(cornerId, next);
    expect(await currentState(cornerId)).toBe('review');
    rootFixture.githubHead = next;
    expect(await implementersMerge()).toBe(0);
    expect((await rootFixture.github.prChecksStatus({ cornerId, pullRequest: 7 })).mergeAllowed).toBe(false);
    expect(rootFixture.githubApp.mergePullRequest).not.toHaveBeenCalled();
  });


  it('while a person holds it, and opens when they lift the hold', async () => {
    const cornerId = await approved();
    const { holdId } = await rootFixture.phone.execute('setCornerHold', { cornerId }, H);
    expect(await implementersMerge()).toBe(0);
    expect(rootFixture.githubApp.mergePullRequest).not.toHaveBeenCalled();
    await say(cornerId, 'go ahead');
    expect(await implementersMerge()).toBe(0);
    await rootFixture.phone.execute('setCornerHold', { cornerId, releaseHoldId: holdId }, H);
    expect(await implementersMerge()).toBe(1);
    expect(rootFixture.githubApp.mergePullRequest).toHaveBeenCalledTimes(1);
  });


  it('HOLD-ARCHIVE: closing or merging a corner releases its holds, and migration repairs older ones', async () => {
    const active = async (cornerId: string) => Number((await rootFixture.db.query<{ n: string }>(
      `SELECT count(*) n FROM corner_merge_holds WHERE corner_id=$1 AND released_at IS NULL`, [cornerId])).rows[0]!.n);
    const closed = await approved();
    await rootFixture.phone.execute('setCornerHold', { cornerId: closed }, H);
    await rootFixture.phone.execute('requestCornerClose', { roomId: closed }, H);
    expect(await active(closed)).toBe(0);
    const merged = await approved();
    await rootFixture.phone.execute('setCornerHold', { cornerId: merged }, H);
    await mergedWebhook(merged, 7, SHA);
    expect(await rootFixture.db.query(`SELECT 1 FROM rooms WHERE id=$1 AND archived_at IS NOT NULL`, [merged])).toMatchObject({ rowCount: 1 });
    expect(await active(merged)).toBe(0);
    const stale = await approved();
    await rootFixture.phone.execute('setCornerHold', { cornerId: stale }, H);
    await rootFixture.db.query(`UPDATE rooms SET archived_at=now() WHERE id=$1`, [stale]);
    await migrateData(rootFixture.db);
    expect(await active(stale)).toBe(0);
    expect((await rootFixture.db.query(`SELECT released_by FROM corner_merge_holds WHERE corner_id=$1`, [stale])).rows)
      .toEqual([{ released_by: SYSTEM_IDENTITY_ID }]);
  });
});
