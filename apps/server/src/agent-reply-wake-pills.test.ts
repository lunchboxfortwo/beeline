import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readRoomView } from '@beeline/api-contract/phone';
import { queueMessage } from './agent-command.js';
import { readAgentCommands } from './agent-command-read-agent-commands.js';
import { taggedIdentityIdsSql } from './message-mentions.js';
import { modelText } from './message-origin.js';
import { PhoneService } from './phone-service.js';
import { RoomsMcpAgentTools } from './rooms-mcp-agent.js';
import { A, B, C, H, CHAT, THREAD, OTHER, db, daemon, queued } from './messaging.test-support.js';

async function seedReadyMedia(ownerId: string, name: string) {
  const id = crypto.randomUUID();
  const sha = createHash('sha256').update(`${ownerId}:${id}:${name}`).digest('hex');
  await db.query(
    `INSERT INTO objects(id,owner_id,kind,key,mime,title,size,sha256,state,expires_at)
     VALUES($1,$2,'media',$3,'text/markdown',$4,42,$5,'ready',now()+interval '1 hour')`,
    [id, ownerId, `media/${ownerId}/${id}`, name, sha],
  );
  return {
    url: `http://test.invalid/v1/media/${id}`,
    name,
    mimeType: 'text/markdown',
    size: 42,
  };
}

describe('unified agent reply wakes, loop guard, and counterparty pills', () => {
  it('Reproduction #openbw-mobile-m2: cross-room thread plain output wakes sender once, projects as quiet reply pill with placeName, and keeps sender follow-up plain', async () => {
    await db.query(
      `INSERT INTO push_devices(token,identity_id,platform,environment,registered_at)
       VALUES('reply-pill-device',$1,'android','physical',now()-interval '1 day')`,
      [H],
    );
    await db.query(
      `INSERT INTO push_delivery_floors(id,started_at)
       VALUES('message-delivery',now()-interval '1 day') ON CONFLICT (id) DO NOTHING`,
    );

    const task = await daemon.execute('message', {
      roomId: CHAT, type: 'normal', address: `${B}@${THREAD}`, text: 'Implement renderer step 1.',
    }, A);
    const inv = { id: crypto.randomUUID(), requestId: task.id };
    await daemon.execute('startAgentTurn', { roomId: THREAD, requestId: task.id, invocationId: inv.id }, B);
    const replyText = 'Blocked on checkout state; need the current brief before continuing.';
    const final = await daemon.execute('postRoomMessage', {
      roomId: THREAD, requestId: task.id, text: replyText, harnessEnded: true, invocation: inv,
    }, B);

    // Stored as presentation='message' so future agent context queries still read it.
    expect((await db.query('SELECT presentation,card_type FROM messages WHERE id=$1', [final.id])).rows)
      .toEqual([{ presentation: 'message', card_type: null }]);

    // Quiet for humans: no push and zero unread count, projected as an agentCommand reply pill with destination room name.
    expect((await db.query('SELECT 1 FROM push_message_context WHERE message_id=$1', [final.id])).rowCount).toBe(0);
    const phone = new PhoneService(db, 'http://local.test');
    const threadView = readRoomView(await phone.readRoom(THREAD, H))!;
    expect(threadView.messages.find((row) => row.id === final.id)).toMatchObject({
      author: { pubkey: B },
      presentation: 'message',
      agentCommand: {
        kind: 'reply',
        text: replyText,
        placeName: 'Milo',
        recipient: { id: A, name: 'Ruby', handle: 'ruby', kind: 'agent' },
      },
    });
    expect(threadView.viewer.readCursor?.unreadCount ?? 0).toBe(0);

    // Sender A wakes once in CHAT with an informational reply.
    const wakes = (await readAgentCommands(db, A, CHAT)).commands;
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ reason: 'reply', roomId: CHAT, from: { agent: B, place: THREAD } });

    // A posts a human-facing status update in CHAT after waking from B's reply: zero ping-pong and stays plain.
    const statusInv = { id: crypto.randomUUID(), requestId: wakes[0]!.id };
    await daemon.execute('startAgentTurn', { roomId: CHAT, requestId: wakes[0]!.id, invocationId: statusInv.id }, A);
    const status = await daemon.execute('postRoomMessage', {
      roomId: CHAT, requestId: wakes[0]!.id, text: 'Checked Jellybean branch; holding idle pending release.', harnessEnded: true, invocation: statusInv,
    }, A);
    expect(await queued()).toEqual([]);
    const chatView = readRoomView(await phone.readRoom(CHAT, H))!;
    expect(chatView.messages.find((row) => row.id === status.id)?.agentCommand).toBeUndefined();
  });

  it('wakes the sender in a top-level chat on plain closing output and folds into a same-room reply pill without placeName', async () => {
    const task = await daemon.execute('message', {
      roomId: CHAT, type: 'normal', address: `${B}@${CHAT}`, text: 'Summarize the latest logs.',
    }, A);
    const inv = { id: crypto.randomUUID(), requestId: task.id };
    await daemon.execute('startAgentTurn', { roomId: CHAT, requestId: task.id, invocationId: inv.id }, B);
    const final = await daemon.execute('postRoomMessage', {
      roomId: CHAT, requestId: task.id, text: `Logs are clean, @${A.slice(0, 12)}.`, harnessEnded: true, invocation: inv,
    }, B);

    const wakes = (await readAgentCommands(db, A, CHAT)).commands;
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({ reason: 'reply', roomId: CHAT, source: { body: 'Logs are clean, @ruby.' } });

    const phone = new PhoneService(db, 'http://local.test');
    const chatView = readRoomView(await phone.readRoom(CHAT, H))!;
    const msg = chatView.messages.find((row) => row.id === final.id)!;
    expect((await db.query(`SELECT m.text, ${taggedIdentityIdsSql('m')} recipients FROM messages m WHERE m.id=$1`, [final.id])).rows)
      .toEqual([{ text: 'Logs are clean, @ruby.', recipients: [A] }]);
    expect(msg.agentCommand).toEqual({
      kind: 'reply',
      text: 'Logs are clean, @ruby.',
      recipient: { id: A, name: 'Ruby', handle: 'ruby', kind: 'agent' },
    });
    expect(chatView.viewer.readCursor?.unreadCount).toBe(0);
  });

  it('request -> explicit message(type:reply) -> verbose acknowledgement queues zero further wakes', async () => {
    const task = await daemon.execute('message', {
      roomId: CHAT, type: 'normal', address: `${B}@${CHAT}`, text: 'Check the build status.',
    }, A);
    const invB = { id: crypto.randomUUID(), requestId: task.id };
    await daemon.execute('startAgentTurn', { roomId: CHAT, requestId: task.id, invocationId: invB.id }, B);
    const reply = await daemon.execute('message', {
      roomId: CHAT, requestId: task.id, type: 'reply', quoteMsgId: task.id, text: 'Build is green.', invocation: invB,
    }, B);
    await daemon.execute('postRoomMessage', {
      roomId: CHAT, requestId: task.id, text: '', harnessEnded: true, invocation: invB,
    }, B);

    const wakesForA = (await readAgentCommands(db, A, CHAT)).commands;
    expect(wakesForA).toHaveLength(1);
    expect(wakesForA[0]!.id).toBe(reply.id);

    // Verbose acknowledgement via native message(type:'reply') must queue zero wakes.
    const invA = { id: crypto.randomUUID(), requestId: wakesForA[0]!.id };
    await daemon.execute('startAgentTurn', { roomId: CHAT, requestId: wakesForA[0]!.id, invocationId: invA.id }, A);
    const ack = await daemon.execute('message', {
      roomId: CHAT, requestId: wakesForA[0]!.id, type: 'reply', quoteMsgId: wakesForA[0]!.id,
      text: 'Thank you so much for verifying the build status in detail — I have recorded the green result and will proceed once ready.',
      invocation: invA,
    }, A);
    expect(ack.queued).toBe(false);
    expect(ack.receipt).toContain('An acknowledgement of an informational reply wakes no one');
    await daemon.execute('postRoomMessage', {
      roomId: CHAT, requestId: wakesForA[0]!.id, text: '', harnessEnded: true, invocation: invA,
    }, A);
    expect(await queued()).toEqual([]);
  });

  it('wakes the asking agent when plain closing output answers a reply carrying an ask', async () => {
    const task = await daemon.execute('message', {
      roomId: CHAT, type: 'normal', address: `${B}@${CHAT}`, text: 'Prepare release notes.',
    }, A);
    const asked = await new RoomsMcpAgentTools(db, daemon).call(B, 'reply', {
      id: task.id, commandId: task.id, text: 'Which target channel?',
      ask: { question: 'Which channel?', options: ['next', 'latest'] },
    }) as { id: string };

    const wakesForA = (await readAgentCommands(db, A, CHAT)).commands;
    expect(wakesForA).toHaveLength(1);
    expect(wakesForA[0]!.id).toBe(asked.id);

    const invA = { id: crypto.randomUUID(), requestId: asked.id };
    await daemon.execute('startAgentTurn', { roomId: CHAT, requestId: asked.id, invocationId: invA.id }, A);
    const answer = await daemon.execute('postRoomMessage', {
      roomId: CHAT, requestId: asked.id, text: 'Target next.', harnessEnded: true, invocation: invA,
    }, A);

    const wakesForB = (await readAgentCommands(db, B, CHAT)).commands;
    expect(wakesForB).toHaveLength(1);
    expect(wakesForB[0]).toMatchObject({ reason: 'reply', source: { body: 'Target next.' } });

    const phone = new PhoneService(db, 'http://local.test');
    const chatView = readRoomView(await phone.readRoom(CHAT, H))!;
    expect(chatView.messages.find((row) => row.id === answer.id)?.agentCommand).toMatchObject({
      kind: 'reply',
      recipient: { id: B, kind: 'agent' },
    });
  });

  it('handles incoming blockers: plain answer wakes worker once, while human-tagged update stays plain and does not wake worker', async () => {
    const task = await daemon.execute('message', {
      roomId: CHAT, type: 'normal', address: `${B}@${THREAD}`, text: 'Ship the fix.',
    }, A);
    await daemon.execute('startAgentTurn', { roomId: THREAD, requestId: task.id, invocationId: crypto.randomUUID() }, B);
    const block = await daemon.execute('message', {
      roomId: THREAD, requestId: task.id, type: 'blocked', text: 'Need branch choice.',
    }, B);
    await db.query("UPDATE agent_commands SET state='complete' WHERE id=$1", [task.id]);

    // 1) Commander answers blocker by tagging a human in CHAT: stays plain, does NOT wake worker B.
    const inv1 = { id: crypto.randomUUID(), requestId: block.id };
    await daemon.execute('startAgentTurn', { roomId: CHAT, requestId: block.id, invocationId: inv1.id }, A);
    const humanEscalation = await daemon.execute('postRoomMessage', {
      roomId: CHAT, requestId: block.id, text: '@owner Jellybean needs a branch choice before continuing.', harnessEnded: true, invocation: inv1,
    }, A);
    expect((await readAgentCommands(db, B, THREAD)).commands).toEqual([]);
    const phone = new PhoneService(db, 'http://local.test');
    expect(readRoomView(await phone.readRoom(CHAT, H))!.messages.find((row) => row.id === humanEscalation.id)?.agentCommand).toBeUndefined();

    // 2) Commander answers a second blocker directly in plain text: wakes worker B once and folds to a pill with placeName.
    const block2 = await daemon.execute('message', {
      roomId: THREAD, type: 'blocked', text: 'Which port?',
    }, B);
    const inv2 = { id: crypto.randomUUID(), requestId: block2.id };
    await daemon.execute('startAgentTurn', { roomId: CHAT, requestId: block2.id, invocationId: inv2.id }, A);
    const unblock = await daemon.execute('postRoomMessage', {
      roomId: CHAT, requestId: block2.id, text: 'Use port 8080.', harnessEnded: true, invocation: inv2,
    }, A);
    const wakesForB = (await readAgentCommands(db, B, THREAD)).commands;
    expect(wakesForB).toHaveLength(1);
    expect(wakesForB[0]).toMatchObject({ reason: 'reply', roomId: THREAD, source: { body: 'Use port 8080.' } });
    expect(readRoomView(await phone.readRoom(CHAT, H))!.messages.find((row) => row.id === unblock.id)?.agentCommand).toMatchObject({
      kind: 'reply',
      placeName: 'Widget',
      recipient: { id: B, kind: 'agent' },
    });
  });

  it('keeps human tags, attachments, mixed batches, and review verdicts plain, and blocks cross-room forwarding on mixed-room batches', async () => {
    const phone = new PhoneService(db, 'http://local.test');

    // 1) Human tag in agent reply keeps message plain while still waking the requester.
    const taggedTask = await daemon.execute('message', {
      roomId: CHAT, type: 'normal', address: `${B}@${THREAD}`, text: 'Check readiness.',
    }, A);
    const invTag = { id: crypto.randomUUID(), requestId: taggedTask.id };
    await daemon.execute('startAgentTurn', { roomId: THREAD, requestId: taggedTask.id, invocationId: invTag.id }, B);
    const taggedReply = await daemon.execute('postRoomMessage', {
      roomId: THREAD, requestId: taggedTask.id, text: `@${H.slice(0, 12)} Ready for your sign-off.`, harnessEnded: true, invocation: invTag,
    }, B);
    expect((await readAgentCommands(db, A, CHAT)).commands).toHaveLength(1);
    expect(readRoomView(await phone.readRoom(THREAD, H))!.messages.find((row) => row.id === taggedReply.id)?.agentCommand).toBeUndefined();
    await db.query("UPDATE agent_commands SET state='complete' WHERE state='pending'");

    // 2) Attachment keeps message plain while still waking requester with attachment.
    const fileTask = await daemon.execute('message', {
      roomId: CHAT, type: 'normal', address: `${B}@${THREAD}`, text: 'Send report.',
    }, A);
    const invFile = { id: crypto.randomUUID(), requestId: fileTask.id };
    await daemon.execute('startAgentTurn', { roomId: THREAD, requestId: fileTask.id, invocationId: invFile.id }, B);
    const attachment = await seedReadyMedia(B, 'report.md');
    await daemon.execute('postAgentAttachment', { roomId: THREAD, requestId: fileTask.id, attachment }, B);
    const fileReply = await daemon.execute('postRoomMessage', {
      roomId: THREAD, requestId: fileTask.id, text: 'Attached report.', harnessEnded: true, invocation: invFile,
    }, B);
    expect((await readAgentCommands(db, A, CHAT)).commands).toHaveLength(1);
    expect(readRoomView(await phone.readRoom(THREAD, H))!.messages.find((row) => row.id === fileReply.id)?.agentCommand).toBeUndefined();
    await db.query("UPDATE agent_commands SET state='complete' WHERE state='pending'");

    // 3) Mixed human + agent batch across different return rooms stays plain and does not auto-forward across rooms.
    const humanPost = await queueMessage(db, {
      kind: 'post', roomId: THREAD, authorId: H, text: modelText('@jellybean what is the status?'),
    });
    const humanCmd = humanPost.commands[0]!;
    const agentCmd = await daemon.execute('message', {
      roomId: OTHER, type: 'normal', address: `${B}@${THREAD}`, text: 'Private audit check.',
    }, C);
    const invMixed = { id: crypto.randomUUID(), requestId: humanCmd.id };
    await daemon.execute('startAgentTurn', {
      roomId: THREAD, requestId: humanCmd.id, invocationId: invMixed.id, batchedCommandIds: [agentCmd.id],
    }, B);
    const mixedReply = await daemon.execute('postRoomMessage', {
      roomId: THREAD, requestId: humanCmd.id, queuedRequestIds: [agentCmd.id],
      text: 'Shared status for the thread.', harnessEnded: true, invocation: invMixed,
    }, B);
    expect(readRoomView(await phone.readRoom(THREAD, H))!.messages.find((row) => row.id === mixedReply.id)?.agentCommand).toBeUndefined();
    // Differing return rooms (THREAD vs OTHER) suppress automatic cross-room forwarding.
    expect((await readAgentCommands(db, C, OTHER)).commands).toEqual([]);
    await db.query("UPDATE agent_commands SET state='complete' WHERE state='pending'");

    // 4) Review verdict stays plain and never wakes via peer-reply.
    const review = (await queueMessage(db, {
      roomId: THREAD, agentId: C, sourceMessageId: null, reason: 'corner_review_dispatch',
      privatePayload: { kind: 'lifecycle', authorId: B, fromRoomId: THREAD, text: modelText('Review PR') },
    }))!;
    const invReview = { id: crypto.randomUUID(), requestId: review.id };
    await daemon.execute('startAgentTurn', { roomId: THREAD, requestId: review.id, invocationId: invReview.id }, C);
    const verdict = await daemon.execute('postRoomMessage', {
      roomId: THREAD, requestId: review.id, text: 'PASS: verified.', harnessEnded: true, invocation: invReview,
    }, C);
    expect(readRoomView(await phone.readRoom(THREAD, H))!.messages.find((row) => row.id === verdict.id)?.agentCommand).toBeUndefined();
    expect(await queued()).toEqual([]);
  });
});
