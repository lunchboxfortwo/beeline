import type { SqlDatabase } from './database.js';

/** Take the row lock inside the delivery transaction so concurrent wakes share one limit. */
export function lockActiveSubscription<T extends { prompt: string | null; workflow_slug: string | null }>(
  tx: SqlDatabase, id: string,
) {
  return tx.query<T>(`SELECT * FROM agent_subscriptions
    WHERE id=$1 AND paused_at IS NULL AND (max_runs IS NULL OR fired_count < max_runs)
    FOR UPDATE`, [id]);
}

/** A successful final wake retires the subscription, preserving webhook call history. */
export async function recordSubscriptionWake(tx: SqlDatabase, id: string): Promise<void> {
  await tx.query(`UPDATE agent_subscriptions SET last_fired_at=now(),fired_count=fired_count+1
    WHERE id=$1 AND (max_runs IS NULL OR fired_count < max_runs)`, [id]);
}
