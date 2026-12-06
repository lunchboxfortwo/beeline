import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveCorner, createCornerFacts } from './corner-lifecycle.js';
import { migrate, PostgresDatabase } from './database.js';
import { LiveHub } from './live.js';
import { PhoneService } from './phone-service.js';

const url = process.env.BEELINE_COMMAND_TEST_POSTGRES_URL;
if (url && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname))
  throw new Error('Thread approval race proofs require isolated loopback PostgreSQL');
const owner = 'c'.repeat(64), agent = 'd'.repeat(64);
const workspace = '55555555-5555-4555-8555-555555555501';
const room = '66666666-6666-4666-8666-666666666601';

describe.skipIf(!url)('"This thread" decision racing the thread close', () => {
  const databaseName = `thread_grant_race_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: url, max: 1 });
  const isolatedUrl = new URL(url ?? 'postgresql://localhost/postgres');
  isolatedUrl.pathname = `/${databaseName}`;
  const pool = new Pool({ connectionString: isolatedUrl.toString(), options: '-c statement_timeout=8000', max: 6 });
  const database = new PostgresDatabase('', 6, { pool });
  const phone = () => new PhoneService(database, 'https://synthetic.invalid', undefined, undefined, new LiveHub());

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${databaseName}`);
    await migrate(database);
    await database.query(`INSERT INTO identities(id,kind,name) VALUES($1,'human','Owner'),($2,'agent','Helper')`, [owner, agent]);
    await database.query(`INSERT INTO workspaces(id,name) VALUES($1,'Race proof')`, [workspace]);
    await database.query(`INSERT INTO agents(agent_id,owner_id,machine_id) VALUES($1,$2,'machine')`, [agent, owner]);
    await database.query(`INSERT INTO rooms(id,workspace_id,created_by,name) VALUES($1,$2,$3,'Room')`, [room, workspace, owner]);
    await database.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role)
      VALUES($1,NULL,$2,'owner'),($1,NULL,$3,'member'),($1,$4,$2,'owner'),($1,$4,$3,'member')`, [workspace, owner, agent, room]);
  }, 120_000);

  afterAll(async () => {
    await database.close();
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.end();
  });

  async function pendingThreadAsk() {
    const thread = randomUUID(), grant = randomUUID();
    await database.query(`INSERT INTO rooms(id,workspace_id,parent_id,created_by,name) VALUES($1,$2,$3,$4,'smoke')`,
      [thread, workspace, room, agent]);
    await createCornerFacts(database, thread);
    await database.query(`INSERT INTO agent_grants(id,agent_id,workspace_id,kind,target,reason,requested_by,room_id,status,machine_id)
      VALUES($1,$2,$3,'command','python3 smoke.py','smoke test',$4,$5,'pending','machine')`, [grant, agent, workspace, owner, thread]);
    // The card offered the choice, naming the machine, as the request path writes it.
    await database.query(`INSERT INTO messages(id,room_id,author_id,text,card_type,card) VALUES($1,$2,$3,'card','grant-request',$4::jsonb)`,
      [randomUUID().replaceAll('-', '').padEnd(64, '0'), thread, agent,
        JSON.stringify({ grants: [{ grantId: grant, kind: 'command', status: 'pending', thread: 'smoke', machine: 'squire' }] })]);
    return { thread, grant };
  }

  it('refuses the decision when the close holds the lifecycle lock first and commits while the decision waits', async () => {
    const { thread, grant } = await pendingThreadAsk();
    const closer = await pool.connect();
    try {
      await closer.query('BEGIN');
      await closer.query('SELECT corner_id FROM corner_facts WHERE corner_id=$1 FOR UPDATE', [thread]);
      const decision = phone().execute('decideAgentGrant', { grantId: grant, decision: 'thread' }, owner);
      // Let the decision reach the lock and wait on it.
      for (let i = 0; i < 50; i++) {
        const waiting = await database.query<{ count: number }>(
          `SELECT count(*)::int count FROM pg_stat_activity WHERE datname=$1 AND wait_event_type='Lock'`, [databaseName]);
        if (waiting.rows[0]!.count > 0) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      await closer.query('UPDATE rooms SET archived_at=now() WHERE id=$1', [thread]);
      await closer.query('COMMIT');
      await expect(decision).rejects.toThrow('this thread is closed');
    } finally {
      closer.release();
    }
    expect((await database.query('SELECT status,scope FROM agent_grants WHERE id=$1', [grant])).rows)
      .toEqual([{ status: 'pending', scope: 'exact' }]);
  });

  it('revokes an approval recorded just before the close', async () => {
    const { thread, grant } = await pendingThreadAsk();
    await phone().execute('decideAgentGrant', { grantId: grant, decision: 'thread' }, owner);
    expect((await database.query('SELECT status,scope FROM agent_grants WHERE id=$1', [grant])).rows)
      .toEqual([{ status: 'approved', scope: 'thread' }]);
    await archiveCorner(database, thread);
    expect((await database.query('SELECT status FROM agent_grants WHERE id=$1', [grant])).rows)
      .toEqual([{ status: 'revoked' }]);
  });
});
