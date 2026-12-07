import { SCHEDULE_SCHEDULER_ID } from '@beeline/api-contract/scheduled-prompts';
import { SYSTEM_IDENTITY_ID } from '@beeline/api-contract/system-identity';
import type { MessageAddress, MessageAsk } from '@beeline/api-contract/daemon';
import type { CommandRow } from './agent-command.js';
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
 * A scheduled turn answers the message its wake recorded: the saved request,
 * else the person message the schedule answered. The wake keeps that target,
 * so editing or deleting the schedule cannot move the reply. Quoting the
 * scheduler's message means the same target. A person is answered only in the
 * schedule's chat; a deleted target (now a tombstone line) posts there without a quote.
 */
async function scheduleReplyTarget(db: SqlDatabase, parent: CommandRow, roomId: string, quoteMsgId: string | undefined) {
  const wake = replyableWake(parent);
  const root = parent.root_source_message_id !== parent.source_message_id ? parent.root_source_message_id : null;
  const quote = quoteMsgId === undefined || quoteMsgId === parent.source_message_id ? wake?.id ?? root : quoteMsgId;
  if (quote && quote !== wake?.id && quote !== root)
    throw new CommandRefusalError('Quote a message that woke this turn, or omit quoteMsgId to reply to the current request.', 400);
  const saved = quote === wake?.id ? wake?.from : undefined;
  const row = (await db.query<{ chat: string; agent: string | null; place: string; elsewhere: boolean; live: boolean }>(
    `SELECT COALESCE('#'||NULLIF(room.name,''),'this chat') chat,COALESCE($3,target.author_id) agent,COALESCE($4,target.room_id::text) place,
       COALESCE($4,target.room_id::text)<>room.id::text AND (author.kind='human' OR $3 IS NULL) elsewhere,target.deleted_at IS NULL live
     FROM rooms room LEFT JOIN messages target ON target.id=$2 AND (target.system_event IS NULL OR target.deleted_by IS NOT NULL)
     LEFT JOIN identities author ON author.id=COALESCE($3,target.author_id)
     WHERE room.id=$1`, [roomId, quote, saved?.agent ?? null, saved?.place ?? null])).rows[0]!;
  if (!row.agent || row.elsewhere) throw new CommandRefusalError(`${row.agent ? 'The message this schedule answers is in another chat'
    : 'This scheduled turn has no message to reply to'}. End the turn with your text; it posts in ${row.chat}.`, 400);
  return { to: { agent: row.agent, place: row.place }, quote: row.live ? quote : null };
}

export async function sendSessionMessage(database: SqlDatabase, agent: string, input: SessionMessage, parent?: CommandRow, id?: string) {
  return database.transaction(async db => {
    const saved = await saveSessionMessage(db, agent, input, parent, id);
    if (!saved.messageId) return saved;
    // The chat sequence is assigned on insert, so this reads the real number.
    const link = (await db.query<{ message_link: string | null }>(
      `SELECT ${messageLinkSql()} message_link FROM messages WHERE id=$1`, [saved.messageId])).rows[0]?.message_link;
    return link ? { ...saved, messageLink: link } : saved;
  });
}

async function saveSessionMessage(database: SqlDatabase, agent: string, input: SessionMessage, parent?: CommandRow, id?: string) {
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
      const parts = input.address.split('@');
      const [recipient, place] = parts;
      const target = parts.length === 2 && (await db.query<{agent: string; place: string; allowed: boolean}>(`
        SELECT identity.id agent, target.id place, origin.parent_id IS NULL OR target.parent_id IS NOT NULL allowed
        FROM rooms target JOIN rooms origin ON origin.id=$1
        JOIN identities identity ON identity.id=$2 AND identity.kind='agent'
        WHERE target.id::text=$3`, [input.roomId, recipient, place])).rows[0];
      if (!target) throw new CommandRefusalError('Address an agent session as agentId@placeId.',400);
      if (!target.allowed) throw new CommandRefusalError('A thread must address a thread agent session.', 400);
      to = {agent: target.agent, place: target.place};
    } else if (input.type === 'reply' && input.address === undefined) {
      const wake = replyableWake(parent);
      // A scheduled turn answers its recorded message; other system notices take no reply.
      if (parent?.reason === 'schedule' && parent.state === 'pending') {
        ({ to, quote } = await scheduleReplyTarget(db, parent, input.roomId, input.quoteMsgId));
      } else if (!wake && parent?.state === 'pending') {
        throw new CommandRefusalError('This turn was started by a system notice, which takes no reply. End the turn with your text instead.', 400);
      } else {
        // Besides the wake, a reply may quote the request that started this chain;
        // it then goes to that request's author in that request's place.
        quote = input.quoteMsgId ?? wake?.id;
        const root = quote !== wake?.id && quote === parent?.root_source_message_id
          ? (await db.query<MessageAddress>(
            `SELECT source.author_id agent,source.room_id place FROM messages source
             JOIN rooms source_room ON source_room.id=source.room_id
             JOIN rooms here ON here.id=$2 AND here.workspace_id=source_room.workspace_id
             WHERE source.id=$1 AND source.system_event IS NULL AND source.deleted_at IS NULL`,
            [quote, input.roomId])).rows[0]
          : undefined;
        if (!wake || parent?.state !== 'pending' || quote !== wake.id && !root)
          throw new CommandRefusalError('Quote a message that woke this turn, or omit quoteMsgId to reply to the current request.', 400);
        to = root ?? (await recordedMessageRoute(db, parent)).from;
      }
      // Files uploaded this turn go with a reply to a person in this place.
      // Elsewhere they stay with the closing text, so this place still gets them.
      // A retry of a saved reply to this request and destination sends the
      // files that reply already took, so it is not posted again. The stored
      // route names the recipient even when the quoted message was deleted.
      const replayed = id ? (await db.query<{ attachments: CommandRow['answer_attachments'] }>(
        `SELECT attachments FROM messages WHERE id=$1 AND author_id=$2 AND room_id=$3
           AND request_id=$4 AND card->'route'->'to'->>'agent'=$5`,
        [id, agent, to.place, parent.turn_request_id, to.agent])).rows[0] : undefined;
      if (replayed) attachments = replayed.attachments?.length ? replayed.attachments : undefined;
      else if (parent.answer_attachments?.length && to.place === input.roomId &&
          (await db.query("SELECT 1 FROM identities WHERE id=$1 AND kind='human'", [to.agent])).rowCount)
        attachments = parent.answer_attachments;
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
      // Lock corner_facts before rooms to match queueMessage, closeBlock and room-choice settlement.
      await db.query('SELECT corner_id FROM corner_facts WHERE corner_id=$1 FOR UPDATE', [input.roomId]);
      const room = (await db.query<{ id: string; parent_id: string | null; created_by: string; workspace_id: string }>(
        'SELECT id,parent_id,created_by,workspace_id FROM rooms WHERE id=$1 FOR UPDATE', [input.roomId])).rows[0];
      const escalating = parent?.private_payload?.reportStatus === 'blocked';
      const assignment = escalating ? await assignmentBeforeBlock(db,parent) : parent;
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
          WHERE source.id=$1 AND source.room_id=$2 AND source.system_event IS NULL`,[parent.root_source_message_id,input.roomId])).rows[0];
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
    if (parent && saved.messageId && !replayed && (quote !== undefined || input.type === 'blocked')) await db.query(
      // Only the reply tool records reply_tool_message_id; a later closing text checks it.
      `UPDATE agent_commands SET posted_reply_id=$2${input.type === 'reply' ? ',reply_tool_message_id=$2' : ''} WHERE id=$1`, [parent.id,saved.messageId]);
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
