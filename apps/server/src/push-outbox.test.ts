import { cornerCommissionerSql } from './corner-opening.js';
import { cornerOwnerSql } from './corner-worker.js';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { PostgresDatabase, postgresPoolConfig, type SqlDatabase } from './database.js';
import { PushDeliveryLoop } from './background.js';
import { PhoneService } from './phone-service.js';
import { pushUnreadCount } from './push-outbox.js';
import { messageSearchDocumentSql } from './message-search-document-sql.js';
import { PgliteDatabase, migrateFixture } from './test-support.js';
import { updateWorkItem } from './work-board.js';
import * as sentry from './sentry.js';

const person = 'a'.repeat(64), author = 'b'.repeat(64);
const workspace = '11111111-1111-4111-8111-111111111111';
const room = '22222222-2222-4222-8222-222222222222';
async function setup(db: SqlDatabase) {
  await migrateFixture(db);
  await db.query(`INSERT INTO identities(id,kind,name,handle,push_level)
    VALUES($1,'human','Owner','owner','full'),($2,'human','Peer','peer','full')`, [person, author]);
  await db.query(`INSERT INTO workspaces(id,name) VALUES($1,'Proof')`, [workspace]);
  await db.query(`INSERT INTO rooms(id,workspace_id,name) VALUES($1,$2,'Proof')`, [room, workspace]);
  await db.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role)
    VALUES($1,$2,$3,'owner'),($1,$2,$4,'member')`, [workspace, room, person, author]);
  await db.query(`INSERT INTO push_devices(token,identity_id,platform,environment,registered_at)
    VALUES('proof-device',$1,'android','physical',now()-interval '1 day')`, [person]);
  await db.query(`INSERT INTO push_delivery_floors(id,started_at)
    VALUES('message-delivery',now()-interval '1 day')`);
}
async function post(db: SqlDatabase, id: string) {
  await db.query(`INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'@owner hello')`, [id, room, author]);
}

it('includes a muted corner in due and read-clear badges on both iOS devices', async () => {
  const db = new PgliteDatabase();
  const quiet = '33333333-3333-4333-8333-333333333333';
  try {
    await setup(db);
    await db.query("UPDATE push_devices SET platform='ios'");
    await db.query(`INSERT INTO memberships(workspace_id,identity_id,role) VALUES($1,$2,'owner')`, [workspace, person]);
    await db.query(`UPDATE memberships SET push_muted=true WHERE room_id=$1 AND identity_id=$2`, [room, person]);
    await db.query(`INSERT INTO push_devices(token,identity_id,platform,environment,registered_at)
      VALUES('second-device',$1,'ios','physical',now()-interval '1 day')`, [person]);
    await db.query("INSERT INTO rooms(id,workspace_id,parent_id,name) VALUES($1,$2,$3,'Quiet')", [quiet, workspace, room]);
    await db.query('INSERT INTO corner_person_state(corner_id,identity_id,push_muted) VALUES($1,$2,true)', [quiet, person]);
    await db.query("INSERT INTO messages(id,room_id,author_id,text) VALUES('quiet',$1,$2,'Ordinary update')", [quiet, author]);
    await post(db, 'mention');
    const send = vi.fn().mockResolvedValue(undefined);
    const clearRead = vi.fn().mockResolvedValue(undefined);
    const loop = new PushDeliveryLoop(db, undefined, { send, clearRead });
    const phone = new PhoneService(db, 'http://local.test');
    const devices = ['proof-device', 'second-device'];
    expect(await loop.runOnce()).toBe(devices.length);
    for (const token of devices) {
      expect(send).toHaveBeenCalledWith(token, expect.objectContaining({ messageId: 'mention', unreadCount: 2 }));
    }
    expect(clearRead).not.toHaveBeenCalled();
    await phone.markRead(room, 'mention', person);
    await loop.runOnce();
    for (const token of devices) {
      expect(clearRead).toHaveBeenCalledWith(token, [{ channelId: room, messageId: 'mention', readMessageIds: [] }], 1);
    }
    expect((await db.query("SELECT message_id FROM push_delivery_claims WHERE status='delivered' AND read_cleared_at IS NULL")).rows)
      .toEqual([]);
    await phone.markRead(quiet, 'quiet', person);
    await loop.runOnce();
    for (const token of devices) {
      expect(clearRead).toHaveBeenCalledWith(token, [], 0);
    }
    await loop.runOnce();
    expect(clearRead).toHaveBeenCalledTimes(2 * devices.length);
  } finally { await db.close(); }
});

it('clears an accepted iOS alert after its badge write fails', async () => {
  const db = new PgliteDatabase();
  try {
    await setup(db);
    await db.query("UPDATE push_devices SET platform='ios'");
    await post(db, 'mention');
    const query = db.query.bind(db);
    const badgeError = new Error('badge storage unavailable');
    let statusAtFailedWrite: string | undefined;
    vi.spyOn(db, 'query').mockImplementation(async (sql, values) => {
      if (statusAtFailedWrite === undefined && sql.includes('UPDATE push_devices SET last_badge_count')) {
        const claim = await query<{ status: string }>("SELECT status FROM push_delivery_claims WHERE message_id='mention'");
        statusAtFailedWrite = claim.rows[0]!.status;
        throw badgeError;
      }
      return query(sql, values);
    });
    const send = vi.fn().mockResolvedValue(undefined);
    const clearRead = vi.fn().mockResolvedValue(undefined);
    const loop = new PushDeliveryLoop(db, undefined, { send, clearRead });
    const count = await loop.runOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(statusAtFailedWrite).toBe('delivered');
    expect((await db.query("SELECT status FROM push_delivery_claims WHERE message_id='mention'")).rows)
      .toEqual([{ status: 'delivered' }]);
    expect(count).toBe(1);
    expect((await db.query("SELECT last_badge_count FROM push_devices WHERE token='proof-device'")).rows)
      .toEqual([{ last_badge_count: 1 }]);

    await db.query(`INSERT INTO room_read_marks(room_id,identity_id,message_created_at,message_id)
      SELECT room_id,$1,created_at,id FROM messages WHERE id='mention'`, [person]);
    await loop.runOnce();
    expect(clearRead).toHaveBeenLastCalledWith('proof-device', [expect.objectContaining({ messageId: 'mention' })], 0);
    expect((await db.query("SELECT status,read_cleared_at IS NOT NULL AS cleared FROM push_delivery_claims")).rows)
      .toEqual([{ status: 'delivered', cleared: true }]);
    expect(send).toHaveBeenCalledOnce();
  } finally { await db.close(); }
});

it('never retries an abandoned claim when a server restarts', async () => {
  const db = new PgliteDatabase();
  try {
    await setup(db);
    await post(db, 'abandoned');
    expect(await pushUnreadCount(db, person)).toBe(1);
    await db.query(`INSERT INTO push_delivery_claims(message_id,device_token,status,claimed_at)
      VALUES('abandoned','proof-device','claimed',now()-interval '2 minutes')`);
    const send = vi.fn().mockResolvedValue(undefined);
    expect(await new PushDeliveryLoop(db, { send }).runOnce()).toBe(0);
    expect(await new PushDeliveryLoop(db, { send }).runOnce()).toBe(0);
    expect(send).not.toHaveBeenCalled();
  } finally { await db.close(); }
});

const postgresUrl = process.env.BEELINE_PUSH_TEST_POSTGRES_URL;
if (postgresUrl && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(postgresUrl).hostname))
  throw new Error('push proofs require isolated loopback PostgreSQL');

it.skipIf(!postgresUrl)('uses the read timestamp in the Room index when clearing the iOS badge', async () => {
  const schema = `push_badge_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: postgresUrl, max: 1 });
  await admin.query(`CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public`);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new PostgresDatabase('', 1, { mode: 'migration', pool: new Pool({
    connectionString: postgresUrl, max: 1, options: `-c search_path=${schema},public -c jit=off`,
  }) });
  const archived = '33333333-3333-4333-8333-333333333333';
  const active = '44444444-4444-4444-8444-444444444444';
  try {
    await setup(db);
    await db.query(`INSERT INTO memberships(workspace_id,identity_id,role) VALUES($1,$2,'owner')`, [workspace, person]);
    await db.query(`INSERT INTO rooms(id,workspace_id,parent_id,name,archived_at)
      VALUES($1,$2,$3,'Archived',now()),($4,$2,$3,'Active',NULL)`, [archived, workspace, room, active]);
    await db.query(`INSERT INTO push_devices(token,identity_id,platform,environment,registered_at)
      VALUES('ios-device',$1,'ios','physical',now()-interval '1 day')`, [person]);
    // Old history predates push registration. Seed it without running write-time fanout.
    await db.query(`ALTER TABLE messages DISABLE TRIGGER USER`);
    await db.query(`INSERT INTO messages(id,room_id,author_id,text,created_at)
      SELECT 'history-'||n,$1,$2,'Old history',now()-interval '2 days'
      FROM generate_series(1,100000) n`, [room, author]);
    await db.query(`INSERT INTO messages(id,room_id,author_id,text,created_at) VALUES
      ('a',$1,$3,'Earlier tie',now()-interval '1 minute'),
      ('b',$1,$3,'Read cursor',now()-interval '1 minute'),
      ('c',$1,$3,'Later tie',now()-interval '1 minute'),
      ('d',$1,$3,'Still unread',now()),
      ('archived',$2,$3,'Archived notification',now()-interval '2 minutes'),
      ('active',$4,$3,'Unread corner message',now())`, [room, archived, author, active]);
    await db.query(`ALTER TABLE messages ENABLE TRIGGER USER`);
    await db.query(`INSERT INTO push_delivery_claims(message_id,device_token,status)
      SELECT message.id,device.token,'delivered' FROM messages message CROSS JOIN push_devices device
      WHERE message.id IN ('a','b','c','d','archived')`);
    await db.query(`ANALYZE messages, rooms, memberships, push_devices, push_delivery_claims`);

    const iosClear = vi.fn().mockResolvedValue(undefined);
    const androidClear = vi.fn().mockResolvedValue(undefined);
    const send = vi.fn().mockResolvedValue(undefined);
    const query = vi.spyOn(db, 'query');
    const phone = new PhoneService(db, 'http://local.test');
    const loop = new PushDeliveryLoop(db, { send, clearRead: androidClear }, { send, clearRead: iosClear });
    await phone.markRead(room, 'b', person);
    await loop.runOnce();
    const reads = [
      { channelId: room, messageId: 'b', readMessageIds: ['a'] },
      { channelId: archived, messageId: 'archived', readMessageIds: [] },
    ];
    expect(iosClear.mock.calls).toEqual([['ios-device', reads, 3]]);
    expect(androidClear.mock.calls).toEqual([['proof-device', reads]]);

    const [sql, values] = query.mock.calls.find(([sql]) => sql.includes('WITH ios_badges AS MATERIALIZED'))!;
    const plan = (await db.query<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, values))
      .rows.map(row => row['QUERY PLAN']).join('\n');
    console.info(plan.split('\n')
      .filter(line => /Scan .*messages_room|Index Cond: .*room_id|Execution Time:/.test(line))
      .map(line => line.trim()).join('\n'));

    await db.query(`UPDATE identities SET push_level='off' WHERE id=$1`, [person]);
    await phone.markRead(room, 'c', person);
    await loop.runOnce();
    const nextRead = [{ channelId: room, messageId: 'c', readMessageIds: [] }];
    expect(iosClear.mock.calls).toEqual([['ios-device', reads, 3], ['ios-device', nextRead, 0]]);
    expect(androidClear.mock.calls).toEqual([['proof-device', reads], ['proof-device', nextRead]]);
    expect(plan).toMatch(/Index Cond: .*room_id.*created_at >=/);
    expect(plan.match(/\bon memberships\b/g)).toHaveLength(1);
  } finally {
    await db.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
}, 120_000);

describe.skipIf(!postgresUrl)('R-PUSH-SCAN-LOCK', () => {
  it('delivers under load while messages ACCESS EXCLUSIVE is acquired without migration retries', async () => {
    const schema = `push_proof_${randomUUID().replaceAll('-', '')}`;
    const admin = new Pool({ connectionString: postgresUrl, max: 1 });
    await admin.query(`CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public`);
    await admin.query(`CREATE SCHEMA ${schema}`);
    const config = postgresPoolConfig(postgresUrl!, 2, 'long-running');
    config.options = `${config.options} -c search_path=${schema},public`;
    const jobs = new PostgresDatabase('', 2, { mode: 'long-running', pool: new Pool(config) });
    const owner = new PostgresDatabase('', 1, { mode: 'migration', pool: new Pool({
      connectionString: postgresUrl, max: 1, options: `-c search_path=${schema},public -c lock_timeout=1000ms`,
    }) });
    let running: Promise<number> | undefined;
    let releaseSend: (() => void) | undefined;
    try {
      await setup(owner);
      expect((await jobs.query(`SHOW statement_timeout`)).rows[0]!.statement_timeout).toBe('2s');
      expect((await jobs.query(`SHOW lock_timeout`)).rows[0]!.lock_timeout).toBe('500ms');
      // This history predates both outbox and replay cutover. Seed it without
      // fanout; fresh messages below still exercise every transactional trigger.
      // Row-by-row trigger work made this one statement outlast the test on a
      // loaded machine: the chat number trigger rewrites one counter row per
      // insert, quadratic within a statement. The rows still carry what the
      // insert triggers derive: chat numbers 1..n with their counter, and the
      // shared text's search documents computed once with the trigger's SQL.
      await owner.query(`ALTER TABLE messages DISABLE TRIGGER USER`);
      await owner.query(`WITH history AS MATERIALIZED (
          SELECT text,${messageSearchDocumentSql('seed.')} search_document,
            ${messageSearchDocumentSql('seed.', 'english')} search_stem_document
          FROM (SELECT repeat('@owner historical message ',100) text,'message' presentation) seed)
        INSERT INTO messages(id,room_id,author_id,text,created_at,chat_seq,search_document,search_stem_document)
        SELECT 'history-'||n,$1,$2,history.text,now()-interval '1 day',n,history.search_document,history.search_stem_document
        FROM history,generate_series(1,50000) n`, [room, author]);
      await owner.query(`INSERT INTO chat_message_counters(root_room_id,last_seq) VALUES($1,50000)`, [room]);
      await owner.query(`ALTER TABLE messages ENABLE TRIGGER USER`);
      await owner.query(`INSERT INTO messages(id,room_id,author_id,text)
        SELECT 'fresh-'||n,$1,$2,'@owner fresh' FROM generate_series(1,300) n`, [room, author]);
      // Finish fixture statistics before measuring worker lock handoff. The
      // bulk insert otherwise schedules autoanalyze, whose table lock competes
      // with ACCESS EXCLUSIVE independently of push delivery.
      await owner.query('ANALYZE messages');
      // Negative control matches the long-held ACCESS SHARE incident. No retries.
      const legacy = await admin.connect();
      try {
        await legacy.query('BEGIN');
        await legacy.query(`SELECT id FROM ${schema}.messages LIMIT 1`);
        await expect(owner.transaction(async tx => {
          await tx.query(`LOCK TABLE messages IN ACCESS EXCLUSIVE MODE`);
        })).rejects.toMatchObject({ code: '55P03' });
      } finally { await legacy.query('ROLLBACK'); legacy.release(); }
      let startedSend!: () => void;
      const sending = new Promise<void>(resolve => { releaseSend = resolve; });
      const started = new Promise<void>(resolve => { startedSend = resolve; });
      const send = vi.fn(async () => { startedSend(); await sending; });
      const loop = new PushDeliveryLoop(jobs, { send });
      const candidateQueries: {sql: string; values?: unknown[]}[] = [];
      const transaction = jobs.transaction.bind(jobs);
      vi.spyOn(jobs,'transaction').mockImplementation(async work => transaction(async tx => {
        const query = vi.spyOn(tx,'query');
        try { return await work(tx); }
        finally { for (const [sql,values] of query.mock.calls)
          if (sql.includes('FROM unclaimed')) candidateQueries.push({sql,values}); }
      }));
      running = loop.runOnce();
      await Promise.race([started, running.then(() => { throw new Error("no delivery started"); })]);
      const lockDurations: number[] = [];
      for (let n = 0; n < 20; n++) {
        const began = Date.now();
        await owner.transaction(async tx => { await tx.query(`LOCK TABLE messages IN ACCESS EXCLUSIVE MODE`); });
        lockDurations.push(Date.now() - began);
        releaseSend!();
      }
      expect(Math.max(...lockDurations)).toBeLessThan(1000);
      console.info(`R-PUSH-SCAN-LOCK: 300 deliveries; 20 locks; max lock handoff ${Math.max(...lockDurations)}ms`);
      expect(await running).toBe(300);
      expect(send).toHaveBeenCalledTimes(300);
      const candidate = candidateQueries[0]!;
      const explain = await jobs.query(`EXPLAIN (ANALYZE,FORMAT JSON) ${candidate.sql}`, candidate.values);
      const visit = (node: Record<string, unknown>) => {
        if (node['Relation Name'] === 'messages') {
          expect(node['Node Type']).not.toBe('Seq Scan');
          expect(String(node['Index Cond'] ?? node['Recheck Cond'])).toMatch(/\bid\b/);
        }
        for (const child of (node.Plans ?? []) as Record<string, unknown>[]) visit(child);
      };
      visit((explain.rows[0]!['QUERY PLAN'] as { Plan: Record<string, unknown> }[])[0]!.Plan);
    } finally {
      releaseSend?.();
      await running?.catch(() => undefined);
      await jobs.close(); await owner.close();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
    }
  }, 120_000);
});

it('batches suppression with parity for mute, live view, server lease and both read rules', async () => {
  const db = new PgliteDatabase();
  try {
    await setup(db);
    const names = ['muted','view','lease','recent','read','stale'];
    for (const name of names) {
      const id = createHash('sha256').update(name).digest('hex');
      await db.query(`INSERT INTO identities(id,kind,name,handle,push_level) VALUES($1,'human',$2,$2,'full')`,[id,name]);
      await db.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,$2,$3,'member')`,[workspace,room,id]);
      await db.query(`INSERT INTO push_devices(token,identity_id,platform,environment,registered_at)
        VALUES($1,$2,'android','physical',now()-interval '1 day')`,[name,id]);
    }
    await db.query(`INSERT INTO messages(id,room_id,author_id,text) VALUES('batch',$1,$2,'Untargeted full-mode prose')`,[room,author]);
    await db.query(`UPDATE memberships SET push_muted=true WHERE identity_id=$1`,[createHash('sha256').update('muted').digest('hex')]);
    await db.query(`INSERT INTO live_server_instances(instance_id) VALUES('alive')`);
    await db.query(`INSERT INTO room_push_views(room_id,identity_id,session_id,instance_id,expires_at)
      VALUES($1,$2,'view',NULL,now()+interval '1 minute'),
        ($1,$3,'lease','alive',now()-interval '1 minute'),
        ($1,$4,'stale','gone',now()-interval '1 minute')`,
      [room,createHash('sha256').update('view').digest('hex'),createHash('sha256').update('lease').digest('hex'),createHash('sha256').update('stale').digest('hex')]);
    await db.query(`INSERT INTO room_read_marks(room_id,identity_id,message_created_at,message_id,updated_at)
      SELECT $1::uuid,$2::text,now()-interval '1 day','older',now()
      UNION ALL SELECT $1::uuid,$3::text,created_at,id,now()-interval '1 minute' FROM messages WHERE id='batch'`,
      [room,createHash('sha256').update('recent').digest('hex'),createHash('sha256').update('read').digest('hex')]);
    const sqls: string[] = [];
    const transaction = db.transaction.bind(db);
    vi.spyOn(db,'transaction').mockImplementation(async work => transaction(async tx => {
      const query = vi.spyOn(tx,'query');
      try { return await work(tx); }
      finally { sqls.push(...query.mock.calls.map(([sql])=>sql)); }
    }));
    const send = vi.fn().mockResolvedValue(undefined);
    expect(await new PushDeliveryLoop(db,{send}).runOnce()).toBe(2);
    expect(send.mock.calls.map(([token])=>token).sort()).toEqual(['proof-device','stale']);
    expect((await db.query(`SELECT device_token FROM push_delivery_claims WHERE status='suppressed' ORDER BY device_token`)).rows
      .map(row=>row.device_token)).toEqual(['lease','muted','read','recent','view']);
    expect(sqls.filter(sql=>sql.includes('SELECT candidate.message_id,candidate.token'))).toHaveLength(1);
  } finally { await db.close(); }
});

it('does not enqueue cards the delivery policy unconditionally excludes', async () => {
  const db = new PgliteDatabase();
  try {
    await setup(db);
    await db.query(`INSERT INTO messages(id,room_id,author_id,text,presentation,card_type)
      VALUES('excluded',$1,$2,'Order reference','card','agent-command')`,[room,author]);
    expect((await db.query(`SELECT * FROM push_outbox`)).rows).toHaveLength(0);
  } finally { await db.close(); }
});


it('does not send a claim that expires while waiting for provider capacity', async () => {
  const db = new PgliteDatabase();
  try {
    await setup(db);
    await post(db,'expires-before-send');
    const query = db.query.bind(db);
    const future = Date.now()+2*60*60*1000;
    vi.spyOn(db,'query').mockImplementation(async (sql,values) => {
      const result = await query(sql,values);
      if (sql.includes('INSERT INTO push_delivery_claims AS claim'))
        vi.spyOn(Date,'now').mockReturnValue(future);
      return result;
    });
    const send = vi.fn().mockResolvedValue(undefined);
    expect(await new PushDeliveryLoop(db,{send}).runOnce()).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect((await query(`SELECT status,error FROM push_delivery_claims WHERE message_id='expires-before-send'`)).rows)
      .toEqual([{status:'failed',error:'Push expired before provider send'}]);
    expect((await query(`SELECT * FROM push_outbox`)).rows).toHaveLength(0);
  } finally { vi.restoreAllMocks(); await db.close(); }
});

it('enqueues and delivers one push notification when a backlog task is assigned to another human', async () => {
  const db = new PgliteDatabase();
  try {
    await setup(db);
    await db.query(`INSERT INTO push_devices(identity_id,token,platform,environment,registered_at) VALUES($1,'author-device','android','physical',now()-interval '1 minute')`, [author]);
    const taskId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await updateWorkItem(db, { roomId: room, id: taskId, title: 'squire 5618 fix', state: 'backlog' }, author);
    await updateWorkItem(db, { roomId: room, id: taskId, assigneeId: person }, author);
    const queued = (await db.query<{ device_token: string }>(`SELECT device_token FROM push_outbox`)).rows;
    expect(queued).toEqual([{ device_token: 'proof-device' }]);
    const send = vi.fn().mockResolvedValue(undefined);
    expect(await new PushDeliveryLoop(db, { send }).runOnce()).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]).toEqual([
      'proof-device',
      expect.objectContaining({
        text: 'Peer assigned you backlog item squire-5618-fix',
        recipientIdentityId: person,
      }),
    ]);
  } finally { await db.close(); }
});
