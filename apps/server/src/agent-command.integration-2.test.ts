import { startQueuedCommand } from './test-fixtures/queued-turn.test-support.js';
import type { SqlDatabase } from './database.js';
import { SYSTEM_AUTHOR_ID, systemText } from './message-origin.js';
import { DaemonService, live, stopProofPostgresUrl, expect, it, createAgentCommand, nextAgentDepth, reconcileCornerMergeBlockers, reconcileConfiguredCornerReviewers, routeSystemCommand, readAgentCommands, systemLine, advanceCorner, H, A, B, R, C, id, db, phone, daemon, commands, send, helperOwner, claim, result, landCorner, rootFixture } from './test-support-agent-command.integration.test-support.js';
import { cornerWorkSql } from './chat-corner-counts.js';
import { queueCornerMergeConflict } from './agent-command.js';

it('wakes the opener for failed checks even after a reviewer turn and retries a lost command', async () => {
  await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: A }, H);
  const reviewerSource = await send('Review this', C);
  await rootFixture.db.transaction((tx) =>
    routeSystemCommand(tx, {
      roomId: C,
      sourceMessageId: reviewerSource.messageId,
      targets: [A],
      kind: 'joined',
    }),
  );
  const [review] = await commands(A, C);
  await claim(review!);
  await result(review!, 'Review complete');
  await rootFixture.db.query(`DELETE FROM agent_commands WHERE room_id=$1`, [C]);
  const headSha = 'e'.repeat(40);
  await rootFixture.db.query(
    `UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`,
    [
      C,
      JSON.stringify({
        checks: 'failing',
        pr: {
          number: 31,
          headSha,
          title: 'Fix checks',
          url: 'https://github.com/acme/repo/pull/31',
        },
      }),
    ],
  );
  const note = await systemLine(rootFixture.db, {
    roomId: C,
    authorId: H,
    subject: { kind: 'github', name: 'GitHub' },
    verb: 'failed a check',
    kind: 'check-failed',
    object: { text: 'typecheck', headSha },
  });
  expect(await commands(B, C)).toEqual([
    expect.objectContaining({reason:'corner_check',source:expect.objectContaining({systemEvent:expect.objectContaining({kind:'check-failed'})})}),
  ]);
  expect((await readAgentCommands(rootFixture.db, A, C)).commands).toHaveLength(0);
  // A deleted wake is recovered from the recorded checks despite its effect receipt.
  await rootFixture.db.query(`DELETE FROM agent_commands WHERE room_id=$1`, [C]);
  await expect(reconcileCornerMergeBlockers(rootFixture.db)).resolves.toBe(1);
  expect(await commands(B, C)).toHaveLength(1);
  await expect(reconcileCornerMergeBlockers(rootFixture.db)).resolves.toBe(0);
});


it('Reproduction CONFLICT-LIVE-1: a stored conflict never wakes; only a live-read conflict event does, once per head', async () => {
  const headSha = 'f'.repeat(40);
  const conflicts = async () => (await commands(B, C)).filter(command => command.reason === 'corner_merge_conflict');
  await rootFixture.db.query(`UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`, [
    C,
    JSON.stringify({
      checks: 'passing',
      pr: { number: 32, headSha, title: 'Resolve conflict', url: 'https://github.com/acme/repo/pull/32', mergeability: 'dirty' },
    }),
  ]);
  // Reconciliation and other events read only the stored copy, which GitHub may have cleared.
  await expect(reconcileCornerMergeBlockers(rootFixture.db)).resolves.toBe(0);
  await advanceCorner(rootFixture.db, C, { kind: 'push', headSha, contents: { headSha } });
  console.info(`Reproduction CONFLICT-LIVE-1: wrong=1 wake from the stored verdict; right=0; observed=${(await conflicts()).length}`);
  expect(await conflicts()).toHaveLength(0);
  const conflict = async () => {
    const note = await systemLine(rootFixture.db, { roomId: C, authorId: H, subject: { kind: 'github', name: 'GitHub' },
      verb: 'found merge conflicts in', object: { text: 'Resolve conflict', headSha } });
    return queueCornerMergeConflict(rootFixture.db, C, note.id);
  };
  await expect(conflict()).resolves.toBe(true);
  expect(await conflicts()).toEqual([expect.objectContaining({ reason: 'corner_merge_conflict' })]);
  await expect(conflict()).resolves.toBe(false);
  expect(await conflicts()).toHaveLength(1);
});


it('Reproduction stale-head-1: retires the pending conflict after its head moves', async () => {
  const headA = '1'.repeat(40), headB = '2'.repeat(40);
  const dirty = (headSha: string) =>
    JSON.stringify({
      checks: 'passing',
      pr: {
        number: 41,
        headSha,
        title: 'Resolve conflict',
        url: 'https://github.com/acme/repo/pull/41',
        mergeability: 'dirty',
      },
    });
  const conflict = async (headSha: string) => {
    const note = await systemLine(rootFixture.db, { id: headSha.padEnd(64, '0'), roomId: C, authorId: H, subject: { kind: 'github', name: 'GitHub' },
      verb: 'found merge conflicts in', object: { text: 'Resolve conflict', headSha } });
    return queueCornerMergeConflict(rootFixture.db, C, note.id);
  };
  await rootFixture.db.query(`UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`, [C, dirty(headA)]);
  await expect(conflict(headA)).resolves.toBe(true);
  const [staleWake] = await commands(B, C);
  expect(staleWake?.reason).toBe('corner_merge_conflict');
  expect(staleWake?.source.body).toContain(headA);
  // A temporary gap in the lifecycle cache leaves the notice deliverable.
  await rootFixture.db.query(`UPDATE corner_github_cache SET lifecycle=lifecycle #- '{pr,headSha}' WHERE corner_id=$1`, [C]);
  expect((await commands(B, C)).map(command => command.id)).toContain(staleWake!.id);
  // The PR head moves before the implementer claims the queued wake.
  await rootFixture.db.query(`UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`, [C, dirty(headB)]);
  const delivered = (await commands(B, C)).filter((command) => command.reason === 'corner_merge_conflict');
  const staleState = (
    await rootFixture.db.query<{ state: string }>(`SELECT state FROM agent_commands WHERE id=$1`, [staleWake!.id])
  ).rows[0]?.state;
  expect(delivered).toHaveLength(0);
  expect(staleState).toBe('cancelled');
  await expect(conflict(headB)).resolves.toBe(true);
  const current=(await commands(B,C)).filter(command=>command.reason==='corner_merge_conflict');
  expect(current).toHaveLength(1);
  expect(current.some(command=>command.source.body.includes(headB))).toBe(true);
  await rootFixture.db.query(`UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`, [C, dirty(headA)]);
  await expect(conflict(headA)).resolves.toBe(true);
  const restored = (await commands(B, C)).filter(command => command.reason === 'corner_merge_conflict');
  expect(restored).toHaveLength(1);
  await expect(conflict(headA)).resolves.toBe(false);
  await expect(reconcileCornerMergeBlockers(rootFixture.db)).resolves.toBe(0);
});


it.each(['delivery', 'started', 'batched'])('Reproduction stale-head-1: filters failed checks at %s', async boundary => {
  const oldHead = '1'.repeat(40), newHead = '2'.repeat(40);
  await rootFixture.db.query(`UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`, [C,
    JSON.stringify({ checks: 'failing', pr: { number: 41, headSha: oldHead } })]);
  await systemLine(rootFixture.db, { roomId: C, authorId: H,
    subject: { kind: 'github', name: 'GitHub' }, verb: 'failed a check', kind: 'check-failed',
    object: { text: 'pull request #41', headSha: oldHead } });
  const [stale] = await commands(B, C);
  expect(stale?.reason).toBe('corner_check');
  await rootFixture.db.query(`INSERT INTO corner_brief_revisions(corner_id,revision,spec,author_id,source_room_id)
    VALUES($1,1,'Revised brief',$2,$3)`, [C,H,R]);
  expect((await rootFixture.db.query(`SELECT activity.worker_active FROM rooms c JOIN corner_facts f ON f.corner_id=c.id
    LEFT JOIN corner_github_cache gh ON gh.corner_id=c.id ${cornerWorkSql()} WHERE c.id=$1`, [C])).rows[0]?.worker_active).toBe(true);
  const legacy = await createAgentCommand(rootFixture.db, { roomId: C, agentId: B, sourceMessageId: null, reason: 'corner_check' });
  if (boundary === 'batched') await rootFixture.daemon.execute('startAgentTurn', {
    roomId: C, requestId: legacy!.turn_request_id, invocationId: 'batch', batchedCommandIds: [stale!.id],
  }, B);
  if (boundary === 'started') await claim(stale!);
  await rootFixture.db.query(`UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`, [C,
    JSON.stringify({ checks: 'passing', pr: { number: 41, headSha: newHead } })]);
  const ids = (await commands(B, C)).map(command => command.id);
  expect(ids).toEqual(boundary === 'delivery' ? [legacy!.id] : [stale!.id, legacy!.id]);
  expect((await rootFixture.db.query('SELECT state FROM agent_commands WHERE id=$1',[stale!.id])).rows[0]?.state).toBe(boundary === 'delivery' ? 'cancelled' : 'pending');
});


async function waitForRetirement(tx: SqlDatabase) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const wait = await tx.query(`SELECT 1 FROM pg_locks
      WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`);
    if (wait.rowCount) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Queue retirement did not wait for turn start');
}

it.runIf(Boolean(stopProofPostgresUrl)).each(['primary', 'batched'])(
  'stale-head-1: retirement waits for a competing %s turn start', async mode => {
    const setHead = (headSha: string) => db.query('UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1',
      [C, JSON.stringify({ pr: { number: 41, headSha } })]);
    await setHead('old');
    const notice = (await createAgentCommand(db, { roomId: C, agentId: B, sourceMessageId: null,
      reason: 'corner_merge_refused', prNotice: { headSha: 'old', pullRequest: 41 } }))!;
    const primary = mode === 'primary' ? notice : (await createAgentCommand(db, {
      roomId: C, agentId: B, sourceMessageId: null, reason: 'order',
    }))!;
    let delivery: ReturnType<typeof commands> | undefined;
    try {
      await db.transaction(async tx => {
        await new DaemonService(tx, live).execute('startAgentTurn', { roomId: C, requestId: primary.turn_request_id,
          ...(mode === 'batched' ? { invocationId: 'batch', batchedCommandIds: [notice.id] } : {}) }, B);
        await setHead('new');
        delivery = commands(B, C);
        // Keep the start uncommitted until the retirement query is waiting on its command lock.
        await waitForRetirement(tx);
      });
    } finally {
      await delivery;
    }
    expect((await delivery)!.map(command => command.id)).toContain(notice.id);
    expect((await db.query('SELECT state FROM agent_commands WHERE id=$1', [notice.id])).rows[0]?.state).toBe('pending');
  },
);

it.runIf(Boolean(stopProofPostgresUrl))('stale-head-mixed: cleanup and batch start lock a PR notice and an expired idle report in the same order', async () => {
  const setHead = (headSha: string) => db.query('UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1',
    [C, JSON.stringify({ pr: { number: 41, headSha } })]);
  await setHead('old');
  const notice = (await createAgentCommand(db, { roomId: C, agentId: B, sourceMessageId: null, id: '1'.repeat(64),
    reason: 'corner_merge_refused', prNotice: { headSha: 'old', pullRequest: 41 } }))!;
  const idle = (await createAgentCommand(db, { roomId: C, agentId: B, sourceMessageId: null, id: '2'.repeat(64),
    reason: 'report', privatePayload: { kind: 'lifecycle', authorId: SYSTEM_AUTHOR_ID, fromRoomId: C,
      text: systemText('Thread idle'), automatic: true, idleSince: 'expired' } }))!;
  await setHead('new');

  let delivery: ReturnType<typeof commands> | undefined;
  try {
    await db.transaction(async tx => {
      // Pause turn start after its first command lock. Let cleanup reach that lock before the batch continues.
      await tx.query('SELECT id FROM agent_commands WHERE id=$1 FOR UPDATE', [notice.id]);
      delivery = commands(B, C);
      delivery.catch(() => {}); // The read can be the deadlock victim before this transaction finishes.
      await waitForRetirement(tx);
      await new DaemonService(tx, live).execute('startAgentTurn', { roomId: C, requestId: notice.turn_request_id,
        invocationId: 'mixed-batch', batchedCommandIds: [idle.id] }, B);
    });
  } finally {
    await delivery;
  }
  expect((await delivery)!.map(command => command.id)).toContain(notice.id);
  expect((await db.query('SELECT batched_command_ids FROM agent_invocations WHERE command_id=$1 AND invocation_id=$2',
    [notice.id,'mixed-batch'])).rows[0]?.batched_command_ids).toEqual([idle.id]);
  expect((await db.query('SELECT id,state FROM agent_commands WHERE id IN ($1,$2) ORDER BY id', [notice.id,idle.id])).rows)
    .toEqual([{ id: notice.id, state: 'pending' }, { id: idle.id, state: 'complete' }]);
});

it('routes subscribed events, grants and changed corner checks through actions', async () => {
  await rootFixture.daemon.execute('setEventSubscriptions', { roomId: R, kinds: ['joined'] }, A);
  await systemLine(rootFixture.db, {
    roomId: R,
    subject: { kind: 'person', id: H, name: 'Human' },
    verb: 'joined',
    kind: 'joined',
  });
  expect((await commands())[0]?.reason).toBe('subscribed_event');
  const [c] = await commands();
  await claim(c!);
  const source = await send('Grant decision');
  await rootFixture.db.transaction((tx) =>
    routeSystemCommand(tx, {
      roomId: R,
      sourceMessageId: source.messageId,
      targets: [A],
      kind: 'grant-decided',
      commandId: c!.id,
    }),
  );
  const resume=(await commands()).find(command=>command.reason==='resume');
  expect(resume?.action).toBe('input');
  expect(resume?.parentCommandId).toBe(c!.id);
  expect(resume?.turnRequestId).not.toBe(c!.turnRequestId);
  await rootFixture.db.query(
    `UPDATE corner_github_cache SET lifecycle='{"checks":"passing","pr":{"number":1,"headSha":"action-head"}}' WHERE corner_id=$1`,
    [C],
  );
  await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: A }, H);
  await expect(
    rootFixture.daemon.execute('getAgentConfiguration', { agentId: A, roomId: C }, A),
  ).resolves.toEqual(expect.objectContaining({ reviewerHandle: 'hoots' }));
  await rootFixture.db.query(`DELETE FROM agent_subscriptions WHERE source='room' AND agent_id=$1`, [
    A,
  ]);
  for (let n = 0; n < 2; n++)
    await systemLine(rootFixture.db, {
      roomId: C,
      subject: { kind: 'person', id: H, name: 'Human' },
      verb: 'passed a check',
      kind: 'check-passed',
    });
  expect(await commands(B, C)).toHaveLength(0);
  expect(await commands(A, C)).toHaveLength(1);
  expect((await commands(A, C))[0]?.reason).toBe('corner_review_dispatch');

  await rootFixture.db.query(`DELETE FROM agent_commands`);
  await rootFixture.db.query(`UPDATE memberships SET removed_at=now() WHERE room_id=$1 AND identity_id=$2`, [
    R,
    A,
  ]);
  await rootFixture.db.query(
    `UPDATE corner_github_cache SET lifecycle='{"checks":"failing","pr":{"number":1,"headSha":"action-head"}}' WHERE corner_id=$1`,
    [C],
  );
  await systemLine(rootFixture.db, {
    roomId: C,
    subject: { kind: 'person', id: H, name: 'Human' },
    verb: 'failed a check',
    kind: 'check-failed',
  });
  expect((await readAgentCommands(rootFixture.db, A, C)).commands).toHaveLength(0);
  expect(await commands(B, C)).toHaveLength(1);

  await rootFixture.db.query(`DELETE FROM agent_commands`);
  await rootFixture.db.query(
    `UPDATE corner_github_cache SET lifecycle='{"checks":"passing","pr":{"number":1,"headSha":"action-head"}}' WHERE corner_id=$1`,
    [C],
  );
  await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: null }, H);
  await systemLine(rootFixture.db, {
    roomId: C,
    subject: { kind: 'person', id: H, name: 'Human' },
    verb: 'passed a check',
    kind: 'check-passed',
  });
  // No reviewer: no review-gap handback or merge turn is needed. B also commands the thread from the chat,
  // so its commander session there gets only the idle notice.
  expect((await commands(B, R)).map(command => `${command.reason}|${command.source.body}`)).toEqual(['system|blocked: Thread Corner is idle. Resume it, set a hold, or close it.']);
});

it('treats a reviewer removed from the parent Room as no reviewer without a review handback', async () => {
  await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: A }, H);
  await rootFixture.db.query(`UPDATE memberships SET removed_at=now() WHERE room_id=$1 AND identity_id=$2`, [
    R,
    A,
  ]);
  await rootFixture.db.query(
    `UPDATE corner_github_cache SET lifecycle='{"checks":"passing","pr":{"number":1,"headSha":"action-head"}}' WHERE corner_id=$1`,
    [C],
  );
  await systemLine(rootFixture.db, {
    roomId: C,
    subject: { kind: 'person', id: H, name: 'Human' },
    verb: 'passed a check',
    kind: 'check-passed',
  });
  expect((await readAgentCommands(rootFixture.db, A, C)).commands).toHaveLength(0);
  // No review handback reaches the parent chat. B also commands the thread from the chat, so its commander
  // session there gets only the idle notice.
  expect((await commands(B,R)).map(command => `${command.reason}|${command.source.body}`)).toEqual(['system|blocked: Thread Corner is idle. Resume it, set a hold, or close it.']);
  expect((await rootFixture.db.query(`SELECT 1 FROM messages WHERE room_id=$1 AND text LIKE '%could not be reached%'`, [C])).rowCount).toBe(0);
  await expect(
    rootFixture.daemon.execute('getAgentConfiguration', { agentId: B, roomId: C }, B),
  ).resolves.not.toEqual(expect.objectContaining({ reviewerHandle: 'hoots' }));
});

it('keeps reviewer subscriptions mandatory and reconciles an unreviewed green head', async () => {
  const headSha = '7'.repeat(40);
  await rootFixture.db.query(
    `UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`,
    [
      C,
      JSON.stringify({
        checks: 'passing',
        lifecycle: 'in-review',
        pr: { number: 17, url: 'https://github.com/acme/repo/pull/17', headSha },
      }),
    ],
  );
  const source = await systemLine(rootFixture.db, {
    roomId: C,
    authorId: H,
    subject: { kind: 'github', name: 'GitHub' },
    verb: 'passed a check',
    kind: 'check-passed',
    object: { text: 'BODY SUITE', headSha },
  });
  await rootFixture.db.query(`DELETE FROM agent_commands`);
  await rootFixture.db.query(`UPDATE rooms SET reviewer_agent_id=$2 WHERE id=$1`, [R, A]);
  for (const roomId of [R, C]) {
    await expect(
      rootFixture.daemon.execute('setEventSubscriptions', { roomId, kinds: [] }, A),
    ).resolves.toMatchObject({ kinds: ['check-passed'] });
  }
  await rootFixture.db.query(`DELETE FROM agent_subscriptions WHERE source='room' AND agent_id=$1`, [
    A,
  ]);

  await expect(reconcileConfiguredCornerReviewers(rootFixture.db, R)).resolves.toEqual({
    subscriptions: 1,
    commands: 1,
  });
  expect(await commands(A, C)).toEqual([
    expect.objectContaining({ reason: 'corner_review_dispatch' }),
  ]);
  await expect(reconcileConfiguredCornerReviewers(rootFixture.db, R)).resolves.toEqual({
    subscriptions: 0,
    commands: 0,
  });
});

// Reproduction RG-1: a stored GitHub note and a passing lifecycle have no
// check-passed fact, so no configured reviewer receives a command.
it('recovers a green head whose earlier GitHub note never dispatched its reviewer', async () => {
  const headSha = '8'.repeat(40);
  await rootFixture.db.query(
    `UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`,
    [
      C,
      JSON.stringify({
        checks: 'passing',
        lifecycle: 'in-review',
        pr: { number: 18, url: 'https://github.com/acme/repo/pull/18', headSha },
      }),
    ],
  );
  await rootFixture.db.query(`UPDATE rooms SET reviewer_agent_id=$2 WHERE id=$1`, [R, A]);
  await systemLine(rootFixture.db, {
    roomId: C,
    authorId: H,
    subject: { kind: 'github', name: 'GitHub' },
    verb: 'passed a check',
    object: { text: 'BODY SUITE', headSha },
  });

  await expect(reconcileConfiguredCornerReviewers(rootFixture.db, R)).resolves.toEqual({
    subscriptions: 1,
    commands: 1,
  });
  expect(await commands(A, C)).toEqual([expect.objectContaining({ reason: 'corner_review_dispatch' })]);
  await expect(reconcileConfiguredCornerReviewers(rootFixture.db, R)).resolves.toEqual({
    subscriptions: 0,
    commands: 0,
  });
});

it('wakes only the commanding agent with corner_closed on a corner merge, not other parent Room agents', async () => {
  await landCorner('Do work');
  // B opened the corner and receives the silent-capable corner_closed wake; other members do not.
  expect(await commands(B, R)).toEqual([expect.objectContaining({ reason: 'corner_closed' })]);
  expect(await commands(A, R)).toEqual([]);
  expect((await rootFixture.db.query(`SELECT reason,agent_id FROM agent_commands WHERE room_id=$1`, [R])).rows)
    .toEqual([{ reason: 'corner_closed', agent_id: B }]);
});

it('ignores legacy Room merged subscriptions while waking only the commander with corner_closed', async () => {
  await rootFixture.db.query(`UPDATE memberships SET event_subscriptions='["merged"]'::jsonb WHERE room_id=$1 AND identity_id=$2`, [R, A]);
  await landCorner('Ship the widget');
  expect(await commands(A, R)).toEqual([]);
  expect(await commands(B, R)).toEqual([expect.objectContaining({ reason: 'corner_closed' })]);
});

it('records its own corner objective without a second wake or resetting the authorized chain', async () => {
  await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
  await send('@hoots');
  const [c] = await commands();
  await claim(c!);
  const opened = await rootFixture.daemon.execute(
    'createCorner',
    { roomId: R, requestId: c!.turnRequestId, name: 'Task', objective: 'Do this task' },
    A,
  );
  expect((await commands(A, opened.cornerId)).map(c => c.reason)).toEqual(['corner_objective']);
  expect((await rootFixture.db.query(`SELECT reason,root_command_id,parent_command_id,agent_depth,state,
    private_payload->>'objective' objective FROM agent_commands WHERE room_id=$1 AND reason='corner_objective'`,
    [opened.cornerId])).rows).toEqual([{reason:'corner_objective',root_command_id:c!.id,
      parent_command_id:c!.id,agent_depth:c!.agentDepth,state:'pending',objective:'Do this task'}]);
  // B is a member (it can read the corner and answer when tagged) but the
  // objective is not its work: no intake command.
  expect(await commands(B, opened.cornerId)).toEqual([]);
  expect(
    (
      await rootFixture.db.query<{ event_subscriptions: string[] }>(
        `SELECT event_subscriptions FROM room_access WHERE room_id=$1 AND identity_id=$2`,
        [opened.cornerId, B],
      )
    ).rows,
  ).toEqual([{ event_subscriptions: ['check-passed'] }]);
});

it('makes the depth boundary explicit', () => {
  expect([0, 1, 2, 3, 50].map(nextAgentDepth)).toEqual([1, 2, 3, 4, 51]);
});


it.each(['absent', 'stale', 'offline'] as const)(
  'keeps exactly one pending command while helper presence is %s and permits claim after return',
  async (presence) => {
    if (presence === 'absent')
      await rootFixture.db.query(`DELETE FROM live_outputs WHERE agent_id=$1 AND kind='presence'`, [A]);
    else if (presence === 'stale')
      await rootFixture.db.query(
        `UPDATE live_outputs SET body='{"status":"online"}',updated_at=now()-interval '10 minutes' WHERE agent_id=$1 AND kind='presence'`,
        [A],
      );
    else
      await rootFixture.db.query(`UPDATE live_outputs SET body='{"status":"offline"}' WHERE agent_id=$1`, [A]);

    const messageId = id();
    for (let attempt = 0; attempt < 2; attempt++)
      await rootFixture.phone.execute(
        'sendRoomMessage',
        { roomId: R, text: '@hoots are you there?', messageId },
        H,
      );
    expect(
      (
        await rootFixture.db.query<{ state: string }>(
          `SELECT state FROM agent_commands WHERE source_message_id=$1 AND agent_id=$2`,
          [messageId, A],
        )
      ).rows,
    ).toEqual([{ state: 'pending' }]);

    await rootFixture.db.query(
      `INSERT INTO live_outputs(room_id,agent_id,turn_id,kind,body)
       VALUES($1,$2,'presence','presence','{"status":"online"}')
       ON CONFLICT(room_id,agent_id,turn_id,kind)
       DO UPDATE SET body=EXCLUDED.body,updated_at=now()`,
      [R, A],
    );
    const [command] = await commands();
    expect(command?.sourceMessageId).toBe(messageId);
    await startQueuedCommand(rootFixture.daemon, { roomId: R, commandId: command!.id }, A);
    expect(
      (
        await rootFixture.db.query<{ state: string }>(`SELECT state FROM agent_commands WHERE id=$1`, [
          command!.id,
        ])
      ).rows[0]?.state,
    ).toBe('pending');
  },
);


it('keeps a mention queued without a premature offline notice during restart', async () => {
  await rootFixture.db.query(`UPDATE live_outputs SET body='{"status":"offline"}' WHERE agent_id=$1`, [A]);
  const source = await send('@hoots are you there?');
  expect(await commands()).toHaveLength(1);
  expect(
    (
      await rootFixture.db.query(
        `SELECT text FROM messages WHERE room_id=$1 AND presentation='system' AND text LIKE '%helper is offline%'`,
        [R],
      )
    ).rowCount,
  ).toBe(0);
  expect((await rootFixture.db.query(`SELECT 1 FROM messages WHERE id=$1`, [source.messageId])).rowCount).toBe(
    1,
  );
  await rootFixture.db.query(`UPDATE live_outputs SET body='{"status":"online"}' WHERE agent_id=$1`, [A]);
  const [command] = await commands();
  await claim(command!, 'reconnected');
  await result(command!, 'I am here.', 'reconnected');
  expect((await rootFixture.phone.readRoom(R, H))?.messages).toContainEqual(
    expect.objectContaining({ text: 'I am here.' }),
  );
});



it('atomically establishes the working receipt when an input command is claimed', async () => {
  await send('@hoots');
  const [c] = await commands();
  await startQueuedCommand(rootFixture.daemon, { roomId: R, commandId: c!.id }, A);
  expect(
    (
      await rootFixture.db.query(
        `SELECT status FROM agent_turns
         WHERE room_id=$1 AND request_id=$2 AND agent_id=$3`,
        [R, c!.turnRequestId, A],
      )
    ).rows,
  ).toEqual([{ status: 'working' }]);
  expect((await rootFixture.phone.readRoom(R, H))?.latestAgentTurns).toContainEqual(
    expect.objectContaining({
      requestId: c!.turnRequestId,
      agentPubkey: A,
      status: 'working',
    }),
  );
});

it('an approval decision gets its own queue item and delivery clock',async()=>{
  await send('@hoots');const [original]=await commands();await claim(original!);await result(original!,'Waiting for approval.');
  await rootFixture.db.query("UPDATE agent_turns SET started_at=now()-interval '57 hours' WHERE request_id=$1",[original!.turnRequestId]);
  const decision=id();await rootFixture.db.query("INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'approved')",[decision,R,H]);
  const resumed=(await createAgentCommand(rootFixture.db,{roomId:R,agentId:A,sourceMessageId:decision,reason:'resume'}))!;
  expect(resumed.action).toBe('input');expect(resumed.turn_request_id).toBe(resumed.id);expect(resumed.turn_request_id).not.toBe(original!.turnRequestId);
  await startQueuedCommand(rootFixture.daemon,{roomId:R,commandId:resumed.id},A);
  expect((await rootFixture.db.query('SELECT status FROM agent_turns WHERE request_id=$1',[original!.turnRequestId])).rows).toEqual([{status:'complete'}]);
  expect((await rootFixture.db.query("SELECT status,started_at>now()-interval '1 hour' fresh FROM agent_turns WHERE request_id=$1",[resumed.turn_request_id])).rows).toEqual([{status:'working',fresh:true}]);
});
