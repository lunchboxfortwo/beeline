import { describe,it,expect,A,B,F,H,R,SHA,rootFixture,open,inReview,say,advanceCorner,fallback,fixtureScope18,greenHead,pushToCorner } from './test-support-corner-lifecycle.test-support.js';
import { queueCornerMergeConflict,type CommandRow } from './agent-command.js';
import { sendMessage } from './agent-messaging.js';
const pending=async()=> (await rootFixture.db.query<{agent_id:string;room_id:string;reason:string}>(
  "SELECT agent_id,room_id,reason FROM agent_commands WHERE state='pending' AND reason<>'mcp_call' ORDER BY created_at,id")).rows;
const settle=()=>rootFixture.db.query("UPDATE agent_commands SET state='complete' WHERE state='pending'");
describe('S1: repair wakes keep the recorded implementer after another person tag',()=>{
  it.each(['conflict','checks','refusal'] as const)('%s wakes only the implementer at the thread address',async cause=>{
    const thread=await open('owner/widgets');
    await say(thread,'@goosy Look at this');
    await settle();
    await rootFixture.db.query('UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1',[thread,
      JSON.stringify({lifecycle:'in-review',checks:'unknown',pr:{number:7,headSha:SHA,url:'https://github.com/owner/widgets/pull/7'}})]);
    await pushToCorner(thread,SHA);
    if(cause==='conflict') {
      await rootFixture.db.query(`UPDATE corner_github_cache SET lifecycle=jsonb_set(lifecycle,'{pr,mergeability}','"dirty"') WHERE corner_id=$1`,[thread]);
      await say(thread,'Resolve this conflict');
      const note=(await rootFixture.db.query<{id:string}>('SELECT id FROM messages WHERE room_id=$1 ORDER BY created_at DESC LIMIT 1',[thread])).rows[0]!;
      await queueCornerMergeConflict(rootFixture.db,thread,note.id);
    } else if(cause==='checks') {
      rootFixture.githubApp.readCommitCheckRollup.mockResolvedValueOnce({state:'failed',total:1,failing:['typecheck'],checks:[{name:'typecheck',status:'failed'}]});
      await fixtureScope18().checkRun(thread,'typecheck','failure');
    } else await advanceCorner(rootFixture.db,thread,{kind:'merge-refused',pullRequest:7,headSha:SHA,reason:'Provider refused the merge'});
    expect(await pending()).toEqual([{agent_id:A,room_id:thread,reason:{conflict:'corner_merge_conflict',checks:'corner_check',refusal:'corner_merge_refused'}[cause]}]);
  });
  it('review findings are delivered only to the implementer at the thread address',async()=>{
    const thread=await inReview();
    const review=(await rootFixture.db.query<CommandRow>("SELECT * FROM agent_commands WHERE room_id=$1 AND agent_id=$2 AND reason='corner_review_dispatch'",[thread,B])).rows[0]!;
    await say(thread,'@goosy A later question');
    await settle();
    await sendMessage(rootFixture.db,{route:{from:{agent:B,place:thread},to:{agent:A,place:thread}},text:'FAIL: fix the missing test',parent:review});
    await advanceCorner(rootFixture.db,thread,{kind:'reconcile'});
    expect(await pending()).toEqual([{agent_id:A,room_id:thread,reason:'message'}]);
    const delivered=(await rootFixture.db.query<CommandRow>("SELECT * FROM agent_commands WHERE state='pending'")).rows[0]!;
    expect(delivered.message?.body).toContain('FAIL: fix the missing test');
  });
});

describe('Review blockers', () => {
  it.each([['a separate commander', F], ['the implementer as commander', A]])(
    'wakes the implementer once with %s', async (_opener, commander) => {
      const { db, daemon, phone } = rootFixture;
      if (commander === F) await fallback('', false);
      const thread = await open('owner/widgets', false, commander);
      await phone.execute('updateRoom', { roomId: R, reviewerAgentId: B }, H);
      await greenHead(thread, 7, SHA);
      const review = (await db.query<CommandRow>(
        "SELECT * FROM agent_commands WHERE room_id=$1 AND agent_id=$2 AND reason='corner_review_dispatch'", [thread, B],
      )).rows[0]!;
      const request = { roomId: thread, requestId: review.turn_request_id };
      await say(thread, '@goosy Is this the current branch?');
      const { commands: reviewerInbox } = await daemon.execute('getAgentCommands', { roomId: thread }, B);
      const question = reviewerInbox.find(command => command.reason === 'human_tag')!;
      await daemon.execute('startAgentTurn', { ...request, invocationId: 'review-blocker', batchedCommandIds: [question.id] }, B);
      const text = 'Cannot read the assigned head. Push a reachable head.';
      const address = `${commander}@${thread}`;
      await expect(daemon.execute('message', { ...request, type: 'normal', address, text }, B))
        .rejects.toThrow('During review');
      // The review wake is not a message, so an unquoted reply posts in the thread.
      await expect(daemon.execute('message', { ...request, type: 'reply', text }, B))
        .resolves.toMatchObject({ receipt: expect.stringMatching(/^Posted in /) });
      await expect(daemon.execute('message', { ...request, type: 'reply', quoteMsgId: question.sourceMessageId, text: 'Yes.' }, B))
        .resolves.toMatchObject({ destination: { agent: H, place: thread } });
      const before = (await db.query<{ id: string }>('SELECT id FROM agent_commands')).rows.map(row => row.id);
      const blocker = { ...request, type: 'blocked' as const, text, transportRequestId: 'review-blocker' };
      const sent = await daemon.execute('message', blocker, B);
      expect(sent).toMatchObject({ queued: true, destination: { agent: A, place: thread } });
      const { commands } = await daemon.execute('getAgentCommands', { roomId: thread }, A);
      expect(commands).toEqual(expect.arrayContaining([expect.objectContaining({ id: sent.commandId, from: { agent: B, place: thread }, source: expect.objectContaining({ body: text }) })]));
      expect(await daemon.execute('message', blocker, B)).toMatchObject({ messageId: sent.messageId });
      await expect(daemon.execute('message', { ...request, type: 'blocked', address, text }, B))
        .rejects.toThrow('Send type "blocked" with text to report a block.');
      await daemon.execute('postRoomMessage', { ...request, text: '', harnessEnded: true }, B);
      await advanceCorner(db, thread, { kind: 'reconcile' });
      expect((await db.query(`SELECT id,agent_id,room_id,state,reason,message->>'body' body,
        private_payload->>'reportStatus' status FROM agent_commands WHERE NOT(id=ANY($1::text[]))`, [before])).rows)
        .toEqual([{ id: sent.commandId, agent_id: A, room_id: thread, state: 'pending', reason: 'message', body: text, status: 'blocked' }]);
      expect((await db.query('SELECT room_id,text FROM messages WHERE id=$1', [sent.messageId])).rows)
        .toEqual([{ room_id: thread, text }]);
      expect((await db.query('SELECT state,result_message_id FROM agent_commands WHERE id=$1', [review.id])).rows)
        .toEqual([{ state: 'complete', result_message_id: null }]);
    },
  );

  it('hands back a later verdict as review findings', async () => {
    const { db, daemon } = rootFixture;
    const thread = await inReview();
    const review = (await db.query<CommandRow>(
      "SELECT * FROM agent_commands WHERE room_id=$1 AND reason='corner_review_dispatch'", [thread],
    )).rows[0]!;
    const request = { roomId: thread, requestId: review.turn_request_id };
    const blocker = await daemon.execute('message', { ...request, type: 'blocked', text: 'Cannot read the assigned head.' }, B);
    await db.query("SELECT beeline_finish_agent_command($1,'complete',NULL,NULL)", [blocker.commandId]);
    const text = 'FAIL: add the missing test';
    await daemon.execute('postRoomMessage', { ...request, text }, B);
    await advanceCorner(db, thread, { kind: 'reconcile' });
    expect((await db.query(`SELECT agent_id,private_payload->>'text' text FROM agent_commands
      WHERE room_id=$1 AND reason='corner_review_needed'`, [thread])).rows).toEqual([{ agent_id: A, text }]);
  });
});

it.each(['I inspected the change.','done: FAIL','blocked: FAIL'])('hands final review text to the implementer: %s', async text=>{
  const thread = await inReview();
  const review = (await rootFixture.db.query<CommandRow>("SELECT * FROM agent_commands WHERE room_id=$1 AND reason='corner_review_dispatch'",[thread])).rows[0]!;
  const before = (await rootFixture.db.query<{id:string}>('SELECT id FROM agent_commands')).rows.map(row=>row.id);
  await rootFixture.daemon.execute('postRoomMessage',{roomId:thread,requestId:review.id,text},B);
  await advanceCorner(rootFixture.db,thread,{kind:'reconcile'});
  const wakes = await rootFixture.db.query(`SELECT agent_id,room_id,reason,private_payload->>'text' text
    FROM agent_commands WHERE NOT(id=ANY($1::text[]))`, [before]);
  expect(wakes.rows).toEqual([{ agent_id:A, room_id:thread, reason:'corner_review_needed', text }]);
});
