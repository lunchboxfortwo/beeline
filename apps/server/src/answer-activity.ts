import { createHash } from 'node:crypto';
import type { CommandRow } from './agent-command.js';
import type { SqlDatabase } from './database.js';
import { recordStarPromptReply } from './github-star-prompt.js';
import { assertMemberTranscript } from './message-origin.js';
import { pgJsonText, pgText } from './postgres-text.js';
import { observeQueuedAnswer } from './signin-funnel.js';

const MAX_REPLY_STEPS = 2_000;

const MAX_REPLY_NOTE_LENGTH = 16_000;

/** The whole stored steps payload; a note longer than one row spans several. */
const MAX_REPLY_STEPS_BYTES = 4_000_000;

/**
 * A reply's steps (`PostRoomMessageInput.steps`) as the JSON its `activity`
 * column stores, or null when it has none. Only tool rows and notes belong
 * there; anything else is refused rather than stored.
 */
function replySteps(steps: unknown): string | null {
  if (steps === undefined) return null;
  if (!Array.isArray(steps) || steps.length > MAX_REPLY_STEPS)
    throw new Error('reply steps are invalid');
  for (const step of steps as Record<string, unknown>[]) {
    if (
      !step || typeof step !== 'object' ||
      (step.kind !== 'tool' && step.kind !== 'note') ||
      typeof step.title !== 'string' || step.title.length > 240 ||
      (step.kind === 'note' &&
        (typeof step.text !== 'string' || !step.text || step.text.length > MAX_REPLY_NOTE_LENGTH)) ||
      (step.continues !== undefined && (step.kind !== 'note' || step.continues !== true))
    ) {
      throw new Error('reply steps are invalid');
    }
  }
  const json = JSON.stringify(steps);
  if (Buffer.byteLength(json) > MAX_REPLY_STEPS_BYTES) throw new Error('reply steps are invalid');
  return steps.length ? pgJsonText(json, 'strip-nul') : null;
}

async function recordAnswerActivity(db: SqlDatabase, agentId: string, messageId: string, steps: unknown): Promise<void> {
  if (!steps) return;
  const activity = replySteps(steps);
  const write = () => db.query('UPDATE messages SET activity=$2::jsonb WHERE id=$1 AND author_id=$3',
    [messageId, activity, agentId]);
  if (!db.inTransaction) {
    await write();
    return;
  }
  await db.query('SAVEPOINT answer_activity');
  try {
    await write();
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT answer_activity');
    throw error;
  } finally {
    await db.query('RELEASE SAVEPOINT answer_activity');
  }
}

export async function finishPublishedAnswer(db: SqlDatabase, agentId: string,
  { roomId, requestId, steps }: { roomId: string; requestId?: string; steps?: unknown },
  messageId?: string, failureReason?: string): Promise<void> {
  const turn = [roomId, agentId, requestId ?? null];
  const tasks = [
    ...(messageId ? [
      () => observeQueuedAnswer(db, messageId, agentId)
        .catch(error => console.warn('[answer] optional onboarding observation omitted:', error)),
      () => recordStarPromptReply(db, { roomId, agentId, requestId: requestId ?? '', messageId })
        .catch(error => console.warn('[answer] optional star reply counter omitted:', error)),
      () => recordAnswerActivity(db, agentId, messageId, steps)
        .catch(error => console.warn('[answer] optional activity omitted:', error)),
    ] : []),
    () => db.query(`SELECT beeline_record_agent_answer(id,false,$4) FROM agent_commands
        WHERE room_id=$1 AND agent_id=$2 AND turn_request_id=$3`, [...turn, failureReason ?? null])
      .catch(error => console.warn('[answer] optional turn status omitted:', error)),
    () => db.query('DELETE FROM agent_pending_attachments WHERE room_id=$1 AND agent_id=$2 AND request_id=$3', turn)
      .catch(error => console.warn('[answer] optional media cleanup omitted:', error)),
  ];
  if (db.inTransaction) {
    // Only the activity write belongs inside its savepoint on this connection.
    for (const task of tasks) await task();
    return;
  }
  const after = async () => {
    await Promise.all(tasks.map(task => task()));
  };
  if (db.backgroundWork) db.backgroundWork.run(after);
  else void after();
}

export function providerFailureNotice(status: unknown, reason: unknown): string | undefined {
  if (status !== true && (typeof status !== 'number' || !/^[45]\d\d$/.test(String(status)))) return undefined;
  const detail = typeof reason === 'string' ? pgText(reason.split(/\r?\n/, 1)[0]!.trim().slice(0, 2_000)) : '';
  if (detail) return `Stopped: ${status === true ? '' : `HTTP ${status} · `}${detail}`;
  return `Stopped: my model provider returned an error${status === true ? '' : ` (${status})`}.`;
}

// Check replies to other requests in the same invocation. A notice already
// published for this invocation is shared across the batch.
export const INVOCATION_REPLIED_SQL = `EXISTS(SELECT 1 FROM agent_invocations inv
  JOIN agent_commands answered ON answered.id=inv.command_id OR answered.id=ANY(inv.batched_command_ids)
  JOIN messages reply ON reply.id=COALESCE(answered.result_message_id,answered.posted_reply_id)
    AND reply.author_id=item.agent_id AND reply.deleted_at IS NULL AND reply.id IS DISTINCT FROM $5
  WHERE inv.invocation_id=$4 AND (inv.command_id=item.id OR item.id=ANY(inv.batched_command_ids)))`;

/**
 * A turn's closing text after the agent already replied in the same place.
 * Only a message the reply tool recorded counts; a progress post in the same
 * chat leaves the closing text published.
 * When that reply is still visible, the text is not posted; it stays readable
 * in the turn's activity (the turn's steps, then the text as notes) and the
 * reply is returned. Otherwise nothing is written and the text posts normally.
 */
export async function holdFinalAfterReply(db: SqlDatabase,
  item: Pick<CommandRow, 'id' | 'reason' | 'room_id' | 'turn_request_id'>,
  input: { agentId: string; replyId: string; outputId: string; batched: boolean; text: string; steps?: unknown },
): Promise<{ id: string; created_at: Date } | undefined> {
  const reply = (await db.query<{ id: string; created_at: Date }>(
    `SELECT id,created_at FROM messages WHERE id=$1 AND room_id=$2 AND author_id=$3
       AND deleted_at IS NULL AND presentation='message'`,
    [input.replyId, item.room_id, input.agentId])).rows[0];
  if (!reply) return undefined;
  let steps: unknown[] = [];
  try {
    if (replySteps(input.steps)) steps = input.steps as unknown[];
  } catch {
    // Invalid steps never block the turn; the closing text is still kept.
  }
  const notes = [];
  for (let at = 0; at < input.text.length; at += MAX_REPLY_NOTE_LENGTH)
    notes.push({kind:'note', title:'Note', text:input.text.slice(at, at + MAX_REPLY_NOTE_LENGTH), ...(at ? {continues:true} : {})});
  let activity: string | null;
  try {
    activity = replySteps([...steps, ...notes].slice(-MAX_REPLY_STEPS));
  } catch {
    activity = replySteps(notes.slice(0, MAX_REPLY_STEPS));
  }
  // Collapsed schedule runs share one reply and one copy of the closing note.
  const noteFor = item.reason === 'schedule' && input.batched ? input.replyId : item.id;
  const id = createHash('sha256').update(`suppressed-final:${noteFor}:${input.outputId}`).digest('hex');
  assertMemberTranscript(input.agentId);
  if (activity) await db.query(
    `INSERT INTO messages(id,room_id,author_id,text,presentation,request_id,activity,agent_model)
     VALUES($1,$2,$3,'','activity',$4,$5::jsonb,(SELECT selected_model FROM agents WHERE agent_id=$3))
     ON CONFLICT(id) DO NOTHING`,
    [id, item.room_id, input.agentId, item.turn_request_id, activity]);
  return reply;
}
