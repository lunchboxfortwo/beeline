import { loadCornerWaiting } from './corner-waiting.js';
import {
  A, B, H, R, SHA, branchOf, claim, commands, currentState, expect, it, open,
  resumeWorker, rootFixture, terminalResult,
} from './test-support-corner-lifecycle.test-support.js';

it.each(['push and review', 'review only', 'historical review', 'another author'] as const)(
  'hands back review findings according to who raised the block (%s)', async scenario => {
    const { db, daemon, github, phone } = rootFixture;
    await phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    const cornerId = await open('owner/widgets', false, B);
    rootFixture.githubHead = SHA;
    await db.query(`UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`, [cornerId,
      JSON.stringify({ checks: 'unknown', lifecycle: 'in-review', pr: { number: 7, headSha: SHA } }),
    ]);
    const author = scenario === 'another author' ? H : A;
    const turn = (await commands(A, cornerId)).find(command => command.reason === 'corner_objective')!;
    await claim(turn);
    const origin = { roomId: cornerId, requestId: turn.turnRequestId };
    const reportId = author === A
      ? (await daemon.execute('message', { ...origin, type: 'blocked', text: 'Need more input.' }, A)).id
      : 'person-block';
    if (author === H) {
      await db.query(`INSERT INTO messages(id,room_id,author_id,text,card) VALUES($1,$2,$3,'Need more input.',
        jsonb_build_object('reportStatus','needs-decision','reportToId',$3::text,'sourceRoomId',$4::text))`,
      [reportId, R, H, cornerId]);
    }
    await terminalResult(turn, 'Waiting for input.');
    expect(await currentState(cornerId)).toBe('waiting');
    expect(await loadCornerWaiting(db, cornerId)).toMatchObject({ item_id: reportId });

    if (scenario === 'push and review' || scenario === 'another author') {
      const headSha = '8'.repeat(40);
      rootFixture.githubHead = headSha;
      const push = {
        installation: { id: 77 }, repository: { id: 101, full_name: 'owner/widgets', pushed_at: new Date().toISOString() },
        ref: `refs/heads/${branchOf(cornerId)}`, before: SHA, after: headSha,
        sender: { login: 'beeline-test[bot]', type: 'Bot' },
        head_commit: { id: headSha, committer: { email: `${A.slice(0, 16)}@users.noreply.github.com` } },
        commits: [{ id: headSha }],
      };
      if (author === A) {
        const foreignHead = '9'.repeat(40);
        await github.processWebhook('push', { ...push, after: foreignHead,
          sender: { login: 'contributor', type: 'User' }, head_commit: { ...push.head_commit, id: foreignHead },
          commits: [{ id: foreignHead }],
        });
        expect(await loadCornerWaiting(db, cornerId)).toMatchObject({ item_id: reportId });
      }
      await github.processWebhook('push', push);
      if (author === A) expect(await loadCornerWaiting(db, cornerId)).toBeUndefined();
    }
    // Model a legacy open report and its stored review request, with the original timestamps.
    if (scenario === 'historical review')
      await db.query(`UPDATE messages SET block_reasked_at='infinity' WHERE id=$1`, [reportId]);
    const request = await resumeWorker(cornerId);
    await claim(request);
    rootFixture.githubRollupState = 'passed';
    await github.updateLifecycle(cornerId, { checks: 'passing', checksSummary: {
      status: 'passing', total: 1, failing: [], checks: [{ name: 'typecheck', status: 'passed' }],
      updatedAt: Math.floor(Date.now() / 1000),
    } });
    await daemon.execute('message', {
      roomId: cornerId, requestId: request.turnRequestId, type: 'normal', address: `${B}@${cornerId}`,
      text: 'Please review the current head.',
    }, A);
    if (scenario === 'historical review') {
      await db.query('UPDATE messages SET block_reasked_at=NULL WHERE id=$1', [reportId]);
      expect(await loadCornerWaiting(db, cornerId)).toMatchObject({ item_id: reportId });
      await db.query('SELECT backfill_blocks_answered_by_review()');
    }
    await terminalResult(request, 'Requested review.');
    const review = (await commands(B, cornerId)).find(command => command.source.body === 'Please review the current head.')!;
    expect(review).toBeDefined();
    await claim(review);
    const verdict = 'FAIL: Add the missing regression test.';
    await terminalResult(review, verdict);
    await currentState(cornerId);

    const handbacks = (await commands(A, cornerId)).filter(command => command.reason === 'corner_review_needed');
    if (author === A) {
      expect(handbacks.map(command => command.source.body)).toEqual([expect.stringContaining(verdict)]);
      expect(await loadCornerWaiting(db, cornerId)).toBeUndefined();
      expect((await db.query('SELECT ask_closed_reason,ask_closed_by FROM messages WHERE id=$1', [reportId])).rows)
        .toEqual([{ ask_closed_reason: 'answered', ask_closed_by: A }]);
    } else {
      expect(handbacks).toEqual([]);
      expect(await loadCornerWaiting(db, cornerId)).toMatchObject({ item_id: reportId });
    }
  },
);
