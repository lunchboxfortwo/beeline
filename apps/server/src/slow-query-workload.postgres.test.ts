import { randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { SYSTEM_IDENTITY_ID } from '@beeline/api-contract/system-identity';
import { migrate, PostgresDatabase, type SqlDatabase } from './database.js';
import { cornerIdleSql, currentIdleReportSql } from './corner-idle.js';
import { needsYouItems } from './needs-you.js';
import { CornerAccessDatabase } from './corner-access-database.js';
import { LiveHub } from './live.js';
import { announceAgentLifecycle } from './connection-presence.js';
import { ensureSystemIdentity } from './system-line.js';

const url = process.env.BEELINE_COMMAND_TEST_POSTGRES_URL;
if (url && !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname))
  throw new Error('Slow-query proofs require isolated loopback PostgreSQL');
const workspace = '11111111-1111-4111-8111-111111111111';
const room = '22222222-2222-4222-8222-000000000000';
const corner = '22222222-2222-4222-8222-000000000001';
const archived = '22222222-2222-4222-8222-000000001000';
const human = '1'.repeat(64), agent = '2'.repeat(64);

type Plan = { 'Execution Time': number; 'Planning Time': number; Plan: PlanNode;
  Triggers?: { 'Trigger Name': string; Time: number }[] };
type PlanNode = { 'Relation Name'?: string; 'CTE Name'?: string; 'Index Name'?: string; 'Index Cond'?: string; Filter?: string;
  'Node Type': string; 'Actual Loops': number;
  'Actual Rows': number; 'Temp Read Blocks': number; Plans?: PlanNode[] };
function executed(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(executed)].filter(item => item['Actual Loops'] > 0);
}

describe.skipIf(!url)('production-shaped slow-query regression', () => {
  it('keeps live/archived idle, report delivery, tray and writes below one second with busy-corner and membership skew', async () => {
    const schema = `slow_queries_${randomUUID().replaceAll('-', '')}`;
    const admin = new Pool({ connectionString: url, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const config = { connectionString: url, options: `-c jit=off -c search_path=${schema},public`, max: 1 };
    const database = new PostgresDatabase('', 1, { pool: new Pool(config), mode: 'migration' });
    const writer = new Pool(config), reader = new Pool(config);
    let announcing: Promise<void> | undefined;
    try {
      await migrate(database);
      await writer.query(await readFile(new URL('../proofs/slow-query-fixture.sql', import.meta.url), 'utf8'));
      expect(Number((await writer.query('SELECT count(*) count FROM rooms')).rows[0].count)).toBe(1895);
      expect(Number((await writer.query('SELECT count(*) count FROM messages')).rows[0].count)).toBe(416880);
      // A busy corner and many unrelated Room members exposed a join expansion
      // absent from the evenly distributed fixture: 10k items x 525 memberships.
      await writer.query(`SET session_replication_role=replica;
        INSERT INTO rooms(id,workspace_id,name,created_by)
          VALUES('88888888-8888-4888-8888-888888888888','${workspace}','Unrelated Room','${human}');
        INSERT INTO identities(id,kind,name,handle)
          SELECT md5('member-'||n)||md5('identity-'||n),'agent','Member '||n,'member-'||n
          FROM generate_series(1,525) n;
        INSERT INTO memberships(workspace_id,room_id,identity_id,role)
          SELECT '${workspace}','88888888-8888-4888-8888-888888888888',md5('member-'||n)||md5('identity-'||n),'member'
          FROM generate_series(1,525) n;
        INSERT INTO identities(id,kind,name)
          SELECT md5('idle-human-'||n)||md5('identity-'||n),'human','Unrelated person '||n
          FROM generate_series(1,10000) n;
        INSERT INTO messages(id,room_id,author_id,text,created_at)
          SELECT md5('busy-'||n)||md5('history-'||n),'${corner}','${agent}',
            repeat('Ordinary corner history. ',80),now()-interval '5 days'+n*interval '1 second'
          FROM generate_series(1,10000) n;
        SET session_replication_role=origin; ANALYZE;`);
      const explain = async (name: string, sql: string, values: unknown[] = []): Promise<Plan> => {
        const result = await writer.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${sql}`, values);
        const plan = result.rows[0]['QUERY PLAN'][0] as Plan;
        console.log(JSON.stringify({ name, fingerprint: createHash('sha256').update(sql.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16),
          planningMs: plan['Planning Time'], executionMs: plan['Execution Time'], triggers: plan.Triggers }));
        expect(plan['Execution Time'] + plan['Planning Time'], name).toBeLessThan(1000);
        return plan;
      };
      const idle = await explain('live idle with skewed history', cornerIdleSql('$1'), [corner]);
      expect(idle.Plan['Temp Read Blocks'], 'idle history must not spill a membership cross product').toBe(0);
      for (const node of executed(idle.Plan).filter(node => node['CTE Name'] === 'candidate_items'))
        expect(node['Actual Rows'], 'local history already covered by the human boundary stays out of owed candidates').toBeLessThan(500);
      expect(Math.max(...executed(idle.Plan).map(node => node['Actual Rows'] * node['Actual Loops'])),
        'idle history must not expand local messages across unrelated memberships').toBeLessThan(50_000);
      expect(executed(idle.Plan).filter(node => node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'agent_commands'),
        'the idle notice budget reads its own index, not every command row').toEqual([]);
      const orderedHistoryScans = executed(idle.Plan).filter(node => node['Node Type'] === 'Index Scan'
        && node['Relation Name'] === 'messages' && node['Index Cond']?.includes('room_id = c.id')
        && node.Filter?.includes('system_event IS NULL'));
      expect(orderedHistoryScans.some(node => !node.Filter?.includes('deleted_at IS NULL')),
        'the latest human message starts with an ordered scan of the corner history').toBe(true);
      expect(orderedHistoryScans.some(node => node['Index Name'] === 'messages_room_transcript_idx'
        && node.Filter?.includes('deleted_at IS NULL')),
        'the idle notice budget finds visible local messages through the transcript index').toBe(true);

      await ensureSystemIdentity(database);
      await writer.query('BEGIN');
      const boundaryCorner = randomUUID();
      const opened = '2026-01-01T00:00:00Z';
      const oldReply = '2026-01-01T01:00:00Z';
      const recentReply = '2026-01-01T02:00:00Z';
      const deletedReply = '2026-01-01T03:00:00Z';
      await writer.query(`INSERT INTO rooms(id,workspace_id,parent_id,name,created_by,created_at)
        VALUES($1,$2,$3,'Idle boundary',$4,$5)`, [boundaryCorner, workspace, room, agent, opened]);
      await writer.query('INSERT INTO corner_facts(corner_id) VALUES($1) ON CONFLICT DO NOTHING', [boundaryCorner]);
      const post = (id: string, author: string, at: string, deletedAt?: string) => writer.query(
        'INSERT INTO messages(id,room_id,author_id,text,created_at,deleted_at) VALUES($1,$2,$3,$1,$4,$5)',
        [id, boundaryCorner, author, at, deletedAt ?? null]);
      const expectEpochs = async (idleSince: string, personSince = idleSince) => {
        const {rows: [snapshot]} = await writer.query(cornerIdleSql('$1'), [boundaryCorner]);
        expect(Number(snapshot.idle_since)).toBe(Date.parse(idleSince) / 1000);
        expect(Number(snapshot.person_since)).toBe(Date.parse(personSince) / 1000);
      };
      await post('idle-agent', agent, '2026-01-01T04:00:00Z');
      await expectEpochs(opened);
      await post('idle-system', SYSTEM_IDENTITY_ID, '2026-01-01T05:00:00Z');
      await expectEpochs(opened);
      // A deleted reply contributes to idle_since but is excluded from person_since.
      await post('idle-old-reply', human, oldReply, recentReply);
      await expectEpochs(oldReply, opened);
      await writer.query("UPDATE messages SET deleted_at=NULL WHERE id='idle-old-reply'");
      await expectEpochs(oldReply);
      await post('idle-recent-reply', human, recentReply);
      await expectEpochs(recentReply);
      await post('idle-deleted-reply', human, deletedReply, '2026-01-01T04:00:00Z');
      await expectEpochs(deletedReply, recentReply);
      await writer.query('ROLLBACK');

      const closed = await explain('archived idle', cornerIdleSql('$1'), [archived]);
      expect(executed(closed.Plan).filter(node => ['messages', 'agent_turns'].includes(node['Relation Name'] ?? ''))).toEqual([]);
      await explain('idle report fence', `SELECT ${currentIdleReportSql('command')}
        FROM (SELECT $1::jsonb private_payload) command`, [JSON.stringify({ originCornerId: corner, idleSince: '0' })]);
      const capture: SqlDatabase = {
        query: async (sql, values) => { await explain('viewer_rooms tray', sql, values); return { rows: [], rowCount: 0 }; },
        transaction: work => work(capture),
      };
      // Capture the exact phone SQL after inherited-membership rewriting.
      await expect(needsYouItems(new CornerAccessDatabase(capture), workspace, human, () => { throw new Error('EXPLAIN only'); }, false))
        .rejects.toThrow('workspace membership required');
      await writer.query('BEGIN');
      const insert = await explain('message insert with live report triggers', `INSERT INTO messages(id,room_id,author_id,text)
        VALUES(repeat('f',64),$1,repeat('3',64),'Proceed with the reports')`, [room]);
      expect(insert.Triggers?.find(trigger => trigger['Trigger Name'] === 'corner_report_answer')).toBeUndefined();
      await writer.query('ROLLBACK');
      await writer.query('BEGIN');
      await explain('presence update 873e78181a07fa61', `UPDATE live_outputs SET body=$3::jsonb,updated_at=clock_timestamp()
       WHERE room_id=$1 AND agent_id=$2 AND turn_id='presence' AND kind='presence'`, [room, agent, '{}']);
      await explain('connection last use', `UPDATE rooms_mcp_connections SET last_used_at=now() WHERE client_id=$1 AND identity_id=$2 AND revoked_at IS NULL`, ['slow-query-proof', human]);
      await explain('advisory lock 4c93380abebe4682', 'SELECT pg_advisory_xact_lock(hashtext($1))', ['slow-query-proof']);
      await writer.query('ROLLBACK');

      // Presence remains independent of an unfinished queue item held by another transaction.
      await database.query(`INSERT INTO agent_commands(id,room_id,agent_id,turn_request_id,action,reason,
        root_command_id,root_source_message_id,agent_depth,state)
        VALUES('presence-proof',$1,$2,'presence-proof','input','human_tag',
          'presence-proof','presence-proof',0,'pending')`, [room,agent]);
      await writer.query('BEGIN');
      await writer.query("SELECT id FROM agent_commands WHERE id='presence-proof' FOR UPDATE");
      announcing=announceAgentLifecycle(database,new LiveHub(),room,agent,{lifecycleId:'new-lifecycle'});
      await announcing;
      expect((await reader.query(`SELECT body->>'lifecycleId' lifecycle FROM live_outputs
        WHERE agent_id=$1 AND kind='presence'`, [agent])).rows[0].lifecycle).toBe('new-lifecycle');
      const presenceStarted = performance.now();
      await reader.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`presence:${agent}`]);
      await reader.query(`UPDATE live_outputs SET body=$3::jsonb,updated_at=clock_timestamp()
       WHERE room_id=$1 AND agent_id=$2 AND turn_id='presence' AND kind='presence'`, [room, agent, '{"lifecycleId":"new-lifecycle"}']);
      await reader.query(`UPDATE rooms_mcp_connections SET last_used_at=now()
        WHERE client_id=$1 AND identity_id=$2 AND revoked_at IS NULL`, ['slow-query-proof', human]);
      // MCP retention DELETEs also acquire the shared authority lock in their
      // BEFORE triggers, matching the background-deadlines.js retention frame.
      await reader.query(`INSERT INTO rooms_mcp_families(id,client_id,identity_id,scope,revoked_at)
        VALUES('expired-proof','slow-query-proof',$1,'rooms:read',now()-interval '31 days')`, [human]);
      await reader.query(`DELETE FROM rooms_mcp_families WHERE ctid IN (
        SELECT ctid FROM rooms_mcp_families WHERE revoked_at+interval '30 days'<=clock_timestamp()
        LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
      expect(performance.now() - presenceStarted).toBeLessThan(1000);
      await writer.query('ROLLBACK');
      await announcing;

    } finally {
      await writer.query('ROLLBACK');
      await announcing?.catch(() => {});
      await Promise.all([writer.end(), reader.end(), database.close()]);
      await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
    }
  }, 300_000);
});
