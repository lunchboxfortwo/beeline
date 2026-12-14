import { normalizeAgentTranscriptText } from './message-mentions.js';
import { lockAgentInvocation } from './agent-invocation.js';
import { Check, Errors } from 'typebox/value';
import { THREAD_LINK_MARK } from '@beeline/api-contract/chat-links';
import { isInformationalReply, MESSAGE_ASK_SCHEMA, validateMessageAsk, reportMessageAsk, type MessageAddress, type MessageAsk, type MessageRoute } from '@beeline/api-contract/daemon';
import { randomBytes } from 'node:crypto';
import { answerQueuedMessage, queueMessage, refuseMessageMembership, selectMcpMessage, type CommandRow } from './agent-command.js';
import { CommandRefusalError, cancelledTurnMessage } from './command-refusal.js';
import { commandAddress } from './commander.js';
import { cornerCommanderIdSql } from './corner-commander.js';
import { cornerReviewerSql } from './corner-reviewer.js';
import type { SqlDatabase } from './database.js';
import { assertMemberTranscript, modelText } from './message-origin.js';
import { deliveredTranscriptIdSql } from './message-route.js';
import { postRoomChoice } from './room-choice.js';
import { reportRecipient } from './message-route.js';
import { updateWorkItem } from './work-board.js';
import { refreshCornerAttention } from './corner-attention.js';

/** Validate the advertised ask schema before any lookup or publication. */
export function validateAskInput(ask: MessageAsk): void {
  // Named limit refusals come first, so an over-long ask reports its counts.
  if (!ask || typeof ask !== 'object') throw new CommandRefusalError('ask must be an object',400);
  try { validateMessageAsk(ask); }
  catch (error) { throw new CommandRefusalError((error as Error).message, 400); }
  if (!Check(MESSAGE_ASK_SCHEMA, ask))
    throw new CommandRefusalError(Errors(MESSAGE_ASK_SCHEMA, ask).map(error => error.message).join('; '), 400);
}

/** Use the same ask validation for connected and helper sends. */
export function messageAsk(input: Parameters<typeof reportMessageAsk>[0] & {ask?: MessageAsk}): MessageAsk | undefined {
  let digest: MessageAsk | undefined;
  try { digest = reportMessageAsk(input); }
  catch (error) { throw new CommandRefusalError((error as Error).message,400); }
  const ask = input.ask ?? digest;
  if (ask) validateAskInput(ask);
  return ask;
}

export function assertCanSendNewMessage(command?: CommandRow) {
  if (command?.reason === 'corner_review_dispatch')
    throw new CommandRefusalError('During review, reply only to messages that woke this turn. Put review findings in your turn text.', 400);
}

/** Resolve both coordinates together; a role is meaningful only at its thread. */
async function messageAddress(db: SqlDatabase, to: MessageAddress, sender: string, fromThread?: boolean): Promise<MessageAddress> {
  const place = await commandAddress(db, to.place, sender);
  const target = (await db.query<{ id: string; kind: string }>(`SELECT identity.id,identity.kind FROM rooms room
    JOIN memberships member ON member.room_id=COALESCE(room.parent_id,room.id) AND member.removed_at IS NULL
    JOIN identities identity ON identity.id=member.identity_id
    LEFT JOIN rooms parent ON parent.id=room.parent_id
    WHERE room.id=$1 AND CASE WHEN $2='implementer' THEN identity.id=$3
      WHEN $2='reviewer' THEN identity.id=${cornerReviewerSql('room','parent')}
      ELSE identity.id=$2 OR lower(beeline_workspace_handle(identity.id,room.workspace_id))=lower(ltrim($2,'@')) END`,
    [place.id,to.agent,place.worker])).rows[0];
  if (!target && !/^(?:[0-9a-f]{64}|implementer|reviewer)$/i.test(to.agent))
    refuseMessageMembership('unknown agent', 404);
  if (fromThread) {
    if (!target) refuseMessageMembership();
    if (!place.parent_id || target.kind !== 'agent')
      refuseMessageMembership('A thread must address a thread agent session.');
  }
  return { agent: target?.id ?? to.agent, place: place.id };
}

/** Speech that is stored but wakes no one says why in the same tool result, so the sender can correct it this turn. */
export const notWokenReceipt = (reason: string) => `Message stored and visible. No agents woken. ${reason}`;

/** Both publication paths commit their route alongside the message itself. */
export async function sendMessage(db: SqlDatabase, input: {
  type?: 'normal' | 'blocked' | 'reply'; route: MessageRoute; text: string; ask?: MessageAsk; question?: string; brief?: string; options?: readonly string[]; id?: string;
  parent?: CommandRow; replyTo?: string | null; attachments?: CommandRow['answer_attachments']; fromThread?: boolean;
}) {
  assertMemberTranscript(input.route.from.agent);
  const { type, parent, replyTo, attachments, route: { from, to: target }, fromThread } = input;
  const { agent: sender, place: originRoom } = from;
  const ask = messageAsk(input);
  return db.transaction(async tx => {
    const reportStatus = type === 'blocked' ? 'blocked' : undefined;
    // Review blockers wake the implementer without creating a wait for the thread itself.
    const reportToId = parent?.reason === 'corner_review_dispatch' ? null : target.agent;
    // A null quote keeps the recorded reply route and suppresses the source fallback.
    const addressedReply = replyTo !== undefined;
    const to = ask && parent && addressedReply && !type ? await reportRecipient(tx,parent,target)
      : addressedReply || reportStatus ? target : await messageAddress(tx,target,sender,fromThread);
    if (!to) refuseMessageMembership('Address the question with a new message.');
    // A recorded reply can cross a private call site the worker never joined.
    // Its recipient still belongs there; the responder belongs at its own origin.
    const route = { from, to };
    const id = input.id ?? randomBytes(32).toString('hex');
    const { kind, name, handle, placeName, placeIsThread } = (
      await tx.query<{
        kind: string;
        name: string | null;
        handle: string | null;
        placeName: string | null;
        placeIsThread: boolean;
      }>(
        `SELECT recipient.kind,NULLIF(recipient.name,'') name,
                beeline_room_handle(recipient.id,$2) handle,
                NULLIF(place.name,'') "placeName",
                place.parent_id IS NOT NULL "placeIsThread"
         FROM identities recipient
         LEFT JOIN rooms place ON place.id=$2
         WHERE recipient.id=$1`,
        [to.agent, to.place],
      )
    ).rows[0] ?? {};
    const human = kind === 'human';
    const recipientTag = handle ? `@${handle.replace(/^@/, '')}` : name ?? to.agent.slice(0, 8);
    const placeTag = placeName ? `${placeIsThread ? THREAD_LINK_MARK : '#'}${placeName}` : to.place.slice(0, 8);
    const delivery = {
      destination: to,
      to: { identityId: to.agent, place: to.place, ...(handle && { handle }), ...(name && { name }), ...(placeName && { placeName }) },
      ...(replyTo && { repliesTo: { messageId: replyTo, authorId: to.agent,
        ...(handle && { authorHandle: handle }), ...(name && { authorName: name }) } }),
    };
    const actionReceipt =
      type === 'blocked'
        ? `Reported blocker to ${recipientTag} in ${placeTag}`
        : replyTo
          ? `Replied to ${recipientTag} in ${placeTag} quoting ${replyTo.slice(0, 8)}`
          : ask
            ? `Asked ${recipientTag} in ${placeTag}`
            : `Sent message to ${recipientTag} in ${placeTag}`;
    const text = !human || originRoom !== to.place
      ? await normalizeAgentTranscriptText(tx, to.place, sender, input.text) : input.text;
    if (!human) {
      // Self-addressed speech and acknowledgements of informational replies
      // stay in the transcript without authorizing another agent turn.
      const self = !type && to.agent === sender && (!addressedReply || to === target || to.place === originRoom);
      // A commander or implementer may queue one turn for itself in its thread.
      // A turn a self-message started cannot queue another, so it cannot loop.
      const selfWake = self && !replyTo && parent && parent.private_payload?.selfWake !== true &&
        (await tx.query(`SELECT 1 FROM rooms corner JOIN corner_facts fact ON fact.corner_id=corner.id
          WHERE corner.id=$1 AND corner.archived_at IS NULL
            AND $2 IN (fact.implementer_agent_id,${cornerCommanderIdSql('corner')})`,[to.place,to.agent])).rowCount > 0;
      const transcriptOnly = self && !selfWake || Boolean(!reportStatus && replyTo && !ask &&
        isInformationalReply(parent?.reason, parent?.private_payload?.messageAsk));
      if (transcriptOnly && !(await tx.query(`SELECT 1 FROM room_access member
        JOIN rooms room ON room.id=member.room_id AND room.archived_at IS NULL
        WHERE member.room_id=$1 AND member.identity_id=$2 AND member.removed_at IS NULL`,[to.place,to.agent])).rowCount)
        refuseMessageMembership();
      const kind = replyTo ? 'reply' : 'message';
      // A direct request to the configured reviewer takes the lifecycle lock before queueing.
      const reviewRequest = (!type || type === 'normal') && !addressedReply && sender !== to.agent && originRoom === to.place &&
        (await tx.query(`SELECT 1 FROM corner_facts fact JOIN rooms corner ON corner.id=fact.corner_id
          JOIN rooms parent ON parent.id=corner.parent_id
          WHERE corner.id=$1 AND fact.implementer_agent_id=$2 AND ${cornerReviewerSql('corner','parent')}=$3
          FOR UPDATE OF fact`, [originRoom, sender, to.agent])).rowCount > 0;
      const command = transcriptOnly ? undefined : await queueMessage(tx, {
        id, roomId: to.place, agentId: to.agent,sourceMessageId:null,
        audienceId:replyTo || reportStatus ? to.agent : undefined,
        reason:reportStatus ? 'message' : kind,parent,
        privatePayload:{kind,route,reportStatus,messageAsk:ask,inReplyTo:replyTo ?? undefined,
          text:modelText(text),authorId:sender,fromRoomId:originRoom,
          returnIdentityId:sender,attachments,...(selfWake ? {selfWake:true} : {})},
      });
      if (reviewRequest && command?.review_context?.headSha) {
        await tx.query('SELECT answer_implementer_blocks($1,$2,$3)', [originRoom, command.created_at, sender]);
        await refreshCornerAttention(tx, originRoom);
      }
      // A transcript reference shares a delivered command's identity, but is
      // never a source message or another wake. Room reads enforce place access;
      // card presentation keeps this reference out of agent conversation context.
      const reportQuote = addressedReply ? replyTo : reportStatus ? parent?.id : undefined;
      const recorded = await tx.query<{id:string;created_at:Date}>(`INSERT INTO messages(id,room_id,author_id,text,presentation,card_type,card,created_at,reply_to_message_id)
        SELECT $1,$2,$3,$4,CASE WHEN $8::text IS NULL THEN 'card' ELSE 'message' END,CASE WHEN $8::text IS NULL THEN 'agent-command' END,jsonb_build_object(
          'kind',$5::text,'text',$4::text,'recipient',jsonb_build_object(
            'id',recipient.id,'name',recipient.name,'kind',recipient.kind,
            'handle',beeline_room_handle(recipient.id,$2))) || CASE WHEN $8::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('reportToId',$11::text,'reportStatus',$8::text,'sourceRoomId',$9::text) END,COALESCE($6::timestamptz,now()),(SELECT id FROM messages WHERE id=$10)
        FROM identities recipient WHERE recipient.id=$7
        ON CONFLICT(id) DO NOTHING RETURNING id,created_at`,
      [command?.id ?? id,to.place,sender,text,kind,command?.created_at ?? null,to.agent,reportStatus ?? null,originRoom,reportQuote ?? null,reportToId]);
      const saved = recorded.rows[0] ?? (await tx.query<{id:string;created_at:Date}>(
        'SELECT id,created_at FROM messages WHERE id=$1',[command?.id ?? id])).rows[0]!;
      return { id:saved.id, messageId: saved.id, commandId: command?.id, ...delivery,
        queued: Boolean(command), stored: true, visible: true, createdAt:Math.floor(new Date(saved.created_at).getTime()/1000),
        receipt: transcriptOnly
          ? notWokenReceipt(to.agent === sender ? 'You addressed yourself; do the work in this turn.'
            : 'An acknowledgement of an informational reply wakes no one; add ask or use message() to reach them.')
          : actionReceipt };
    }
    const sourceRoomId = reportStatus && parent?.private_payload?.reportStatus === 'blocked'
      ? (await tx.query<{origin:string}>("SELECT card->>'sourceRoomId' origin FROM messages WHERE id=$1",[parent.id])).rows[0]?.origin
      : undefined;
    const card = { route, sourceRoomId: sourceRoomId ?? originRoom, ...(reportStatus && {reportStatus,reportToId:to.agent}) };
    const audienceId = addressedReply || reportStatus ? to.agent : undefined;
    if (ask) {
      const choice = await postRoomChoice(tx, {
        roomId: to.place, agentId: sender, requesterId: to.agent, mode: 'question',
        messageId: id, messageText: modelText(text), messageCard: card,
        replyTo: addressedReply ? replyTo ?? undefined
          : reportStatus && parent?.private_payload?.reportStatus === 'blocked' ? parent.id : undefined,
        parentCommand:parent,messageAttachments:attachments,messageOrigin:from,messageAudienceId:audienceId,
        prompt: ask.question, ask: ask.question, requestId: parent?.turn_request_id,
        options: ask.options.map(label => ({ label })),
      });
      const options = (await tx.query<{ options: { optionId: string; label: string }[] }>(
        'SELECT options FROM room_choices WHERE id=$1',[choice.choiceId])).rows[0]!.options;
      const origin=(await tx.query<{parent_id:string|null}>('SELECT parent_id FROM rooms WHERE id=$1',[originRoom])).rows[0];
      const about=origin?.parent_id ? {kind:'thread',roomId:originRoom}
        : {kind:'request',roomId:originRoom,messageId:replyTo ?? parent?.source_message_id ?? id};
      await tx.query(`INSERT INTO work_questions(message_id,room_id,about,question,brief,recommended_option_id)
        VALUES($1,$2,$3::jsonb,$4,$5,$6) ON CONFLICT(message_id) DO NOTHING`,
        [id,to.place,JSON.stringify(about),
          ask.question,ask.brief ?? null,options.find(option=>option.label===ask!.recommended)?.optionId ?? null]);
      await updateWorkItem(tx,{id,roomId:to.place,state:'needs-you',assigneeId:to.agent},sender,replyTo || reportStatus ? to.agent : undefined);
      return { id, messageId: id, ...delivery,
        queued: false, stored: true, visible: true, createdAt: Math.floor(Date.now()/1000),
        receipt: actionReceipt };
    }
    const saved = await queueMessage(tx,{kind:'post',id,roomId:to.place,authorId:sender,
      origin:from,text:modelText(text),card,agentIds:[],audienceId,
      attachments,parent,replyTo:addressedReply ? replyTo ?? undefined : parent?.source_message_id ?? (reportStatus ? parent?.id : undefined),
      requestId:parent?.turn_request_id,commandRoomId:parent?.room_id});
    const messageId = saved.stored ? saved.id : undefined;
    const receipt = !saved.stored
      ? saved.receipt
      : saved.receipt && saved.receipt !== 'Message stored and visible.'
        ? `${actionReceipt} · ${saved.receipt}`
        : actionReceipt;
    return { id: messageId, messageId, ...delivery,
      queued: false, stored: saved.stored, visible: saved.visible,
      createdAt: saved.stored ? saved.createdAt : undefined, receipt };
  });
}

/** The caller supplies an id, never a reply destination. */
export async function replyToMessage(db: SqlDatabase, agentId: string, input: {
  id:string; text:string; invocation?:import('@beeline/api-contract/daemon').AgentInvocation; ask?:MessageAsk; question?:string; brief?:string; options?:readonly string[]; messageId?:string; requestId?:string; queuedRequestIds?:readonly string[];
} & ({roomId: string; connected?: never} | {roomId?: never; connected: {commandId?: string}}),onAnswered?:(roomId:string)=>void) {
  input = { ...input, ask: messageAsk(input) };
  const result = await db.transaction(async db => {
  const invocation = input.invocation && input.roomId ? await lockAgentInvocation(db,agentId,input.roomId,input.invocation) : undefined;
  if (invocation?.state === 'cancelled') refuseMessageMembership(cancelledTurnMessage(invocation.cancellation_reason));
  const commandId = input.connected?.commandId;
  if (commandId) await selectMcpMessage(db, agentId, commandId, undefined, true);
  const item = (await db.query<CommandRow>(`SELECT * FROM agent_commands
    WHERE agent_id=$1 AND ($4::boolean OR room_id=$3)
      AND (id=$2 OR (CASE WHEN $4 THEN ${deliveredTranscriptIdSql('agent_commands')} ELSE source_message_id END)=$2
        OR ($4 AND message->>'id'=$2))
      AND (NOT $4::boolean OR action='input' AND reason<>'mcp_call')
      AND ($5::text IS NULL OR id=$5)
    ORDER BY (id=$2) DESC,($4 AND state='pending') DESC,created_at DESC,id DESC LIMIT 1 FOR UPDATE`,
    [agentId,input.id,input.roomId ?? null,Boolean(input.connected),commandId ?? null])).rows[0];
  if (!item) refuseMessageMembership('Quote a message that woke this turn.');
  if (input.connected && !commandId) await commandAddress(db, item.room_id, agentId);
  const saved = await answerQueuedMessage(db,agentId,{roomId:item.room_id,requestId:item.id,text:input.text,
    messageAsk:input.ask,messageId:input.messageId,explicitReply:true});
  const owed = [...new Set(input.queuedRequestIds ?? [])];
  const completed = !input.ask && saved.completed && saved.published && input.roomId === item.room_id && owed.includes(item.turn_request_id) && owed.length
    ? (await db.query(`SELECT DISTINCT item.turn_request_id FROM agent_commands item JOIN messages reply
        ON reply.id=COALESCE(item.result_message_id,item.posted_reply_id)
        AND reply.author_id=item.agent_id AND reply.room_id=item.return_room_id AND reply.deleted_at IS NULL
      WHERE item.agent_id=$1 AND item.room_id=$2 AND item.turn_request_id=ANY($3::text[])
        AND item.state='complete'
        AND NOT EXISTS (SELECT 1 FROM work_questions question WHERE question.message_id=reply.id)
        AND NOT EXISTS (SELECT 1 FROM agent_commands question WHERE question.id=reply.id
          AND question.private_payload->>'messageAsk' IS NOT NULL)`,[agentId,input.roomId,owed]).catch(error => {
        console.warn('[reply] optional completion proof unavailable:',error);
        return {rows:[]};
      })).rows.length === owed.length
    : false;
  return { receipt:{...saved,...(completed ? {_meta:{beeline:{turnComplete:true}}} : {})},
    answeredRoom:saved.completed && saved.published ? item.room_id : undefined };
  });
  if (result.answeredRoom) onAnswered?.(result.answeredRoom);
  return result.receipt;
}
