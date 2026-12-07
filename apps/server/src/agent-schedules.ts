import { expireWorkflowRuns, nextWorkflowExpiryDelay } from './workflow-run-expiry.js';
import { CornerAccessDatabase } from './corner-access-database.js';
import { createAgentCommand } from './agent-command.js';
import { recordSavedWakeCommand, savedScheduleCommand } from './scheduled-command-authority.js';
import { randomBytes } from 'node:crypto';
import { CronExpressionParser } from 'cron-parser';
import type { RoomScheduleCadence } from '@beeline/api-contract/phone';
import {
  SCHEDULE_RAN_VERB,
  SCHEDULE_SCHEDULER_ID,
  SCHEDULE_SCHEDULER_NAME,
} from '@beeline/api-contract/scheduled-prompts';
import type { SqlDatabase } from './database.js';
import { systemLine } from './system-line.js';
import { liveWorkflowRun } from './workflow-runs.js';
import { insertMemberMessage,personText } from './message-origin.js';

const MINUTE_MS = 60_000;
const MAX_INTERVAL_MINUTES = 366 * 24 * 60;

export function validateScheduleCadence(cadence: unknown): asserts cadence is RoomScheduleCadence {
  if (!cadence || typeof cadence !== 'object') throw new Error('schedule cadence is invalid');
  const value = cadence as Record<string, unknown>;
  if (value.kind === 'interval') {
    if (
      !Number.isSafeInteger(value.everyMinutes) ||
      (value.everyMinutes as number) < 1 ||
      (value.everyMinutes as number) > MAX_INTERVAL_MINUTES
    ) {
      throw new Error('interval must be between 1 minute and 366 days');
    }
    if (
      value.startsAt !== undefined &&
      (!Number.isSafeInteger(value.startsAt) || (value.startsAt as number) < 0)
    )
      throw new Error('interval start is invalid');
    return;
  }
  if (
    value.kind !== 'cron' ||
    typeof value.expression !== 'string' ||
    (value.timeZone !== undefined && typeof value.timeZone !== 'string')
  )
    throw new Error('schedule cadence is invalid');
  const expression = value.expression.trim();
  if (expression.split(/\s+/).length !== 5)
    throw new Error('cron expression must have five fields');
  CronExpressionParser.parse(expression, {
    currentDate: new Date(),
    ...(value.timeZone ? { tz: value.timeZone as string } : {}),
  });
}

/** Returns the first occurrence strictly after `now`, preserving interval phase. */
export function nextScheduleOccurrence(
  cadence: RoomScheduleCadence,
  now: Date,
  phase?: Date,
): Date {
  validateScheduleCadence(cadence);
  if (cadence.kind === 'cron') {
    return CronExpressionParser.parse(cadence.expression.trim(), {
      currentDate: now,
      ...(cadence.timeZone ? { tz: cadence.timeZone } : {}),
    })
      .next()
      .toDate();
  }
  const intervalMs = cadence.everyMinutes * MINUTE_MS;
  const origin =
    phase?.getTime() ?? (cadence.startsAt === undefined ? now.getTime() : cadence.startsAt * 1_000);
  if (origin > now.getTime()) return new Date(origin);
  const elapsed = now.getTime() - origin;
  return new Date(origin + (Math.floor(elapsed / intervalMs) + 1) * intervalMs);
}

type DueSchedule = {
  id: string;
  room_id: string;
  agent_id: string;
  creator_id: string;
  human_command_message_id: string | null;
  requester_command_id: string | null;
  owner_id: string | null;
  workflow_slug: string | null;
  cadence: RoomScheduleCadence;
  message: string;
  max_runs: number | null;
  run_count: number;
  next_run_at: Date;
  due_revision: string;
  agent_name: string;
  updated_at: string;
  previously_failed: boolean;
  retrying: boolean;
};

type ScheduleAttempt = Pick<DueSchedule, 'id' | 'cadence' | 'max_runs' | 'run_count' | 'next_run_at' | 'due_revision' | 'updated_at' | 'retrying'>;

export class AgentScheduleLoop {
  constructor(
    private readonly database: SqlDatabase,
    private readonly onPosted?: (roomId: string) => void,
  ) {
    this.database = new CornerAccessDatabase(database);}

  async nextDelayMs(): Promise<number | undefined> {
    const row = (
      await this.database.query<{ delay_ms: number }>(
        `SELECT greatest(0,ceil(extract(epoch FROM (schedule.next_run_at-clock_timestamp()))*1000))::float8 delay_ms
         FROM agent_schedules schedule
         JOIN rooms room ON room.id=schedule.room_id AND room.archived_at IS NULL
         WHERE schedule.paused_at IS NULL AND (schedule.max_runs IS NULL OR schedule.run_count<schedule.max_runs)
           AND (
           EXISTS(SELECT 1 FROM identities creator WHERE creator.id=schedule.creator_id
             AND (creator.kind='human' OR creator.id=schedule.agent_id))
           AND EXISTS(SELECT 1 FROM identities agent WHERE agent.id=schedule.agent_id AND agent.kind='agent')
           AND EXISTS(SELECT 1 FROM memberships creator_membership WHERE creator_membership.room_id=schedule.room_id
             AND creator_membership.identity_id=schedule.creator_id AND creator_membership.removed_at IS NULL)
           AND EXISTS(SELECT 1 FROM memberships agent_membership WHERE agent_membership.room_id=schedule.room_id
             AND agent_membership.identity_id=schedule.agent_id AND agent_membership.removed_at IS NULL))
         ORDER BY schedule.next_run_at,schedule.id LIMIT 1`,
      )
    ).rows[0];
    const expiry = await nextWorkflowExpiryDelay(this.database);
    if (!row) return expiry;
    if (!Number.isFinite(row.delay_ms)) throw new Error('Schedule deadline unavailable');
    return Math.min(row.delay_ms, expiry ?? Infinity);
  }

  async runOnce(now?: Date): Promise<number> {
    // Production admission uses the database clock, not an application-host
    // clock that may be ahead of the persisted calendar. Explicit times are
    // reserved for deterministic fixture runs.
    now ??= (await this.database.query<{ now_at: Date }>('SELECT clock_timestamp() now_at')).rows[0]!.now_at;
    for (const roomId of await expireWorkflowRuns(this.database, now)) this.onPosted?.(roomId);
    const due = await this.database.query<ScheduleAttempt>(
      `SELECT schedule.id,schedule.cadence,schedule.max_runs,schedule.run_count,schedule.next_run_at,
        schedule.updated_at::text updated_at,schedule.next_run_at::text due_revision,
        COALESCE(schedule.lock_retry_revision=schedule.updated_at,false) retrying
       FROM agent_schedules schedule
       JOIN rooms room ON room.id=schedule.room_id AND room.archived_at IS NULL
       JOIN identities creator ON creator.id=schedule.creator_id
         AND (creator.kind='human' OR creator.id=schedule.agent_id)
       JOIN identities agent ON agent.id=schedule.agent_id AND agent.kind='agent'
       JOIN memberships creator_membership ON creator_membership.room_id=schedule.room_id
         AND creator_membership.identity_id=schedule.creator_id AND creator_membership.removed_at IS NULL
       JOIN memberships agent_membership ON agent_membership.room_id=schedule.room_id
         AND agent_membership.identity_id=schedule.agent_id AND agent_membership.removed_at IS NULL
       WHERE schedule.paused_at IS NULL AND schedule.next_run_at <= $1
         AND (schedule.max_runs IS NULL OR schedule.run_count<schedule.max_runs)
       ORDER BY schedule.next_run_at,schedule.id`,
      [now],
    );
    let posted = 0;
    let advanceFailure: unknown;
    for (const candidate of due.rows) {
      let roomId: string | undefined;
      let attempt: ScheduleAttempt = candidate;
      try {
        roomId = await this.database.transaction(async (database) => {
          const current = (
            await database.query<DueSchedule>(
              `SELECT schedule.id,schedule.room_id,schedule.agent_id,schedule.creator_id,schedule.owner_id,schedule.workflow_slug,schedule.human_command_message_id,schedule.requester_command_id,
                schedule.cadence,schedule.message,schedule.max_runs,schedule.run_count,schedule.next_run_at,
                agent.name agent_name,schedule.updated_at::text updated_at,schedule.next_run_at::text due_revision,
                COALESCE(schedule.lock_retry_revision=schedule.updated_at,false) retrying,
                COALESCE(schedule.failed_due_at=schedule.next_run_at AND schedule.failed_revision=schedule.updated_at,false) previously_failed
               FROM agent_schedules schedule
               JOIN rooms room ON room.id=schedule.room_id AND room.archived_at IS NULL
               JOIN identities creator ON creator.id=schedule.creator_id
                 AND (creator.kind='human' OR creator.id=schedule.agent_id)
               JOIN identities agent ON agent.id=schedule.agent_id AND agent.kind='agent'
               JOIN memberships creator_membership ON creator_membership.room_id=COALESCE(room.parent_id,room.id)
                 AND creator_membership.identity_id=schedule.creator_id
                 AND creator_membership.removed_at IS NULL
               JOIN memberships agent_membership ON agent_membership.room_id=COALESCE(room.parent_id,room.id)
                 AND agent_membership.identity_id=schedule.agent_id
                 AND agent_membership.removed_at IS NULL
               WHERE schedule.paused_at IS NULL AND schedule.id=$1 AND schedule.next_run_at <= $2
                 AND (schedule.max_runs IS NULL OR schedule.run_count<schedule.max_runs)
               FOR UPDATE OF schedule SKIP LOCKED`,
              [candidate.id, now],
            )
          ).rows[0];
          if (!current) return undefined;
          attempt = current;
          // Consume a failure recorded by a serving image from before the upgrade.
          if (current.previously_failed) {
            await this.advance(database, current, now, true);
            return undefined;
          }
          // Keep the schedule lock when delivery fails, so another scheduler
          // cannot replay the failed occurrence before its calendar advances.
          await database.query('SAVEPOINT schedule_delivery');
          let started: boolean | undefined;
          let delivered = true;
          try {
            started = await this.postOccurrence(database, current);
          } catch (error) {
            await database.query('ROLLBACK TO SAVEPOINT schedule_delivery');
            console.error(`schedule ${current.id} failed`, error);
            if (await this.deferLockTimeout(database, current, error)) return undefined;
            started = true;
            delivered = false;
          }
          await database.query('RELEASE SAVEPOINT schedule_delivery');
          if (started === undefined) return undefined;
          await this.advance(database, current, now, started);
          return delivered ? current.room_id : undefined;
        });
      } catch (error) {
        // The occurrence and dispatch rolled back together.
        console.error(`schedule ${candidate.id} failed`, error);
        try {
          if (!await this.deferLockTimeout(this.database, attempt, error)) {
            await this.advance(this.database, attempt, now, true);
          }
        }
        catch (failure) { advanceFailure = failure; }
        continue;
      }
      if (!roomId) continue;
      posted += 1;
      this.onPosted?.(roomId);
    }
    if (advanceFailure) throw advanceFailure;
    return posted;
  }

  /** True when a run started, false when its workflow is already running. */
  private async postOccurrence(database: SqlDatabase, current: DueSchedule): Promise<boolean | undefined> {
    const messageId = randomBytes(32).toString('hex');
    const claim = await database.query(
      `INSERT INTO agent_schedule_occurrences(schedule_id,scheduled_for,message_id)
       VALUES($1,$2,$3) ON CONFLICT(schedule_id,scheduled_for) DO NOTHING RETURNING schedule_id`,
      [current.id, current.due_revision, messageId],
    );
    if (!claim.rowCount) return undefined;
    const live = current.workflow_slug
      ? await liveWorkflowRun(database, current.room_id, current.workflow_slug)
      : undefined;
    if (live) return false;
    // A schedule created by the target agent itself must not be authored by
    // that agent: its own-authored rows never reach the agent's inbox and the
    // transcript would show the agent talking to itself. A human creator
    // keeps authoring its schedule posts exactly as before.
    const selfCreated = current.creator_id === current.agent_id;
    if (selfCreated) {
      await systemLine(database, {
        id: messageId,
        roomId: current.room_id,
        subject: { kind: 'system', id: SCHEDULE_SCHEDULER_ID, name: SCHEDULE_SCHEDULER_NAME },
        verb: SCHEDULE_RAN_VERB,
        kind: 'schedule-ran',
        scheduleId: current.id,
        object: { text: current.agent_name, id: current.agent_id },
        consequence: current.message,
        wakes: [current.agent_id],
        routeCommands: false,
      });
    } else {
      // The agent is woken by the command created just below, never by a
      // tag: a scheduled prompt is the creator's words, and those words
      // need not name anybody.
      // Only a person or the target agent itself creates a due schedule (the
      // selection above); here the creator is the person who wrote the prompt.
      await insertMemberMessage(database, {
        id: messageId, roomId: current.room_id, authorId: current.creator_id, text: personText(current.message),
      });
    }
    await database.query(
      `UPDATE messages SET card=COALESCE(card,'{}'::jsonb) || jsonb_build_object('trigger',jsonb_build_object('scheduleId',$2::text,'period',$3::text)) || $4::jsonb WHERE id=$1`,
      [
        messageId,
        current.id,
        current.next_run_at.toISOString(),
        // The person a run started from this tick reports to.
        JSON.stringify(current.owner_id ? { ownerId: current.owner_id } : {}),
      ],
    );
    const saved = await savedScheduleCommand(database, current.requester_command_id, current.room_id, current.agent_id);
    await recordSavedWakeCommand(database, await createAgentCommand(database, {
      roomId: current.room_id,
      agentId: current.agent_id,
      sourceMessageId: messageId,
      reason: 'schedule',
      scheduledHumanCommandMessageId: current.human_command_message_id ?? undefined,
      parent: saved,
      retainDepth: true,
      inheritPrivatePayload: false,
    }), saved);
    return true;
  }

  private async deferLockTimeout(database: SqlDatabase, attempt: ScheduleAttempt, error: unknown): Promise<boolean> {
    if (attempt.retrying || !error || typeof error !== 'object' || !('code' in error) || error.code !== '55P03') {
      return false;
    }
    // Leave the occurrence due. The revision bounds the retry across restarts
    // and prevents an old failure from changing an edited or completed schedule.
    await database.query(
      `UPDATE agent_schedules SET lock_retry_revision=updated_at
       WHERE id=$1 AND next_run_at=$2::timestamptz AND updated_at=$3::timestamptz
         AND lock_retry_revision IS DISTINCT FROM updated_at`,
      [attempt.id, attempt.due_revision, attempt.updated_at],
    );
    return true;
  }

  private async advance(
    database: SqlDatabase,
    current: ScheduleAttempt,
    now: Date,
    started: boolean,
  ): Promise<void> {
    const increment = started ? 1 : 0;
    const finished =
      started && current.max_runs !== null && current.run_count + increment >= current.max_runs;
    // After a rollback, a concurrent edit/deletion or another server wins.
    const revision = [current.id, current.due_revision, current.updated_at];
    const unchanged = 'id=$1 AND next_run_at=$2::timestamptz AND updated_at=$3::timestamptz';
    if (finished) {
      await database.query(`DELETE FROM agent_schedules WHERE ${unchanged}`, revision);
      return;
    }
    const next = nextScheduleOccurrence(current.cadence, now, current.next_run_at);
    await database.query(
      `UPDATE agent_schedules SET next_run_at=$4,run_count=run_count+$5,updated_at=now(),
         failed_due_at=NULL,failed_revision=NULL,lock_retry_revision=NULL WHERE ${unchanged}`,
      [...revision, next, increment],
    );
  }

}
