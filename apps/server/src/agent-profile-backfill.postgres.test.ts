import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { migrate, PostgresDatabase } from './database.js';
import { migrateAgentProfiles } from './migrations/agent-profiles.js';

const postgresUrl = process.env.BEELINE_MIGRATION_LOCK_TEST_POSTGRES_URL;
if (postgresUrl && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(postgresUrl).hostname))
  throw new Error('profile migration proof requires isolated loopback PostgreSQL');

it.skipIf(!postgresUrl)('R1 finishes a production-sized profile mention migration and leaves completed rows alone', async () => {
  const schema = `profile_backfill_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: postgresUrl, max: 1 });
  const options = `-c search_path=${schema},public -c jit=off`;
  const setup = new PostgresDatabase('', 1, { mode: 'migration', pool: new Pool({
    connectionString: postgresUrl, max: 1, options,
  }) });
  const migration = new PostgresDatabase('', 1, { mode: 'migration', pool: new Pool({
    connectionString: postgresUrl, max: 1, options: `${options} -c statement_timeout=2s -c lock_timeout=1s`,
  }) });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(setup);
    await setup.query(`INSERT INTO identities(id,kind,name,handle) VALUES
      (repeat('a',64),'human','Owner','owner'),
      (repeat('b',64),'agent','First','older'),
      (repeat('c',64),'agent','Second','next'),
      (repeat('d',64),'agent','Third','previous-third'),
      (repeat('e',64),'agent','Fourth','previous-fourth'),
      (repeat('f',64),'agent','Fifth','previous-fifth'),
      (repeat('0',64),'agent','Sixth','previous-sixth');
      INSERT INTO workspaces(id,name) SELECT md5('workspace-'||n)::uuid, 'Test '||n FROM generate_series(1,24) n;
      INSERT INTO rooms(id,workspace_id,name,created_by)
      SELECT md5('room-'||n)::uuid,md5('workspace-'||least(n,24))::uuid,'Room '||n,repeat('a',64)
      FROM generate_series(1,2995) n;
      INSERT INTO workspace_handles(workspace_id,identity_id,handle)
      SELECT id, repeat('b',64), 'next' FROM workspaces
      UNION ALL
      SELECT id, repeat('c',64), 'final' FROM workspaces
      UNION ALL
      SELECT md5('workspace-24')::uuid, repeat(agent,64), handle
      FROM (VALUES ('d','third'),('e','fourth'),('f','fifth'),('0','sixth')) handles(agent,handle);
      INSERT INTO workflow_backfills(name) VALUES
      ('current-agent-profile-mentions-v1:'||md5('workspace-1')::uuid),
      ('current-agent-profile-mentions-v1:'||md5('workspace-2')::uuid);
      DELETE FROM workflow_backfills WHERE name='current-agent-profiles-v1';`);
    // Seed with live-table schema and indexes. Suppress unrelated fanout while loading the fixture.
    await setup.transaction(async tx => {
      await tx.query(`SET LOCAL session_replication_role=replica`);
      await tx.query(`INSERT INTO messages(id,room_id,author_id,text)
        SELECT 'seed-'||lpad(n::text,7,'0'), md5('room-'||(24+n%2972))::uuid, repeat('a',64),
          (CASE WHEN n%12000=0 THEN '@Older, @Next; @older-extra x@older.test. ' ELSE '' END)
          || (SELECT string_agg(md5(n||':'||part), ' ') FROM generate_series(1,26) part)
        FROM generate_series(1,955314) n;
        INSERT INTO messages(id,room_id,author_id,text)
        SELECT 'completed-'||n,md5('room-'||n)::uuid,repeat('a',64),'@next and @final'
        FROM generate_series(1,2) n;
        INSERT INTO messages(id,room_id,author_id,text)
        SELECT 'small-'||n,md5('room-'||(3+n%21))::uuid,repeat('a',64),'@older and @next'
        FROM generate_series(1,869) n`);
    });
    await setup.query('ANALYZE messages');

    const results = () => setup.query(`SELECT
      count(*) FILTER (WHERE text LIKE '@next, @final; @older-extra x@older.test.%')::int AS large_rewritten,
      count(*) FILTER (WHERE text='@next and @final')::int AS small_or_completed,
      count(*) FILTER (WHERE id LIKE 'completed-%' AND version=0)::int AS completed_untouched,
      sum(version)::int AS total_version
      FROM messages`);
    const started = performance.now();
    await migrateAgentProfiles(migration);
    const first = await results();
    expect(first.rows).toEqual([{
      large_rewritten: 79, small_or_completed: 871, completed_untouched: 2, total_version: 948,
    }]);
    await migrateAgentProfiles(migration);
    expect((await results()).rows).toEqual(first.rows);
    const slowest = Math.max(...migration.queryProfiles().top.map(query => query.maxMs));
    expect(slowest).toBeLessThan(2_000);
    console.log(`R1 profile mention migration and checks: ${Math.round(performance.now() - started)} ms. Slowest profiled statement: ${Math.round(slowest)} ms.`);
  } finally {
    await migration.close();
    await setup.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
}, 360_000);

it.skipIf(!postgresUrl)('TB-1 resumes a trace backfill using the full composite key', async () => {
  const schema = `trace_backfill_${randomUUID().replaceAll('-', '')}`;
  const options = `-c search_path=${schema},public -c jit=off`;
  const roomId = '00000000-0000-0000-0000-000000000001';
  const admin = new Pool({ connectionString: postgresUrl, max: 1 });
  const setup = new PostgresDatabase('', 1, { mode: 'migration', pool: new Pool({
    connectionString: postgresUrl, max: 1, options,
  }) });
  const migrationPool = new Pool({
    connectionString: postgresUrl, max: 1, options: `${options} -c statement_timeout=2s -c lock_timeout=1s`,
  });
  const migration = new PostgresDatabase('', 1, { mode: 'migration', pool: migrationPool });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(setup);
    await setup.query(`INSERT INTO identities(id,kind,name,handle) VALUES
      (repeat('a',64),'human','Owner','owner'),
      (repeat('0',64),'agent','First','older'),
      (repeat('1',64),'agent','Second','next');
      INSERT INTO workspaces(id,name)
      SELECT md5('workspace-'||n)::uuid, 'Workspace '||n FROM generate_series(1,24) n;
      INSERT INTO rooms(id,workspace_id,name,created_by)
      SELECT CASE WHEN n=1 THEN '${roomId}'::uuid ELSE md5('room-'||n)::uuid END,
        md5('workspace-'||(1+(n-1)%24))::uuid, 'Room '||n, repeat('a',64)
      FROM generate_series(1,2995) n;
      INSERT INTO workspace_handles(workspace_id,identity_id,handle) VALUES
      (md5('workspace-1')::uuid,repeat('0',64),'next'),
      (md5('workspace-1')::uuid,repeat('1',64),'final');
      INSERT INTO agent_turn_traces(room_id,request_id,agent_id,outcome,trace)
      SELECT room.id, 'request-'||lpad((n/2)::text,4,'0'), repeat((n%2)::text,64), 'complete',
        jsonb_build_object('detail', (
          SELECT string_agg(md5(n||':'||part), ' ')
          FROM generate_series(1,CASE WHEN room.id='${roomId}' THEN 55 ELSE 29 END) part
        ), 'message', CASE
          WHEN room.id<>'${roomId}' THEN 'No mention'
          WHEN n<=501 THEN '@next and @final'
          WHEN n<=1001 THEN '@older and @next'
          ELSE 'No mention'
        END)
      FROM rooms room CROSS JOIN LATERAL generate_series(1,CASE WHEN room.id='${roomId}' THEN 1100 ELSE 782 END) n
      WHERE room.name IN (SELECT 'Room '||n FROM generate_series(1,36) n);
      CLUSTER agent_turn_traces USING agent_turn_traces_pkey;
      -- Overestimate room cardinality to reproduce the planner's room-only scan.
      ALTER TABLE agent_turn_traces ALTER COLUMN room_id SET (n_distinct = -0.95);
      ANALYZE rooms;
      ANALYZE agent_turn_traces;
      DELETE FROM workflow_backfills WHERE name='current-agent-profiles-v1';
      DELETE FROM agent_profile_mention_progress;
      SELECT beeline_plan_agent_mention_backfill();
      UPDATE agent_profile_mention_progress SET target='agent_turn_traces',
        cursor=ARRAY['${roomId}','request-0250',repeat('1',64)];`);

    const client = await migrationPool.connect();
    const plans: string[] = [];
    try {
      client.on('notice', notice => plans.push(notice.message));
      await client.query(`LOAD 'auto_explain';
        SET auto_explain.log_min_duration=0;
        SET auto_explain.log_nested_statements=on;
        SET auto_explain.log_level=notice;`);
      await client.query('SELECT 1 WHERE beeline_rewrite_agent_mention_batch()');
    } finally {
      client.release(true);
    }
    const candidates = plans.find(plan => plan.includes('CTE candidates'))?.split('CTE candidates')[1]?.split('CTE changes')[0];
    expect(candidates).toMatch(/Index Cond: .*room_id = \w+\.room_id.*request_id = \w+\.request_id.*agent_id = \w+\.agent_id/);
    expect((await setup.query('SELECT cursor FROM agent_profile_mention_progress')).rows).toEqual([
      { cursor: [roomId, 'request-0300', '1'.repeat(64)] },
    ]);

    await migrateAgentProfiles(migration);
    expect((await setup.query('SELECT target,cursor FROM agent_profile_mention_progress')).rows)
      .toEqual([{ target: null, cursor: null }]);
    expect((await setup.query(`SELECT trace->>'message' AS message,count(*)::int FROM agent_turn_traces
      WHERE room_id=$1 GROUP BY 1 ORDER BY 1`, [roomId])).rows)
      .toEqual([{ message: '@next and @final', count: 1001 }, { message: 'No mention', count: 99 }]);
  } finally {
    await migration.close();
    await setup.close();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
}, 120_000);
