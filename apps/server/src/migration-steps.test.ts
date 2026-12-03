import { randomUUID } from 'node:crypto';
import { AuthStore } from './auth/store.js';
import { constraintAlreadyCurrent } from './migration-definitions.js';
import { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate, migrateData, MIGRATION_LOCK_TIMEOUT_MS, PostgresDatabase } from './database.js';
import { alreadyNoOp, alreadySatisfied, normalizeDefault, lockedTables, noOpCheck, logLockHolders, normalizeTriggerDefinition, runMigrationStep, satisfiedCheck, splitMigrationStatements, triggerAlreadyCurrent, triggerPair } from './migration-steps.js';
import { CORNER_ATTENTION_SCHEMA } from './corner-attention.js';
import { AGENT_COMMAND_SCHEMA } from './agent-command.js';
import { installStatements } from './migration-ddl.js';
import { CHAT_SEQ_INDEX } from './chat-seq.js';
import { cornerFollowsSchemaSql } from './corner-follow.js';
import { cornerOwedSchemaSql } from './corner-owed.js';
import { createIndexConcurrently } from './database-backfill-squire-approval-expiry.js';
import { DATABASE_SCHEMA_CORNER_FACTS } from './database-schema-corner-facts.js';
import { DIAGNOSTIC_COMMAND_SCHEMA } from './diagnostics-schema.js';
import { needsYouMarksSchema } from './needs-you-marks.js';
import { SENTRY_WAKE_SOURCE_SCHEMA } from './sentry-wake-source.js';
import { PgliteDatabase } from './test-support.js';
import { WORK_BOARD_SCHEMA } from './work-board-schema.js';

import { PREREGISTERED_MCP_CLIENTS } from './rooms-mcp-preregistered.js';

const postgresUrl = process.env.BEELINE_MIGRATION_LOCK_TEST_POSTGRES_URL;
if (postgresUrl && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(postgresUrl).hostname))
  throw new Error('migration lock proofs require an isolated loopback PostgreSQL');

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('release-owned migration steps', () => {
  it.skipIf(!postgresUrl).each(['missing', 'invalid'])('builds the %s chat lookup index while serving writers outlive the DDL lock budget', async state => {
    const schema = `chat_lookup_${randomUUID().replaceAll('-', '')}`;
    const admin = new Pool({ connectionString: postgresUrl, max: 2 });
    const holder = await admin.connect();
    const migration = new PostgresDatabase('', 1, { mode: 'migration', pool: new Pool({
      connectionString: postgresUrl, max: 1,
      options: `-c search_path=${schema} -c lock_timeout=${MIGRATION_LOCK_TIMEOUT_MS}ms -c statement_timeout=8000ms`,
    }) });
    let build: Promise<unknown> | undefined;
    try {
      await holder.query(`CREATE SCHEMA ${schema};
        CREATE TABLE ${schema}.messages(author_id text,chat_seq integer)`);
      await holder.query(`BEGIN; INSERT INTO ${schema}.messages VALUES('held-writer',1)`);
      const holderPid = (await holder.query('SELECT pg_backend_pid() pid')).rows[0].pid;
      if (state === 'invalid') {
        // A cancelled concurrent build leaves exactly the release's repair case.
        const failed = new Pool({ connectionString: postgresUrl, max: 1,
          options: `-c search_path=${schema} -c lock_timeout=30ms` });
        try {
          await expect(failed.query(CHAT_SEQ_INDEX)).rejects.toMatchObject({ code: '55P03' });
        } finally { await failed.end(); }
      }
      const pid = (await migration.query('SELECT pg_backend_pid() pid')).rows[0]!.pid;
      build = createIndexConcurrently(migration, 'messages_author_chat_seq_idx', CHAT_SEQ_INDEX)
        .then(() => ({ ok: true }), error => ({ error }));
      let waiting = false;
      for (let attempt = 0; attempt < 400; attempt++) {
        const { rows } = await admin.query(`SELECT $2::int=ANY(pg_blocking_pids($1)) blocked
          FROM pg_locks WHERE pid=$1 AND locktype='virtualxid' AND NOT granted`, [pid, holderPid]);
        if (rows.some(row => row.blocked)) { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      expect(waiting, 'the concurrent operation waits for the serving transaction').toBe(true);
      // New traffic must keep writing while the build waits for the old writer.
      await admin.query(`INSERT INTO ${schema}.messages VALUES('new-writer',2)`);
      await holder.query(`SELECT pg_sleep(${(MIGRATION_LOCK_TIMEOUT_MS + 100) / 1000})`);
      expect((await admin.query('SELECT $2::int=ANY(pg_blocking_pids($1)) blocked', [pid, holderPid])).rows)
        .toEqual([{ blocked: true }]);
      await holder.query('COMMIT');
      expect(await build).toEqual({ ok: true });
      expect((await migration.query(`SELECT indisvalid FROM pg_index
        WHERE indexrelid='messages_author_chat_seq_idx'::regclass`)).rows).toEqual([{ indisvalid: true }]);
      expect((await migration.query('SELECT * FROM messages ORDER BY chat_seq')).rows)
        .toEqual([{ author_id: 'held-writer', chat_seq: 1 }, { author_id: 'new-writer', chat_seq: 2 }]);
      expect((await migration.query('SHOW lock_timeout')).rows).toEqual([{ lock_timeout: '1s' }]);
      // The repaired/installed index is a no-op under subsequent serving writes.
      await holder.query(`BEGIN; INSERT INTO ${schema}.messages VALUES('later-writer',3)`);
      await createIndexConcurrently(migration, 'messages_author_chat_seq_idx', CHAT_SEQ_INDEX);
    } finally {
      await holder.query('ROLLBACK');
      await build;
      await migration.close();
      await holder.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      holder.release();
      await admin.end();
    }
  });

  it.skipIf(!postgresUrl)('bounds an online index wait, keeps the DDL lock budget, and repairs the invalid index on retry', async () => {
    const schema = `chat_lookup_budget_${randomUUID().replaceAll('-', '')}`;
    const admin = new Pool({ connectionString: postgresUrl, max: 1 });
    const holder = await admin.connect();
    const migration = new PostgresDatabase('', 1, { mode: 'migration', pool: new Pool({
      connectionString: postgresUrl, max: 1,
      options: `-c search_path=${schema} -c lock_timeout=30ms -c statement_timeout=150ms`,
    }) });
    try {
      await holder.query(`CREATE SCHEMA ${schema};
        CREATE TABLE ${schema}.messages(author_id text,chat_seq integer)`);
      await holder.query(`BEGIN; INSERT INTO ${schema}.messages VALUES('held-writer',1)`);
      await expect(createIndexConcurrently(migration, 'messages_author_chat_seq_idx', CHAT_SEQ_INDEX))
        .rejects.toMatchObject({ code: '57014' });
      expect((await migration.query('SHOW lock_timeout')).rows).toEqual([{ lock_timeout: '30ms' }]);
      await expect(migration.query('ALTER TABLE messages ADD COLUMN extra text'))
        .rejects.toMatchObject({ code: '55P03' });
      await holder.query('COMMIT');
      const validity = "SELECT indisvalid FROM pg_index WHERE indexrelid='messages_author_chat_seq_idx'::regclass";
      expect((await migration.query(validity)).rows).toEqual([{ indisvalid: false }]);
      await installStatements(migration, 'retry plain index', [CHAT_SEQ_INDEX.replace('CONCURRENTLY', 'IF NOT EXISTS')]);
      expect((await migration.query(validity)).rows).toEqual([{ indisvalid: true }]);
    } finally {
      await holder.query('ROLLBACK');
      await migration.close();
      await holder.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      holder.release();
      await admin.end();
    }
  });

  it.each(['40P01', '55P03', '57014', '42601'])('returns %s once and stays idle until another release command', async code => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failure = Object.assign(new Error(code), { code });
    const run = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined);
    const prior = vi.fn(async () => {});
    await runMigrationStep('prior', prior);
    await expect(runMigrationStep('contended', run)).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(86_400_000);
    expect(run).toHaveBeenCalledOnce();
    expect(prior).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    // A new explicit release invocation owns this attempt.
    await runMigrationStep('contended', run);
    expect(run).toHaveBeenCalledTimes(2);
    expect(prior).toHaveBeenCalledOnce();
    expect(MIGRATION_LOCK_TIMEOUT_MS).toBe(1_000);
  });

  it.skipIf(!postgresUrl)('a real contended DDL step resumes only on an explicit invocation after lock release', async () => {
    const schema = `release_proof_${randomUUID().replaceAll('-', '')}`;
    const admin = new Pool({ connectionString: postgresUrl, max: 1 });
    const reader = await admin.connect();
    const migration = new PostgresDatabase('', 1, { mode: 'migration', pool: new Pool({
      connectionString: postgresUrl, max: 1,
      options: `-c search_path=${schema} -c lock_timeout=30ms`,
    }) });
    try {
      await reader.query(`CREATE SCHEMA ${schema}`);
      await reader.query(`CREATE TABLE ${schema}.messages (id int)`);
      await reader.query(`BEGIN; SELECT * FROM ${schema}.messages`);
      const run = vi.fn(async () => { await migration.query('ALTER TABLE messages ADD COLUMN delivered boolean'); });
      await expect(runMigrationStep('reader contention', run)).rejects.toMatchObject({ code: '55P03' });
      expect(run).toHaveBeenCalledOnce();
      await reader.query('COMMIT');
      const columns = async () => (await reader.query(`SELECT column_name FROM information_schema.columns
        WHERE table_schema=$1 AND table_name='messages'`, [schema])).rows;
      expect(await columns()).not.toContainEqual({ column_name: 'delivered' });
      await runMigrationStep('reader contention', run);
      expect(run).toHaveBeenCalledTimes(2);
      expect(await columns()).toContainEqual({ column_name: 'delivered' });
    } finally {
      await reader.query('ROLLBACK');
      await migration.close();
      await reader.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      reader.release();
      await admin.end();
    }
  });

  it.skipIf(!postgresUrl)('R-RELEASE-OVERLAP: deploy finishes while an old notification reader holds retained tables', async () => {
    const schema = `release_overlap_${randomUUID().replaceAll('-', '')}`;
    const admin = new Pool({ connectionString: postgresUrl, max: 1 });
    const reader = await admin.connect();
    const database = new PostgresDatabase('', 1, { pool: new Pool({
      connectionString: postgresUrl, max: 1,
      options: `-c search_path=${schema},public -c lock_timeout=100ms`,
    }) });
    try {
      await reader.query(`CREATE SCHEMA ${schema}`);
      await migrate(database, { deferData: true });
      await database.query(`CREATE TABLE tray_clock_sources(id text);
        INSERT INTO tray_clock_sources VALUES('notification');
        CREATE TABLE background_leader_owners(id text);
        INSERT INTO background_leader_owners VALUES('old-server')`);
      await reader.query(`BEGIN; SELECT * FROM ${schema}.tray_clock_sources;
        SELECT * FROM ${schema}.background_leader_owners; SELECT * FROM ${schema}.messages LIMIT 1`);
      await migrate(database, { deferData: true });
      expect((await reader.query(`SELECT id FROM ${schema}.tray_clock_sources`)).rows).toEqual([{ id: 'notification' }]);
      await reader.query(`INSERT INTO ${schema}.tray_clock_sources VALUES('old-server-push'); COMMIT`);
      expect((await database.query('SELECT count(*)::int count FROM tray_clock_sources')).rows).toEqual([{ count: 2 }]);
    } finally {
      await reader.query('ROLLBACK');
      await database.close();
      await reader.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      reader.release();
      await admin.end();
    }
  }, 60_000);

  it.skipIf(!postgresUrl)('R-MIGRATION-DATA stops each contended backfill and resumes only on a new release invocation', async () => {
    const schema = `backfill_proof_${randomUUID().replaceAll('-', '')}`;
    const admin = new Pool({ connectionString: postgresUrl, max: 1 });
    const holder = await admin.connect();
    const database = new PostgresDatabase('', 1, { mode: 'migration', pool: new Pool({
      connectionString: postgresUrl, max: 1,
      options: `-c search_path=${schema},public -c lock_timeout=30ms`,
    }) });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await holder.query(`CREATE SCHEMA ${schema}`);
      await migrate(database);
      // Lock acquisition happens only when the targeted step starts, so earlier
      // completed steps remain outside the contended step.
      const steps = [
        { name: 'archived corner holds', table: 'corner_merge_holds',
          matches: (sql: string, _values: unknown[]) => sql.startsWith('SELECT 1 FROM corner_merge_holds hold JOIN rooms corner'),
          run: () => migrateData(database) },
        { name: 'corner hold messages', table: 'corner_merge_holds',
          matches: (sql: string, _values: unknown[]) => sql.includes('SELECT hold.corner_id,hold.id,COALESCE'),
          run: () => migrateData(database) },
      ];
      for (const step of steps) {
        let calls = 0;
        const query = database.query.bind(database);
        const querySpy = vi.spyOn(database, 'query').mockImplementation(async (sql, values = []) => {
          if (step.matches(sql, values) && ++calls === 1)
            await holder.query(`BEGIN; LOCK TABLE ${schema}.${step.table} IN ACCESS EXCLUSIVE MODE`);
          return query(sql, values);
        });
        try {
          await expect(step.run()).rejects.toMatchObject({ code: '55P03' });
          expect(calls, step.name).toBe(1);
          // A full data migration resumes from its entry point, so release
          // the lock before the next explicit invocation can reach this step.
          await holder.query('COMMIT');
          await step.run();
          expect(calls, step.name).toBe(2);
        } finally {
          querySpy.mockRestore();
          await holder.query('ROLLBACK');
        }
        // Failure leaves no aborted transaction or stranded pool slot.
        await expect(database.query('SELECT 1')).resolves.toMatchObject({ rowCount: 1 });
      }
    } finally {
      vi.restoreAllMocks();
      await holder.query('ROLLBACK');
      await database.close();
      await holder.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      holder.release();
      await admin.end();
    }
  }, 60_000);

  it('keeps semicolons inside quoted strings, comments, and trigger bodies', () => {
    const script = `-- first; comment
CREATE TABLE sample (value text DEFAULT 'a;b');
/* second; comment */
CREATE FUNCTION sample_fn() RETURNS trigger AS $body$
BEGIN NEW.value := 'c;d'; RETURN NEW; END;
$body$ LANGUAGE plpgsql;
CREATE TRIGGER sample_trigger BEFORE INSERT ON sample
FOR EACH ROW EXECUTE FUNCTION sample_fn();`;
    const statements = splitMigrationStatements(script);
    expect(statements).toHaveLength(3);
    expect(statements[0]).toContain("DEFAULT 'a;b'");
    expect(statements[1]).toContain("RETURN NEW; END;");
    expect(statements[2]).toContain('CREATE TRIGGER');
  });

});

describe('lock holder diagnostic', () => {
  afterEach(() => vi.restoreAllMocks());

  const lockTimeout = () => Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
  const holder = {
    relation: 'identities', mode: 'RowExclusiveLock', granted: true, pid: 4242, state: 'idle in transaction',
    wait_event_type: 'Client', wait_event: 'ClientRead', xact_start: '2026-10-19 19:22:01+00',
    query_start: '2026-10-19 19:22:02+00', application_name: 'beeline_long_running',
    query: 'UPDATE identities SET name=$1 WHERE id=$2',
  };

  function fakeDatabase(fail = false) {
    const queries: { sql: string; values?: unknown[] }[] = [];
    const database = {
      async query(sql: string, values?: unknown[]) {
        queries.push({ sql, values });
        if (fail && sql.includes('pg_locks')) throw new Error('permission denied for pg_locks');
        return { rows: sql.includes('pg_locks') ? [holder] : [] };
      },
      async transaction<T>(work: (db: typeof database) => Promise<T>) { return work(database); },
    };
    return { database, queries };
  }

  it('names the tables a migration statement locks', () => {
    expect(lockedTables('ALTER TABLE identities ADD COLUMN IF NOT EXISTS hidden_from_roster boolean')).toEqual(['identities']);
    expect(lockedTables('DO $x$ BEGIN LOCK TABLE identities IN SHARE ROW EXCLUSIVE MODE; END $x$')).toContain('identities');
  });

  it('logs the sessions holding the blocked table on every lock timeout', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { database, queries } = fakeDatabase();
    const sql = 'ALTER TABLE identities ADD COLUMN IF NOT EXISTS hidden_from_roster boolean';
    await expect(runMigrationStep('server schema 3/567', async () => { throw lockTimeout(); }, {
      onLockTimeout: () => logLockHolders(database, 'server schema 3/567', sql),
    })).rejects.toMatchObject({ code: '55P03' });
    const diagnostics = queries.filter((query) => query.sql.includes('pg_locks'));
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]!.values).toEqual([['identities']]);
    expect(queries.some((query) => /SET LOCAL statement_timeout/.test(query.sql))).toBe(true);
    const logged = warn.mock.calls.filter(([message]) => message === '[migration] lock holder').map(([, row]) => row);
    expect(logged).toHaveLength(1);
    expect(Object.keys(logged[0] as object)).toEqual(expect.arrayContaining([
      'pid', 'state', 'wait_event', 'xact_start', 'query_start', 'application_name', 'query',
    ]));
  });

  it('keeps the original lock timeout when the diagnostic fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { database } = fakeDatabase(true);
    await expect(runMigrationStep('schema', async () => { throw lockTimeout(); }, {
      onLockTimeout: () => logLockHolders(database, 'schema', 'ALTER TABLE identities ADD COLUMN x int'),
    })).rejects.toThrow('canceling statement due to lock timeout');
    expect(warn).toHaveBeenCalledWith('[migration] schema lock holder diagnostic failed: permission denied for pg_locks');
  });

  it.skipIf(!postgresUrl)('names the second session that holds the table in real PostgreSQL', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const schema = `lock_proof_${randomUUID().replaceAll('-', '')}`;
    const admin = new Pool({ connectionString: postgresUrl, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`CREATE TABLE ${schema}.lock_proof (id int)`);
    const holder = new Pool({ connectionString: postgresUrl, max: 1, application_name: 'lock_proof_holder' });
    const held = await holder.connect();
    const database = new PostgresDatabase('', 1, { mode: 'migration', pool: new Pool({
      connectionString: postgresUrl, max: 1, options: `-c search_path=${schema} -c lock_timeout=200ms`,
    }) });
    try {
      await held.query(`BEGIN; SELECT count(*) FROM ${schema}.lock_proof`);
      const holderPid = (await held.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid;
      const sql = 'ALTER TABLE lock_proof ADD COLUMN IF NOT EXISTS hidden boolean';
      await expect(runMigrationStep('proof 1/1', async () => { await database.query(sql); }, {
          onLockTimeout: () => logLockHolders(database, 'proof 1/1', sql),
      })).rejects.toMatchObject({ code: '55P03' });
      const logged = warn.mock.calls.filter(([message]) => message === '[migration] lock holder').map(([, row]) => row);
      expect(logged).toContainEqual(expect.objectContaining({
        relation: 'lock_proof', granted: true, pid: holderPid, application_name: 'lock_proof_holder',
        state: 'idle in transaction', query: 'SELECT pg_backend_pid() pid',
      }));
    } finally {
      await held.query('ROLLBACK');
      held.release();
      await holder.end();
      await database.close();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  });
});

describe('already-satisfied idempotent DDL', () => {
  it('reads back only plain IF NOT EXISTS creates', () => {
    expect(satisfiedCheck('ALTER TABLE identities ADD COLUMN IF NOT EXISTS hidden_from_roster boolean NOT NULL DEFAULT false;'))
      .toEqual({ relation: 'identities', columns: ['hidden_from_roster'] });
    expect(satisfiedCheck(`-- note\nALTER TABLE t ADD COLUMN IF NOT EXISTS a text DEFAULT 'x,y', ADD COLUMN IF NOT EXISTS b numeric(10,2)`))
      .toEqual({ relation: 't', columns: ['a', 'b'] });
    expect(satisfiedCheck('CREATE TABLE IF NOT EXISTS rooms (id uuid PRIMARY KEY)')).toEqual({ relation: 'rooms', columns: [] });
    expect(satisfiedCheck('CREATE UNIQUE INDEX IF NOT EXISTS rooms_slug ON rooms(slug)')).toBeNull();
    expect(satisfiedCheck('CREATE INDEX CONCURRENTLY IF NOT EXISTS rooms_slug ON rooms(slug)')).toBeNull();
    expect(satisfiedCheck('ALTER TABLE t ADD COLUMN IF NOT EXISTS a text, DROP COLUMN b')).toBeNull();
    expect(satisfiedCheck('ALTER TABLE t ADD COLUMN a text')).toBeNull();
    expect(satisfiedCheck('ALTER TABLE t ALTER COLUMN a SET NOT NULL')).toBeNull();
    expect(satisfiedCheck('UPDATE t SET a = 1')).toBeNull();
  });

  it('skips only when every named object exists, without touching the table', async () => {
    const query = vi.fn(async (_sql: string, values?: unknown[]) => ({
      rows: [{ relation: true, columns: (values?.[1] as string[]).filter(c => c !== 'missing').length }],
    }));
    await expect(alreadySatisfied({ query }, 'ALTER TABLE t ADD COLUMN IF NOT EXISTS a text')).resolves.toBe(true);
    await expect(alreadySatisfied({ query }, 'ALTER TABLE t ADD COLUMN IF NOT EXISTS a text, ADD COLUMN IF NOT EXISTS missing text')).resolves.toBe(false);
    await expect(alreadySatisfied({ query }, 'ALTER TABLE t DROP COLUMN IF EXISTS a')).resolves.toBe(false);
    expect(query).toHaveBeenCalledTimes(2);
    expect(String(query.mock.calls[0]![0])).not.toMatch(/\bLOCK\b|\bALTER\b/i);
  });
});

describe('already-current trigger pairs', () => {
  const drop = 'DROP TRIGGER IF EXISTS next_day_first_message ON messages;';
  const create = 'CREATE TRIGGER next_day_first_message AFTER INSERT ON messages FOR EACH ROW EXECUTE FUNCTION note_checkin_first_message();';
  const installed = 'CREATE TRIGGER next_day_first_message AFTER INSERT ON public.messages FOR EACH ROW EXECUTE FUNCTION note_checkin_first_message()';

  it('pairs only a drop and create of the same trigger on the same table', () => {
    expect(triggerPair(drop, create)).toEqual(['next_day_first_message', 'messages']);
    expect(triggerPair(drop, create.replace('ON messages', 'ON rooms'))).toBeNull();
    expect(triggerPair(drop, 'CREATE TRIGGER other AFTER INSERT ON messages FOR EACH ROW EXECUTE FUNCTION f()')).toBeNull();
    expect(triggerPair('DROP TRIGGER next_day_first_message ON messages', create)).toBeNull();
    expect(normalizeTriggerDefinition(installed)).toBe(normalizeTriggerDefinition(create));
  });

  it.each([
    [create, installed],
    [create.replace('EXECUTE', 'WHEN (OLD.text IS DISTINCT FROM NEW.text) EXECUTE'),
      installed.replace('EXECUTE', 'WHEN ((OLD.text IS DISTINCT FROM NEW.text)) EXECUTE')],
  ])('skips only when the installed definition is identical: %s', async (candidate, stored) => {
    const query = vi.fn(async () => ({ rows: [{ definition: stored }] }));
    await expect(triggerAlreadyCurrent({ query }, drop, candidate)).resolves.toBe(true);
    await expect(triggerAlreadyCurrent({ query }, drop, candidate.replace('AFTER INSERT', 'AFTER INSERT OR UPDATE'))).resolves.toBe(false);
    const absent = vi.fn(async () => ({ rows: [] }));
    await expect(triggerAlreadyCurrent({ query: absent }, drop, create)).resolves.toBe(false);
    await expect(triggerAlreadyCurrent({ query }, 'UPDATE t SET a=1', create)).resolves.toBe(false);
  });

  it('R-TRIGGER-EVENT compares event sets while retaining UPDATE column and timing changes', async () => {
    const statements = splitMigrationStatements(CORNER_ATTENTION_SCHEMA);
    const index = statements.findIndex(sql => sql.startsWith('DROP TRIGGER IF EXISTS corner_activity_report '));
    expect(index).toBeGreaterThanOrEqual(0);
    const drop = statements[index]!, create = statements[index + 1]!;
    const installed = create.replace(/UPDATE OF (.*?) OR DELETE/, 'DELETE OR UPDATE OF $1');
    const query = vi.fn(async () => ({ rows: [{ definition: installed }] }));
    expect(installed).not.toBe(create);
    await expect(triggerAlreadyCurrent({ query }, drop, create)).resolves.toBe(true);
    await expect(triggerAlreadyCurrent({ query }, drop, create.replace('AFTER', 'BEFORE'))).resolves.toBe(false);
    await expect(triggerAlreadyCurrent({ query }, drop, create.replace(',report_outcome', ''))).resolves.toBe(false);
    await expect(triggerAlreadyCurrent({ query }, drop, create.replace(' OR DELETE', ''))).resolves.toBe(false);
  });

  it.skipIf(!postgresUrl)('R-TRIGGER-EVENT skips already-installed step 28 without locking a busy table', async () => {
    const schema = `trigger_event_${randomUUID().replaceAll('-', '')}`;
    const admin = new Pool({ connectionString: postgresUrl, max: 1 });
    const holder = await admin.connect();
    const migration = new Pool({ connectionString: postgresUrl, max: 1,
      options: `-c search_path=${schema} -c lock_timeout=30ms` });
    const statements = splitMigrationStatements(CORNER_ATTENTION_SCHEMA);
    const index = statements.findIndex(sql => sql.startsWith('DROP TRIGGER IF EXISTS corner_activity_report '));
    const drop = statements[index]!, create = statements[index + 1]!;
    try {
      await holder.query(`CREATE SCHEMA ${schema}`);
      await migration.query(`CREATE TABLE agent_commands(private_payload jsonb,state text,
        review_context jsonb,result_message_id text,report_outcome text)`);
      await migration.query(`CREATE FUNCTION notify_corner_activity() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$`);
      await migration.query(create);
      await holder.query(`BEGIN; SELECT * FROM ${schema}.agent_commands`);
      // The old path attempts this DROP and times out even though nothing changed.
      await expect(migration.query(drop)).rejects.toMatchObject({ code: '55P03' });
      await migration.query('BEGIN');
      const current = await triggerAlreadyCurrent(migration, drop, create);
      if (!current) await migration.query(drop);
      expect(current).toBe(true);
      expect((await migration.query(`SELECT mode FROM pg_locks
        WHERE pid=pg_backend_pid() AND relation='agent_commands'::regclass`)).rows).toEqual([]);
      await migration.query('COMMIT');
    } finally {
      await migration.query('ROLLBACK');
      await holder.query('ROLLBACK');
      await migration.end();
      await holder.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      holder.release();
      await admin.end();
    }
  });

  const extractTriggerPairs = (sql: string) => {
    const statements = splitMigrationStatements(sql);
    const pairs: { drop: string; create: string }[] = [];
    const strip = (s: string) => s.replace(/^(?:\s*--[^\n]*\n)*/, '').trim();
    for (let index = 0; index < statements.length - 1; index++) {
      const drop = statements[index]!;
      const create = statements[index + 1]!;
      if (/^DROP\s+TRIGGER\s+IF\s+EXISTS\b/i.test(strip(drop)) && /^CREATE\s+(?:CONSTRAINT\s+)?TRIGGER\b/i.test(strip(create))) {
        pairs.push({ drop, create });
        index++;
      }
    }
    return pairs;
  };

  it('skips every unchanged trigger pair across schemas and preserves rooms trigger OIDs on re-migration', async () => {
    const db = new PgliteDatabase();
    try {
      await migrate(db);
      const schemas = [
        { name: 'DATABASE_SCHEMA_CORNER_FACTS', sql: DATABASE_SCHEMA_CORNER_FACTS },
        { name: 'needsYouMarksSchema', sql: needsYouMarksSchema() },
        { name: 'SENTRY_WAKE_SOURCE_SCHEMA', sql: SENTRY_WAKE_SOURCE_SCHEMA },
        { name: 'cornerOwedSchemaSql', sql: cornerOwedSchemaSql() },
        { name: 'cornerFollowsSchemaSql', sql: cornerFollowsSchemaSql() },
        { name: 'WORK_BOARD_SCHEMA', sql: WORK_BOARD_SCHEMA },
        { name: 'DIAGNOSTIC_COMMAND_SCHEMA', sql: DIAGNOSTIC_COMMAND_SCHEMA },
        { name: 'AGENT_COMMAND_SCHEMA', sql: AGENT_COMMAND_SCHEMA },
      ];
      const matchedPairs: string[] = [];
      for (const schema of schemas) {
        const pairs = extractTriggerPairs(schema.sql);
        expect(pairs.length, schema.name).toBeGreaterThan(0);
        for (const { drop, create } of pairs) {
          const pair = triggerPair(drop, create);
          expect(pair, `${schema.name}: ${drop}`).not.toBeNull();
          matchedPairs.push(`${pair![1]}.${pair![0]}`);
          await expect(triggerAlreadyCurrent(db, drop, create), `${schema.name}: ${pair!.join(' on ')}`).resolves.toBe(true);
        }
      }
      expect(matchedPairs).toEqual(expect.arrayContaining([
        'rooms.rooms_refuse_locked_archive',
        'rooms.room_close_needs_you_marks',
        'rooms.beeline_sentry_eligibility',
        'memberships.beeline_sentry_eligibility',
        'identities.beeline_sentry_eligibility',
        'corner_owed.beeline_sentry_eligibility',
        'agent_commands.beeline_commit_delegated_order',
        'agent_commands.diagnostic_command_state',
        'memberships.corner_owed_member_update',
        'identities.corner_owed_handle_update',
        'agent_commands.corner_owed_opening_insert',
        'agent_commands.corner_follows_opening_insert',
        'work_item_entries.work_note_changed',
      ]));

      const activationDrops = splitMigrationStatements(AGENT_COMMAND_SCHEMA)
        .filter((sql) => /^DROP\s+TRIGGER\s+IF\s+EXISTS\s+beeline_activation_source\s+ON\b/i.test(
          sql.replace(/^(?:\s*--[^\n]*\n)*/, '').trim(),
        ));
      expect(activationDrops).toHaveLength(13);
      for (const statement of activationDrops) {
        await expect(alreadyNoOp(db, statement), statement).resolves.toBe(true);
      }

      const roomsTriggerOids = async () => {
        const { rows } = await db.query<{ tgname: string; oid: string }>(
          `SELECT tgname, oid::text AS oid FROM pg_trigger
            WHERE tgrelid = 'rooms'::regclass AND NOT tgisinternal ORDER BY tgname`,
        );
        return Object.fromEntries(rows.map((row) => [row.tgname, row.oid]));
      };
      const beforeOids = await roomsTriggerOids();
      expect(beforeOids).toMatchObject({
        rooms_refuse_locked_archive: expect.any(String),
        room_close_needs_you_marks: expect.any(String),
        beeline_sentry_eligibility: expect.any(String),
      });

      await new AuthStore(db).migrate();
      const releaseDdl: string[] = [];
      const wrap = (target: { query: typeof db.query }) => {
        const original = target.query.bind(target);
        target.query = async (sql, values) => {
          const clean = sql.replace(/^(?:\s*--[^\n]*\n)*/, '').trim();
          if (/^(?:ALTER TABLE|LOCK TABLE|DROP (?:INDEX|TRIGGER)|CREATE (?:OR REPLACE |UNIQUE |CONSTRAINT )?(?:INDEX|TRIGGER))\b/i.test(clean))
            releaseDdl.push(clean);
          return original(sql, values);
        };
      };
      wrap(db);
      const originalTransaction = db.transaction.bind(db);
      db.transaction = (work) => originalTransaction((tx) => {
        wrap(tx);
        return work(tx);
      });

      await migrate(db, { deferData: true });
      await new AuthStore(db).migrate();
      await migrateData(db);
      expect(releaseDdl).toEqual([]);
      const afterOids = await roomsTriggerOids();
      expect(afterOids.rooms_refuse_locked_archive).toBe(beforeOids.rooms_refuse_locked_archive);
      expect(afterOids.room_close_needs_you_marks).toBe(beforeOids.room_close_needs_you_marks);
      expect(afterOids.beeline_sentry_eligibility).toBe(beforeOids.beeline_sentry_eligibility);
    } finally {
      await db.close();
    }
  }, 60_000);

  it('detects OLD/NEW swaps, WHEN predicate edits, and CONSTRAINT trigger option changes', async () => {
    const roomsDrop = 'DROP TRIGGER IF EXISTS rooms_refuse_locked_archive ON rooms;';
    const roomsStored = 'CREATE TRIGGER rooms_refuse_locked_archive BEFORE UPDATE OF archived_at ON public.rooms FOR EACH ROW WHEN (((old.archived_at IS NULL) AND (new.archived_at IS NOT NULL))) EXECUTE FUNCTION refuse_locked_corner_archive()';
    const roomsQuery = vi.fn(async () => ({ rows: [{ definition: roomsStored }] }));
    await expect(triggerAlreadyCurrent({ query: roomsQuery }, roomsDrop,
      'CREATE TRIGGER rooms_refuse_locked_archive BEFORE UPDATE OF archived_at ON rooms FOR EACH ROW WHEN (OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL) EXECUTE FUNCTION refuse_locked_corner_archive();')).resolves.toBe(true);
    await expect(triggerAlreadyCurrent({ query: roomsQuery }, roomsDrop,
      'CREATE TRIGGER rooms_refuse_locked_archive BEFORE UPDATE OF archived_at ON rooms FOR EACH ROW WHEN (NEW.archived_at IS NULL AND OLD.archived_at IS NOT NULL) EXECUTE FUNCTION refuse_locked_corner_archive();')).resolves.toBe(false);
    await expect(triggerAlreadyCurrent({ query: roomsQuery }, roomsDrop,
      'CREATE TRIGGER rooms_refuse_locked_archive BEFORE UPDATE OF archived_at ON rooms FOR EACH ROW WHEN (OLD.archived_at IS NULL OR NEW.archived_at IS NOT NULL) EXECUTE FUNCTION refuse_locked_corner_archive();')).resolves.toBe(false);

    const constraintDrop = 'DROP TRIGGER IF EXISTS beeline_commit_delegated_order ON agent_commands;';
    const constraintStored = 'CREATE CONSTRAINT TRIGGER beeline_commit_delegated_order AFTER INSERT ON public.agent_commands DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION beeline_commit_delegated_order()';
    const constraintQuery = vi.fn(async () => ({ rows: [{ definition: constraintStored }] }));
    await expect(triggerAlreadyCurrent({ query: constraintQuery }, constraintDrop,
      'CREATE CONSTRAINT TRIGGER beeline_commit_delegated_order AFTER INSERT ON agent_commands DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION beeline_commit_delegated_order();')).resolves.toBe(true);
    await expect(triggerAlreadyCurrent({ query: constraintQuery }, constraintDrop,
      'CREATE CONSTRAINT TRIGGER beeline_commit_delegated_order AFTER INSERT ON agent_commands DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION beeline_commit_delegated_order();')).resolves.toBe(false);
    await expect(triggerAlreadyCurrent({ query: constraintQuery }, constraintDrop,
      'CREATE TRIGGER beeline_commit_delegated_order AFTER INSERT ON agent_commands FOR EACH ROW EXECUTE FUNCTION beeline_commit_delegated_order();')).resolves.toBe(false);

    const inDrop = 'DROP TRIGGER IF EXISTS corner_owed_opening_insert ON agent_commands;';
    const inStored = "CREATE TRIGGER corner_owed_opening_insert AFTER INSERT ON public.agent_commands FOR EACH ROW WHEN ((new.reason = ANY (ARRAY['corner_objective'::text, 'human_tag'::text]))) EXECUTE FUNCTION corner_owed_opening_inserted()";
    const inQuery = vi.fn(async () => ({ rows: [{ definition: inStored }] }));
    await expect(triggerAlreadyCurrent({ query: inQuery }, inDrop,
      "CREATE TRIGGER corner_owed_opening_insert AFTER INSERT ON agent_commands FOR EACH ROW WHEN (NEW.reason IN ('corner_objective','human_tag')) EXECUTE FUNCTION corner_owed_opening_inserted();")).resolves.toBe(true);
    await expect(triggerAlreadyCurrent({ query: inQuery }, inDrop,
      "CREATE TRIGGER corner_owed_opening_insert AFTER INSERT ON agent_commands FOR EACH ROW WHEN (NEW.reason IN ('corner_objective')) EXECUTE FUNCTION corner_owed_opening_inserted();")).resolves.toBe(false);

    expect(normalizeTriggerDefinition(
      'CREATE TRIGGER t AFTER UPDATE ON x FOR EACH ROW WHEN (ROW(OLD.a, OLD.b) IS DISTINCT FROM ROW(NEW.a, NEW.b)) EXECUTE FUNCTION f();',
    )).toBe(normalizeTriggerDefinition(
      'CREATE TRIGGER t AFTER UPDATE ON public.x FOR EACH ROW WHEN (((old.a IS DISTINCT FROM new.a) OR (old.b IS DISTINCT FROM new.b))) EXECUTE FUNCTION f()',
    ));
    expect(normalizeTriggerDefinition(
      "CREATE TRIGGER t AFTER INSERT ON x FOR EACH ROW WHEN (NEW.kind != 'note') EXECUTE FUNCTION f();",
    )).toBe(normalizeTriggerDefinition(
      "CREATE TRIGGER t AFTER INSERT ON public.x FOR EACH ROW WHEN ((new.kind <> 'note'::text)) EXECUTE FUNCTION f()",
    ));
    expect(normalizeTriggerDefinition(
      'CREATE TRIGGER t AFTER UPDATE ON x FOR EACH ROW WHEN ((OLD.a = 1 OR OLD.b = 2) AND NEW.c = 3) EXECUTE FUNCTION f();',
    )).not.toBe(normalizeTriggerDefinition(
      'CREATE TRIGGER t AFTER UPDATE ON x FOR EACH ROW WHEN (OLD.a = 1 OR (OLD.b = 2 AND NEW.c = 3)) EXECUTE FUNCTION f();',
    ));
  });

  it('preserves explicit literal type cast changes in real PostgreSQL catalogs', async () => {
    const db = new PgliteDatabase();
    try {
      await db.query(`
        CREATE TABLE cast_check (amount numeric, fired boolean NOT NULL DEFAULT false);
        CREATE FUNCTION mark_cast_check() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN NEW.fired := true; RETURN NEW; END $$;
      `);
      const drop = 'DROP TRIGGER IF EXISTS cast_check_amount ON cast_check;';
      const numericCreate = "CREATE TRIGGER cast_check_amount BEFORE INSERT ON cast_check FOR EACH ROW WHEN (NEW.amount = '16777217'::numeric) EXECUTE FUNCTION mark_cast_check();";
      const realCreate = "CREATE TRIGGER cast_check_amount BEFORE INSERT ON cast_check FOR EACH ROW WHEN (NEW.amount = '16777217'::real) EXECUTE FUNCTION mark_cast_check();";
      await db.query(numericCreate);

      expect((await db.query<{ fired: boolean }>('INSERT INTO cast_check(amount) VALUES (16777217) RETURNING fired')).rows)
        .toEqual([{ fired: true }]);
      await expect(triggerAlreadyCurrent(db, drop, numericCreate)).resolves.toBe(true);
      await expect(triggerAlreadyCurrent(db, drop, realCreate)).resolves.toBe(false);

      await db.query(drop);
      await db.query(realCreate);
      expect((await db.query<{ fired: boolean }>('INSERT INTO cast_check(amount) VALUES (16777217) RETURNING fired')).rows)
        .toEqual([{ fired: false }]);
      await expect(triggerAlreadyCurrent(db, drop, numericCreate)).resolves.toBe(false);
    } finally {
      await db.close();
    }
  });

  it.skipIf(!postgresUrl)('completes release migration while readers and writers hold locks on serving tables', async () => {
    const schema = `rooms_trigger_lock_${randomUUID().replaceAll('-', '')}`;
    const admin = new Pool({ connectionString: postgresUrl, max: 1 });
    const holder = await admin.connect();
    const database = new PostgresDatabase('', 1, { mode: 'migration', pool: new Pool({
      connectionString: postgresUrl, max: 1,
      options: `-c search_path=${schema},public -c lock_timeout=30ms`,
    }) });
    const checker = new Pool({
      connectionString: postgresUrl, max: 1,
      options: `-c search_path=${schema},public -c lock_timeout=30ms`,
    });
    const findPair = (sql: string, triggerName: string) => {
      const pair = extractTriggerPairs(sql).find(({ drop }) =>
        new RegExp(`DROP\\s+TRIGGER\\s+IF\\s+EXISTS\\s+${triggerName}\\s+ON\\s+rooms\\b`, 'i').test(drop));
      expect(pair, triggerName).toBeDefined();
      return pair!;
    };
    const roomsPairs = [
      findPair(DATABASE_SCHEMA_CORNER_FACTS, 'rooms_refuse_locked_archive'),
      findPair(needsYouMarksSchema(), 'room_close_needs_you_marks'),
      findPair(SENTRY_WAKE_SOURCE_SCHEMA, 'beeline_sentry_eligibility'),
    ];
    const retiredDrop = splitMigrationStatements(AGENT_COMMAND_SCHEMA).find((sql) =>
      /^DROP\s+TRIGGER\s+IF\s+EXISTS\s+beeline_activation_source\s+ON\s+rooms\b/i.test(
        sql.replace(/^(?:\s*--[^\n]*\n)*/, '').trim(),
      ));
    expect(retiredDrop).toBeDefined();
    try {
      await holder.query(`CREATE SCHEMA ${schema}`);
      await migrate(database);
      await new AuthStore(database).migrate();
      const beforeOids = (await database.query<{ tgname: string; oid: string }>(
        `SELECT tgname, oid::text AS oid FROM pg_trigger
          WHERE tgrelid = 'rooms'::regclass AND NOT tgisinternal ORDER BY tgname`,
      )).rows;
      const tables = ['rooms', 'memberships', 'identities', 'agents', 'agent_turns', 'agent_commands',
        'beeline_github_installations', 'beeline_bind_tickets'];
      await holder.query('BEGIN');
      for (const table of tables) {
        await holder.query(`SELECT 1 FROM ${schema}.${table} LIMIT 1`);
        await holder.query(`LOCK TABLE ${schema}.${table} IN ROW EXCLUSIVE MODE`);
      }
      // Confirm the concurrent AccessShareLock rejects an unskipped DROP TRIGGER with 55P03.
      await expect(checker.query(roomsPairs[0]!.drop)).rejects.toMatchObject({ code: '55P03' });
      await checker.query('BEGIN');
      for (const { drop, create } of roomsPairs) {
        await expect(triggerAlreadyCurrent(checker, drop, create)).resolves.toBe(true);
      }
      await expect(alreadyNoOp(checker, retiredDrop!)).resolves.toBe(true);
      expect((await checker.query(`SELECT mode FROM pg_locks
        WHERE pid = pg_backend_pid() AND relation = 'rooms'::regclass`)).rows).toEqual([]);
      await checker.query('COMMIT');
      // A full re-migration succeeds while the concurrent reader still holds AccessShareLock on rooms.
      await migrate(database, { deferData: true });
      await new AuthStore(database).migrate();
      await migrateData(database);
      expect((await checker.query(
        "SELECT conname FROM pg_constraint WHERE connamespace=$1::regnamespace AND contype IN ('f','c') AND NOT convalidated",
        [schema])).rows).toEqual([]);
      const afterOids = (await database.query<{ tgname: string; oid: string }>(
        `SELECT tgname, oid::text AS oid FROM pg_trigger
          WHERE tgrelid = 'rooms'::regclass AND NOT tgisinternal ORDER BY tgname`,
      )).rows;
      expect(afterOids).toEqual(beforeOids);
    } finally {
      await checker.query('ROLLBACK').catch(() => undefined);
      await holder.query('ROLLBACK').catch(() => undefined);
      await checker.end();
      await database.close();
      await holder.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      holder.release();
      await admin.end();
    }
  }, 60_000);
});

describe('already-done drops and nullability', () => {
  it('reads back only drops and NOT NULL changes', () => {
    expect(noOpCheck('-- why\nALTER TABLE messages DROP COLUMN IF EXISTS mention_ids;'))
      .toEqual({ kind: 'alter', relation: 'messages', clauses: [{ kind: 'drop-column', name: 'mention_ids' }] });
    expect(noOpCheck('ALTER TABLE t DROP CONSTRAINT IF EXISTS c, ALTER COLUMN a DROP NOT NULL')).toEqual({
      kind: 'alter', relation: 't',
      clauses: [{ kind: 'drop-constraint', name: 'c' }, { kind: 'not-null', name: 'a', notNull: false }],
    });
    expect(noOpCheck('DROP TABLE IF EXISTS old_rows')).toEqual({ kind: 'drop-relation', relation: 'old_rows' });
    expect(noOpCheck('ALTER TABLE t DROP CONSTRAINT IF EXISTS c, ADD CONSTRAINT c CHECK (a > 0)')).toBeNull();
    expect(noOpCheck('ALTER TABLE t ALTER COLUMN a SET DEFAULT now()')).toEqual({
      kind: 'alter', relation: 't', clauses: [{ kind: 'default', name: 'a', expr: 'now()' }],
    });
    expect(noOpCheck('ALTER TABLE t DROP COLUMN a')).toBeNull();
  });

  it('skips only when there is nothing left to drop or change', async () => {
    const catalog = (present: boolean, attribute: Record<string, unknown>[], constraint: Record<string, unknown>[] = []) =>
      vi.fn(async (sql: string) => ({
        rows: sql.includes('to_regclass($1) IS NOT NULL AS present') ? [{ present }]
          : sql.includes('pg_constraint') ? constraint : sql.includes('pg_trigger') ? attribute : attribute,
      }));
    await expect(alreadyNoOp({ query: catalog(true, []) }, 'ALTER TABLE messages DROP COLUMN IF EXISTS mention_ids')).resolves.toBe(true);
    await expect(alreadyNoOp({ query: catalog(true, [{ attnotnull: false }]) }, 'ALTER TABLE messages DROP COLUMN IF EXISTS mention_ids')).resolves.toBe(false);
    await expect(alreadyNoOp({ query: catalog(true, [{ attnotnull: false }]) }, 'ALTER TABLE t ALTER COLUMN a DROP NOT NULL')).resolves.toBe(true);
    await expect(alreadyNoOp({ query: catalog(true, [{ attnotnull: true }]) }, 'ALTER TABLE t ALTER COLUMN a DROP NOT NULL')).resolves.toBe(false);
    await expect(alreadyNoOp({ query: catalog(true, [], [{ one: 1 }]) }, 'ALTER TABLE t DROP CONSTRAINT IF EXISTS c')).resolves.toBe(false);
    await expect(alreadyNoOp({ query: catalog(false, []) }, 'DROP TABLE IF EXISTS old_rows')).resolves.toBe(true);
    await expect(alreadyNoOp({ query: catalog(true, []) }, 'DROP TABLE IF EXISTS old_rows')).resolves.toBe(false);
    await expect(alreadyNoOp({ query: catalog(false, []) }, 'ALTER TABLE t DROP COLUMN IF EXISTS a')).resolves.toBe(false);
    await expect(alreadyNoOp({ query: catalog(true, []) }, 'DROP TRIGGER IF EXISTS x ON messages')).resolves.toBe(true);
    await expect(alreadyNoOp({ query: catalog(true, [{ one: 1 }]) }, 'DROP TRIGGER IF EXISTS x ON messages')).resolves.toBe(false);
  });
});

describe('already-current column defaults', () => {
  it('normalizes', () => {
    expect(normalizeDefault("'public'::text")).toBe(normalizeDefault("'public'"));
    expect(normalizeDefault('now()')).toBe(normalizeDefault('now()'));
    expect(normalizeDefault("'Public Room'::text")).not.toBe(normalizeDefault("'publicroom'"));
    expect(normalizeDefault("'live'::text")).not.toBe(normalizeDefault("'public'"));
  });
  it('compares JSONB defaults by value while preserving string contents', async () => {
    const db = new PgliteDatabase();
    const desired = `ALTER TABLE agents ALTER COLUMN access_policy SET DEFAULT '{"groups":["Room A"],"type":"everyone"}'::jsonb`;
    try {
      await db.query('CREATE TABLE agents(access_policy jsonb)');
      for (const [type, group, current] of [
        ['everyone', 'Room A', true], ['EVERYONE', 'Room A', false], ['everyone', 'RoomA', false],
      ] as const) {
        await db.query(`ALTER TABLE agents ALTER COLUMN access_policy SET DEFAULT '{"groups":["${group}"], "type":"${type}"}'::jsonb`);
        expect(await alreadyNoOp(db, desired)).toBe(current);
      }
    } finally {
      await db.close();
    }
  });
  it('skips only identical defaults', async () => {
    const sql = "ALTER TABLE rooms ALTER COLUMN visibility SET DEFAULT 'public';";
    expect(noOpCheck(sql)).toEqual({ kind:'alter', relation:'rooms', clauses:[{kind:'default',name:'visibility',expr:"'public'"}] });
    const q = (expr: string|null) => vi.fn(async (s: string) => ({ rows: s.includes('present') ? [{present:true}] : expr===null ? [] : [{expr}] }));
    await expect(alreadyNoOp({ query: q("'public'::text") }, sql)).resolves.toBe(true);
    await expect(alreadyNoOp({ query: q("'private'::text") }, sql)).resolves.toBe(false);
    await expect(alreadyNoOp({ query: q(null) }, sql)).resolves.toBe(false);
  });
});

it.skipIf(!postgresUrl)('installs the fresh catalog and repairs archived skills on the next startup', async () => {
  const target = new URL(postgresUrl!);
  const name = 'migration_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: postgresUrl });
  target.pathname = '/' + name;
  const db = new PostgresDatabase(target.href, 2);
  const workspace = randomUUID(), room = randomUUID(), skill = randomUUID();
  try {
    await admin.query('CREATE DATABASE ' + name);
    for (const fresh of [true, false]) {
      await migrate(db);
      const constraints = await db.query<{ conname: string; convalidated: boolean }>(
        `SELECT conname, convalidated FROM pg_constraint
         WHERE connamespace='public'::regnamespace AND contype IN ('c','f')`);
      expect(constraints.rows.filter(row => !row.convalidated)).toEqual([]);
      expect(constraints.rows.map(row => row.conname)).toEqual(expect.arrayContaining([
        'workspace_skills_state_check', 'institutional_memory_items_state_check',
      ]));
      for (const relation of ['helper_read_windows', 'corner_merge_holds', 'beeline_agent_connect_grants',
        'corner_merge_holds_active_setter', 'corner_merge_holds_agent']) {
        expect((await db.query('SELECT to_regclass($1)::text AS name', [relation])).rows).toEqual([{ name: relation }]);
      }
      expect((await db.query(`SELECT 1 FROM pg_trigger WHERE tgrelid='memberships'::regclass
        AND tgname='guard_corner_membership' AND tgenabled='O'`)).rowCount).toBe(1);
      for (const client of PREREGISTERED_MCP_CLIENTS) {
        expect((await db.query('SELECT redirects FROM rooms_mcp_clients WHERE id=$1 AND preregistered',
          [client.id])).rows).toEqual([{ redirects: client.redirects }]);
      }
      expect((await db.query("SELECT name FROM workflow_backfills WHERE name IN ('one-system-thread-v1', 'owner-approved-grant-restore-v1', 'webhook-retention-v1')")).rows).toEqual([]);
      if (fresh) {
        await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Upgrade')", [workspace]);
        await db.query("INSERT INTO rooms(id,workspace_id,name) VALUES($1,$2,'Source')", [room, workspace]);
        await db.query(`INSERT INTO workspace_skills
          (id,workspace_id,source_room_id,slug,description,state,current_version,revision,repository,target_commit)
          VALUES($1,$2,$3,'upgrade','Upgrade','archived',1,1,'repo','commit')`, [skill, workspace, room]);
      }
    }
    expect((await db.query('SELECT state FROM workspace_skills WHERE id=$1', [skill])).rows).toEqual([{ state: 'stale' }]);
  } finally {
    await db.close();
    try { await admin.query('DROP DATABASE IF EXISTS ' + name); } finally { await admin.end(); }
  }
}, 120_000);

it.each([
  ["CHECK (level IN ('OFF','on'))", "CHECK (level IN ('off','on'))", true],
  ['CHECK (amount BETWEEN 1 AND 9)', 'CHECK (amount BETWEEN 1 AND 8)', true],
  ['FOREIGN KEY (owner) REFERENCES people(id)', 'FOREIGN KEY (agent) REFERENCES people(id)', true],
  ['FOREIGN KEY (owner) REFERENCES people(id) ON DELETE CASCADE', 'FOREIGN KEY (owner) REFERENCES people(id) ON DELETE SET NULL', true],
  ['CHECK (amount > 1)', 'CHECK (amount > 1)', false],
] as const)('upgrades installed constraint %s to %s (validated %s)', async (definition, target, convalidated) => {
  const db = { query: async () => ({ rows: [{ definition, convalidated }] }) };
  expect(await constraintAlreadyCurrent(db, 'ALTER TABLE t DROP CONSTRAINT IF EXISTS c',
    'ALTER TABLE t ADD CONSTRAINT c ' + target)).toBe(false);
});
