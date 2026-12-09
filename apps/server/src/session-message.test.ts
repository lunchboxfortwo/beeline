import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SCHEDULE_SCHEDULER_ID } from '@beeline/api-contract/scheduled-prompts';
import { SYSTEM_IDENTITY_ID } from '@beeline/api-contract/system-identity';
import { createAgentCommand, queueMessage, readAgentCommands, type CommandRow } from './agent-command.js';
import { sendMessage } from './agent-messaging.js';
import { closeAgentAsk } from './agent-open-asks.js';
import { AgentScheduleLoop } from './agent-schedules.js';
import { becomeThreadImplementer } from './corner-lifecycle.js';
import { LiveHub } from './live.js';
import { PhoneService } from './phone-service.js';
import { HelperDaemonService } from './test-fixtures/helper-daemon.js';
import { insertCornerFacts, migratedDatabase, type PgliteDatabase } from './test-support.js';

const OWNER = 'a'.repeat(64);
const PEER = 'e'.repeat(64);
const RUBY = 'b'.repeat(64);
const REVIEWER = 'c'.repeat(64);
const WS = '11111111-1111-4111-8111-111111111111';
const CHAT = '22222222-2222-4222-8222-222222222222';
const TRIAGE = '33333333-3333-4333-8333-333333333333';
const PRIVATE_CHAT = '44444444-4444-4444-8444-444444444444';
const PEER_AGENT = 'f'.repeat(64);
const OTHER_WS = '55555555-5555-4555-8555-555555555555';
const OTHER_WS_CHAT = '66666666-6666-4666-8666-666666666666';
const AGENTS_CHAT = '77777777-7777-4777-8777-777777777777';

describe('session-message blocked commander fallback and structured ask', () => {
  let db: PgliteDatabase;
  let daemon: HelperDaemonService;
  let phone: PhoneService;

  const readNeedsYou = (viewer = OWNER) => phone.execute('readNeedsYou', { workspaceId: WS }, viewer);
  const countNeedsYou = async (viewer = OWNER) =>
    (await phone.execute('countNeedsYou', { workspaceId: WS }, viewer)).count;

  async function seedStandingThread() {
    await db.query(
      `INSERT INTO agent_commands(id,room_id,agent_id,turn_request_id,action,reason,root_command_id,root_source_message_id,agent_depth,state,private_payload)
       VALUES('opening',$1,$2,'opening','input','corner_objective','opening','opening',0,'complete',$3::jsonb)`,
      [
        TRIAGE,
        RUBY,
        JSON.stringify({
          kind: 'message',
          authorId: RUBY,
          fromRoomId: CHAT,
          text: 'Triage daily issues',
          route: { from: { agent: RUBY, place: CHAT }, to: { agent: RUBY, place: TRIAGE } },
        }),
      ],
    );
  }

  async function fireSchedule(roomId: string, creatorId: string, ownerId?: string, repliesTo?: string, maxRuns?: number) {
    const schedId = randomUUID();
    await db.query(
      `INSERT INTO agent_schedules(id,workspace_id,room_id,agent_id,creator_id,owner_id,cadence,message,next_run_at,human_command_message_id,max_runs)
       VALUES($1,$2,$3,$4,$5,$6,'{"kind":"interval","everyMinutes":60}','Run 06:00 triage',now()-interval '1 minute',$7,$8)`,
      [schedId, WS, roomId, RUBY, creatorId, ownerId ?? null, repliesTo ?? null, maxRuns ?? null],
    );
    expect(await new AgentScheduleLoop(db).runOnce()).toBe(1);
    const wakes = (await daemon.execute('getAgentCommands', { roomId }, RUBY)).commands.filter(
      (cmd) => cmd.reason === 'schedule',
    );
    return wakes.at(-1)!;
  }

  // A person asks Ruby, Ruby asks the reviewer, and the reviewer's reply wakes Ruby.
  async function startChain() {
    const asked = await queueMessage(db, { kind: 'post', roomId: CHAT, authorId: OWNER, text: '@ruby Ask the reviewer' });
    const first = (await db.query<CommandRow>('SELECT * FROM agent_commands WHERE agent_id=$1 AND source_message_id=$2', [RUBY, asked.id])).rows[0]!;
    await startTurn(RUBY, first);
    await daemon.execute('message',
      { roomId: CHAT, requestId: first.turn_request_id, type: 'normal', address: `${REVIEWER}@${CHAT}`, text: 'Please review' }, RUBY);
    await db.query("UPDATE agent_commands SET state='complete' WHERE id=$1", [first.id]);
    const review = (await db.query<CommandRow>("SELECT * FROM agent_commands WHERE agent_id=$1 AND state='pending'", [REVIEWER])).rows[0]!;
    await startTurn(REVIEWER, review);
    await daemon.execute('message', { roomId: CHAT, requestId: review.turn_request_id, type: 'reply', text: 'Looks good' }, REVIEWER);
    const wake = (await db.query<CommandRow>("SELECT * FROM agent_commands WHERE agent_id=$1 AND state='pending'", [RUBY])).rows[0]!;
    await startTurn(RUBY, wake);
    return { asked, wake };
  }

  const startTurn = (agent: string, command: CommandRow) => daemon.execute('startAgentTurn',
    { roomId: command.room_id, requestId: command.turn_request_id, invocationId: command.id }, agent);

  beforeAll(async () => {
    db = await migratedDatabase();
    await db.query(
      `INSERT INTO identities(id,kind,name,handle) VALUES
         ($1,'human','Owner','owner'),
         ($2,'human','Peer','peer'),
         ($3,'agent','Ruby','ruby'),
         ($4,'agent','Reviewer','reviewer'),
         ($5,'agent','Peer agent','peeragent')`,
      [OWNER, PEER, RUBY, REVIEWER, PEER_AGENT],
    );
    await db.query('INSERT INTO agents(agent_id,owner_id) VALUES($1,$3),($2,$3)', [
      RUBY,
      REVIEWER,
      OWNER,
    ]);
    daemon = new HelperDaemonService(db, new LiveHub());
    phone = new PhoneService(db, 'http://test');
  }, 30_000);

  afterAll(async () => db.close());

  beforeEach(async () => {
    await db.query('DELETE FROM agent_commands');
    await db.query('DELETE FROM workspaces');
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Beeline')", [WS]);
    await db.query(
      `INSERT INTO rooms(id,workspace_id,parent_id,name,created_by) VALUES
         ($1,$4,NULL,'beeline',$5),
         ($2,$4,$1,'issues-triage',$6),
         ($3,$4,NULL,'private-ops',$6)`,
      [CHAT, TRIAGE, PRIVATE_CHAT, WS, OWNER, RUBY],
    );
    for (const member of [OWNER, PEER, RUBY, REVIEWER, PEER_AGENT]) {
      await db.query(
        `INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES
           ($1,NULL,$2,'owner'),
           ($1,$3,$2,'owner')`,
        [WS, member, CHAT],
      );
    }
    await db.query(
      `INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,$2,$3,'member')`,
      [WS, PRIVATE_CHAT, RUBY],
    );
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Elsewhere')", [OTHER_WS]);
    await db.query("INSERT INTO rooms(id,workspace_id,parent_id,name,created_by) VALUES($1,$2,NULL,'elsewhere',$3)",
      [OTHER_WS_CHAT, OTHER_WS, OWNER]);
    await insertCornerFacts(db, { cornerId: TRIAGE });
    await becomeThreadImplementer(db, TRIAGE, RUBY);
  });

  it('Reproduction blocked-needs-you-1: scheduled wake in agent-opened standing thread routes blocked and structured ask to owner in Needs you and clears on choice', async () => {
    await seedStandingThread();
    const wake = await fireSchedule(TRIAGE, RUBY);

    // 1. Scheduler route fallback (plain blocked)
    await db.query(
      `UPDATE agent_commands SET message=jsonb_set(message,'{route,from,agent}',to_jsonb($2::text)) WHERE id=$1`,
      [wake.id, SCHEDULE_SCHEDULER_ID],
    );
    const plain = await daemon.execute(
      'message',
      { roomId: TRIAGE, requestId: wake.turnRequestId, type: 'blocked', text: 'Choose emulator policy.' },
      RUBY,
    );
    expect(plain.destination).toEqual({ agent: OWNER, place: TRIAGE });
    expect((await readNeedsYou()).items.map((item) => item.messageId)).toEqual([plain.messageId]);
    expect(await countNeedsYou()).toBe(1);

    // 2. Self route + structured ask supersedes prior plain block with zero duplicates
    await db.query(
      `UPDATE agent_commands SET message=jsonb_set(message,'{route,from,agent}',to_jsonb($2::text)) WHERE id=$1`,
      [wake.id, RUBY],
    );
    const asked = await daemon.execute(
      'message',
      {
        roomId: TRIAGE,
        requestId: wake.turnRequestId,
        type: 'blocked',
        text: 'Emulator resume hangs after overnight sleep. Which policy should I use?',
        ask: {
          question: 'Which emulator policy?',
          brief: 'Nightly pause/resume hangs; stop/start takes 20s longer.',
          options: ['Stop and start', 'Keep pause'],
          recommended: 'Stop and start',
        },
      },
      RUBY,
    );
    expect(asked.destination).toEqual({ agent: OWNER, place: TRIAGE });
    expect(asked.receipt).toContain(`superseded previous block ${plain.messageId!.slice(0, 8)}`);

    const { items } = await readNeedsYou();
    expect(items).toHaveLength(1);
    expect(await countNeedsYou()).toBe(1);
    expect(items[0]).toMatchObject({
      messageId: asked.messageId,
      roomId: TRIAGE,
      roomName: 'issues-triage',
      approval: {
        kind: 'choice',
        subject: 'Which emulator policy?',
      },
    });
    const choiceAction = items[0]!.approval!.actions!.find((action) => action.kind === 'choice');
    expect(choiceAction).toBeDefined();
    expect(
      (await db.query('SELECT recommended_option_id FROM work_questions WHERE message_id=$1', [asked.messageId])).rows,
    ).toEqual([{ recommended_option_id: 'A' }]);

    // 3. Picking an option clears Needs you and wakes Ruby in issues-triage
    await phone.execute('answerChoice', { choiceId: choiceAction!.choiceId, optionId: 'A' }, OWNER);
    expect((await readNeedsYou()).items).toEqual([]);
    expect(await countNeedsYou()).toBe(0);
    const resumed = (await readAgentCommands(db, RUBY, TRIAGE)).commands.filter(
      (cmd) => cmd.reason === 'human_tag',
    );
    expect(resumed).toHaveLength(1);
  });

  it('prefers schedule human creator/approver when a member and falls back to agent owner when creator is removed', async () => {
    await seedStandingThread();
    const wake = await fireSchedule(TRIAGE, PEER, PEER);
    await db.query(
      `UPDATE agent_commands SET message=jsonb_set(message,'{route,from,agent}',to_jsonb($2::text)) WHERE id=$1`,
      [wake.id, SYSTEM_IDENTITY_ID],
    );

    const first = await daemon.execute(
      'message',
      { roomId: TRIAGE, requestId: wake.turnRequestId, type: 'blocked', text: 'Need creator decision.' },
      RUBY,
    );
    expect(first.destination).toEqual({ agent: PEER, place: TRIAGE });
    expect((await readNeedsYou(PEER)).items.map((item) => item.messageId)).toEqual([first.messageId]);
    expect((await readNeedsYou(OWNER)).items).toEqual([]);

    // Remove PEER from the parent chat -> fallback moves cleanly to Ruby's owner (OWNER)
    await db.query(
      'UPDATE memberships SET removed_at=now() WHERE room_id=$1 AND identity_id=$2',
      [CHAT, PEER],
    );
    const second = await daemon.execute(
      'message',
      { roomId: TRIAGE, requestId: wake.turnRequestId, type: 'blocked', text: 'Creator left; need owner decision.' },
      RUBY,
    );
    expect(second.destination).toEqual({ agent: OWNER, place: TRIAGE });
    expect((await readNeedsYou(OWNER)).items.map((item) => item.messageId)).toEqual([second.messageId]);
  });

  it('routes scheduled wakes in a top-level chat and agent-opened standing threads without a schedule wake to the owner, and refuses when no human fallback is a member', async () => {
    // Top-level chat scheduled wake with @scheduler sender
    const chatWake = await fireSchedule(CHAT, RUBY);
    await db.query(
      `UPDATE agent_commands SET message=jsonb_set(message,'{route,from,agent}',to_jsonb($2::text)) WHERE id=$1`,
      [chatWake.id, SCHEDULE_SCHEDULER_ID],
    );
    const chatAsk = await daemon.execute(
      'message',
      {
        roomId: CHAT,
        requestId: chatWake.turnRequestId,
        type: 'blocked',
        text: 'Should I pause the nightly run?',
        ask: { question: 'Pause nightly run?', options: ['Pause now', 'Keep running'] },
      },
      RUBY,
    );
    expect(chatAsk.destination).toEqual({ agent: OWNER, place: CHAT });
    expect((await readNeedsYou()).items.map((item) => item.messageId)).toEqual([chatAsk.messageId]);

    // close_ask in a top-level chat clears Needs you and closes room_choices
    await closeAgentAsk(db, RUBY, { messageId: chatAsk.messageId, reason: 'withdrawn' });
    expect((await readNeedsYou()).items).toEqual([]);
    expect((await db.query('SELECT status FROM room_choices WHERE message_id=$1', [chatAsk.messageId])).rows).toEqual([
      { status: 'closed' },
    ]);

    // Agent-opened standing thread without an active schedule wake (omitted requestId and completed opening requestId)
    await seedStandingThread();
    const standing = await daemon.execute(
      'message',
      { roomId: TRIAGE, type: 'blocked', text: 'Standing thread needs owner input.' },
      RUBY,
    );
    expect(standing.destination).toEqual({ agent: OWNER, place: TRIAGE });
    expect((await readNeedsYou()).items.map((item) => item.messageId)).toEqual([standing.messageId]);

    // Explicitly supplying the completed self-opened corner_objective requestId also falls back to owner (not RUBY in CHAT)
    const standingWithCompletedRequest = await daemon.execute(
      'message',
      { roomId: TRIAGE, requestId: 'opening', type: 'blocked', text: 'Completed self-opened objective needs owner.' },
      RUBY,
    );
    expect(standingWithCompletedRequest.destination).toEqual({ agent: OWNER, place: TRIAGE });
    expect((await readNeedsYou()).items.map((item) => item.messageId)).toEqual([standingWithCompletedRequest.messageId]);
    expect((await readAgentCommands(db, RUBY, CHAT)).commands).toEqual([]);

    // Private chat where Ruby's owner is NOT a member -> refused cleanly
    const privateWake = await fireSchedule(PRIVATE_CHAT, RUBY);
    await db.query(
      `UPDATE agent_commands SET message=jsonb_set(message,'{route,from,agent}',to_jsonb($2::text)) WHERE id=$1`,
      [privateWake.id, SCHEDULE_SCHEDULER_ID],
    );
    await expect(
      daemon.execute(
        'message',
        { roomId: PRIVATE_CHAT, requestId: privateWake.turnRequestId, type: 'blocked', text: 'Need owner.' },
        RUBY,
      ),
    ).rejects.toThrow('No commander is recorded for this session.');
  });

  it('supersedes prior open ask blocks cleanly across ask->ask and ask->plain and clears on quote-reply or close_ask', async () => {
    await seedStandingThread();
    const first = await daemon.execute(
      'message',
      {
        roomId: TRIAGE,
        type: 'blocked',
        text: 'Pick strategy A or B.',
        ask: { question: 'Pick strategy?', options: ['Use A', 'Use B'] },
      },
      RUBY,
    );
    const firstChoiceId = (
      await db.query<{ id: string }>('SELECT id FROM room_choices WHERE message_id=$1', [first.messageId])
    ).rows[0]!.id;

    // Ask -> Ask supersedes first cleanly
    const second = await daemon.execute(
      'message',
      {
        roomId: TRIAGE,
        type: 'blocked',
        text: 'Updated options: C or D.',
        ask: { question: 'Pick updated strategy?', options: ['Use C', 'Use D'] },
      },
      RUBY,
    );
    expect((await readNeedsYou()).items.map((item) => item.messageId)).toEqual([second.messageId]);
    expect(await countNeedsYou()).toBe(1);
    expect(
      (await db.query('SELECT status FROM room_choices WHERE id=$1', [firstChoiceId])).rows,
    ).toEqual([{ status: 'closed' }]);
    expect(
      (await db.query("SELECT card->>'status' status FROM messages WHERE id=$1", [first.messageId])).rows,
    ).toEqual([{ status: 'closed' }]);
    expect(
      (await db.query('SELECT cleared_reason FROM needs_you_marks WHERE message_id=$1', [first.messageId])).rows,
    ).toEqual([{ cleared_reason: 'superseded' }]);
    await expect(
      phone.execute('answerChoice', { choiceId: firstChoiceId, optionId: 'A' }, OWNER),
    ).rejects.toThrow('already decided');

    // Quote-reply clears second from Needs you AND closes its choice & rendered card so answerChoice cannot fire a second decision
    const secondChoiceId = (
      await db.query<{ id: string }>('SELECT id FROM room_choices WHERE message_id=$1', [second.messageId])
    ).rows[0]!.id;
    await phone.execute(
      'sendRoomReply',
      { roomId: TRIAGE, parentMessageId: second.messageId!, text: 'Go with C.' },
      OWNER,
    );
    expect((await readNeedsYou()).items).toEqual([]);
    expect(
      (await db.query('SELECT cleared_reason FROM needs_you_marks WHERE message_id=$1', [second.messageId])).rows,
    ).toEqual([{ cleared_reason: 'answered' }]);
    expect(
      (await db.query('SELECT status FROM room_choices WHERE id=$1', [secondChoiceId])).rows,
    ).toEqual([{ status: 'closed' }]);
    expect(
      (await db.query("SELECT card->>'status' status FROM messages WHERE id=$1", [second.messageId])).rows,
    ).toEqual([{ status: 'closed' }]);
    const wakesBeforeLateTap = (await readAgentCommands(db, RUBY, TRIAGE)).commands.length;
    await expect(
      phone.execute('answerChoice', { choiceId: secondChoiceId, optionId: 'B' }, OWNER),
    ).rejects.toThrow('already decided');
    expect((await readAgentCommands(db, RUBY, TRIAGE)).commands).toHaveLength(wakesBeforeLateTap);

    // Ask -> Plain supersedes an open ask block too
    const third = await daemon.execute(
      'message',
      {
        roomId: TRIAGE,
        type: 'blocked',
        text: 'Another choice.',
        ask: { question: 'Which track?', options: ['Alpha', 'Beta'] },
      },
      RUBY,
    );
    const fourth = await daemon.execute(
      'message',
      { roomId: TRIAGE, type: 'blocked', text: 'Plain blocker replacing choice.' },
      RUBY,
    );
    expect((await readNeedsYou()).items.map((item) => item.messageId)).toEqual([fourth.messageId]);
    expect(
      (await db.query('SELECT status FROM room_choices WHERE message_id=$1', [third.messageId])).rows,
    ).toEqual([{ status: 'closed' }]);
    await closeAgentAsk(db, RUBY, { messageId: fourth.messageId, reason: 'answered' });
    expect((await readNeedsYou()).items).toEqual([]);
  });

  it('rejects ask on normal, reply, review dispatch, invalid ask shapes, and stray top-level fields', async () => {
    const ask = { question: 'Ship it?', options: ['Ship now', 'Hold'] };
    await expect(
      daemon.execute(
        'message',
        { roomId: TRIAGE, type: 'normal', address: `${REVIEWER}@${TRIAGE}`, text: 'Check this', ask },
        RUBY,
      ),
    ).rejects.toThrow('ask is only allowed on type "blocked"');
    await expect(
      daemon.execute(
        'message',
        { roomId: TRIAGE, type: 'reply', text: 'Replied', ask },
        RUBY,
      ),
    ).rejects.toThrow('ask is only allowed on type "blocked"');
    for (const stray of [{ to: OWNER }, { question: 'Ship?' }, { brief: 'Why' }, { options: ['A', 'B'] }]) {
      await expect(
        daemon.execute(
          'message',
          { roomId: TRIAGE, type: 'blocked', text: 'Blocked', ...stray } as never,
          RUBY,
        ),
      ).rejects.toThrow('Send text with type "reply", "blocked", or "normal".');
    }
    await expect(
      daemon.execute(
        'message',
        {
          roomId: TRIAGE,
          type: 'blocked',
          text: 'Blocked',
          ask: { question: 'Pick?', options: ['Too many words here', 'No'] },
        },
        RUBY,
      ),
    ).rejects.toThrow('Option label "Too many words here" must be 1 to 3 words.');

    // corner_review_dispatch rejects ask while preserving plain blocked to implementer
    const review = (await createAgentCommand(db, {
      roomId: TRIAGE,
      agentId: REVIEWER,
      sourceMessageId: null,
      reason: 'corner_review_dispatch',
    }))!;
    await expect(
      daemon.execute(
        'message',
        { roomId: TRIAGE, requestId: review.turn_request_id, type: 'blocked', text: 'Need help', ask },
        REVIEWER,
      ),
    ).rejects.toThrow('ask is not supported during review');
    const reviewBlock = await daemon.execute(
      'message',
      { roomId: TRIAGE, requestId: review.turn_request_id, type: 'blocked', text: 'Cannot fetch PR head.' },
      REVIEWER,
    );
    expect(reviewBlock.destination).toEqual({ agent: RUBY, place: TRIAGE });
    expect((await db.query('SELECT message_id FROM work_questions')).rowCount).toBe(0);
  });

  it('Reproduction quote-root-1: a reply can quote any message the agent can read; only the turn\'s own request answers it', async () => {
    const { asked, wake } = await startChain();
    expect(wake.root_source_message_id).toBe(asked.id);
    const reply = (quoteMsgId: string) => daemon.execute('message',
      { roomId: CHAT, requestId: wake.turn_request_id, type: 'reply', quoteMsgId, text: 'Reviewer approved' }, RUBY);
    const answered = async () =>
      (await db.query('SELECT posted_reply_id FROM agent_commands WHERE id=$1', [wake.id])).rows[0].posted_reply_id;

    // Another message goes to its author in its chat, quoting it, without answering the turn.
    const other = await queueMessage(db, { kind: 'post', roomId: CHAT, authorId: PEER, text: 'Unrelated' });
    const aside = await reply(other.id);
    expect(aside.destination).toEqual({ agent: PEER, place: CHAT });
    expect(aside.receipt).toContain('Replied to');
    expect(await quoted(aside.messageId!)).toBe(other.id);
    expect(await answered()).toBeNull();

    // Only an unknown message or a chat the agent is not in is refused.
    await expect(reply('f'.repeat(64))).rejects.toThrow('No message ffffffff exists');
    await db.query('UPDATE messages SET room_id=$2 WHERE id=$1', [asked.id, OTHER_WS_CHAT]);
    await expect(reply(asked.id)).rejects.toThrow('a chat you are not a member of');
    await db.query('UPDATE messages SET room_id=$2 WHERE id=$1', [asked.id, CHAT]);

    // A deleted message is answered in its chat without a quote.
    await db.query('UPDATE messages SET deleted_at=now() WHERE id=$1', [asked.id]);
    const late = await reply(asked.id);
    expect(late.destination).toEqual({ agent: OWNER, place: CHAT });
    expect(await quoted(late.messageId!)).toBeNull();
    await db.query('UPDATE messages SET deleted_at=NULL WHERE id=$1', [asked.id]);

    const sent = await reply(asked.id);
    expect(sent.destination).toEqual({ agent: OWNER, place: CHAT });
    expect(await quoted(sent.messageId!)).toBe(asked.id);
    expect(await answered()).toBe(sent.messageId);
  });

  it('routes a root quote to an agent author', async () => {
    const { asked, wake } = await startChain();
    await db.query('UPDATE messages SET author_id=$2 WHERE id=$1', [asked.id, PEER_AGENT]);
    const sent = await daemon.execute('message',
      { roomId: CHAT, requestId: wake.turn_request_id, type: 'reply', quoteMsgId: asked.id, text: 'Reviewer approved' }, RUBY);
    expect(sent.destination).toEqual({ agent: PEER_AGENT, place: CHAT });
  });

  it('Reproduction reply-review-2: a reply refuses a chat the agent cannot access, keeps cross-chat quotes, and answers an author who left', async () => {
    const { wake } = await startChain();
    const reply = (quoteMsgId: string | undefined, text = 'Noted') => daemon.execute('message',
      { roomId: CHAT, requestId: wake.turn_request_id, type: 'reply', text, ...(quoteMsgId && { quoteMsgId }) }, RUBY);
    const stored = async (id?: string) => (await db.query('SELECT room_id,reply_to_message_id FROM messages WHERE id=$1', [id])).rows[0];
    const order = async (place: string, from: { agent: string; place: string }, to = RUBY) => {
      const sent = await sendMessage(db, { route: { from: { agent: PEER_AGENT, place }, to: { agent: to, place } }, text: 'Ship it' });
      expect((await db.query(`UPDATE agent_commands SET message=jsonb_set(message,'{route,from}',$2::jsonb),
        private_payload=jsonb_set(private_payload,'{route,from}',$2::jsonb) WHERE id=$1`, [sent.id, JSON.stringify(from)])).rowCount).toBe(1);
      await db.query('UPDATE messages SET author_id=$2 WHERE id=$1', [sent.id, from.agent]);
      return sent.id!;
    };

    // An order to another agent that Ruby can read, sent from a chat Ruby is not in, is refused and nothing is posted there.
    const foreign = await order(CHAT, { agent: PEER_AGENT, place: OTHER_WS_CHAT }, REVIEWER);
    expect(await stored(foreign)).toEqual({ room_id: CHAT, reply_to_message_id: null });
    await expect(reply(foreign)).rejects.toThrow('a chat you are not a member of');
    expect((await db.query('SELECT 1 FROM messages WHERE room_id=$1', [OTHER_WS_CHAT])).rowCount).toBe(0);

    // A person's order delivered into another chat is answered where they sent it, keeping the quote.
    await db.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,$2,$3,'member')`, [WS, PRIVATE_CHAT, PEER_AGENT]);
    const delivered = await order(PRIVATE_CHAT, { agent: OWNER, place: CHAT });
    const back = await reply(delivered);
    expect(back.destination).toEqual({ agent: OWNER, place: CHAT });
    expect(back.receipt).toContain('Replied to');
    expect(await stored(back.messageId)).toEqual({ room_id: CHAT, reply_to_message_id: delivered });

    // The one membership exception: an agent's order delivered to Ruby goes back to the sender's place in the same
    // workspace, which Ruby never joined. Another workspace is refused.
    await db.query("INSERT INTO rooms(id,workspace_id,parent_id,name,created_by) VALUES($1,$2,NULL,'agents',$3)", [AGENTS_CHAT, WS, OWNER]);
    for (const [ws, room] of [[WS, AGENTS_CHAT], [OTHER_WS, OTHER_WS_CHAT]])
      await db.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,$2,$3,'member')`, [ws, room, PEER_AGENT]);
    const returned = await reply(await order(CHAT, { agent: PEER_AGENT, place: AGENTS_CHAT }));
    expect(returned.destination).toEqual({ agent: PEER_AGENT, place: AGENTS_CHAT });
    expect((await stored(returned.messageId)).room_id).toBe(AGENTS_CHAT);
    await expect(reply(await order(CHAT, { agent: PEER_AGENT, place: OTHER_WS_CHAT }))).rejects.toThrow('a chat you are not a member of');
    expect((await db.query('SELECT 1 FROM messages WHERE room_id=$1', [OTHER_WS_CHAT])).rowCount).toBe(0);

    // An order's sender who left stays addressed, so the reply is refused and nothing is posted, in the same chat or across chats.
    const posted = async () => (await db.query('SELECT 1 FROM messages WHERE author_id=$1', [RUBY])).rowCount;
    const sameChat = await order(CHAT, { agent: REVIEWER, place: CHAT });
    const crossChat = await order(CHAT, { agent: OWNER, place: PRIVATE_CHAT });
    await db.query('UPDATE memberships SET removed_at=now() WHERE room_id=$1 AND identity_id=$2', [CHAT, REVIEWER]);
    await db.query('UPDATE memberships SET removed_at=now() WHERE room_id=$1 AND identity_id=$2', [PRIVATE_CHAT, OWNER]);
    const postedBefore = await posted();
    await expect(reply(sameChat)).rejects.toThrow();
    await expect(reply(crossChat)).rejects.toThrow();
    expect(await posted()).toBe(postedBefore);

    // An author who left the chat is answered there unaddressed, still quoted.
    const asked = await queueMessage(db, { kind: 'post', roomId: CHAT, authorId: PEER, text: 'Any news?' });
    await db.query('UPDATE memberships SET removed_at=now() WHERE room_id=$1 AND identity_id=$2', [CHAT, PEER]);
    const left = await reply(asked.id);
    expect(left.receipt).toBe('Posted in #beeline');
    expect(await stored(left.messageId)).toEqual({ room_id: CHAT, reply_to_message_id: asked.id });

    // An empty reply is refused before it reaches or wakes anyone.
    const peerOrder = await queueMessage(db, { kind: 'post', roomId: CHAT, authorId: PEER_AGENT, text: 'Status?' });
    const before = (await db.query('SELECT id FROM agent_commands')).rowCount;
    await expect(reply(peerOrder.id, '  ')).rejects.toThrow('an empty reply is not sent');
    expect((await db.query('SELECT id FROM agent_commands')).rowCount).toBe(before);
  });

  it('Reproduction reply-review-3: a public mention whose author left is answered unaddressed, still quoted', async () => {
    const mention = await queueMessage(db, { kind: 'post', roomId: CHAT, authorId: PEER, text: '@ruby status?' });
    const wake = (await db.query<CommandRow>('SELECT * FROM agent_commands WHERE agent_id=$1 AND source_message_id=$2', [RUBY, mention.id])).rows[0]!;
    await startTurn(RUBY, wake);
    await db.query('UPDATE memberships SET removed_at=now() WHERE room_id=$1 AND identity_id=$2', [CHAT, PEER]);
    const sent = await daemon.execute('message', { roomId: CHAT, requestId: wake.turn_request_id, type: 'reply', text: 'On it' }, RUBY);
    expect(sent.receipt).toBe('Posted in #beeline');
    expect(await quoted(sent.messageId!)).toBe(mention.id);
  });

  async function scheduledTurn(maxRuns?: number) {
    const asked = await queueMessage(db, { kind: 'post', roomId: CHAT, authorId: OWNER, text: 'Check errors every morning' });
    await db.query('DELETE FROM agent_commands');
    const wake = await fireSchedule(CHAT, OWNER, OWNER, asked.id, maxRuns);
    await startTurn(RUBY, (await db.query<CommandRow>('SELECT * FROM agent_commands WHERE id=$1', [wake.id])).rows[0]!);
    const reply = (quoteMsgId?: string) => daemon.execute('message',
      { roomId: CHAT, requestId: wake.turnRequestId, type: 'reply', text: 'No new errors', ...(quoteMsgId && { quoteMsgId }) }, RUBY);
    return { asked, wake, reply };
  }
  const quoted = async (messageId: string) =>
    (await db.query('SELECT reply_to_message_id FROM messages WHERE id=$1', [messageId])).rows[0]?.reply_to_message_id;

  it.each([false, true])('Reproduction schedule-reply: a one-shot scheduled turn replies once to the person message it answers (deleted: %s)', async deleted => {
    const { asked, wake, reply } = await scheduledTurn(1);
    // The final run deletes the schedule; the wake still knows its target.
    expect((await db.query('SELECT 1 FROM agent_schedules')).rowCount).toBe(0);
    if (deleted) await phone.execute('deleteRoomMessage', { roomId: CHAT, messageId: asked.id }, OWNER);
    const other = await queueMessage(db, { kind: 'post', roomId: CHAT, authorId: PEER, text: 'Unrelated' });
    const aside = await reply(other.id);
    expect(aside.destination).toEqual({ agent: PEER, place: CHAT });
    expect((await db.query('SELECT posted_reply_id FROM agent_commands WHERE id=$1', [wake.id])).rows[0].posted_reply_id)
      .toBeNull();

    // Quoting the scheduler's own message answers that message's author, quoting it, not the saved request.
    const card = await reply(wake.source.id);
    expect(card.destination).toEqual({ agent: OWNER, place: CHAT });
    expect(await quoted(card.messageId!)).toBe(wake.source.id);

    // Without a quote the reply answers the person message.
    const sent = await reply();
    expect(sent.destination).toEqual({ agent: OWNER, place: CHAT });
    expect(await quoted(sent.messageId!)).toBe(deleted ? null : asked.id);
    expect((await db.query('SELECT posted_reply_id FROM agent_commands WHERE id=$1', [wake.id])).rows[0].posted_reply_id)
      .toBe(sent.messageId);

    // The closing text does not post a second reply.
    await daemon.execute('postRoomMessage', { roomId: CHAT, requestId: wake.turnRequestId, text: 'No new errors today.',
      harnessEnded: true, invocation: { id: wake.id, requestId: wake.turnRequestId } }, RUBY);
    expect((await db.query(`SELECT id FROM messages WHERE room_id=$1 AND author_id=$2 AND deleted_at IS NULL
      AND presentation='message' ORDER BY created_at`, [CHAT, RUBY])).rows)
      .toEqual([{ id: aside.messageId }, { id: card.messageId }, { id: sent.messageId }]);
  });

  it('a scheduled reply answers the person message in that message\'s chat', async () => {
    const { asked, reply } = await scheduledTurn();
    const sent = await reply();
    expect(sent.destination).toEqual({ agent: OWNER, place: CHAT });
    expect(await quoted(sent.messageId!)).toBe(asked.id);

    await db.query('UPDATE messages SET room_id=$2 WHERE id=$1', [asked.id, PRIVATE_CHAT]);
    await db.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,$2,$3,'member')`, [WS, PRIVATE_CHAT, OWNER]);
    for (const quote of [undefined, asked.id]) {
      const elsewhere = await reply(quote);
      expect(elsewhere.destination).toEqual({ agent: OWNER, place: PRIVATE_CHAT });
      expect(elsewhere.receipt).toContain('Replied to');
      expect(await quoted(elsewhere.messageId!)).toBe(asked.id);
    }
  });

  it('Reproduction ruby-30998: a scheduled or system-notice turn posts its reply here, or to a quoted person', async () => {
    const wake = await fireSchedule(CHAT, OWNER);
    await startTurn(RUBY, (await db.query<CommandRow>('SELECT * FROM agent_commands WHERE id=$1', [wake.id])).rows[0]!);
    const reply = (quoteMsgId?: string) => daemon.execute('message',
      { roomId: CHAT, requestId: wake.turnRequestId, type: 'reply', text: 'Done', ...(quoteMsgId && { quoteMsgId }) }, RUBY);
    const here = async (sent: { messageId?: string }) => (await db.query(
      'SELECT room_id,reply_to_message_id FROM messages WHERE id=$1', [sent.messageId])).rows[0];

    const scheduled = await reply();
    expect(scheduled.receipt).toBe('Posted in #beeline');
    expect(await here(scheduled)).toEqual({ room_id: CHAT, reply_to_message_id: null });

    await db.query("UPDATE agent_commands SET reason='message' WHERE id=$1", [wake.id]);
    await db.query(`UPDATE agent_commands SET message=jsonb_set(message,'{route,from,agent}',to_jsonb($2::text)) WHERE id=$1`,
      [wake.id, SYSTEM_IDENTITY_ID]);
    const notice = await reply();
    expect(await here(notice)).toEqual({ room_id: CHAT, reply_to_message_id: null });
    // A reply that stores no public text does not report a post.
    const hidden = await daemon.execute('message',
      { roomId: CHAT, requestId: wake.turnRequestId, type: 'reply', text: '<think>draft</think>' }, RUBY);
    expect(hidden.messageId).toBeUndefined();
    expect(hidden.receipt).not.toContain('Posted in');
    // With no message to answer, the closing text still answers the turn.
    expect((await db.query('SELECT posted_reply_id FROM agent_commands WHERE id=$1', [wake.id])).rows[0].posted_reply_id)
      .toBeNull();

    // Quoting a person's message from a system-notice turn answers that person.
    const asked = await queueMessage(db, { kind: 'post', roomId: CHAT, authorId: OWNER, text: 'Fix replies' });
    const toOwner = await reply(asked.id);
    expect(toOwner.destination).toEqual({ agent: OWNER, place: CHAT });
    expect(await here(toOwner)).toEqual({ room_id: CHAT, reply_to_message_id: asked.id });
  });
});
