import { SCHEDULE_SCHEDULER_ID } from '@beeline/api-contract/scheduled-prompts';
import { SYSTEM_IDENTITY_ID } from '@beeline/api-contract/system-identity';
import type { MessageAddress, MessageAsk } from '@beeline/api-contract/daemon';
import { queueMessage, type CommandRow } from './agent-command.js';
import type { InvocationCommand } from './agent-invocation.js';
import { agentPostText } from './agent-post-text.js';
import { modelText } from './message-origin.js';
import { sendMessage, validateAskInput } from './agent-messaging.js';
import { CommandRefusalError } from './command-refusal.js';
import { messageLinkSql } from './daemon/values.js';
import { assignmentBeforeBlock, commanderReportAddress } from './commander.js';
import type { SqlDatabase } from './database.js';
import { openBlocksSql, supersedeOpenBlocks } from './implementer-blocks.js';
import { recordedMessageRoute, replyableWake, visibleSourceForHiddenWake } from './message-route.js';

type SessionMessage = {
  type: 'normal' | 'blocked' | 'reply';
  address?: string;
  quoteMsgId?: string;
  roomId: string;
  text: string;
  ask?: MessageAsk;
};

async function isLiveCommander(
  db: SqlDatabase,
  identityId: string | undefined,
  place: string | undefined,
  rejectIdentity?: string,
): Promise<boolean> {
  if (!identityId || !place || identityId === SYSTEM_IDENTITY_ID || identityId === SCHEDULE_SCHEDULER_ID)
    return false;
  if (rejectIdentity && identityId === rejectIdentity) return false;
  const row = (await db.query<{ kind: string; has_access: boolean }>(
    `SELECT identity.kind,
       EXISTS (SELECT 1 FROM rooms target
         JOIN room_access access ON access.room_id=target.id AND access.identity_id=identity.id AND access.removed_at IS NULL
         JOIN memberships ws ON ws.workspace_id=target.workspace_id AND ws.room_id IS NULL
           AND ws.identity_id=identity.id AND ws.removed_at IS NULL
         WHERE target.id=$2 AND target.archived_at IS NULL) has_access
     FROM identities identity
     WHERE identity.id=$1 AND COALESCE(identity.hidden_from_roster,false)=false`,
    [identityId, place],
  )).rows[0];
  if (!row) return false;
  return row.kind === 'human' ? row.has_access : true;
}

async function resolveHumanCommander(
  db: SqlDatabase,
  room: { id: string; workspace_id: string },
  agent: string,
  assignment?: CommandRow,
): Promise<MessageAddress | undefined> {
  const candidates: string[] = [];
  const push = (id: string | null | undefined) => {
    if (id && id !== agent && id !== SYSTEM_IDENTITY_ID && id !== SCHEDULE_SCHEDULER_ID && !candidates.includes(id))
      candidates.push(id);
  };
  if (assignment?.reason === 'schedule' && assignment.source_message_id) {
    const schedule = (await db.query<{
      card_owner: string | null;
      schedule_owner: string | null;
      schedule_creator: string | null;
      root_author: string | null;
      source_author: string | null;
    }>(
      `SELECT NULLIF(source.card->>'ownerId','') card_owner,
         sched.owner_id schedule_owner,
         sched.creator_id schedule_creator,
         root.author_id root_author,
         CASE WHEN source.system_event IS NULL THEN source.author_id END source_author
       FROM messages source
       LEFT JOIN agent_schedules sched ON sched.id::text=source.card->'trigger'->>'scheduleId'
       LEFT JOIN messages root ON root.id=$2 AND root.system_event IS NULL AND root.deleted_at IS NULL
         AND EXISTS(SELECT 1 FROM rooms root_room WHERE root_room.id=root.room_id AND root_room.workspace_id=$3)
       WHERE source.id=$1`,
      [assignment.source_message_id, assignment.root_source_message_id, room.workspace_id],
    )).rows[0];
    if (schedule) {
      push(schedule.card_owner);
      push(schedule.schedule_owner);
      push(schedule.schedule_creator);
      push(schedule.root_author);
      push(schedule.source_author);
    }
  } else if (assignment?.root_source_message_id) {
    const root = (await db.query<{ author_id: string }>(
      `SELECT source.author_id FROM messages source
       JOIN rooms source_room ON source_room.id=source.room_id AND source_room.workspace_id=$2
       WHERE source.id=$1 AND source.system_event IS NULL AND source.deleted_at IS NULL`,
      [assignment.root_source_message_id, room.workspace_id],
    )).rows[0];
    push(root?.author_id);
  }
  const owner = (await db.query<{ owner_id: string | null }>(
    'SELECT owner_id FROM agents WHERE agent_id=$1',
    [agent],
  )).rows[0];
  push(owner?.owner_id);
  if (!candidates.length) return undefined;
  const resolved = (await db.query<{ id: string }>(
    `SELECT identity.id FROM identities identity
     JOIN room_access access ON access.room_id=$2 AND access.identity_id=identity.id AND access.removed_at IS NULL
     JOIN memberships ws ON ws.workspace_id=$3 AND ws.room_id IS NULL
       AND ws.identity_id=identity.id AND ws.removed_at IS NULL
     WHERE identity.id=ANY($1::text[]) AND identity.kind='human'
       AND COALESCE(identity.hidden_from_roster,false)=false
     ORDER BY array_position($1::text[], identity.id) LIMIT 1`,
    [candidates, room.id, room.workspace_id],
  )).rows[0];
  return resolved ? { agent: resolved.id, place: room.id } : undefined;
}

/**
 * A reply goes to the quoted message's author where they sent it from (a
 * delivered order's recorded route, else the message's chat), quoting it. A
 * deleted message (now a tombstone line) is answered without a quote. Without
 * quoteMsgId it answers the message that woke the turn. A schedule answers
 * its own occurrence, even when a saved request authorizes the run. With
 * neither, it posts here unquoted. The agent must be a member of the
 * quoted message's chat (its delivery chat when no line was stored) and of
 * the destination, except on the return route of an order delivered to it
 * within the same workspace (brief rule 1: a reply goes back to where the
 * sender sent from). A system line, the agent's own message, or a public post
 * (including a mention that woke the turn) whose author left its chat is
 * answered unaddressed there, still quoting it. A routed message's sender
 * stays addressed even after leaving, so the recipient check refuses the reply
 * and the turn stays pending: an order's answer never becomes an unaddressed post.
 * Only a reply to the turn's own request answers the turn.
 */
async function replyTarget(db: SqlDatabase, agent: string, roomId: string, quoteMsgId: string | undefined, parent?: CommandRow): Promise<any> {
  const wake = replyableWake(parent);
  const root = parent?.root_source_message_id;
  const occurrence = parent?.reason === 'schedule' ? parent.source_message_id : undefined;
  const id = quoteMsgId ?? (occurrence === undefined ? wake?.id : occurrence);
  if (id == null) return { place: roomId };
  // The turn's own message, or a delivered order, is answered where its sender sent it from.
  const command = id === wake?.id ? parent : (await db.query<CommandRow>('SELECT * FROM agent_commands WHERE id=$1', [id])).rows[0];
  const from = command && (await recordedMessageRoute(db, command)).from;
  const target = (await db.query(`WITH target AS (
      SELECT COALESCE(message.room_id,(SELECT room_id FROM agent_commands WHERE id=$1))::text room,message.deleted_at IS NULL live,CASE WHEN message.id IS NULL THEN $3
        WHEN (message.system_event IS NULL OR message.deleted_by IS NOT NULL)
          AND message.author_id NOT IN ($2,'${SCHEDULE_SCHEDULER_ID}','${SYSTEM_IDENTITY_ID}') THEN message.author_id END author,
        message.id IS NULL OR message.card ?| array['recipient','route'] routed
      FROM (SELECT 1) one LEFT JOIN messages message ON message.id=$1 WHERE message.id IS NOT NULL OR $3 IS NOT NULL),
    destination AS (SELECT *,CASE WHEN author=$3 THEN $4 ELSE room END place FROM target),
    member AS (SELECT access.room_id::text room,access.identity_id who FROM room_access access
      JOIN rooms room ON room.id=access.room_id AND room.archived_at IS NULL WHERE access.removed_at IS NULL)
    SELECT place,CASE WHEN live IS NOT false THEN $1 END quote,
      CASE WHEN author=$3 AND routed OR EXISTS(SELECT 1 FROM member WHERE who=author AND member.room=place) THEN author END agent,
      -- An order delivered to this agent carries its sender's return route in its workspace, which the agent need not belong to.
      (EXISTS(SELECT 1 FROM member WHERE who=$2 AND member.room=place)
        OR EXISTS(SELECT 1 FROM agent_commands delivered JOIN rooms here ON here.id=delivered.room_id
          JOIN rooms there ON there.id::text=destination.place AND there.workspace_id=here.workspace_id WHERE delivered.id=$1 AND delivered.agent_id=$2))
        AND EXISTS(SELECT 1 FROM member WHERE who=$2 AND member.room=destination.room) member
    FROM destination`, [id, agent, from?.agent, from?.place])).rows[0];
  if (!target?.member) throw new CommandRefusalError(target ? `Message ${id.slice(0, 8)} is in, or was sent from, a chat you are not a member of; you cannot post there.`
    : `No message ${id.slice(0, 8)} exists; quote a message you can read.`, 400);
  return { ...target, answers: parent?.state === 'pending' &&
    (id === occurrence || (target.agent && [wake?.id, root, parent.source_message_id].includes(id))) };
}

export async function sendSessionMessage(database: SqlDatabase, agent: string, input: SessionMessage, parent?: InvocationCommand, id?: string) {
  return database.transaction(async db => {
    const saved = await saveSessionMessage(db, agent, input, parent, id);
    if (!saved.messageId) return saved;
    // The chat sequence is assigned on insert, so this reads the real number.
    const link = (await db.query<{ message_link: string | null }>(
      `SELECT ${messageLinkSql()} message_link FROM messages WHERE id=$1`, [saved.messageId])).rows[0]?.message_link;
    return link ? { ...saved, messageLink: link } : saved;
  });
}

async function recordSessionReply(db: SqlDatabase, parent: InvocationCommand, place: string, messageId: string, attachments: CommandRow['answer_attachments']) {
  const collapsed = parent.room_id === place ? parent.collapsedScheduleIds ?? [] : [];
  await db.query(`UPDATE agent_commands command SET posted_reply_id=$2,reply_tool_message_id=$2,
      answer_attachments=CASE WHEN command.id=$1 THEN command.answer_attachments ELSE
        COALESCE((SELECT jsonb_agg(part) FROM jsonb_array_elements(command.answer_attachments) part
          WHERE NOT (part->>'url'=ANY($5::text[]))),'[]'::jsonb) END
    WHERE (command.id=$1 OR command.id=ANY($4::text[])) AND command.state='pending'
      AND (command.room_id=$3 OR command.reason<>'schedule' OR NOT EXISTS(
        SELECT 1 FROM messages reply WHERE reply.id=command.reply_tool_message_id
          AND reply.room_id=command.room_id AND reply.deleted_at IS NULL AND reply.presentation='message'))`,
  [parent.id, messageId, place, collapsed, (attachments ?? []).map(file => file.url)]);
}

async function saveSessionMessage(database: SqlDatabase, agent: string, input: SessionMessage, parent?: InvocationCommand, id?: string) {
  const from = { agent, place: input.roomId };
  return database.transaction(async db => {
    if (typeof input.text !== 'string' || ['to','question','brief','options'].some(field => field in input))
      throw new CommandRefusalError('Send text with type "reply", "blocked", or "normal".',400);
    if (input.ask !== undefined) {
      if (input.type !== 'blocked')
        throw new CommandRefusalError('ask is only allowed on type "blocked".', 400);
      validateAskInput(input.ask);
    }
    let to: MessageAddress;
    let quote: string | null | undefined;
    let attachments: CommandRow['answer_attachments'];
    let openBlockIds: string[] = [];
    let existed = false;
    if (input.type === 'normal' && typeof input.address === 'string' && input.quoteMsgId === undefined) {
      const [, recipient, place] = /^([^@]+)@([^@]+)$/.exec(input.address) ?? [];
      // Resolve handles only where the sender can see the membership.
      const target = place && (await db.query<MessageAddress & {allowed: boolean}>(`
        SELECT identity.id agent, target.id place, origin.parent_id IS NULL OR target.parent_id IS NOT NULL allowed
        FROM rooms target JOIN rooms origin ON origin.id=$1
        LEFT JOIN workspace_handles handle ON handle.workspace_id=target.workspace_id AND handle.handle=lower($2)
        LEFT JOIN room_access member ON member.room_id=target.id AND member.identity_id=handle.identity_id
          AND member.removed_at IS NULL
        JOIN identities identity ON identity.kind='agent' AND (identity.id=$2 OR (
          identity.id=member.identity_id AND EXISTS (
            SELECT 1 FROM room_access sender
            WHERE sender.room_id=target.id AND sender.identity_id=$4 AND sender.removed_at IS NULL)))
        WHERE target.id::text=$3
        ORDER BY (identity.id=$2) DESC LIMIT 1`, [input.roomId, recipient, place, agent])).rows[0];
      if (!target)
        throw new CommandRefusalError(place
          ? `No agent member at "${input.address}".`
          : 'Address an agent session as handle@placeId or agentId@placeId.', 400);
      if (!target.allowed) throw new CommandRefusalError('A thread must address a thread agent session.', 400);
      to = {agent: target.agent, place: target.place};
    } else if (input.type === 'reply' && input.address === undefined) {
      if (!input.text.trim()) throw new CommandRefusalError('Write the reply text; an empty reply is not sent.', 400);
      const text = agentPostText(input.text);
      if (!text) return { receipt: 'The reply has no public text; the request is still queued.' };
      input = { ...input, text };
      const { place, agent: recipient, quote: replyTo, answers } =
        await replyTarget(db, agent, input.roomId, input.quoteMsgId, parent);
      if (!answers) parent = undefined;
      const local = place === input.roomId ? parent : undefined;
      if (local) {
        // Reuse files already attached by a retry. Replies elsewhere leave files for the closing text.
        const replayed = id ? (await db.query<{ attachments: CommandRow['answer_attachments'] }>(
          `SELECT attachments FROM messages WHERE id=$1 AND author_id=$2 AND room_id=$3
             AND request_id=$4 AND (card->'route'->'to'->>'agent') IS NOT DISTINCT FROM $5`,
          [id, agent, place, local.turn_request_id, recipient ?? null])).rows[0] : undefined;
        if (replayed) attachments = replayed.attachments;
        else if (local.answer_attachments?.length && (!recipient ||
            (await db.query("SELECT 1 FROM identities WHERE id=$1 AND kind='human'", [recipient])).rowCount))
          attachments = local.answer_attachments;
      }
      if (!recipient) {
        // The scheduler has no inbox. Its reply is the turn's public answer.
        const saved = await queueMessage(db, { kind: 'post', roomId: place, authorId: agent, text: modelText(input.text),
          agentIds: [], id, replyTo, requestId: local?.turn_request_id, commandRoomId: local?.room_id, attachments });
        if (local && saved.stored) await recordSessionReply(db, local, place, saved.id, attachments);
        const { chat } = (await db.query("SELECT COALESCE(CASE WHEN parent_id IS NOT NULL THEN '↳' ELSE '#' END || NULLIF(name,''), left(id::text,8)) chat FROM rooms WHERE id=$1", [place])).rows[0]!;
        return saved.stored ? { id: saved.id, messageId: saved.id, receipt: `Posted in ${chat}` } : { receipt: saved.receipt };
      }
      quote = replyTo;
      to = { agent: recipient, place };
    } else if (input.type === 'blocked' && input.address === undefined && input.quoteMsgId === undefined) {
      if (parent?.reason === 'corner_review_dispatch') {
        if (input.ask !== undefined)
          throw new CommandRefusalError('ask is not supported during review; send plain blocked text to the implementer.', 400);
        const implementer = (await db.query<{ id: string }>(`SELECT worker.id FROM corner_facts fact
          JOIN identities worker ON worker.id=fact.implementer_agent_id AND worker.kind='agent'
          WHERE fact.corner_id=$1 AND worker.id<>$2`, [input.roomId, agent])).rows[0];
        if (!implementer) throw new CommandRefusalError('No other implementer is recorded for this thread.', 400);
        // The blocker wakes the implementer without answering the review request.
        return sendMessage(db, { type: 'blocked', route: { from, to: { agent: implementer.id, place: input.roomId } },
          text: input.text, parent, id });
      }
      // Lock corner_facts before rooms to match queueMessage, ask closure and room-choice settlement.
      await db.query('SELECT corner_id FROM corner_facts WHERE corner_id=$1 FOR UPDATE', [input.roomId]);
      const room = (await db.query<{ id: string; parent_id: string | null; created_by: string; workspace_id: string }>(
        'SELECT id,parent_id,created_by,workspace_id FROM rooms WHERE id=$1 FOR UPDATE', [input.roomId])).rows[0];
      const escalating = parent?.private_payload?.reportStatus === 'blocked';
      const assignment = escalating ? await assignmentBeforeBlock(db,parent!) : parent;
      const resumedSource = parent && await visibleSourceForHiddenWake(db,parent);
      const isSchedule = assignment?.reason === 'schedule';
      const order = assignment?.private_payload;
      let taskSender:MessageAddress | undefined;
      if (order?.kind === 'order' && order.fromRoomId && (assignment !== parent || resumedSource === undefined)) {
        taskSender = {agent:order.authorId,place:order.fromRoomId};
      } else if (assignment?.reason === 'message' || isSchedule) {
        taskSender = (assignment.message?.route ?? order?.route)?.from;
      } else if (!assignment && escalating && !room?.parent_id) {
        taskSender = (await db.query<MessageAddress>(`SELECT source.author_id agent,source.room_id place FROM messages source
          JOIN identities author ON author.id=source.author_id AND author.kind='human'
          WHERE source.id=$1 AND source.room_id=$2 AND source.system_event IS NULL`,[parent!.root_source_message_id,input.roomId])).rows[0];
      }
      const useTaskSender = Boolean(
        taskSender
        && (taskSender.agent !== agent || taskSender.place !== input.roomId)
        && await isLiveCommander(db, taskSender.agent, taskSender.place, isSchedule ? agent : undefined),
      );
      const route = useTaskSender
        ? {recipient:taskSender!.agent, returnRoom:taskSender!.place}
        : await commanderReportAddress(db,input.roomId,assignment);
      let recipient = route?.recipient ?? room?.created_by;
      let place = route?.returnRoom ?? room?.parent_id ?? undefined;
      const selfObjective = assignment ?? (route && 'incoming' in route ? route.incoming : undefined);
      const activeSelfAssignment = Boolean(
        !isSchedule
        && selfObjective?.reason === 'corner_objective'
        && selfObjective.state === 'pending',
      );
      const selfLoop = recipient === agent && (
        place === input.roomId
        || isSchedule
        || !route?.recipient
        || (Boolean(room?.parent_id) && room?.created_by === agent && !useTaskSender && !activeSelfAssignment && resumedSource === undefined)
      );
      if (selfLoop || !await isLiveCommander(db, recipient, place)) {
        const humanCommander = room ? await resolveHumanCommander(db, room, agent, assignment) : undefined;
        recipient = humanCommander?.agent;
        place = humanCommander?.place;
      }
      if (!recipient || !place || recipient === agent && place === input.roomId)
        throw new CommandRefusalError('No commander is recorded for this session.', 400);
      to = {agent: recipient, place};
      if (resumedSource !== undefined)
        quote = resumedSource?.address.place === place && resumedSource.address.agent === recipient ? resumedSource.id : null;
      if (room?.parent_id) {
        if (id) existed = (await db.query('SELECT 1 FROM messages WHERE id=$1', [id])).rowCount > 0;
        openBlockIds = (await db.query<{id:string}>(`SELECT id FROM (${openBlocksSql('$1')}) block WHERE author_id=$2 ORDER BY created_at,id`, [input.roomId,agent]))
          .rows.map((row) => row.id);
      }
    } else {
      throw new CommandRefusalError('Send type "reply" with text to answer this turn. Send type "normal" with text and address to ask another agent. Send type "blocked" with text to report a block.',400);
    }
    const saved = await sendMessage(db,{type:input.type,route:{from,to},text:input.text,ask:input.ask,replyTo:quote,parent,id,attachments});
    const replayed = existed && saved.messageId === id;
    if (parent && saved.messageId && !replayed) {
      if (input.type === 'reply' && quote !== undefined) await recordSessionReply(db, parent, to.place, saved.messageId, attachments);
      if (input.type === 'blocked') await db.query('UPDATE agent_commands SET posted_reply_id=$2 WHERE id=$1', [parent.id, saved.messageId]);
    }
    if (input.type === 'blocked' && saved.messageId && openBlockIds.length && !replayed) {
      const createdOpenBlock = (await db.query(`SELECT 1 FROM (${openBlocksSql('$1')}) block WHERE id=$2`, [input.roomId, saved.messageId])).rowCount > 0;
      if (createdOpenBlock) {
        const replaced = await supersedeOpenBlocks(db, input.roomId, agent, saved.messageId, openBlockIds);
        if (replaced.length && saved.receipt) {
          return { ...saved, receipt: `${saved.receipt} · superseded previous block ${replaced.map((oldId) => oldId.slice(0, 8)).join(', ')}` };
        }
      }
    }
    return saved;
  });
}
