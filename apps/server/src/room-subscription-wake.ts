import { createHash } from 'node:crypto';
import { SYSTEM_IDENTITY_ID } from '@beeline/api-contract/system-identity';
import { systemMessage } from '@beeline/api-contract/system-message-catalog';
import type { SqlDatabase } from './database.js';
import type { ThreadSubscriptionEvent } from './subscription-filter.js';
import { recordSubscriptionWake } from './subscription-limits.js';
import { ensureSystemIdentity, systemLine } from './system-line.js';

type Recipient = {
  id: string;
  room_id: string;
  agent_id: string;
  prompt: string;
  workflow_slug: string | null;
};

/** The caller captures and locks the actionable row in the event transaction. */
export async function fireRoomSubscription(
  tx: SqlDatabase, subscription: Recipient, event: string,
  occurrence: string, payload: Record<string, unknown>, causeId?: string,
): Promise<void> {
  const id = createHash('sha256').update(`room-subscription:${occurrence}:${subscription.id}`).digest('hex');
  const fired = await systemLine(tx, {
    id, roomId: subscription.room_id, authorId: SYSTEM_IDENTITY_ID,
    subject: { kind: 'system', id: SYSTEM_IDENTITY_ID, name: systemMessage('system-line.beeline') },
    verb: systemMessage('system-line.received'), object: systemMessage('system-line.a-room-event'), consequence: event,
    kind: 'subscription-fired', causeId, wakes: [subscription.agent_id],
    // Lifecycle deliveries can cross chats with different audiences.
    presentation: causeId ? 'system' : 'activity',
    payload: { source: 'room', event, ...payload },
    subscriptionId: subscription.id,
    subscriptionPrompt: subscription.prompt,
    subscriptionWorkflowSlug: subscription.workflow_slug ?? undefined,
  });
  if (fired.inserted) await recordSubscriptionWake(tx, subscription.id);
}

/** An unscoped subscription sees its own thread or child threads. A scoped one
 * follows the named thread across the workspace while both places are readable. */
export async function fireThreadLifecycleSubscriptions(
  tx: SqlDatabase, threadId: string, event: ThreadSubscriptionEvent, prNumber?: number,
): Promise<void> {
  const recipients = (await tx.query<Recipient & { thread_name: string | null }>(`
    SELECT subscription.id,subscription.room_id,subscription.agent_id,subscription.prompt,
      subscription.workflow_slug,thread.name thread_name
    FROM rooms thread
    JOIN agent_subscriptions subscription ON subscription.workspace_id=thread.workspace_id
      AND subscription.source='room' AND subscription.event=$2 AND subscription.prompt IS NOT NULL
    JOIN rooms destination ON destination.id=subscription.room_id
      AND destination.workspace_id=thread.workspace_id AND destination.archived_at IS NULL
    JOIN room_access receiver ON receiver.room_id=destination.id
      AND receiver.identity_id=subscription.agent_id AND receiver.removed_at IS NULL
    -- Parent membership grants reach even after the target thread archives.
    JOIN room_access reader ON reader.room_id=thread.parent_id AND reader.workspace_id=thread.workspace_id
      AND reader.identity_id=subscription.agent_id AND reader.removed_at IS NULL
    JOIN room_access workspace_member ON workspace_member.workspace_id=thread.workspace_id
      AND workspace_member.room_id IS NULL AND workspace_member.identity_id=subscription.agent_id
      AND workspace_member.removed_at IS NULL
    JOIN identities agent ON agent.id=subscription.agent_id AND agent.kind='agent'
    WHERE thread.id=$1 AND subscription.paused_at IS NULL
      AND (subscription.max_runs IS NULL OR subscription.fired_count < subscription.max_runs)
      AND (subscription.filter->>'threadId'=thread.id::text OR
        (subscription.filter IS NULL AND subscription.room_id IN (thread.id,thread.parent_id)))
    ORDER BY subscription.id FOR UPDATE OF subscription`, [threadId, event])).rows;
  if (!recipients.length) return;
  await ensureSystemIdentity(tx);
  const occurrence = `${event}:${threadId}:${prNumber ?? ''}`;
  for (const recipient of recipients) {
    await fireRoomSubscription(tx, recipient, event, occurrence, {
      threadId, threadName: recipient.thread_name?.slice(0, 200), prNumber,
    });
  }
}
