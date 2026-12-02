import { cornerRunStateSql, assembleTurnPrompt, cornerReviewerInstruction, itemPrompt, describe, expect, it, vi, DaemonService, LiveHub, systemLine, createAgentCommand, reconcileConfiguredCornerReviewers, advanceCorner, H, A, B, W, R, C, db, phone, daemon, commands, claim, result, findings, greenHead, rootFixture, type AgentCommand } from './test-support-corner-review-dispatch.test-support.js';
import { modelText } from './message-origin.js';
import { recordCornerMergeApproval } from './corner-merge-approval.js';
import { CornerMachineEvents } from './corner-attention.js';
import { POSTGRES_LIVE_CHANNEL } from './postgres-live.js';
import { RoomsMcpAgentTools } from './rooms-mcp-agent.js';

const reviewReport = findings;

describe('thread message attribution', () => {
  it('REVIEW-SOURCE-1 reads only current brief citations during an assigned review', async () => {
    const source = '44444444-4444-4444-8444-444444444444';
    await rootFixture.db.query(`INSERT INTO rooms(id,workspace_id,name) VALUES($1,$2,'Brief source')`, [source,W]);
    await rootFixture.db.query(`INSERT INTO messages(id,room_id,author_id,presentation,text) VALUES
      ('review-approval',$1,$2,'message','Approved scope'),
      ('review-intent',$1,$2,'message','Original intent'),
      ('review-private',$1,$2,'message','Unrelated private message')`, [source,H]);
    await rootFixture.db.query(`INSERT INTO corner_brief_revisions(corner_id,revision,content,spec,author_id,
      source_room_id,source_message_id,approval_basis,intent_verbatim) VALUES
      ($1,1,'Review scope','Review scope',$2,$3,'review-approval',
      '{"sourceMessageId":"review-approval"}',
      '[{"sourceMessageId":"review-intent","snapshot":"Original intent"}]')`, [C,H,source]);
    await rootFixture.db.query('UPDATE rooms SET reviewer_agent_id=$2 WHERE id=$1', [R,B]);
    await greenHead(7, 'a'.repeat(40));
    const [review] = await commands(B,C);
    expect(review).toBeDefined();
    await claim(review!);
    const read = (messageId: string, agent = B) => rootFixture.daemon.execute('getRoomMessage', {roomId:C,messageId}, agent);
    await expect(read('review-approval')).resolves.toMatchObject({body:'Approved scope'});
    await expect(read('review-intent')).resolves.toMatchObject({body:'Original intent'});
    await expect(rootFixture.daemon.execute('getRoomMessage', {roomId:C,messageId:'review-intent',offset:9},B))
      .resolves.toMatchObject({body:'intent'});
    await expect(read('review-private')).rejects.toThrow('message access denied');
    await expect(read('review-approval',A)).rejects.toThrow('message access denied');
    await expect(rootFixture.daemon.execute('getRoomMessage', {roomId:source,messageId:'review-approval'},B))
      .resolves.toMatchObject({body:'Approved scope'});
    expect((await rootFixture.db.query(`SELECT 1 FROM memberships WHERE room_id=$1 AND identity_id=$2`, [source,B])).rowCount).toBe(0);
    await rootFixture.daemon.execute('postAgentTurnReceipt', { roomId:C, requestId:review!.turnRequestId, status:'complete' }, B);
    await expect(read('review-approval')).resolves.toMatchObject({body:'Approved scope'});
    await result(review!, 'The review is complete.');
    await expect(read('review-approval')).rejects.toThrow('message access denied');
    await rootFixture.db.query(`UPDATE agent_commands SET state='pending',completed_at=NULL WHERE id=$1`, [review!.id]);
    await expect(read('review-approval')).resolves.toMatchObject({body:'Approved scope'});
    await rootFixture.db.query(`UPDATE agent_commands SET state='cancelled' WHERE id=$1`, [review!.id]);
    await expect(read('review-approval')).rejects.toThrow('message access denied');
    await rootFixture.db.query(`UPDATE agent_commands SET state='pending' WHERE id=$1`, [review!.id]);
    await rootFixture.db.query(`UPDATE rooms SET archived_at=now() WHERE id=$1`, [C]);
    await expect(read('review-approval')).rejects.toThrow('message access denied');
    await rootFixture.db.query(`UPDATE rooms SET archived_at=NULL WHERE id=$1`, [C]);
    await rootFixture.db.query(`UPDATE corner_brief_revisions SET revision=2 WHERE corner_id=$1`, [C]);
    await expect(read('review-approval')).rejects.toThrow('message access denied');
    await rootFixture.db.query(`UPDATE corner_brief_revisions SET revision=1 WHERE corner_id=$1`, [C]);
    await rootFixture.db.query(`UPDATE corner_github_cache SET lifecycle=jsonb_set(lifecycle,'{pr,headSha}','"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"') WHERE corner_id=$1`, [C]);
    await expect(read('review-approval')).rejects.toThrow('message access denied');
    await rootFixture.db.query(`DELETE FROM rooms WHERE id=$1`, [source]);
  });

  it.each([false, true])('REVIEW-SOURCE-2 reads the approval DM transcript during review (different owner: %s)', async differentOwner => {
    const source = '55555555-5555-4555-8555-555555555555';
    const sibling = '66666666-6666-4666-8666-666666666666';
    const otherOwner = 'd'.repeat(64);
    const briefRevision = differentOwner ? 4 : 1;
    await rootFixture.db.query(`INSERT INTO identities(id,kind,name,handle) VALUES($1,'human','Other owner','other-owner')
      ON CONFLICT DO NOTHING`, [otherOwner]);
    await rootFixture.db.query('UPDATE agents SET owner_id=$2 WHERE agent_id=$1', [B,differentOwner ? otherOwner : H]);
    await rootFixture.db.query(`INSERT INTO rooms(id,workspace_id,name,direct_participants)
      VALUES($1,$2,'Approval DM','[]')`, [source,W]);
    await rootFixture.db.query(`INSERT INTO rooms(id,workspace_id,name,parent_id)
      VALUES($1,$2,'Source child',$3)`, [sibling,W,source]);
    const approval = '1'.repeat(64), surrounding = '2'.repeat(64), childMessage = '3'.repeat(64);
    await rootFixture.db.query(`INSERT INTO messages(id,room_id,author_id,presentation,text) VALUES
      ($1,$4,$6,'message','Approved scope'),
      ($2,$4,$6,'message','Prior human decision'),
      ($3,$5,$6,'message','Outside source Room')`, [approval,surrounding,childMessage,source,sibling,H]);
    await rootFixture.db.query(`INSERT INTO corner_brief_revisions(corner_id,revision,content,spec,author_id,
      source_room_id,source_message_id,approval_basis) VALUES
      ($1,$5,'Review scope','Review scope',$2,$3,$4,jsonb_build_object('sourceMessageId',$4::text))`,
      [C,H,source,approval,briefRevision]);
    await rootFixture.db.query('UPDATE rooms SET reviewer_agent_id=$2 WHERE id=$1', [R,B]);
    await greenHead(7, 'a'.repeat(40));
    const [review] = await commands(B,C);
    const transcript = (agent = B) => rootFixture.daemon.execute('getRoomConversation', {roomId:source,limit:10},agent);
    await expect(transcript()).resolves.toMatchObject({items: expect.arrayContaining([
      expect.objectContaining({id:approval}),
    ])});
    await claim(review!);
    await expect(transcript()).resolves.toMatchObject({items: expect.arrayContaining([
      expect.objectContaining({id:approval,body:'Approved scope'}),
      expect.objectContaining({id:surrounding,body:'Prior human decision'}),
    ])});
    await expect(rootFixture.daemon.execute('getRoomMessage',{roomId:source,messageId:surrounding},B))
      .resolves.toMatchObject({body:'Prior human decision'});
    await expect(transcript(A)).rejects.toThrow();
    await expect(rootFixture.daemon.execute('getRoomInbox',{roomId:source},B)).rejects.toThrow();
    await expect(rootFixture.daemon.execute('postRoomMessage',{ roomId:source, requestId:review!.turnRequestId, text:'Outside assignment' },B)).rejects.toThrow();
    await expect(rootFixture.daemon.execute('listRoomMembers',{roomId:source},B)).rejects.toThrow();
    await expect(rootFixture.daemon.execute('getRoomConversation',{roomId:sibling},B)).rejects.toThrow();
    await expect(rootFixture.daemon.execute('getRoomMessage',{roomId:source,messageId:childMessage},B)).rejects.toThrow();
    expect((await rootFixture.db.query('SELECT 1 FROM memberships WHERE room_id=$1 AND identity_id=$2',[source,B])).rowCount).toBe(0);
    for (const state of ['complete','cancelled']) {
      await rootFixture.db.query('UPDATE agent_commands SET state=$2 WHERE id=$1',[review!.id,state]);
      await expect(transcript()).rejects.toThrow();
    }
    await rootFixture.db.query("UPDATE agent_commands SET state='pending' WHERE id=$1",[review!.id]);
    for (const purpose of ['repair','verdict']) {
      await rootFixture.db.query(`UPDATE agent_commands SET review_context=review_context || jsonb_build_object('purpose',$2::text) WHERE id=$1`,[review!.id,purpose]);
      await expect(transcript()).rejects.toThrow();
    }
    await rootFixture.db.query("UPDATE agent_commands SET review_context=review_context-'purpose' WHERE id=$1",[review!.id]);
    await rootFixture.db.query('UPDATE memberships SET removed_at=now() WHERE room_id=$1 AND identity_id=$2',[R,B]);
    await expect(transcript()).rejects.toThrow();
    await rootFixture.db.query('UPDATE memberships SET removed_at=NULL WHERE room_id=$1 AND identity_id=$2',[R,B]);
    const otherWorkspace = '77777777-7777-4777-8777-777777777777';
    await rootFixture.db.query("INSERT INTO workspaces(id,name) VALUES($1,'Other workspace')",[otherWorkspace]);
    await rootFixture.db.query('UPDATE rooms SET workspace_id=$2 WHERE id=$1',[source,otherWorkspace]);
    await expect(transcript()).rejects.toThrow();
    await rootFixture.db.query('UPDATE rooms SET workspace_id=$2 WHERE id=$1',[source,W]);
    await rootFixture.db.query('DELETE FROM workspaces WHERE id=$1',[otherWorkspace]);
    await rootFixture.db.query('UPDATE messages SET deleted_at=now() WHERE id=$1',[approval]);
    await expect(transcript()).rejects.toThrow();
    await rootFixture.db.query('UPDATE messages SET deleted_at=NULL WHERE id=$1',[approval]);
    await rootFixture.db.query('UPDATE rooms SET archived_at=now() WHERE id=$1',[C]);
    await expect(transcript()).rejects.toThrow();
    await rootFixture.db.query('UPDATE rooms SET archived_at=NULL WHERE id=$1',[C]);
    await rootFixture.db.query('UPDATE corner_brief_revisions SET revision=revision+1 WHERE corner_id=$1',[C]);
    await expect(transcript()).rejects.toThrow();
    await rootFixture.db.query('UPDATE corner_brief_revisions SET revision=revision-1 WHERE corner_id=$1',[C]);
    await rootFixture.db.query(`UPDATE corner_github_cache SET lifecycle=jsonb_set(lifecycle,'{pr,headSha}','"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"') WHERE corner_id=$1`,[C]);
    await expect(transcript()).rejects.toThrow();
    await rootFixture.db.query('DELETE FROM rooms WHERE id=$1',[source]);
    await rootFixture.db.query('UPDATE agents SET owner_id=$2 WHERE agent_id=$1',[B,H]);
  });


  it('wakes the configured reviewer for a zero-check PR and asks nobody for approval without one', async () => {
    let headSha = '1'.repeat(40);
    const checkGate = vi.fn(async () => ({
      checks: 'pending' as const,
      checkCount: 0,
      zeroChecksConfirmed: true,
      pullRequest: 'https://github.com/acme/repo/pull/7',
      headSha,
      approvalPending: true,
      reviewer: '@goosy',
      reviewerExists: true,
      reviewerWake: { status: 'waiting' as const, detail: 'No checks have reported.' },
      rule: 'Only the configured reviewer records PASS.',
    }));
    rootFixture.daemon = new DaemonService(
      rootFixture.db,
      new LiveHub(),
      undefined,
      undefined,
      false,
      undefined,
      false,
      undefined,
      checkGate,
    );
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await rootFixture.db.query(`UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`, [
      C,
      JSON.stringify({
        checks: 'unknown',
        lifecycle: 'in-review',
        pr: {
          number: 7,
          url: 'https://github.com/acme/repo/pull/7',
          headSha: '1'.repeat(40),
          mergeability: 'clean',
        },
      }),
    ]);
    const source = await systemLine(rootFixture.db, {
      roomId: C,
      authorId: H,
      subject: { kind: 'person', id: H, name: 'Human' },
      verb: 'requested work',
    });
    await createAgentCommand(rootFixture.db, {
      roomId: C,
      agentId: A,
      sourceMessageId: source.id,
      reason: 'corner_objective',
    });
    const [worker] = await commands(A, C);
    await claim(worker!);
    await result(worker!,'https://github.com/acme/repo/pull/7');
    await rootFixture.db.backgroundWork.drain();

    expect(checkGate).toHaveBeenCalledOnce();
    expect((await commands(B, C)).map((command) => command.reason)).toEqual(['corner_review_dispatch']);
    expect(
      (
        await rootFixture.db.query<{ lifecycle: { checks: string; checksSummary: { total: number } } }>(
          `SELECT lifecycle FROM corner_facts WHERE corner_id=$1`,
          [C],
        )
      ).rows[0]?.lifecycle,
    ).toMatchObject({ checks: 'passing', checksSummary: { total: 0 } });

    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: null }, H);
    await rootFixture.db.query('DELETE FROM free_agents WHERE agent_id=$1', [B]);
  // Each case starts a fresh failure episode despite reusing the same corner.
  await rootFixture.db.query(`DELETE FROM agent_commands`);
    headSha = '2'.repeat(40);
    await rootFixture.db.query(
      `UPDATE corner_github_cache SET lifecycle=jsonb_set(jsonb_set(lifecycle-'checksSummary','{checks}','"unknown"'),
       '{pr,headSha}',to_jsonb($2::text)) WHERE corner_id=$1`,
      [C, headSha],
    );
    const opening = await createAgentCommand(rootFixture.db, {
      roomId: C, agentId: A, sourceMessageId: null, reason: 'order',
      privatePayload: { kind: 'order', authorId: B, fromRoomId: R, text: 'Finish the work' },
    });
    const noReviewerWorker = (await commands(A, C)).find(command => command.id === opening!.id);
    await claim(noReviewerWorker!, 'g2');
    await result(noReviewerWorker!,'https://github.com/acme/repo/pull/7');
    await rootFixture.db.backgroundWork.drain();
    await rootFixture.daemon.execute('postAgentTurnReceipt', { roomId: C, requestId: noReviewerWorker!.turnRequestId, status: 'complete' }, A);
    await advanceCorner(rootFixture.db, C, { kind: 'reconcile' });
    expect(checkGate).toHaveBeenCalledTimes(2);
    expect((await commands(A, C)).filter(command => command.reason === 'corner_review_needed')).toHaveLength(0);
    expect((await commands(B, R)).filter(command => command.reason === 'report' && command.source.body.includes('pending your yes'))).toHaveLength(0);
    expect((await rootFixture.db.query(`SELECT 1 FROM messages WHERE text LIKE '%ready to land pending your yes%'
      OR text LIKE '%Landing needs your commander%'`)).rowCount).toBe(0);
    expect((await commands(A, C)).filter(command => command.reason === 'corner_land')).toHaveLength(0);
  });


  it.each(['message', 'post'] as const)('Reproduction REVIEW-HEAD-1: a late old-head %s wakes only through message', async surface => {
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await greenHead(81, '1'.repeat(40));
    const [review] = await commands(B, C);
    await claim(review!);
    await greenHead(81, '2'.repeat(40));
    if (surface === 'message') await findings(review!, '@hoots FAIL: repair the old head.');
    else await rootFixture.daemon.postCornerMessage( { roomId: C, cornerId: C, requestId: review!.turnRequestId, text: '@hoots FAIL: repair the old head.' }, B);
    expect((await commands(A, C)).map(item => item.source.body)).toEqual(surface==='message' ? ['@hoots FAIL: repair the old head.'] : []);
    // Agent messages leave a transcript reference card for their committed
    // command; only post publishes ordinary conversation text.
    expect((await rootFixture.db.query(`SELECT presentation,card_type FROM messages
      WHERE room_id=$1 AND text LIKE '%repair the old head%'`, [C])).rows).toEqual([
      { presentation: surface==='post' ? 'message' : 'card', card_type: surface==='post' ? null : 'agent-command' },
    ]);
    expect((await rootFixture.db.query(`SELECT state FROM agent_commands WHERE id=$1`, [review!.id])).rows)
      .toEqual([{state:surface === 'message' ? 'complete' : 'pending'}]);
  });


  it('Reproduction REVIEW-HEAD-1: a queued repair is dropped when its reviewed head moves', async () => {
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await greenHead(82, '1'.repeat(40));
    const [review] = await commands(B, C);
    await claim(review!);
    await findings(review!, '@hoots FAIL: repair this head.');
    await greenHead(82, '2'.repeat(40));
    expect(await commands(A, C)).toEqual([]);
  });


  it('Reproduction REVIEW-HEAD-1: a queued reviewer report is dropped at its commander after a push', async () => {
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await greenHead(84, '1'.repeat(40));
    const [review] = await commands(B, C);
    await claim(review!);
    await result(review!, 'FAIL on the reviewed head.');
    await greenHead(84, '2'.repeat(40));
    expect((await commands(A, C)).filter(c => c.reason === 'report' && c.source.body.includes('FAIL on the reviewed head'))).toEqual([]);
  });


  it('WAKE-STORM: repeated restores use committed PR state without reading GitHub', async () => {
    await greenHead(83, '1'.repeat(40));
    const refresh = vi.fn(async () => { throw new Error('GitHub rate limit'); });
    Object.assign(rootFixture.daemon, { github: { refreshCornerReviewHead: refresh } });
    for (let attempt = 0; attempt < 20; attempt++) {
      const restored = await rootFixture.daemon.execute('getCornerRestoreState', { cornerId: C }, A);
      expect(restored.lifecycle?.pr?.headSha).toBe('1'.repeat(40));
    }
    expect(refresh).not.toHaveBeenCalled();
  });


  it('Reproduction REVIEW-HEAD-1: a worker that pushes while repairing hands off the new head', async () => {
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await greenHead(83, '1'.repeat(40));
    const [review] = await commands(B, C);
    await claim(review!);
    await findings(review!, '@hoots FAIL: repair this head.');
    const [repair] = await commands(A, C);
    await claim(repair!);
    // The committed push is the new handoff target; delivery needs no provider read.
    await rootFixture.db.query(`UPDATE corner_github_cache SET lifecycle=jsonb_set(lifecycle,'{pr,headSha}',to_jsonb($2::text)) WHERE corner_id=$1`, [C, '2'.repeat(40)]);
    const refreshed = vi.fn();
    Object.assign(rootFixture.daemon, { github: { refreshCornerReviewHead: refreshed } });
    await rootFixture.daemon.execute('message',{roomId:C,requestId:repair!.turnRequestId,type:'normal',address:`${B}@${C}`,text:'The fix is pushed; please review.'},A);
    await result(repair!,'');
    expect(refreshed).not.toHaveBeenCalled();
    const next = (await commands(B, C)).find(c => c.reason === 'message');
    const target = (await rootFixture.db.query<{ context: { headSha: string } }>('SELECT review_context context FROM agent_commands WHERE id=$1', [next!.id])).rows[0]?.context;
    expect(next?.from).toEqual({agent:A,place:C});
    expect(next?.roomId).toBe(C);
  });


  it('stores the REVIEWER as author when the reviewer posts the review into a thread it does not own', async () => {
    // Corner owned by Hoots (A); Goosy (B) is the configured reviewer on the
    // parent Room and a member of parent + corner with a check-passed
    // subscription — the production review flow.
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await rootFixture.db.query(
      `UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`,
      [
        C,
        JSON.stringify({
          checks: 'passing',
          lifecycle: 'in-review',
          pr: { number: 7, url: 'https://github.com/acme/repo/pull/7', headSha: '1'.repeat(40) },
        }),
      ],
    );
    await systemLine(rootFixture.db, {
      roomId: C,
      authorId: H,
      subject: { kind: 'github', name: 'GitHub' },
      verb: 'passed a check',
      kind: 'check-passed',
    });
    const [review] = await commands(B, C);
    expect(review?.reason).toBe('corner_review_dispatch');
    await claim(review!);
    await rootFixture.daemon.postCornerMessage({roomId:C,cornerId:C,requestId:review!.turnRequestId,text:'Review complete: the race is fixed, approved.'},B);
    await result(review!,'');
    const rows = (
      await rootFixture.db.query<{ author_id: string; text: string }>(
        `SELECT author_id,text FROM messages WHERE room_id=$1 AND text LIKE 'Review complete%'`,
        [C],
      )
    ).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.author_id).toBe(B);
  });


  it('hands back the final text after the review ends, leaving interim conversation inert', async () => {
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await greenHead(11, '1'.repeat(40));
    const [review] = await commands(B, C);
    await claim(review!);
    // A check event is not a human assignment, even when its fixture author is human.
    // Preserve the agent's prose; a human mention does not wake another agent.
    const dropped = await rootFixture.daemon.postCornerMessage({roomId:C,cornerId:C,requestId:review!.turnRequestId,text:'@human the reproduction is missing. Fix that and push.'},B);
    await advanceCorner(rootFixture.db, C, { kind: 'reconcile' });
    expect(dropped.receipt).toContain('Message stored and visible.');
    expect((await rootFixture.db.query<{ text: string }>(
      `SELECT text FROM messages WHERE id=$1`, [dropped.id],
    )).rows[0]?.text).toBe('@human the reproduction is missing. Fix that and push.');
    expect(await commands(A, C)).toEqual([]);
    expect((await rootFixture.db.query<{ workflow_state: string }>(
      `SELECT ${cornerRunStateSql('$1::uuid')} workflow_state`, [C],
    )).rows[0]?.workflow_state).toBe('review');
    const final = 'Please attach the reproduction.';
    await result(review!, final);
    await advanceCorner(rootFixture.db, C, { kind: 'reconcile' });
    expect(await commands(A, C)).toMatchObject([{ reason: 'corner_review_needed', source: { body: final } }]);
  });


  it.each([
    { surface: 'native', verdict: 'FAIL: add the missing evidence.', approved: false },
    { surface: 'native', verdict: '**Review blocked.** Add a screenshot of the built mobile composer.', approved: false },
    { surface: 'native', verdict: 'PASS: ready to land.', approved: true },
    { surface: 'MCP', verdict: 'PASS: ready to land.', approved: false },
    { surface: 'MCP', verdict: 'Verified the requested changes.', approved: true },
  ])('REVIEW-TURN-TEXT: $surface $verdict (approved=$approved) posts once and wakes only the implementer', async ({ surface, verdict, approved }) => {
    const { db, daemon, phone } = rootFixture;
    const headSha = '1'.repeat(40);
    await phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await greenHead(12, headSha);
    const [review] = await commands(B, C);
    await claim(review!);
    const beforeMessages = (await db.query<{ id: string }>('SELECT id FROM messages')).rows;
    const beforeCommands = (await db.query<{ id: string }>('SELECT id FROM agent_commands')).rows;

    const live = new LiveHub();
    const errors: unknown[] = [];
    const runtime = new CornerMachineEvents(db, live, error => errors.push(error));
    const unlisten = await db.client.listen(POSTGRES_LIVE_CHANNEL, raw => {
      const event = JSON.parse(raw);
      if (event.table === 'corner_state' && event.roomId === C)
        live.publish({ type: 'invalidate', roomId: C, reason: 'postgres:corner_state' });
    });
    try {
      if (surface === 'MCP') {
        const tools = new RoomsMcpAgentTools(db, daemon);
        const input = { address: C, commandId: review!.id, text: verdict };
        if (approved) await expect(tools.call(B, 'approve_merge', { ...input, headSha }))
          .resolves.toMatchObject({ status: 'approved', headSha });
        else await expect(tools.call(B, 'post', input)).resolves.toMatchObject({ stored: true });
      } else {
        const turn = { roomId: C, requestId: review!.turnRequestId };
        if (approved) await expect(daemon.execute('approveCornerMerge', {
          ...turn, cornerId: C, headSha, text: verdict,
        }, B)).resolves.toMatchObject({ status: 'approved', headSha });
        await expect(daemon.execute('postRoomMessage', {
          ...turn, text: verdict, presentation: 'message', harnessEnded: true,
        }, B)).resolves.toMatchObject({ completed: true, published: true });
        await daemon.execute('postAgentTurnReceipt', { ...turn, agentId: B, outcome: 'answered' }, B);
      }
      await expect.poll(async () => (await commands(A, C))[0]?.source.body)
        .toBe(approved ? 'PASS' : verdict);
    } finally {
      await unlisten();
      await runtime.stop();
    }
    expect(errors).toEqual([]);

    expect((await db.query(
      `SELECT room_id,author_id,text,presentation,card_type FROM messages WHERE id<>ALL($1::text[])`,
      [beforeMessages.map(({ id }) => id)],
    )).rows).toEqual([{ room_id: C, author_id: B, text: verdict, presentation: 'message', card_type: null }]);
    expect((await db.query(
      `SELECT room_id,agent_id,reason FROM agent_commands WHERE id<>ALL($1::text[])`,
      [beforeCommands.map(({ id }) => id)],
    )).rows).toEqual([{ room_id: C, agent_id: A, reason: approved ? 'report' : 'corner_review_needed' }]);
    expect((await db.query(
      'SELECT approved_by,head_sha FROM corner_merge_approvals WHERE corner_id=$1', [C],
    )).rows).toEqual(approved ? [{ approved_by: B, head_sha: headSha }] : []);
  });


  it('directs a reviewer in the parent chat to the target thread review turn', async () => {
    const { db, daemon, phone } = rootFixture;
    const headSha = '1'.repeat(40);
    await phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await greenHead(12, headSha);
    await createAgentCommand(db, {
      roomId: R, agentId: B, sourceMessageId: null, reason: 'order',
      privatePayload: { kind: 'order', authorId: H, fromRoomId: R, text: 'Review the change.' },
    });
    const [parentTurn] = await commands(B, R);
    await claim(parentTurn!);

    await expect(daemon.execute('approveCornerMerge', {
      cornerId: C, roomId: R, requestId: parentTurn!.turnRequestId, headSha, text: 'PASS',
    }, B)).rejects.toMatchObject({
      status: 409,
      message: 'approve_merge with verdict text must run inside the target thread’s review turn',
    });
  });

  it('requests review once when checks return after a review without a verdict', async () => {
    // A reviewer that ends its turn to WAIT for CI has not finished reviewing.
    // Pushing the worker here would send it at a pull request still mid-run.
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await greenHead(14, '1'.repeat(40));
    const [review] = await commands(B, C);
    await claim(review!);
    await rootFixture.db.query(
      `UPDATE corner_github_cache SET lifecycle=jsonb_set(lifecycle,'{checks}','"pending"') WHERE corner_id=$1`,
      [C],
    );
    // What the check webhook reports when a re-run starts on the same head.
    await advanceCorner(rootFixture.db, C, { kind: 'checks-pending' });
    await result(review!, '');
    expect(await commands(A, C)).toEqual([]);
    await greenHead(14, '1'.repeat(40));
    await reconcileConfiguredCornerReviewers(rootFixture.db, R);
    expect(await commands(B, C)).toMatchObject([{ reason: 'corner_review_dispatch' }]);
  });

  it('Reproduction C3-1: a green check event waits for an active implementer handback', async () => {
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await greenHead(21, '7'.repeat(40));
    const [review] = await commands(B, C);
    await claim(review!);
    // Changes-requested final answers reach the implementer without a PASS.
    await reviewReport(review!, 'Review complete: this head needs a fix.');
    expect((await commands(A, C)).map(command => command.reason)).toEqual(['message']);
    // The same head's green verdict is re-reported (a CI re-run or a redelivery).
    await greenHead(21, '7'.repeat(40));
    const reviewerWakes = (await commands(B, C)).filter(
      (command) => command.reason === 'corner_review_dispatch',
    );
    expect(reviewerWakes).toHaveLength(0);
  });


  it.each(['FAIL: fix the demonstration.', '**FAIL**: A1 is unmet.', 'Verdict: FAIL: A1 is unmet.', 'PASS', '',
    'FAIL: the diff is empty; there is nothing to review.'])(
    'Reproduction REVIEW-QUIET-1: a later green event reviews after %s unless the head has PASS', async verdict => {
      await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
      const head = '9'.repeat(40);
      await greenHead(71, head);
      const [review] = await commands(B, C);
      await claim(review!);
      const findings = verdict !== 'PASS' && verdict !== '';
      if (verdict === 'PASS') await rootFixture.daemon.execute('approveCornerMerge', {
        roomId: C, requestId: review!.turnRequestId, cornerId: C, headSha: head }, B);
      if (findings) await reviewReport(review!, verdict);
      else await result(review!, '');
      await reconcileConfiguredCornerReviewers(rootFixture.db, R);
      const handbacks = await commands(A, C);
      if (findings) {
        expect(handbacks).toHaveLength(1);
        expect(handbacks[0]).toMatchObject({ reason: 'message', roomId: C, source: { body: verdict } });
        await claim(handbacks[0]!);
        await result(handbacks[0]!, 'Repaired.');
      } else expect(handbacks.map(item=>item.source.body)).toEqual(verdict==='PASS'?['PASS']:[]);
      expect(await commands(A, R)).toEqual([]);
      expect((await rootFixture.db.query('SELECT 1 FROM messages WHERE room_id=$1 AND author_id=$2', [R, B])).rowCount).toBe(0);
      await rootFixture.db.query(`UPDATE corner_github_cache SET lifecycle=jsonb_set(lifecycle,'{checks}','"pending"') WHERE corner_id=$1`, [C]);
      await advanceCorner(rootFixture.db, C, { kind: 'checks-pending' });
      await greenHead(71, head);
      for (let cycle = 0; cycle < 3; cycle++) await reconcileConfiguredCornerReviewers(rootFixture.db, R);
      expect(await commands(B, C)).toHaveLength(verdict === 'PASS' ? 0 : 1);
      await greenHead(71, '8'.repeat(40));
      const [continuation] = await commands(B, C);
      if (findings) {
        expect(continuation?.source.body).toContain('Prior reviewer verdict and evidence');
        expect(continuation?.source.body).toContain(verdict);
      }
    });

  it('Reproduction REVIEW-HEAD-1: changed checks do not repeat a verdict on the same head', async () => {
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await greenHead(72, '9'.repeat(40));
    const [review] = await commands(B, C);
    await claim(review!);
    await reviewReport(review!, 'FAIL: required evidence is missing.');
    await rootFixture.db.query(`UPDATE corner_github_cache SET lifecycle=jsonb_set(lifecycle,'{checksSummary}',
      '{"checks":[{"name":"new-required-check","status":"passed"}]}') WHERE corner_id=$1`, [C]);
    await reconcileConfiguredCornerReviewers(rootFixture.db, R);
    expect(await commands(B, C)).toEqual([]);
  });


  it.each(['pending', 'complete'] as const)(
    'Reproduction REVIEW-PR-1: a replacement PR replaces an unstarted %s review', async state => {
      await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
      const head = '9'.repeat(40);
      await greenHead(73, head);
      const [old] = await commands(B, C);
      if (state === 'complete') {
        await claim(old!);
        await result(old!, 'FAIL: the diff is empty.');
      }
      await greenHead(74, head);
      const reviews = await commands(B, C);
      expect(reviews).toHaveLength(1);
      expect(reviews.some(item => item.id !== old?.id)).toBe(true);
      const rows = await rootFixture.db.query<{ context: { pullRequest: number }; state: string }>(
        'SELECT review_context context,state FROM agent_commands WHERE id=$1', [old!.id]);
      expect(rows.rows[0]?.state).toBe(state === 'pending' ? 'cancelled' : state);
    });


  it('Reproduction REVIEW-FAIL-HANDOFF-1: an explicit block does not duplicate delivered findings', async () => {
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await greenHead(82, 'a'.repeat(40));
    const [review] = await commands(B, C);
    await claim(review!);
    await reviewReport(review!, 'FAIL: demonstrate the missing user path.');
    const work = async () => {
      const queued = (await createAgentCommand(rootFixture.db, { roomId: C, agentId: A, sourceMessageId: null,
        reason: 'order', privatePayload: { kind: 'order', authorId: H, fromRoomId: C, text: modelText('Continue.') } }))!;
      const command = (await commands(A, C)).find(item => item.id === queued.id)!;
      await claim(command);
      return { roomId: C, requestId: command.turnRequestId };
    };
    const assignment = await work();
    await rootFixture.daemon.execute('message', { ...assignment, type: 'blocked', text: 'Waiting for a decision.' }, A);
    await rootFixture.daemon.execute('postRoomMessage',{...assignment,text:'Waiting for a decision.'},A);
    for (let cycle = 0; cycle < 3; cycle++) await reconcileConfiguredCornerReviewers(rootFixture.db, R);
    expect(await commands(B, C)).toHaveLength(0);
    expect((await commands(A, C)).map(c => c.reason)).toEqual(['message']);
    expect((await commands(A, C)).filter(c => c.reason === 'report')).toHaveLength(0);
    await rootFixture.phone.execute('sendRoomMessage', {
      roomId: C, messageId: 'e'.repeat(64), text: 'Proceed with the demonstration.',
    }, H);
    await reconcileConfiguredCornerReviewers(rootFixture.db, R);
    const repairs = (await commands(A, C)).filter(c => c.reason === 'message');
    expect(repairs).toHaveLength(1);
    expect(repairs[0]?.source.body).toContain('FAIL: demonstrate the missing user path.');
    await claim(repairs[0]!);
    await result(repairs[0]!, '');
    for (let cycle = 0; cycle < 3; cycle++) await reconcileConfiguredCornerReviewers(rootFixture.db, R);
    expect((await commands(A, C)).filter(c => c.reason === 'corner_review_needed')).toHaveLength(0);
    expect((await rootFixture.db.query(`SELECT id FROM agent_commands WHERE room_id=$1
      AND reason='message' AND agent_id=$2`, [C, A])).rows).toEqual([{ id: repairs[0]!.id }]);
  });


  it('Reproduction REVIEW-FAIL-HANDOFF-1: a consumed failed-review handback is not a failed wake or another reviewer assignment', async () => {
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    // The reviewer previously ordered the implementer to repair this corner.
    // Findings must still reach the implementer once at its thread address.
    const order = await createAgentCommand(rootFixture.db, { roomId: C, agentId: A, sourceMessageId: null,
      reason: 'order', privatePayload: { text: 'Repair this corner', authorId: B, fromRoomId: C, kind: 'order' } });
    await rootFixture.db.query(`UPDATE agent_commands SET state='complete',completed_at=now() WHERE id=$1`, [order!.id]);
    await greenHead(81, 'a'.repeat(40));
    const [review] = await commands(B, C);
    await claim(review!);
    await reviewReport(review!, 'FAIL: demonstrate the missing user path.');
    await reconcileConfiguredCornerReviewers(rootFixture.db, R);
    const [repair] = (await commands(A, C)).filter(c => c.reason === 'message');
    expect(repair?.source.body).toContain('FAIL: demonstrate the missing user path.');
    expect(await commands(B, C)).toHaveLength(0);
    await claim(repair!);
    await result(repair!, 'Repaired.');
    await rootFixture.db.query(`INSERT INTO messages(id,room_id,author_id,text,presentation,card)
      VALUES('explicit-wait',$1,$2,'blocked: waiting for a decision','message',jsonb_build_object('reportToId',$3::text))`, [C, A, H]);
    for (let cycle = 0; cycle < 3; cycle++) await reconcileConfiguredCornerReviewers(rootFixture.db, R);
    const failures = await rootFixture.db.query(`SELECT id FROM agent_commands WHERE reason='report'
      AND private_payload->>'text' LIKE '%implementer cannot be woken%'`);
    expect(failures.rowCount).toBe(0);
    expect(await commands(B, C)).toHaveLength(0);
    expect((await rootFixture.db.query(`SELECT id FROM agent_commands WHERE room_id=$1
      AND reason='message' AND agent_id=$2`, [C, A])).rowCount).toBe(1);
    await greenHead(81, 'b'.repeat(40));
    expect(await commands(B, C)).toHaveLength(1);
  });


  it.each(['pending', 'claimed'] as const)('Reproduction REVIEW-WORK-1: no repair wake or report while implementer is %s', async (state) => {
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await greenHead(62, '5'.repeat(40));
    const [lost] = await commands(B, C);
    await rootFixture.db.query('DELETE FROM agent_commands WHERE id=$1', [lost!.id]);
    const worker = await createAgentCommand(rootFixture.db, { roomId: C, agentId: A, sourceMessageId: null,
      privatePayload: { text: 'Fix in progress', authorId: H, fromRoomId: R, kind: 'order' }, reason: 'order' });
    expect(worker).toBeDefined();
    if (state === 'claimed') await claim((await commands(A, C))[0]!);
    await reconcileConfiguredCornerReviewers(rootFixture.db);
    expect(await commands(B, C)).toHaveLength(0);
    expect((await commands(A, C)).filter(c => c.reason === 'report')).toHaveLength(0);
    expect((await commands(A, C)).filter(c => c.reason === 'corner_review_needed')).toHaveLength(0);
  });


  it('Reproduction REVIEW-READY-1: a green corner already in review recovers its missing reviewer wake', async () => {
    const head = '7'.repeat(40);
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await greenHead(23, head);
    const [firstReview] = await commands(B, C);
    expect(firstReview).toBeDefined();
    // The state is still review with passing checks, but the command was
    // lost. Re-reporting the same green head used to refuse this wake.
    await rootFixture.db.query(`DELETE FROM agent_commands WHERE id=$1`, [firstReview!.id]);
    expect(await commands(B, C)).toHaveLength(0);
    const reconciled = await reconcileConfiguredCornerReviewers(rootFixture.db, R);
    const rereviews = await commands(B, C);
    console.info(`Reproduction REVIEW-READY-1: wrong=0 reviewer commands; right=1; observed=${rereviews.length}`);
    expect(reconciled.commands).toBe(1);
    expect(rereviews).toHaveLength(1);
    expect(rereviews[0]?.agentId).toBe(B);
    expect((await rootFixture.db.query<{ lifecycle: { pr: { headSha: string }; checks: string } }>(
      `SELECT lifecycle FROM corner_facts WHERE corner_id=$1`, [C],
    )).rows[0]?.lifecycle).toMatchObject({ pr: { headSha: head }, checks: 'passing' });
    expect((await reconcileConfiguredCornerReviewers(rootFixture.db, R)).commands).toBe(0);
  });


  it('RUBY-18: a worker can explicitly request re-review after an evidence-only repair', async () => {
    const head = 'b'.repeat(40);
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await greenHead(27, head);
    const [firstReview] = await commands(B, C);
    await claim(firstReview!);
    const findings = `@hoots FAIL on ${head}: the PR description lacks demonstration evidence.`;
    await result(firstReview!,findings);
    await advanceCorner(rootFixture.db, C, { kind: 'reconcile' });
    const [repair] = await commands(A, C);
    expect(repair?.reason).toBe('corner_review_needed');
    expect(repair?.source.body).toContain(findings);
    expect((await rootFixture.db.query('SELECT review_context->>\'headSha\' head FROM agent_commands WHERE id=$1', [repair!.id])).rows[0]).toEqual({ head });
    await claim(repair!);
    const reply = '@goosy Added both demonstrations to the PR description; the code and head are unchanged.';
    await rootFixture.daemon.execute('message',{roomId:C,requestId:repair!.turnRequestId,type:'normal',address:`${B}@${C}`,text:reply},A);
    await result(repair!,'');
    const [rereview] = await commands(B, C);
    expect(rereview?.source.body).toContain(reply);
    await claim(rereview!);
    await reconcileConfiguredCornerReviewers(rootFixture.db, R);
    expect((await rootFixture.db.query(`SELECT state FROM agent_commands WHERE id=$1`, [rereview!.id])).rows)
      .toEqual([{ state: 'pending' }]);
    expect((await commands(B, C)).map(item => item.id)).toContain(rereview!.id);
    expect((await rootFixture.db.query<{ workflow_state: string }>(
      `SELECT ${cornerRunStateSql('corner_id')} workflow_state FROM corner_facts WHERE corner_id=$1`, [C],
    )).rows[0]).toEqual({ workflow_state: 'review' });
  });


  it('Reproduction REVIEWER-TAG-1: a blocked worker can message the reviewer at its thread address and approve the exact head', async () => {
    // Production PR #4253, 12 Nov: the worker reported blocked: after a FAIL, then
    // two tags to the reviewer got "agent or place is no longer available".
    const head = '9'.repeat(40);
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await greenHead(29, head);
    const [review] = await commands(B, C);
    await claim(review!);
    await reviewReport(review!, 'FAIL: the R1 proof is missing.');
    await reconcileConfiguredCornerReviewers(rootFixture.db, R);
    const [handback] = await commands(A, C);
    expect(handback?.reason).toBe('message');
    await claim(handback!);
    // The corner now waits on a person, as after the worker's blocked: report.
    await rootFixture.db.query(`INSERT INTO messages(id,room_id,author_id,text) VALUES('worker-blocked',$1,$2,'blocked: stuck in review')`, [C, A]);
    await rootFixture.db.query(`INSERT INTO corner_owed(corner_id,person_id,message_id,created_at,answerable,blocking)
      VALUES($1,$2,'worker-blocked',now(),true,true)`, [C, H]);
    await rootFixture.daemon.execute('message',{roomId:C,requestId:handback!.turnRequestId,type:'normal',address:`${B}@${C}`,text:'The R1 proof is now in the PR at the same head. Please review again.'},A);
    await result(handback!,'');
    const rereviews = await commands(B, C);
    console.info(`Reproduction REVIEWER-TAG-1: wrong=0 reviewer commands ("no longer available"); right=1; observed=${rereviews.length}`);
    expect(rereviews).toHaveLength(1);
    expect(rereviews[0]?.source.body).toContain('Please review again');
    await claim(rereviews[0]!, 'g2');
    await rootFixture.daemon.execute('approveCornerMerge',{roomId:C,requestId:rereviews[0]!.turnRequestId,cornerId:C,headSha:head},B);
    await result(rereviews[0]!,'The R1 proof is attached to the PR description.');
    await rootFixture.db.backgroundWork.drain();
    const { cornerMergeGate } = await import('./corner-lifecycle.js');
    expect(await cornerMergeGate(rootFixture.db, C, { number: 29, headSha: head })).toMatchObject({ approved: true });
  });


  it('returns explicit review findings once and does not replay the repair on reconciliation', async () => {
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await greenHead(28, 'c'.repeat(40));
    const [review] = await commands(B, C);
    await claim(review!);
    await reviewReport(review!, 'FAIL: demonstration is missing.');
    expect((await reconcileConfiguredCornerReviewers(rootFixture.db, R)).commands).toBe(0);
    const handback = await commands(A, C);
    expect(handback.map(command => command.reason)).toEqual(['message']);
    expect(handback[0]?.source.body).toContain('FAIL: demonstration is missing.');
    expect((await rootFixture.db.query(`SELECT review_context->>'headSha' head FROM agent_commands WHERE id=$1`, [handback[0]!.id])).rows[0]).toEqual({ head: 'c'.repeat(40) });
    for (let sweep = 2; sweep <= 3; sweep += 1)
      expect((await reconcileConfiguredCornerReviewers(rootFixture.db, R)).commands).toBe(0);
    expect((await commands(A, C)).map(command => command.id)).toEqual(handback.map(command => command.id));
    expect(await commands(B, C)).toEqual([]);
    // Completing the handback without a push must not automatically repeat
    // the rejected review on each background reconciliation.
    await claim(handback[0]!);
    await result(handback[0]!, 'Repaired.');
    for (let sweep=0;sweep<3;sweep++) {
      await reconcileConfiguredCornerReviewers(rootFixture.db, R);
      expect(await commands(B, C)).toEqual([]);
    }
    // A new head is a new review.
    await greenHead(28, 'd'.repeat(40));
    expect((await commands(B, C)).map((command) => command.reason)).toEqual(['corner_review_dispatch']);
  });


  it('Reproduction wake-16: a review wake names no brief revision that a later revision can make stale', async () => {
    // 10 Nov 15:51: a review wake said brief revision 1 while the corner was on
    // human-approved revision 2. The helper builds the newest revision and head
    // at delivery, so the stored wake carries neither.
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await rootFixture.db.query(`INSERT INTO corner_brief_revisions(corner_id,revision,content,spec,author_id,source_room_id)
      VALUES($1,1,'Brief','Brief',$2,$3)`, [C, A, R]);
    await greenHead(29, 'e'.repeat(40));
    const [review] = await commands(B, C);
    expect(review?.reason).toBe('corner_review_dispatch');
    expect(review?.source.body).not.toMatch(/brief revision|handoff target/i);
  });


  it('Reproduction 375: a green head delivers the reviewer its role and exact review target', async () => {
    // 2 Dec: PR #375 went green and the reviewer wake carried only the checks
    // rollup, so the reviewer posted a status note and recorded no verdict.
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    const headSha = '6cbb377'.padEnd(40, '0');
    await greenHead(375, headSha);
    const [review] = await commands(B, C);
    expect(review?.reason).toBe('corner_review_dispatch');
    const prompt = itemPrompt(review!, { names: new Map(), briefRevision: 1 });
    console.info(`Reproduction 375: reviewer target present=${prompt.includes(`Review PR 375 at ${headSha}`)}`);
    expect(prompt).toContain('In this thread you are the reviewer; @hoots is the implementer.');
    expect(prompt).toContain(`Review PR 375 at ${headSha} against brief revision 1 with beeline-review.`);
    expect(prompt).toContain('approve_merge');
    expect(prompt).not.toContain('This is a checks turn');
    expect(prompt).not.toContain('no action is needed');

    const order = await createAgentCommand(rootFixture.db, {
      roomId: C, agentId: A, sourceMessageId: null, reason: 'order',
      privatePayload: { kind: 'order', authorId: H, fromRoomId: R, text: 'Keep going' },
    });
    const work = (await commands(A, C)).find(command => command.id === order!.id)!;
    const implementer = itemPrompt(work, { names: new Map() });
    expect(implementer).toContain('In this thread you are the implementer; @goosy is the reviewer.');
    expect(implementer).not.toContain('Review PR');
  });


  it.each(['reviewer', 'worker'] as const)('Reproduction %s: delivered revision 2 instructions are replaced by current revision 3', async (role) => {
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    await rootFixture.db.query(`INSERT INTO corner_brief_revisions(corner_id,revision,content,spec,author_id,source_room_id)
      VALUES($1,2,'Keep the PR open','Keep the PR open',$2,$3)`, [C, A, R]);
    const headSha = 'e'.repeat(40);
    let delivered: AgentCommand;
    if (role === 'reviewer') {
      await greenHead(29, headSha);
      delivered = (await commands(B, C))[0]!;
    } else {
      const order = await createAgentCommand(rootFixture.db, {
        roomId: C, agentId: A, sourceMessageId: null, reason: 'order',
        privatePayload: { kind: 'order', authorId: B, fromRoomId: R,
          text: 'Under brief revision 2, close the PR.' },
      });
      delivered = (await commands(A, C)).find(command => command.id === order!.id)!;
    }
    // Delivery precedes the revision: queued-wake cancellation cannot repair this copy.
    await claim(delivered);
    await rootFixture.db.query(`INSERT INTO corner_brief_revisions(corner_id,revision,content,spec,author_id,source_room_id)
      VALUES($1,3,'Keep the PR open','Keep the PR open and implement the fix.',$2,$3)`, [C, A, R]);
    const restore = await rootFixture.daemon.execute('getCornerRestoreState', { cornerId: C }, delivered.agentId);
    const prompt = assembleTurnPrompt({
      surface: 'code-corner',
      brief: { brief: restore.brief!, fileLines: [], missingRequiredFile: false },
      ...(role === 'reviewer' ? { reviewerTarget: cornerReviewerInstruction({
        isReviewer: true, pullRequestNumber: 29, headSha, briefRevision: 2,
      })! } : {}),
      task: { body: delivered.source.body, commandReason: delivered.reason },
    }).text;
    console.info(`Reproduction ${role === 'reviewer' ? 'R1' : 'R2'}: delivered revision 2; current revision 3; replacement notice=${prompt.includes('Replaced instructions')}`);
    expect(prompt).toContain('Replaced instructions');
    expect(prompt).toContain('Read the current brief revision 3 before acting');
    expect(prompt).toContain('Keep the PR open and implement the fix.');
    if (role === 'reviewer') {
      expect(prompt).toContain(`Review PR 29 at ${headSha} against brief revision 3`);
      expect(prompt).not.toContain(`Review PR 29 at ${headSha} against brief revision 2`);
    }
  });


  it.each(['delivery', 'claim'])('Reproduction STALE-CAUSE-1: same-timestamp brief wakes retain every answer obligation at %s', async boundary => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const assignment = async (revision: number, queue = true) => {
        await rootFixture.db.query(`INSERT INTO corner_brief_revisions(corner_id,revision,content,spec,author_id,source_room_id)
          VALUES($1,$2,'Brief',$3,$4,$5)`, [C, revision, `Brief at ${revision}`, H, R]);
        if (!queue) return;
        const line = await systemLine(rootFixture.db, { roomId: C,
          subject: { kind: 'person', id: H, name: 'Ada' }, verb: 'revised the thread brief',
          object: { text: `Revision ${revision}`, id: C } });
        await createAgentCommand(rootFixture.db, { roomId: C, agentId: A, sourceMessageId: line.id,
          reason: 'corner_brief_revision' });
      };
      await assignment(1);
      const [old] = await commands(A, C);
      await assignment(2, false);
      // An incomplete producer cannot take away the only wake.
      expect((await commands(A, C)).map(c => c.id)).toContain(old!.id);
      const human = await rootFixture.phone.execute('sendRoomMessage', { roomId: C, text: '@hoots keep this instruction' }, H);
      const line = await systemLine(rootFixture.db, { roomId: C,
        subject: { kind: 'person', id: H, name: 'Ada' }, verb: 'revised the thread brief',
        object: { text: 'Revision 2', id: C } });
      const replacement = await createAgentCommand(rootFixture.db, { roomId: C, agentId: A,
        sourceMessageId: line.id, reason: 'corner_brief_revision' });
      // A timestamp comparison cannot distinguish these durable causes.
      await rootFixture.db.query(`UPDATE corner_brief_revisions SET created_at=now() WHERE corner_id=$1`, [C]);
      await rootFixture.db.query(`UPDATE agent_commands SET created_at=now() WHERE room_id=$1`, [C]);
      if (boundary === 'claim') await claim(old!);
      const delivered = await commands(A, C);
      expect(delivered.map(c => c.id)).toContain(old!.id);
      expect(delivered.map(c => c.id)).toContain(replacement!.id);
      expect(delivered.some(c => c.sourceMessageId === human.messageId)).toBe(true);
      await claim(old!);
      await commands(A, C);
      const drops = log.mock.calls.flatMap(args => args.filter(arg => typeof arg === 'string' && arg.startsWith('{')))
        .map(arg => JSON.parse(arg)).filter(entry => entry.event === 'wake_dropped_stale' && entry.commandId === old!.id);
      expect(drops).toEqual([]);
      await claim(delivered.find(c => c.id === replacement!.id)!);
    } finally {
      log.mockRestore();
      await rootFixture.db.query('DELETE FROM memberships WHERE room_id=$1 AND identity_id=$2', [C, H]);
    }
  });


  it('Reproduction STALE-2: each implementer wake preserves its queued brief revision', async () => {
    // Queue the implementer wake a brief revision writes: the revision row,
    // its system line, and the corner_brief_revision assignment command.
    const assignment = async (revision: number) => {
      await rootFixture.db.query(`INSERT INTO corner_brief_revisions(corner_id,revision,content,spec,author_id,source_room_id)
        VALUES($1,$2,'Brief',$3,$4,$5)`, [C, revision, `Brief at ${revision}`, H, R]);
      const line = await systemLine(rootFixture.db, {
        roomId: C,
        subject: { kind: 'person', id: H, name: 'Ada' },
        verb: 'revised the thread brief',
        object: { text: `Revision ${revision}`, id: C },
      });
      await createAgentCommand(rootFixture.db, {
        roomId: C, agentId: A, sourceMessageId: line.id, reason: 'corner_brief_revision',
      });
    };
    await assignment(2);
    const [queued] = await commands(A, C);
    expect(queued?.reason).toBe('corner_brief_revision');
    expect(queued?.source.body).toContain('Revision 2');
    // The brief advances before the implementer's turn starts.
    await assignment(3);
    const delivered = (await commands(A, C)).filter(
      (command) => command.reason === 'corner_brief_revision',
    );
    const queuedState = (
      await rootFixture.db.query<{ state: string }>(`SELECT state FROM agent_commands WHERE id=$1`, [queued!.id])
    ).rows[0]?.state;
    expect(delivered).toHaveLength(2);
    expect(delivered.find(item => item.id === queued!.id)?.source.body).toContain('Revision 2');
    expect(delivered.find(item => item.id !== queued!.id)?.source.body).toContain('Revision 3');
    expect(queuedState).toBe('pending');
    console.log(
      'Demonstrated Reproduction STALE-2: both brief revision requests remain answerable',
    );
  });


  it('Reproduction STALE-4: drops an undelivered review wake once its head is approved', async () => {
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    const head = '5'.repeat(40);
    await greenHead(44, head);
    const [queued] = await commands(B, C);
    expect(queued?.reason).toBe('corner_review_dispatch');
    // The reviewer's PASS on this head lands through another request first.
    await recordCornerMergeApproval(rootFixture.db, { cornerId: C, approvedBy: B, pullRequestNumber: 44, headSha: head });
    const delivered = await commands(B, C);
    console.info(`Reproduction STALE-4: review wakes for an approved head delivered=${delivered.length}; wrong=1 right=0`);
    expect(delivered).toEqual([]);
    expect((await rootFixture.db.query(`SELECT state FROM agent_commands WHERE id=$1`, [queued!.id])).rows[0]?.state)
      .toBe('cancelled');
  });


  it('Reproduction STALE-5: a brief revision replaces an unstarted review wake on the same head', async () => {
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    const head = '6'.repeat(40);
    await greenHead(45, head);
    const [queued] = await commands(B, C);
    expect(queued?.reason).toBe('corner_review_dispatch');
    const parent = (await createAgentCommand(rootFixture.db, { roomId: R, agentId: A, sourceMessageId: null, reason: 'order',
      privatePayload: { kind: 'order', authorId: H, fromRoomId: R, text: 'Revise the brief.' } }))!;
    const line = await systemLine(rootFixture.db, { roomId: C, subject: { kind: 'person', id: H, name: 'Ada' },
      verb: 'revised the thread brief', object: { text: 'Revision 1', id: C } });
    await rootFixture.db.query(`INSERT INTO corner_brief_revisions(corner_id,revision,content,spec,author_id,source_room_id)
      VALUES($1,1,'Brief','Brief at 1',$2,$3)`, [C, H, R]);
    await advanceCorner(rootFixture.db, C, { kind: 'brief-revised', revision: 1, sourceMessageId: line.id, command: parent });
    const stale = (await commands(B, C)).filter(command => command.id === queued!.id);
    console.info(`Reproduction STALE-5: review wakes for an older brief revision delivered=${stale.length}; wrong=1 right=0`);
    expect(stale).toEqual([]);
    // The implementer takes the revision first; the review follows on revision 1.
    for (const work of await commands(A, C)) { await claim(work); await result(work, 'Read revision 1; no change needed.'); }
    for (let cycle = 0; cycle < 3; cycle++) await reconcileConfiguredCornerReviewers(rootFixture.db, R);
    const current = await commands(B, C);
    expect(current).toHaveLength(1);
    expect(current[0]?.reason).toBe('corner_review_dispatch');
    expect((await rootFixture.db.query(`SELECT review_context->>'briefRevision' revision,review_context->>'headSha' head
      FROM agent_commands WHERE id=$1`, [current[0]!.id])).rows[0]).toEqual({ revision: '1', head });
  });


  it('Reproduction STALE-6: earlier FAIL findings do not cancel another review request', async () => {
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    const head = '7'.repeat(40);
    await greenHead(46, head);
    const [queued] = await commands(B, C);
    // Another review request for the same head and revision answers FAIL first.
    const other = (await createAgentCommand(rootFixture.db, { roomId: C, agentId: B, sourceMessageId: null, reason: 'order',
      privatePayload: { kind: 'order', authorId: H, fromRoomId: C, text: 'Review this head now.' } }))!;
    await rootFixture.db.query(`UPDATE agent_commands SET review_context=(SELECT review_context FROM agent_commands WHERE id=$2)
      WHERE id=$1`, [other.id, queued!.id]);
    const answered = (await commands(B, C)).find(command => command.id === other.id)!;
    await claim(answered);
    // The findings reach the implementer while the review turn is still running.
    await rootFixture.daemon.execute('message', { roomId: C, requestId: answered.turnRequestId,
      type:'normal', address:`${A}@${C}`, text: `FAIL on ${head}: attach the demonstration.` }, B);
    expect((await rootFixture.db.query(`SELECT state FROM agent_commands WHERE id=$1`, [other.id])).rows[0]?.state).toBe('pending');
    expect((await commands(B, C)).some(command => command.id === queued!.id)).toBe(true);
  });


  it('Reproduction STALE-3: drops an undelivered review wake when the head moves', async () => {
    await rootFixture.phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
    const headA = '3'.repeat(40), headB = '4'.repeat(40);
    const green = async (number: number, headSha: string) => {
      await rootFixture.db.query(
        `UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`,
        [C, JSON.stringify({ checks: 'passing', lifecycle: 'in-review', pr: { number, url: `https://github.com/acme/repo/pull/${number}`, headSha } })],
      );
      await systemLine(rootFixture.db, { roomId: C, authorId: H, subject: { kind: 'github', name: 'GitHub' },
        verb: 'passed a check', kind: 'check-passed', object: { text: 'ci', headSha } });
    };
    await green(43, headA);
    const [queued] = await commands(B, C);
    expect(queued?.reason).toBe('corner_review_dispatch');
    expect(queued?.source.body).toContain(headA);
    // A newer head lands before the reviewer's turn starts.
    await green(43, headB);
    const staleDelivered = (await commands(B, C)).filter(
      (command) => command.source.body.includes(headA),
    );
    const queuedState = (
      await rootFixture.db.query<{ state: string }>(`SELECT state FROM agent_commands WHERE id=$1`, [queued!.id])
    ).rows[0]?.state;
    console.info(`Reproduction STALE-3: stale-head review wakes delivered=${staleDelivered.length}; wrong=1 right=0`);
    expect(staleDelivered).toHaveLength(0);
    expect(queuedState).toBe('cancelled');
    // The current head gets its review wake, naming that head.
    await reconcileConfiguredCornerReviewers(rootFixture.db, R);
    const current = (await commands(B, C)).filter((command) =>
      command.source.body.includes(headB),
    );
    expect(current).toHaveLength(1);
    expect(current[0]?.source.body).not.toContain(headA);

  });
});
