import { randomBytes, randomUUID } from 'node:crypto';
import { SCHEDULE_SCHEDULER_NAME } from '@beeline/api-contract/scheduled-prompts';
import { expect, it } from 'vitest';
import { itemPrompt, offlineBatchPrompt } from '../../body/src/place-prompt.js';
import { answerQueuedMessage, type CommandRow } from './agent-command.js';
import { sendMessage } from './agent-messaging.js';
import { AgentScheduleLoop } from './agent-schedules.js';
import { A, B, CHAT, H, THREAD, db, daemon } from './messaging.test-support.js';
import { PhoneService } from './phone-service.js';
import { resourceReadAuthority } from './resource-requester.js';

const cadence = { kind: 'interval', everyMinutes: 1 } as const;
const prompt = 'Send the daily CI report.';

async function tick(scheduleId: string) {
  const due = (await db.query<{ next_run_at: Date }>(
    'SELECT next_run_at FROM agent_schedules WHERE id=$1', [scheduleId])).rows[0]!.next_run_at;
  expect(await new AgentScheduleLoop(db).runOnce(due)).toBe(1);
}

async function fire(scheduleId: string) {
  await tick(scheduleId);
  const { commands } = await daemon.execute('getAgentCommands', { roomId: THREAD }, B);
  const runs = commands.filter(item => item.reason === 'schedule');
  expect(runs).toHaveLength(1);
  const run = runs[0]!;
  const invocation = { id: randomUUID(), requestId: run.turnRequestId };
  await daemon.execute('startAgentTurn', { roomId: THREAD, requestId: run.turnRequestId, invocationId: invocation.id }, B);
  const command = (await db.query<CommandRow>('SELECT * FROM agent_commands WHERE id=$1', [run.id])).rows[0]!;
  return { run, command, invocation, reply: (quoteMsgId?: string) => daemon.execute('message', {
    type: 'reply', roomId: THREAD, requestId: run.turnRequestId, invocation, text: 'CI is green.', ...(quoteMsgId && { quoteMsgId }),
  }, B) };
}

it.each(['create', 'update'] as const)('Reproduction scheduled-wake-place: successive runs after %s reply under the occurrence in the saved thread', async action => {
  const unrelated = await sendMessage(db, {
    route: { from: { agent: A, place: CHAT }, to: { agent: B, place: THREAD } }, text: 'Investigate yesterday’s CI.',
  });
  let parent: CommandRow | undefined;
  if (action === 'update') {
    const messageId = randomBytes(32).toString('hex');
    await new PhoneService(db, 'http://test').execute('sendRoomMessage', {
      roomId: CHAT, messageId, text: '@ruby renew the daily CI request.',
    }, H);
    parent = (await db.query<CommandRow>(
      'SELECT * FROM agent_commands WHERE agent_id=$1 AND source_message_id=$2', [A, messageId])).rows[0]!;
    expect(parent).toBeDefined();
  }
  const ask = await sendMessage(db, {
    route: { from: { agent: A, place: CHAT }, to: { agent: B, place: THREAD } }, text: 'Send me a daily CI report.', parent,
  });
  await daemon.execute('startAgentTurn', { roomId: THREAD, requestId: ask.id, invocationId: randomUUID() }, B);
  const definition = { roomId: THREAD, title: 'Daily CI', prompt, cadence };
  const { scheduleId } = await daemon.execute('createAgentSchedule', {
    ...definition, ...(action === 'create' ? { requestId: ask.id } : {}),
  }, B);
  if (action === 'update') await daemon.execute('updateAgentSchedule', { ...definition, scheduleId, requestId: ask.id }, B);
  expect((await db.query('SELECT requester_command_id FROM agent_schedules WHERE id=$1', [scheduleId])).rows)
    .toEqual([{ requester_command_id: ask.id }]);
  const original = (await db.query<CommandRow>('SELECT * FROM agent_commands WHERE id=$1', [ask.id])).rows[0]!;
  await answerQueuedMessage(db, B, { roomId: THREAD, requestId: ask.id, text: 'Scheduled.' });
  const phone = new PhoneService(db, 'http://test');
  for (const roomId of [CHAT, THREAD]) {
    await phone.execute('sendRoomMessage', {
      roomId, messageId: randomBytes(32).toString('hex'), text: 'An unrelated owner update after the schedule was saved.',
    }, H);
  }

  const occurrences = new Set<string | null>();
  for (let occurrence = 0; occurrence < 2; occurrence += 1) {
    const { run, command, invocation, reply } = await fire(scheduleId);
    expect(run).toMatchObject({ roomId: THREAD, returnRoomId: THREAD, parentRoomId: CHAT });
    const here = await reply();
    expect(here.receipt).toBe('Posted in #Widget');
    expect((await phone.readRoom(THREAD, H))?.messages.find(message => message.id === here.id))
      .toMatchObject({ reply: { eventId: command.source_message_id, channelId: THREAD } });
    expect((await phone.readRoom(CHAT, H))?.messages.some(message => message.id === here.id)).toBe(false);
    const rendered = itemPrompt(run, { names: new Map([[A, 'Ruby']]) });
    expect(rendered).toContain(`From: ${SCHEDULE_SCHEDULER_NAME} in #Widget\nid: ${command.source_message_id}\ntext: ${prompt}`);
    expect(rendered).toContain('A reply with no quoteMsgId answers this schedule run in this place.');
    // Another message is answered to its author without answering the run.
    expect((await reply(unrelated.id)).destination?.agent).toBe(A);
    // A person's root request in another chat is answered there.
    if (parent) expect((await reply(parent.root_source_message_id!)).destination).toEqual({ agent: H, place: CHAT });
    const stored = async (id?: string) => (await db.query(`SELECT room_id,reply_to_message_id,card_type,card->'recipient'->>'id' recipient
      FROM messages WHERE id=$1`, [id])).rows;
    // An explicit quote of the occurrence also stays in the thread.
    const card = await reply(run.source.id);
    expect(card.receipt).toBe('Posted in #Widget');
    expect(await stored(card.id)).toEqual([{ room_id: THREAD, reply_to_message_id: run.source.id, card_type: null, recipient: null }]);
    // An explicit quote of the saved request still goes to its sender.
    const saved = await reply(ask.id);
    expect(await stored(saved.id)).toEqual([
      { room_id: CHAT, reply_to_message_id: ask.id, card_type: 'agent-command', recipient: A },
    ]);
    expect(run.from?.place).toBe(THREAD);
    expect(run.source.id).toBe(command.source_message_id);
    expect(run.sourceMessageId).toBe(command.source_message_id);
    expect(run.scheduleId).toBe(scheduleId);
    expect(command.source_message_id).not.toBe(ask.id);
    expect(await resourceReadAuthority(db, command)).toEqual(await resourceReadAuthority(db, original));
    occurrences.add(command.source_message_id);
    await daemon.execute('postRoomMessage', { roomId: THREAD, requestId: run.turnRequestId,
      text: 'The CI report is complete.', harnessEnded: true, invocation }, B);
    expect((await phone.readRoom(THREAD, H))?.messages.some(message => message.text === 'The CI report is complete.')).toBe(false);
  }
  const history = (await db.query<{ message_id: string }>(
    'SELECT message_id FROM agent_schedule_occurrences WHERE schedule_id=$1', [scheduleId])).rows;
  expect(history).toHaveLength(2);
  expect(occurrences).toEqual(new Set(history.map(row => row.message_id)));
});

it('an offline batch replies to the visible occurrence and settles both runs with one report', async () => {
  const { scheduleId } = await daemon.execute('createAgentSchedule', {
    roomId: THREAD, title: 'Daily CI', prompt, cadence,
  }, B);
  await tick(scheduleId);
  await tick(scheduleId);
  const { commands } = await daemon.execute('getAgentCommands', { roomId: THREAD }, B);
  const runs = commands.filter(item => item.reason === 'schedule');
  expect(runs).toHaveLength(2);
  const [older, latest] = [runs[0]!, runs[1]!];
  const rendered = offlineBatchPrompt(runs, {});
  expect(rendered).toContain(latest.source.id);
  expect(rendered).not.toContain(`id: ${older.source.id}\ntext: ${prompt}`);
  const invocation = { id: randomUUID(), requestId: older.turnRequestId };
  await daemon.execute('startAgentTurn', { roomId: THREAD, requestId: invocation.requestId, invocationId: invocation.id,
    batchedCommandIds: [latest.id] }, B);
  const file = { url: 'https://server.test/v1/media/00000000-0000-4000-8000-000000000001', name: 'ci.json', mimeType: 'application/json', size: 3 };
  await db.query('UPDATE agent_commands SET answer_attachments=$2::jsonb WHERE id=$1', [older.id, JSON.stringify([file])]);
  const reply = await daemon.execute('message', {
    type: 'reply', roomId: THREAD, requestId: invocation.requestId, invocation, text: 'CI is green.',
  }, B);
  await daemon.execute('postRoomMessage', { roomId: THREAD, requestId: invocation.requestId, invocation,
    queuedRequestIds: [latest.id], text: 'The CI report is complete.', harnessEnded: true }, B);
  const room = await new PhoneService(db, 'http://test').readRoom(THREAD, H);
  expect(room?.messages.find(message => message.id === reply.id)).toMatchObject({
    reply: { eventId: latest.source.id, channelId: THREAD }, attachments: [expect.objectContaining({ name: file.name })],
  });
  expect(room?.messages.some(message => message.text === 'The CI report is complete.')).toBe(false);
  expect((await db.query('SELECT state,result_message_id FROM agent_commands WHERE id=ANY($1)', [runs.map(run => run.id)])).rows)
    .toEqual(runs.map(() => ({ state: 'complete', result_message_id: reply.id })));
  expect((await db.query(`SELECT id FROM messages WHERE room_id=$1 AND presentation='activity'
    AND activity @> '[{"kind":"note","text":"The CI report is complete."}]'::jsonb`, [THREAD])).rowCount).toBe(1);
});

it('an unbound schedule posts its reply in its own chat, or to the author of a quoted past ask', async () => {
  const ask = await sendMessage(db, {
    route: { from: { agent: A, place: CHAT }, to: { agent: B, place: THREAD } }, text: 'Compare the CI runs.',
  });
  const { scheduleId } = await daemon.execute('createAgentSchedule', {
    roomId: THREAD, title: 'Daily CI', prompt, cadence,
  }, B);
  const { run, command, reply } = await fire(scheduleId);
  expect(run.source.id).toBe(command.source_message_id);
  const stored = async (id?: string) =>
    (await db.query('SELECT room_id,reply_to_message_id FROM messages WHERE id=$1', [id])).rows;
  const here = await reply();
  expect(here.receipt).toBe('Posted in #Widget');
  expect(await stored(here.id)).toEqual([{ room_id: THREAD, reply_to_message_id: run.source.id }]);
  // An explicit quote of the scheduler's message is kept.
  expect(await stored((await reply(run.source.id)).id)).toEqual([{ room_id: THREAD, reply_to_message_id: run.source.id }]);
  expect((await reply(ask.id)).destination?.agent).toBe(A);
});
