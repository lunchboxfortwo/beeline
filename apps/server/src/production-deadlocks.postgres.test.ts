import { startQueuedCommand } from './test-fixtures/queued-turn.test-support.js';
import { DatabaseLockDiagnostics } from './database-lock-diagnostics.js';
import { loadCorner } from './corner-lifecycle-read-state.js';
import { lockCornerLifecycle, recordCornerGithubFact } from './corner-lifecycle.js';
import { seedCornerOpening } from './test-fixtures/corner-commands.js';
import { subscribeConfiguredReviewers } from './agent-subscriptions.js';
import { seedSquireMachine } from './test-fixtures/squire-machines.js';
import { randomUUID } from 'node:crypto';
import { Client, Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate, PostgresDatabase } from './database.js';
import { DaemonService } from './daemon-service.js';
import { GitHubOperations } from './github-operations.js';
import type { GitHubAppClient, GitHubOAuthClient } from './auth/github.js';
import { LiveHub } from './live.js';
import {concurrentWriters} from './test-fixtures/concurrent-writers.js';
import { createAgentCommand, reconcileConfiguredCornerReviewers } from './agent-command.js';
import { AGENT_PLACE_LOCK_SQL } from './database-advisory-locks.js';
import { applyHelperOverlay } from './helper-overlay.js';
import {postgresErrorContext} from './postgres-error.js';
import {announceAgentLifecycle,claimAgentConnection,releaseAgentConnection} from './connection-presence.js';
import { PhoneService } from './phone-service.js';
import { CornerMachineEvents, refreshCornerAttention } from './corner-attention.js';
import { PostgresLiveListener } from './postgres-live.js';
import { ensureSystemIdentity } from './system-line.js';
import { SYSTEM_IDENTITY_ID } from '@beeline/api-contract/system-identity';
import { HelperDaemonService } from './test-fixtures/helper-daemon.js';
import { closeAgentAsk } from './agent-open-asks.js';
import type { SqlDatabase } from './database.js';

const url = process.env.BEELINE_COMMAND_TEST_POSTGRES_URL;
if (url && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname))
  throw new Error('Deadlock regressions require isolated loopback PostgreSQL');
const owner = 'a'.repeat(64), agent = 'b'.repeat(64);
const workspace = '11111111-1111-4111-8111-111111111111';
const room = '22222222-2222-4222-8222-222222222222';
const corner = '33333333-3333-4333-8333-333333333333';
const offer = '44444444-4444-4444-8444-444444444444';

async function waiting(observer: PoolClient, pid: number, blocker: number) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const row = (await observer.query<{ blocked: boolean }>(
      'SELECT $2::int=ANY(pg_blocking_pids($1)) blocked', [pid, blocker],
    )).rows[0];
    if (row?.blocked) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error(`Backend ${pid} never waited for ${blocker}`);
}

function pauseAfterSql(db: PostgresDatabase, match: string, onPaused: () => Promise<void>): SqlDatabase {
  let paused = false;
  const wrap = (inner: SqlDatabase): SqlDatabase => ({
    ...inner,
    query: async (sql, values, preparedName) => {
      const result = await inner.query(sql, values, preparedName);
      if (!paused && sql.includes(match)) {
        paused = true;
        await onPaused();
      }
      return result;
    },
    transaction: (work) => inner.transaction((tx) => work(wrap(tx))),
  });
  return wrap(db);
}

// Full migrated triggers matter: mocks/PGlite serialize away these cycles.
// Each writer has its own physical connection; only the test barrier controls
// scheduling. PostgreSQL's deadlock detector remains enabled.
describe.skipIf(!url)('production transaction lock ordering', () => {
  const databaseName = `deadlocks_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: url, max: 1 });
  const isolatedUrl = new URL(url ?? 'postgresql://localhost/postgres');
  isolatedUrl.pathname = `/${databaseName}`;
  const config = { connectionString: isolatedUrl.toString(), options: '-c statement_timeout=8000', max: 1 };
  const observerPool = new Pool(config);
  const first = new PostgresDatabase('', 1, { pool: new Pool(config) });
  const second = new PostgresDatabase('', 1, { pool: new Pool(config) });
  let observer: PoolClient, firstPid: number, secondPid: number, observerPid: number;
  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${databaseName}`);
    observer = await observerPool.connect();
    await migrate(first);
    firstPid = (await first.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid;
    secondPid = (await second.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid;
    observerPid = (await observer.query('SELECT pg_backend_pid() pid')).rows[0].pid;
    await first.query(`INSERT INTO identities(id,kind,name) VALUES($1,'human','Owner'),($2,'agent','Helper')`, [owner, agent]);
    await first.query(`INSERT INTO workspaces(id,name) VALUES($1,'Deadlock proof')`, [workspace]);
    await first.query(`INSERT INTO agents(agent_id,owner_id,machine_id) VALUES($1,$2,'machine')`, [agent, owner]);
    await first.query(`INSERT INTO github_installations(installation_id,owner_id,account_id,account_login,account_type,repository_selection,status)
      VALUES(77,$1,'42','owner','User','selected','active')`, [owner]);
    await first.query(`INSERT INTO github_repositories(repository_id,installation_id,full_name,default_branch)
      VALUES(101,77,'owner/widgets','main')`);
    await first.query(`INSERT INTO rooms(id,workspace_id,created_by,name,repository_key,github_installation_id)
      VALUES($1,$2,$3,'Room','owner/widgets',77)`, [room, workspace, owner]);
    await first.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role)
      VALUES($1,NULL,$2,'owner'),($1,NULL,$3,'member'),($1,$4,$2,'owner'),($1,$4,$3,'member')`, [workspace, owner, agent, room]);
  }, 60_000);
  afterAll(async () => {
    await observer?.query('SELECT pg_advisory_unlock_all()');
    await Promise.all([first.close(), second.close()]);
    observer?.release(); await observerPool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.end();
  });

  it('db-lock-1: a corner lookup timeout logs the observed blocking query without values', async () => {
    const id = randomUUID();
    await first.query(`INSERT INTO rooms(id,workspace_id,parent_id,created_by,name) VALUES($1,$2,$3,$4,'Diagnostic corner')`, [id, workspace, room, agent]);
    await first.query('INSERT INTO corner_facts(corner_id) VALUES($1)', [id]);
    const diagnosticsPool = new PostgresDatabase('', 1, { pool: new Pool(config) });
    const monitoredPool = new Pool({ ...config, max: 2 });
    // Production Neon returns a cancellation PID different from pg_backend_pid().
    monitoredPool.on('connect', client => {
      (client as unknown as { processID: number }).processID = -99;
    });
    const monitored = new PostgresDatabase('', 1, {
      pool: monitoredPool, lockDiagnostics: new DatabaseLockDiagnostics(diagnosticsPool),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const waiterPid = (await monitored.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid;
      await observer.query('BEGIN');
      const holderSql = "SELECT corner_id FROM corner_facts WHERE corner_id=$1 AND 'private-message-secret' <> '' FOR UPDATE";
      await observer.query(holderSql, [id]);
      const lookup = monitored.transaction(async db => {
        await db.query("SET LOCAL lock_timeout='500ms'");
        await loadCorner(db, id);
      });
      const failed = expect(lookup).rejects.toMatchObject({ code: '55P03' });
      await waiting(observer, waiterPid, observerPid);
      // A concurrent request admits the passive observation while the wait is live.
      await observer.query('SELECT pg_sleep(0.12)');
      // The blocker exposes its latest statement; restore the planted locking query.
      await observer.query(holderSql, [id]);
      await monitored.query('SELECT 1');
      await failed;
      const diagnostic = warn.mock.calls.find(call => call[0] === '[database] lock timeout')?.[1];
      expect(diagnostic).toMatchObject({
        code: '55P03', observation: 'captured',
        statement: expect.stringContaining('SELECT fact.machine,corner.parent_id'),
        blockers: [expect.objectContaining({
          blocking_pid: observerPid, blocking_state: 'idle in transaction',
          query: 'SELECT corner_id FROM corner_facts WHERE corner_id=? AND ? <> ? FOR UPDATE',
          transaction_age_ms: expect.any(Number),
        })],
      });
      expect(JSON.stringify(diagnostic)).not.toContain('private-message-secret');
      await observer.query('ROLLBACK');
      expect(await loadCorner(monitored, id)).toMatchObject({ parent_id: room });
    } finally {
      await observer.query('ROLLBACK');
      warn.mockRestore();
      await monitored.close(); await diagnosticsPool.close();
    }
  });

  it('concurrent connections keep monotonic epochs and stale releases cannot erase the latest presence',async()=>{
    await first.query(`INSERT INTO live_server_instances(instance_id) VALUES('connection-proof') ON CONFLICT DO NOTHING`);
    let sequence=0;
    const epochs=await concurrentWriters(first,second,db=>claimAgentConnection(db,new LiveHub(),agent,
      {lifecycleId:'live-'+sequence},{connectionId:'connection-'+sequence++,instanceId:'connection-proof'}),
      'INSERT INTO agent_connections(');
    expect(epochs[1]).toBe(epochs[0]!+1);
    const results=await Promise.all([
      releaseAgentConnection(first,new LiveHub(),agent,'connection-0'),
      announceAgentLifecycle(second,new LiveHub(),room,agent,{releaseVersion:'new-release'}),
    ]);
    expect(results[0]).toBe(false);
    expect((await first.query(`SELECT body FROM live_outputs WHERE agent_id=$1 AND kind='presence'`,[agent])).rows)
      .toMatchObject([{body:{held:true,connectionId:'connection-1',releaseVersion:'new-release',status:'online'}}]);
  });

  it('concurrent first presence announcements in different Rooms choose one persistent row',async()=>{
    const otherRoom=randomUUID(),newAgent=randomUUID().replaceAll('-','').repeat(2);
    await first.query(`INSERT INTO identities(id,kind,name) VALUES($1,'agent','Presence')`,[newAgent]);
    await first.query('INSERT INTO agents(agent_id,owner_id) VALUES($1,$2)',[newAgent,owner]);
    await first.query(`INSERT INTO rooms(id,workspace_id,name) VALUES($1,$2,'Other presence')`,[otherRoom,workspace]);
    let sequence=0;
    await concurrentWriters(first,second,db=>announceAgentLifecycle(db,new LiveHub(),sequence++===0?room:otherRoom,newAgent,
      {releaseVersion:'fixture'}),'INSERT INTO live_outputs(');
    const rows=await first.query<{body:{observedAt:number}}>(`SELECT body FROM live_outputs WHERE agent_id=$1 AND kind='presence'`,[newAgent]);
    expect(rows.rowCount).toBe(1);expect(rows.rows[0]!.body.observedAt).toBeGreaterThan(0);
    await first.query('DELETE FROM live_outputs WHERE agent_id=$1',[newAgent]);
    await first.query('DELETE FROM agents WHERE agent_id=$1',[newAgent]);
    await first.query('DELETE FROM identities WHERE id=$1',[newAgent]);
    await first.query('DELETE FROM rooms WHERE id=$1',[otherRoom]);
  });

  it.each([true,false])('Sentry 3Z: access and view replacement have no lock inversion (planted old view=%s)',async oldView=>{
    const command=randomUUID(),message=randomUUID();
    await first.query(`INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'Access ordering proof')`,[message,room,owner]);
    await first.query(`INSERT INTO agent_commands(id,room_id,agent_id,source_message_id,turn_request_id,action,reason,
      root_command_id,root_source_message_id,agent_depth,state)
      VALUES($1,$2,$3,$4,$1,'input','human_tag',$1,$4,0,'pending')`,[command,room,agent,message]);
    let announceReader!:()=>void,announceView!:()=>void;
    const readerHeld=new Promise<void>(resolve=>{announceReader=resolve;});
    const viewHeld=new Promise<void>(resolve=>{announceView=resolve;});
    const reading=first.transaction(async db=>{
      await db.query(`UPDATE agent_commands SET cancellation_reason='access-proof' WHERE id=$1`,[command]);
      announceReader(); await viewHeld;
      if(oldView) await db.query('SELECT 1 FROM room_access WHERE room_id=$1 AND identity_id=$2',[room,agent]);
      else {
        const service=new DaemonService(db,new LiveHub()) as unknown as {access(room:string,agent:string):Promise<{isCorner:boolean}>};
        expect(await service.access(room,agent)).toMatchObject({isCorner:false});
      }
    });
    const replacement=readerHeld.then(()=>second.transaction(async db=>{
      await db.query('ALTER VIEW room_access SET (security_barrier=true)');
      announceView();
      await db.query(`UPDATE agent_commands SET cancellation_reason='replacement-proof' WHERE id=$1`,[command]);
    }));
    const results=await Promise.allSettled([reading,replacement]);
    if(oldView){
      const failure=results.find(result=>result.status==='rejected');
      expect(failure).toMatchObject({status:'rejected',reason:{code:'40P01'}});
      if(failure?.status==='rejected') expect(postgresErrorContext(failure.reason)).toMatchObject({
        code:'40P01',detail:expect.stringContaining('Process'),statement_fingerprint:expect.stringMatching(/^[a-f0-9]{16}$/)});
    } else expect(results.map(result=>result.status)).toEqual(['fulfilled','fulfilled']);
    await first.query('ALTER VIEW room_access RESET(security_barrier)');
    await first.query('DELETE FROM agent_commands WHERE id=$1',[command]);
    await first.query('DELETE FROM messages WHERE id=$1',[message]);
  });

  it('Sentry 40: reviewer reconciliation is one native subscription batch and does not lock the access view',async()=>{
    const otherRoom=randomUUID(),overridden=randomUUID(),ids=[room,otherRoom,overridden];
    await first.query('UPDATE rooms SET reviewer_agent_id=$2 WHERE id=$1',[room,agent]);
    await first.query(`INSERT INTO rooms(id,workspace_id,name,reviewer_agent_id,parent_id)
      VALUES($1,$3,'Second parent',$4,NULL),($2,$3,'Override',NULL,$5)`,[otherRoom,overridden,workspace,agent,room]);
    await first.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,$2,$3,'member')`,[workspace,otherRoom,agent]);
    await first.query(`INSERT INTO corner_person_state(corner_id,identity_id,subscriptions_overridden) VALUES($1,$2,true)`,[overridden,agent]);
    await first.query(`DELETE FROM agent_subscriptions WHERE room_id=ANY($1::uuid[]) AND event='check-passed'`,[ids]);
    const results=await concurrentWriters(first,second,db=>db.transaction(tx=>reconcileConfiguredCornerReviewers(tx)),
      'WITH configured AS MATERIALIZED');
    expect(results).toEqual([{subscriptions:2,commands:0},{subscriptions:0,commands:0}]);
    expect((await first.query(`SELECT room_id FROM agent_subscriptions WHERE room_id=ANY($1::uuid[]) AND event='check-passed'`,[ids])).rows
      .map(row=>row.room_id).sort()).toEqual([...ids].sort());
    await first.query(`DELETE FROM agent_subscriptions WHERE room_id=ANY($1::uuid[]) AND event='check-passed'`,[ids]);
    await first.transaction(async db=>{
      await db.query('ALTER VIEW room_access SET (security_barrier=true)');
      expect((await subscribeConfiguredReviewers(second,[null])).rowCount).toBe(2);
    });
    await first.query('ALTER VIEW room_access RESET(security_barrier)');
    await first.query(`DELETE FROM agent_subscriptions WHERE room_id=ANY($1::uuid[]) AND event='check-passed'`,[ids]);
    await first.query('DELETE FROM rooms WHERE id=ANY($1::uuid[])',[[otherRoom,overridden]]);
    await first.query('UPDATE rooms SET reviewer_agent_id=NULL WHERE id=$1',[room]);
  });

  it.each(['pending', 'reconnect'] as const)('vault report and %s connector acceptance both commit without agent-row / authority-lock inversion', async mode => {
    await first.query('DELETE FROM connector_offers');
    await seedSquireMachine(first, agent, { squire_report: null, squire_work: mode === 'reconnect' ? { errorMessage: 'Retry sign-in' } : {} });
    await first.query(`INSERT INTO connector_offers(id,agent_id,workspace_id,room_id,addressee_id,connector_type,reason,machine_id)
      VALUES($1,$2,$3,$4,$5,'trusty-squire','Proof','machine')`, [offer, agent, workspace, room, owner]);
    if (mode === 'reconnect') await first.query(`UPDATE connector_offers
      SET status='connecting',intent='reconnect',accepted_by=$2,accepted_at=now() WHERE id=$1`, [offer, owner]);
    let writer=0;
    const results=await concurrentWriters<unknown>(first,second,db=>writer++===0
      ? new DaemonService(db,new LiveHub()).execute('postConnectorVault',{connections:[],
          ...(mode==='reconnect'?{errorMessage:'Broker unavailable'}:{})},agent)
      : new PhoneService(db,'https://beeline.invalid').execute('acceptConnectorOffer',{offerId:offer},owner),
      'UPDATE squire_machines');
    expect(results).toEqual([expect.anything(),expect.objectContaining({status:'connecting'})]);
    expect((await first.query<{ status: string }>(`SELECT squire_report->>'status' status FROM squire_machines WHERE (owner_id,machine_id)=(SELECT owner_id,COALESCE(machine_id,agent_id) FROM agents WHERE agent_id=$1)`, [agent])).rows[0]?.status).toBe(mode === 'reconnect' ? 'error' : 'connected');
    expect((await first.query<{ install: string }>(`SELECT squire_work->>'install' install FROM squire_machines WHERE (owner_id,machine_id)=(SELECT owner_id,COALESCE(machine_id,agent_id) FROM agents WHERE agent_id=$1)`, [agent])).rows[0]?.install).toBe('true');
  });

  it('Reproduction SENTRY-4B: committed events replay queued work after skipping a locked row', async () => {
    const id = randomUUID();
    await first.query(`INSERT INTO rooms(id,workspace_id,parent_id,created_by,name) VALUES($1,$2,$3,$4,'Busy corner')`, [id, workspace, room, agent]);
    await first.query('INSERT INTO corner_facts(corner_id) VALUES($1)', [id]);
    await seedCornerOpening(first, { cornerId: id, agentId: agent, commissionedBy: owner });
    await first.query("UPDATE agent_commands SET state='complete' WHERE room_id=$1", [id]);
    const live = new LiveHub(), errors: unknown[] = [];
    const client = new Client(config);
    let ready!: () => void;
    const connected = new Promise<void>(resolve => { ready = resolve; });
    const unready = live.subscribeResync(ready);
    const listener = new PostgresLiveListener(second, live, () => client);
    void listener.run(); await connected; unready();
    const runtime = new CornerMachineEvents(second, live, error => errors.push(error));
    let release!: () => void, entered!: () => void, notified!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const held = new Promise<void>(resolve => { entered = resolve; });
    const delivered = new Promise<void>(resolve => { notified = resolve; });
    const unlisten = live.subscribeAll(event => {
      if (event.type === 'invalidate' && event.roomId === id && event.reason === 'postgres:corner_state') notified();
    });
    const transaction = second.transaction.bind(second);
    let attempts = 0;
    const observe = vi.spyOn(second, 'transaction').mockImplementation(async work => {
      const result = await transaction(work);
      if (++attempts === 1) { entered(); await gate; }
      return result;
    });
    await observer.query('BEGIN');
    await observer.query('SELECT corner_id FROM corner_facts WHERE corner_id=$1 FOR UPDATE', [id]);
    await second.query("SET lock_timeout='100ms'");
    try {
      const initial = runtime.refresh(id); await held;
      expect(attempts).toBe(1);
      await observer.query("UPDATE agent_commands SET state='pending' WHERE room_id=$1 AND reason='corner_objective'", [id]);
      await observer.query('COMMIT');
      await delivered; // Real LISTEN -> live hub -> runtime, without a manual second refresh.
      release(); await initial;
      expect(await loadCorner(second, id, false)).toMatchObject({ machine: { state: 'working' } });
      const result = await new PhoneService(second, 'https://beeline.invalid').readCorners(room, owner);
      expect(result!.corners.find(corner => corner.corner.id === id)?.state).toBe('idle');
      expect((await second.query("SELECT state FROM agent_commands WHERE room_id=$1 AND reason='corner_objective'", [id])).rows).toEqual([{ state: 'pending' }]);
      expect(errors).toEqual([]);
    } finally {
      release(); await observer.query('ROLLBACK'); unlisten();
      await listener.stop(); await runtime.stop(); observe.mockRestore();
      await second.query('RESET lock_timeout');
    }
  });

  it.each(['refresh', 'open'] as const)('SERVER-49/4A/45: %s does not update the shared System identity', async path => {
    let id = randomUUID();
    const daemon = new HelperDaemonService(first, new LiveHub());
    const phone = new PhoneService(first, 'https://beeline.invalid');
    const messageId = randomUUID().replaceAll('-', '').repeat(2);
    if (path === 'refresh') {
      await first.query(`INSERT INTO rooms(id,workspace_id,parent_id,created_by,name) VALUES($1,$2,$3,$4,'Independent corner')`, [id, workspace, room, agent]);
      await first.query('INSERT INTO corner_facts(corner_id) VALUES($1)', [id]);
    } else {
      await first.query(`UPDATE workspace_handles SET handle='lockhelper' WHERE identity_id=$1`, [agent]);
      await phone.execute('sendRoomMessage', { roomId: room, messageId, text: '@lockhelper open this corner' }, owner);
    }
    const command = path === 'open'
      ? (await daemon.execute('getAgentCommands', { roomId: room }, agent)).commands.find(command => command.sourceMessageId === messageId)
      : undefined;
    if (command) await startQueuedCommand(daemon, { roomId: room, commandId: command.id }, agent);
    await ensureSystemIdentity(first);
    await observer.query('BEGIN');
    await observer.query('SELECT id FROM identities WHERE id=$1 FOR NO KEY UPDATE', [SYSTEM_IDENTITY_ID]);
    try {
      await first.query("SET lock_timeout='500ms'");
      if (path === 'refresh') expect(await refreshCornerAttention(first, id)).toEqual({ parentId: room });
      else {
        expect(command).toBeDefined();
        id = (await daemon.execute('createCorner', { roomId: room, requestId: command!.turnRequestId, name: 'Independent-corner', objective: 'Prove independent corner opening', brief: { spec: 'Prove independent corner opening', approval: { sourceMessageId: messageId } } }, agent)).cornerId;
      }
      expect(await loadCorner(first, id, false)).toMatchObject({
        machine: { state: path === 'open' ? 'working' : 'idle' },
      });
      const visible = (await phone.readCorners(room, owner))?.corners.find(item => item.corner.id === id);
      expect(visible?.state).toBe('idle');
    } finally {
      await observer.query('ROLLBACK');
      await first.query('RESET lock_timeout');
    }
  });

  it('SERVER-1W: mergeability and check webhooks commit without cache-row / lifecycle inversion', async () => {
    const id = randomUUID(), head = '2'.repeat(40);
    await first.query(`INSERT INTO rooms(id,workspace_id,parent_id,created_by,name) VALUES($1,$2,$3,$4,'Webhook corner')`, [id, workspace, room, agent]);
    await first.query('INSERT INTO corner_facts(corner_id) VALUES($1)', [id]);
    await first.query(`UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`, [id, JSON.stringify({
      lifecycle: 'in-review', checks: 'pending', pr: { number: 2, headSha: head, targetBranch: 'main', mergeability: 'unknown', url: 'https://github.com/owner/widgets/pull/2' },
    })]);
    const pr = { number: 2, headSha: head, state: 'open', merged: false, mergeability: 'dirty',
      url: 'https://github.com/owner/widgets/pull/2', baseRef: 'main' } as const;
    const app = { installationToken: vi.fn().mockResolvedValue({ token: 'fixture' }), readPullRequest: vi.fn().mockResolvedValue(pr) } as unknown as GitHubAppClient;
    const mergeability = new GitHubOperations(first, {} as GitHubOAuthClient, app, 'secret');
    const checks = new GitHubOperations(second, {} as GitHubOAuthClient, app, 'secret');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await observer.query(`CREATE FUNCTION pause_mergeability() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.lifecycle->'pr'->>'mergeability'='dirty' THEN PERFORM pg_advisory_xact_lock(730001,3); END IF;
      RETURN NEW; END $$;
      CREATE TRIGGER aa_pause_mergeability BEFORE UPDATE ON corner_github_cache FOR EACH ROW EXECUTE FUNCTION pause_mergeability();
      SELECT pg_advisory_lock(730001,3);`);
    const refresh = mergeability.refreshStaleMergeability(id);
    let check: Promise<unknown> | undefined;
    let results: PromiseSettledResult<unknown>[] = [];
    try {
      await waiting(observer, firstPid, observerPid);
      check = checks.refreshCheckRollup({ corner_id: id, parent_id: room, author_id: agent, corner_name: 'Webhook corner',
        summary: '', repository_id: '101', installation_id: '77', has_pr: true, pr_number: '2' }, 'owner/widgets',
        { name: 'Tests', status: 'pending', headSha: head }, second, { snapshot: { token: 'fixture', pr,
          fetchStartedAt: Date.now() / 1000, rollup: { state: 'pending', total: 1, failing: [], checks: [{ name: 'Tests', status: 'pending' }] } } });
      void check.catch(() => {});
      await waiting(observer, secondPid, firstPid);
    } finally {
      await observer.query('SELECT pg_advisory_unlock(730001,3)');
      results = await Promise.allSettled([refresh, ...(check ? [check] : [])]);
      await observer.query('DROP TRIGGER aa_pause_mergeability ON corner_github_cache; DROP FUNCTION pause_mergeability()');
    }
    const logged = [...errors.mock.calls];
    errors.mockRestore();
    expect(results.every(result => result.status === 'fulfilled')).toBe(true);
    expect(logged).toEqual([]);
    const lifecycle = await checks.lifecycle(id);
    expect(lifecycle.pr?.mergeability).toBe('dirty');
    expect(lifecycle.checksSummary?.total).toBe(1);
  });

  it('merged webhook and merge reconciliation commit one repository note without message-id / journal inversion', async () => {
    await first.query(`INSERT INTO rooms(id,workspace_id,parent_id,created_by,name) VALUES($1,$2,$3,$4,'Corner')`, [corner, workspace, room, agent]);
    await first.query('INSERT INTO corner_facts(corner_id) VALUES($1)', [corner]);
    await first.query(`UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`, [corner, JSON.stringify({
      pr: { number: 1, headSha: '1'.repeat(40), url: 'https://github.com/owner/widgets/pull/1' },
    })]);
    const app = {} as GitHubAppClient;
    const reconciliation = new GitHubOperations(second, {} as GitHubOAuthClient, app, 'secret');
    vi.spyOn(reconciliation, 'deleteCornerBranch').mockResolvedValue(undefined);
    const pullRequest = { repository: 'owner/widgets', branch: 'feature/proof', title: 'Proof',
      url: 'https://github.com/owner/widgets/pull/1', number: 1, targetBranch: 'main',
      headSha: '1'.repeat(40), mergedBy: 'owner', commits: 1, files: 1 };
    let writer=0;
    const results=await concurrentWriters(first,second,db=>{
      const operations=new GitHubOperations(db,{} as GitHubOAuthClient,app,'secret');
      vi.spyOn(operations,'deleteCornerBranch').mockResolvedValue(undefined);
      return writer++===0 ? operations['processRepositoryEvent']('pull_request',{
        action:'closed',repository:{full_name:pullRequest.repository},sender:{login:'owner'},
        pull_request:{merged:true,title:pullRequest.title,html_url:pullRequest.url,
          head:{ref:pullRequest.branch},base:{ref:'main'}},
      },77) : operations['mergeCorner']({corner_id:corner,parent_id:room,author_id:agent,
        corner_name:'Corner',summary:'',repository_id:'101',installation_id:'77'},pullRequest);
    },'INSERT INTO messages(');
    expect(results).toEqual([undefined,undefined]);
    expect((await first.query(`SELECT count(*)::int count FROM messages WHERE card_type='github-event'`)).rows).toEqual([{ count: 1 }]);
    expect((await first.query(`SELECT archived_at IS NOT NULL archived FROM rooms WHERE id=$1`, [corner])).rows[0]?.archived).toBe(true);
    await first.query(`DELETE FROM messages WHERE card_type='github-event'`);
    await reconciliation['mergeCorner']({ corner_id: corner, parent_id: room, author_id: agent,
      corner_name: 'Corner', summary: '', repository_id: '101', installation_id: '77' }, pullRequest);
    expect((await first.query(`SELECT count(*)::int count FROM messages WHERE card_type='github-event'`)).rows).toEqual([{ count: 1 }]);
  });

  // Sentry 7845032581: a merge's own webhooks raced. mergeCorner holds the
  // facts row and asks for the cache row; a cache write mirrors into facts by
  // trigger. Each contender must queue on facts before it holds the cache row.
  it.each([
    { name: 'a pool GitHub fact write', expected: { checks: 'failing' },
      contend: (_ops: GitHubOperations, id: string) =>
        recordCornerGithubFact(second, id, { kind: 'github-observed', patch: { checks: 'failing' } }) },
    { name: 'the base-branch push', expected: { pr: expect.objectContaining({ baseSha: 'b'.repeat(40) }) },
      contend: (ops: GitHubOperations) => ops.processBaseBranchPush({ ref: 'refs/heads/main', after: 'b'.repeat(40),
        repository: { full_name: 'owner/widgets' } }, 77) },
  ])('Sentry 7845032581: $name waits for a merge that holds corner facts', async ({ contend, expected }) => {
    const id = randomUUID();
    await first.query(`INSERT INTO rooms(id,workspace_id,parent_id,created_by,name) VALUES($1,$2,$3,$4,'Merging corner')`, [id, workspace, room, agent]);
    await first.query('INSERT INTO corner_facts(corner_id) VALUES($1)', [id]);
    await first.query(`UPDATE corner_github_cache SET lifecycle=$2::jsonb WHERE corner_id=$1`, [id, JSON.stringify({
      lifecycle: 'in-review', checks: 'pending', pr: { number: 5, headSha: '5'.repeat(40), baseSha: 'a'.repeat(40),
        targetBranch: 'main', mergeability: 'clean', url: 'https://github.com/owner/widgets/pull/5' },
    })]);
    const app = { installationToken: vi.fn().mockResolvedValue({ token: 'fixture' }),
      readBranchHead: vi.fn().mockResolvedValue('b'.repeat(40)) } as unknown as GitHubAppClient;
    const ops = new GitHubOperations(second, {} as GitHubOAuthClient, app, 'secret');
    vi.spyOn(ops, 'refreshStaleMergeability').mockResolvedValue(undefined);
    // A deadlock victim's pooled connection is replaced; read the current backends.
    const pid = async (db: PostgresDatabase) => (await db.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid;
    const [mergePid, contenderPid] = [await pid(first), await pid(second)];
    const contenders: Promise<unknown>[] = [];
    try {
      const merge = first.transaction(async tx => {
        await lockCornerLifecycle(tx, id);
        contenders.push(contend(ops, id));
        void contenders[0]!.catch(() => {});
        await waiting(observer, contenderPid, mergePid);
        await tx.query(`SELECT gh.lifecycle FROM corner_facts fact JOIN corner_github_cache gh ON gh.corner_id=fact.corner_id
          WHERE fact.corner_id=$1 FOR UPDATE OF gh,fact`, [id]);
        await recordCornerGithubFact(tx, id, { kind: 'github-observed', patch: { lifecycle: 'done' } });
      });
      const results = [...await Promise.allSettled([merge]), ...await Promise.allSettled(contenders)];
      expect(results.map(result => result.status === 'rejected'
        ? (result.reason as { code?: string }).code ?? String(result.reason) : 'ok')).toEqual(['ok', 'ok']);
      // Neither webhook's update is lost.
      expect(await ops.lifecycle(id)).toMatchObject({ lifecycle: 'done', ...expected });
    } finally {
      await Promise.allSettled(contenders);
      await first.query('UPDATE rooms SET archived_at=now() WHERE id=$1', [id]);
    }
  });

  // PR #321 deadlock regression: quote-reply settlement in maintain_needs_you_marks
  // and answerChoice / skipChoice / closeAgentAsk must lock the asking message row
  // before room_choices and needs_you_marks so concurrent settlements from separate
  // clients serialize without PostgreSQL 40P01 deadlocks or duplicate decisions.
  it.each(['answerChoice', 'skipChoice', 'closeAgentAsk'] as const)(
    'blocked-choice-lock-order: concurrent quote-reply and %s serialize without deadlock in both directions',
    async (action) => {
      const pid = async (db: PostgresDatabase) =>
        (await db.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid;
      const [firstBackend, secondBackend] = [await pid(first), await pid(second)];

      const seedBlockerChoice = async () => {
        const threadId = randomUUID();
        await first.query(
          `INSERT INTO rooms(id,workspace_id,parent_id,created_by,name)
           VALUES($1,$2,$3,$4,'Choice lock proof')`,
          [threadId, workspace, room, agent],
        );
        await first.query('INSERT INTO corner_facts(corner_id) VALUES($1)', [threadId]);
        const daemon = new HelperDaemonService(first, new LiveHub());
        const sent = await daemon.execute(
          'message',
          {
            roomId: threadId,
            type: 'blocked',
            text: 'Choose an emulator policy.',
            ask: { question: 'Which emulator policy?', options: ['Stop and start', 'Keep pause'] },
          },
          agent,
        );
        const choiceId = (
          await first.query<{ id: string }>(
            'SELECT id FROM room_choices WHERE message_id=$1',
            [sent.messageId],
          )
        ).rows[0]!.id;
        return { threadId, messageId: sent.messageId!, choiceId };
      };

      const runAction = (db: SqlDatabase, choiceId: string, messageId: string) => {
        const phone = new PhoneService(db, 'http://test');
        if (action === 'answerChoice')
          return phone.execute('answerChoice', { choiceId, optionId: 'A' }, owner);
        if (action === 'skipChoice')
          return phone.execute('skipChoice', { choiceId }, owner);
        return closeAgentAsk(db, agent, { messageId, reason: 'withdrawn' });
      };

      // Direction 1: answerChoice/skipChoice/closeAgentAsk locks the asking message first;
      // quote-reply queues behind it without deadlocking.
      const dir1 = await seedBlockerChoice();
      try {
        const phone2 = new PhoneService(second, 'http://test');
        const contenders: Promise<unknown>[] = [];
        const matchSql = action === 'closeAgentAsk'
          ? 'SELECT id FROM messages WHERE id=$1 FOR UPDATE'
          : 'FROM room_choices WHERE id::text=$1 FOR UPDATE';
        const wrappedFirst = pauseAfterSql(first, matchSql, async () => {
          const reply = phone2.execute(
            'sendRoomReply',
            { roomId: dir1.threadId, parentMessageId: dir1.messageId, text: 'Go with A.' },
            owner,
          );
          contenders.push(reply);
          void reply.catch(() => {});
          await waiting(observer, secondBackend, firstBackend);
        });
        const firstOutcome = await Promise.allSettled([
          runAction(wrappedFirst, dir1.choiceId, dir1.messageId),
        ]);
        const secondOutcome = await Promise.allSettled(contenders);
        for (const outcome of [...firstOutcome, ...secondOutcome]) {
          expect(outcome.status, outcome.status === 'rejected' ? String(outcome.reason) : '').toBe('fulfilled');
        }
        const expectedStatus = action === 'answerChoice' ? 'answered' : action === 'skipChoice' ? 'skipped' : 'closed';
        expect(
          (await first.query('SELECT status FROM room_choices WHERE id=$1', [dir1.choiceId])).rows,
        ).toEqual([{ status: expectedStatus }]);
        expect(
          (await first.query('SELECT cleared_at IS NOT NULL cleared FROM needs_you_marks WHERE message_id=$1', [dir1.messageId])).rows,
        ).toEqual([{ cleared: true }]);
      } finally {
        await first.query('UPDATE rooms SET archived_at=now() WHERE id=$1', [dir1.threadId]);
      }

      // Direction 2: quote-reply locks the asking message and settles the choice first;
      // answerChoice/skipChoice/closeAgentAsk queues behind it without deadlocking, and
      // answerChoice/skipChoice is cleanly rejected as already decided.
      const dir2 = await seedBlockerChoice();
      try {
        const contenders: Promise<unknown>[] = [];
        const wrappedFirst = pauseAfterSql(first, 'INSERT INTO messages(', async () => {
          const competing = runAction(second, dir2.choiceId, dir2.messageId);
          contenders.push(competing);
          void competing.catch(() => {});
          await waiting(observer, secondBackend, firstBackend);
        });
        const phone1 = new PhoneService(wrappedFirst, 'http://test');
        const [replyOutcome] = await Promise.allSettled([
          phone1.execute(
            'sendRoomReply',
            { roomId: dir2.threadId, parentMessageId: dir2.messageId, text: 'Go with C.' },
            owner,
          ),
        ]);
        const [competingOutcome] = await Promise.allSettled(contenders);
        expect(replyOutcome!.status, replyOutcome!.status === 'rejected' ? String(replyOutcome!.reason) : '').toBe('fulfilled');
        if (action === 'closeAgentAsk') {
          expect(competingOutcome!.status).toBe('fulfilled');
        } else {
          expect(competingOutcome!.status).toBe('rejected');
          const reason = (competingOutcome as PromiseRejectedResult).reason as { code?: string; message?: string };
          expect(reason.code).not.toBe('40P01');
          expect(reason.message).toContain('already decided');
        }
        expect(
          (await first.query('SELECT status FROM room_choices WHERE id=$1', [dir2.choiceId])).rows,
        ).toEqual([{ status: 'closed' }]);
        expect(
          (await first.query("SELECT card->>'status' status FROM messages WHERE id=$1", [dir2.messageId])).rows,
        ).toEqual([{ status: 'closed' }]);
        expect(
          (await first.query('SELECT cleared_reason FROM needs_you_marks WHERE message_id=$1', [dir2.messageId])).rows,
        ).toEqual([{ cleared_reason: 'answered' }]);
      } finally {
        await first.query('UPDATE rooms SET archived_at=now() WHERE id=$1', [dir2.threadId]);
      }
    },
  );

  // Plain blocker replacement (with or without resetId) and an option tap on the
  // prior structured blocker in the same thread must both lock corner_facts before
  // rooms/messages/room_choices so neither deadlocks on corner_facts <-> rooms.
  it.each([undefined, null] as const)(
    'blocked-choice-lock-order: plain blocker replacement (resetId=%s) and answerChoice serialize without deadlock in both directions',
    async (resetId) => {
      const pid = async (db: PostgresDatabase) =>
        (await db.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid;
      const [firstBackend, secondBackend] = [await pid(first), await pid(second)];

      const seedBlockerChoice = async () => {
        const threadId = randomUUID();
        await first.query(
          `INSERT INTO rooms(id,workspace_id,parent_id,created_by,name)
           VALUES($1,$2,$3,$4,'Replacement lock proof')`,
          [threadId, workspace, room, agent],
        );
        await first.query('INSERT INTO corner_facts(corner_id) VALUES($1)', [threadId]);
        const daemon = new HelperDaemonService(first, new LiveHub());
        const sent = await daemon.execute(
          'message',
          {
            roomId: threadId,
            type: 'blocked',
            text: 'Choose an emulator policy.',
            ask: { question: 'Which emulator policy?', options: ['Stop and start', 'Keep pause'] },
          },
          agent,
        );
        const choiceId = (
          await first.query<{ id: string }>(
            'SELECT id FROM room_choices WHERE message_id=$1',
            [sent.messageId],
          )
        ).rows[0]!.id;
        return { threadId, messageId: sent.messageId!, choiceId };
      };

      const replaceBlocker = (db: SqlDatabase, threadId: string) =>
        new HelperDaemonService(db, new LiveHub()).execute(
          'message',
          {
            roomId: threadId,
            type: 'blocked',
            text: 'Plain blocker replacing earlier choice.',
            ...(resetId !== undefined ? { resetId } : {}),
          },
          agent,
        );

      // Direction 1: plain replacement holds corner_facts + rooms; answerChoice waits
      // cleanly at corner_facts and then sees the superseded choice as closed.
      const dir1 = await seedBlockerChoice();
      try {
        const phone2 = new PhoneService(second, 'http://test');
        const contenders: Promise<unknown>[] = [];
        const wrappedFirst = pauseAfterSql(first, 'FROM rooms WHERE id=$1 FOR UPDATE', async () => {
          const tap = phone2.execute('answerChoice', { choiceId: dir1.choiceId, optionId: 'A' }, owner);
          contenders.push(tap);
          void tap.catch(() => {});
          await waiting(observer, secondBackend, firstBackend);
        });
        const [replaceOutcome] = await Promise.allSettled([replaceBlocker(wrappedFirst, dir1.threadId)]);
        const [tapOutcome] = await Promise.allSettled(contenders);
        expect(replaceOutcome!.status, replaceOutcome!.status === 'rejected' ? String(replaceOutcome!.reason) : '').toBe('fulfilled');
        expect(tapOutcome!.status).toBe('rejected');
        const reason = (tapOutcome as PromiseRejectedResult).reason as { code?: string; message?: string };
        expect(reason.code).not.toBe('40P01');
        expect(reason.message).toContain('already decided');
        expect(
          (await first.query('SELECT status FROM room_choices WHERE id=$1', [dir1.choiceId])).rows,
        ).toEqual([{ status: 'closed' }]);
        expect(
          (await first.query('SELECT cleared_reason FROM needs_you_marks WHERE message_id=$1', [dir1.messageId])).rows,
        ).toEqual([{ cleared_reason: 'superseded' }]);
      } finally {
        await first.query('UPDATE rooms SET archived_at=now() WHERE id=$1', [dir1.threadId]);
      }

      // Direction 2: answerChoice holds corner_facts -> messages -> room_choices;
      // plain replacement waits cleanly at corner_facts and commits without deadlock.
      const dir2 = await seedBlockerChoice();
      try {
        const contenders: Promise<unknown>[] = [];
        const wrappedFirst = pauseAfterSql(first, 'FROM room_choices WHERE id::text=$1 FOR UPDATE', async () => {
          const replacing = replaceBlocker(second, dir2.threadId);
          contenders.push(replacing);
          void replacing.catch(() => {});
          await waiting(observer, secondBackend, firstBackend);
        });
        const phone1 = new PhoneService(wrappedFirst, 'http://test');
        const [tapOutcome] = await Promise.allSettled([
          phone1.execute('answerChoice', { choiceId: dir2.choiceId, optionId: 'A' }, owner),
        ]);
        const [replaceOutcome] = await Promise.allSettled(contenders);
        expect(tapOutcome!.status, tapOutcome!.status === 'rejected' ? String(tapOutcome!.reason) : '').toBe('fulfilled');
        expect(replaceOutcome!.status, replaceOutcome!.status === 'rejected' ? String(replaceOutcome!.reason) : '').toBe('fulfilled');
        expect(
          (await first.query('SELECT status FROM room_choices WHERE id=$1', [dir2.choiceId])).rows,
        ).toEqual([{ status: 'answered' }]);
      } finally {
        await first.query('UPDATE rooms SET archived_at=now() WHERE id=$1', [dir2.threadId]);
      }
    },
  );

  // place-reset-deadlock: every path that acquires lockAgentPlace must take it
  // before corner_facts/rooms/agent_commands row locks so message(blocked),
  // @agent restart, postRoomMessage, message(reply), and overlay frames never
  // invert agent-place <-> corner_facts/rooms and fail with 40P01.
  it('place-reset-deadlock: blocked message and tagged restart acquire lockAgentPlace before row locks and serialize without 40P01', async () => {
    const pid = async (db: PostgresDatabase) =>
      (await db.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid;
    const [firstBackend, secondBackend] = [await pid(first), await pid(second)];

    await first.query(`UPDATE workspace_handles SET handle='lockbee' WHERE identity_id=$1`, [agent]);
    const recordSql = (db: SqlDatabase, seen: string[]): SqlDatabase => ({
      ...db,
      query: (sql, values, preparedName) => {
        seen.push(sql);
        return db.query(sql, values, preparedName);
      },
      transaction: (work) => db.transaction((tx) => work(recordSql(tx, seen))),
    });
    const isRowLockOrWrite = (sql: string) =>
      /\bFOR\s+(?:(?:NO\s+KEY|KEY)\s+)?(?:UPDATE|SHARE)\b/i.test(sql)
      || /^\s*(?:INSERT|UPDATE|DELETE)\b/i.test(sql);

    const seedThreadTurn = async () => {
      const threadId = randomUUID();
      const sourceId = randomUUID().replaceAll('-', '').repeat(2);
      await first.query(
        `INSERT INTO rooms(id,workspace_id,parent_id,created_by,name) VALUES($1,$2,$3,$4,'Place lock proof')`,
        [threadId, workspace, room, owner],
      );
      await first.query('INSERT INTO corner_facts(corner_id) VALUES($1)', [threadId]);
      await first.query(
        `INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'@lockbee work on this')`,
        [sourceId, threadId, owner],
      );
      const command = (await createAgentCommand(first, {
        roomId: threadId, agentId: agent, sourceMessageId: sourceId, reason: 'human_tag',
      }))!;
      const invocationId = `inv-${randomUUID().slice(0, 8)}`;
      const setup = new HelperDaemonService(first, new LiveHub());
      await setup.execute('startAgentTurn', {
        roomId: threadId, requestId: command.turn_request_id, invocationId, resetId: null,
      }, agent);
      return { threadId, sourceId, command, invocationId };
    };

    // 1. Direct lock-order assertions: advisory lock precedes every row lock/write.
    const orderSeed = await seedThreadTurn();
    try {
      const blockedSql: string[] = [];
      await new HelperDaemonService(recordSql(first, blockedSql), new LiveHub()).execute(
        'message',
        { roomId: orderSeed.threadId, type: 'blocked', text: 'Need a decision.', resetId: null },
        agent,
      );
      const blockedAdvisoryIdx = blockedSql.indexOf(AGENT_PLACE_LOCK_SQL);
      const blockedFirstRowLockIdx = blockedSql.findIndex(isRowLockOrWrite);
      expect(blockedAdvisoryIdx).toBeGreaterThanOrEqual(0);
      expect(blockedFirstRowLockIdx).toBeGreaterThan(blockedAdvisoryIdx);

      const restartSql: string[] = [];
      await new PhoneService(recordSql(first, restartSql), 'http://test').execute(
        'sendRoomMessage',
        { roomId: orderSeed.threadId, text: '@lockbee restart' },
        owner,
      );
      const restartAdvisoryIdx = restartSql.indexOf(AGENT_PLACE_LOCK_SQL);
      const restartFirstRowLockIdx = restartSql.findIndex(isRowLockOrWrite);
      expect(restartAdvisoryIdx).toBeGreaterThanOrEqual(0);
      expect(restartFirstRowLockIdx).toBeGreaterThan(restartAdvisoryIdx);
    } finally {
      await first.query('UPDATE rooms SET archived_at=now() WHERE id=$1', [orderSeed.threadId]);
    }

    // 2. Concurrency proof (Reproduction PLACE-RESET-DEADLOCK):
    //    message(blocked, resetId) vs postRoomMessage(finalizeAgentInvocation)
    const blockedVsFinal = await seedThreadTurn();
    try {
      const contenders: Promise<unknown>[] = [];
      const wrappedFirst = pauseAfterSql(first, 'FROM corner_facts WHERE corner_id=$1 FOR UPDATE', async () => {
        const finalize = new HelperDaemonService(second, new LiveHub()).execute('postRoomMessage', {
          roomId: blockedVsFinal.threadId,
          requestId: blockedVsFinal.command.turn_request_id,
          text: 'Done with work.',
          harnessEnded: true,
          invocation: { id: blockedVsFinal.invocationId, requestId: blockedVsFinal.command.turn_request_id },
        }, agent);
        contenders.push(finalize);
        void finalize.catch(() => {});
        await waiting(observer, secondBackend, firstBackend);
      });
      const [blockedOutcome] = await Promise.allSettled([
        new HelperDaemonService(wrappedFirst, new LiveHub()).execute('message', {
          roomId: blockedVsFinal.threadId, type: 'blocked', text: 'Blocked mid-turn.', resetId: null,
        }, agent),
      ]);
      const [finalOutcome] = await Promise.allSettled(contenders);
      expect(blockedOutcome!.status, blockedOutcome!.status === 'rejected' ? String(blockedOutcome!.reason) : '').toBe('fulfilled');
      expect(finalOutcome!.status, finalOutcome!.status === 'rejected' ? String(finalOutcome!.reason) : '').toBe('fulfilled');
    } finally {
      await first.query('UPDATE rooms SET archived_at=now() WHERE id=$1', [blockedVsFinal.threadId]);
    }

    // 3. Concurrency proof: @lockbee restart vs message(reply, resetId)
    const restartVsReply = await seedThreadTurn();
    try {
      const contenders: Promise<unknown>[] = [];
      const wrappedFirst = pauseAfterSql(first, 'FROM corner_facts WHERE corner_id=$1 FOR UPDATE', async () => {
        const reply = new HelperDaemonService(second, new LiveHub()).execute('message', {
          roomId: restartVsReply.threadId,
          type: 'reply',
          quoteMsgId: restartVsReply.sourceId,
          text: 'Answering before restart.',
          resetId: null,
        }, agent);
        contenders.push(reply);
        void reply.catch(() => {});
        await waiting(observer, secondBackend, firstBackend);
      });
      const [restartOutcome] = await Promise.allSettled([
        new PhoneService(wrappedFirst, 'http://test').execute('sendRoomMessage', {
          roomId: restartVsReply.threadId, text: '@lockbee restart',
        }, owner),
      ]);
      const [replyOutcome] = await Promise.allSettled(contenders);
      expect(restartOutcome!.status, restartOutcome!.status === 'rejected' ? String(restartOutcome!.reason) : '').toBe('fulfilled');
      // After restart commits, the stale resetId reply is refused with 409, never 40P01.
      expect(replyOutcome!.status).toBe('rejected');
      const reason = (replyOutcome as PromiseRejectedResult).reason as { code?: string; message?: string };
      expect(reason.code).not.toBe('40P01');
      expect(reason.message).toContain('command turn cancelled');
    } finally {
      await first.query('UPDATE rooms SET archived_at=now() WHERE id=$1', [restartVsReply.threadId]);
    }

    // 4. Concurrency proof: message(blocked, resetId) vs applyHelperOverlay
    const blockedVsOverlay = await seedThreadTurn();
    try {
      const connectionId = 'overlay-place-lock-proof';
      await first.query(
        `INSERT INTO live_server_instances(instance_id,renewed_at) VALUES($1,clock_timestamp())
         ON CONFLICT(instance_id) DO UPDATE SET renewed_at=EXCLUDED.renewed_at`,
        [connectionId],
      );
      const epoch = await claimAgentConnection(first, new LiveHub(), agent, {}, { connectionId, instanceId: connectionId });
      await first.query(
        `INSERT INTO room_push_views(room_id,identity_id,session_id,instance_id,expires_at)
         VALUES($1,$2,'phone-overlay-proof',$3,NULL) ON CONFLICT DO NOTHING`,
        [blockedVsOverlay.threadId, owner, connectionId],
      );
      const contenders: Promise<unknown>[] = [];
      const wrappedFirst = pauseAfterSql(first, 'FROM rooms WHERE id=$1 FOR UPDATE', async () => {
        const overlay = applyHelperOverlay(second, agent, { connectionId, epoch }, {
          v: 1,
          agentId: agent,
          roomId: blockedVsOverlay.threadId,
          commandId: blockedVsOverlay.command.id,
          turnId: blockedVsOverlay.command.turn_request_id,
          turnGeneration: blockedVsOverlay.command.id,
          runGeneration: 0,
          kind: 'draft',
          type: 'baseline',
          revision: 1,
          offset: 0,
          text: 'Drafting while blocked',
          viewingRevision: 1,
        });
        contenders.push(overlay);
        void overlay.catch(() => {});
        await waiting(observer, secondBackend, firstBackend);
      });
      const [blockedOutcome] = await Promise.allSettled([
        new HelperDaemonService(wrappedFirst, new LiveHub()).execute('message', {
          roomId: blockedVsOverlay.threadId, type: 'blocked', text: 'Blocked during draft.', resetId: null,
        }, agent),
      ]);
      const [overlayOutcome] = await Promise.allSettled(contenders);
      expect(blockedOutcome!.status, blockedOutcome!.status === 'rejected' ? String(blockedOutcome!.reason) : '').toBe('fulfilled');
      expect(overlayOutcome!.status, overlayOutcome!.status === 'rejected' ? String(overlayOutcome!.reason) : '').toBe('fulfilled');
    } finally {
      await first.query('DELETE FROM room_push_views WHERE room_id=$1', [blockedVsOverlay.threadId]);
      await first.query('UPDATE rooms SET archived_at=now() WHERE id=$1', [blockedVsOverlay.threadId]);
    }

    // 5. Target-change proofs: handle/membership changes after lockTaggedRestartTarget
    //    never acquire a new place lock after row locks (no prelock -> target, or target swap).
    const otherAgent = 'c'.repeat(64);
    await first.query(`INSERT INTO identities(id,kind,name,handle) VALUES($1,'agent','Other','otherbee') ON CONFLICT(id) DO UPDATE SET handle='otherbee'`, [otherAgent]);
    await first.query(`INSERT INTO agents(agent_id,owner_id,machine_id) VALUES($1,$2,'machine') ON CONFLICT DO NOTHING`, [otherAgent, owner]);
    await first.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,NULL,$2,'member'),($1,$3,$2,'member') ON CONFLICT DO NOTHING`, [workspace, otherAgent, room]);
    const targetChange = await seedThreadTurn();
    try {
      await first.query(`UPDATE workspace_handles SET handle='absentbee' WHERE identity_id=$1`, [agent]);
      const noPrelockSql: string[] = [];
      const pausedNoPrelock = pauseAfterSql(first, 'beeline_workspace_handle(agent.agent_id', async () => {
        await second.query(`UPDATE workspace_handles SET handle='lockbee' WHERE identity_id=$1`, [agent]);
      });
      await expect(new PhoneService(recordSql(pausedNoPrelock, noPrelockSql), 'http://test').execute(
        'sendRoomMessage', { roomId: targetChange.threadId, text: '@lockbee restart' }, owner,
      )).rejects.toMatchObject({ status: 409, message: expect.stringContaining('agent restart target changed') });
      expect(noPrelockSql.filter((sql) => sql === AGENT_PLACE_LOCK_SQL)).toHaveLength(0);

      const swapSql: string[] = [];
      const pausedSwap = pauseAfterSql(first, AGENT_PLACE_LOCK_SQL, async () => {
        await second.query(`UPDATE workspace_handles SET handle='formerbee' WHERE identity_id=$1`, [agent]);
        await second.query(`UPDATE workspace_handles SET handle='lockbee' WHERE workspace_id=$1 AND identity_id=$2`, [workspace, otherAgent]);
      });
      await expect(new PhoneService(recordSql(pausedSwap, swapSql), 'http://test').execute(
        'sendRoomMessage', { roomId: targetChange.threadId, text: '@lockbee restart' }, owner,
      )).rejects.toMatchObject({ status: 409, message: expect.stringContaining('agent restart target changed') });
      expect(swapSql.filter((sql) => sql === AGENT_PLACE_LOCK_SQL)).toHaveLength(1);
      expect(swapSql.findIndex(isRowLockOrWrite)).toBeGreaterThan(swapSql.indexOf(AGENT_PLACE_LOCK_SQL));
    } finally {
      await first.query(`UPDATE workspace_handles SET handle='lockbee' WHERE identity_id=$1`, [agent]);
      await first.query(`DELETE FROM memberships WHERE identity_id=$1`, [otherAgent]);
      await first.query(`DELETE FROM agents WHERE agent_id=$1`, [otherAgent]);
      await first.query(`DELETE FROM identities WHERE id=$1`, [otherAgent]);
      await first.query('UPDATE rooms SET archived_at=now() WHERE id=$1', [targetChange.threadId]);
    }
  });

  it('place-reset-deadlock: deadlockObservation captures redacted 200-char blocking SQL and fingerprint on real 40P01', async () => {
    const idA = randomUUID(), idB = randomUUID();
    await first.query(
      `INSERT INTO rooms(id,workspace_id,parent_id,created_by,name)
       VALUES($1,$3,$4,$5,'Deadlock diag A'),($2,$3,$4,$5,'Deadlock diag B')`,
      [idA, idB, workspace, room, owner],
    );
    const diagnosticsPool = new PostgresDatabase('', 1, { pool: new Pool(config) });
    const monitoredPool = new Pool({ ...config, max: 2 });
    const monitored = new PostgresDatabase('', 1, {
      pool: monitoredPool, lockDiagnostics: new DatabaseLockDiagnostics(diagnosticsPool),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const waiterPid = (await monitored.query<{ pid: number }>('SELECT pg_backend_pid() pid')).rows[0]!.pid;
      const secret = 'real-deadlock-private-literal';
      const longCols = Array.from({ length: 24 }, (_, idx) => `id AS c_${idx}`).join(', ');
      const blockingSql = `SELECT ${longCols} FROM rooms WHERE id=$1 AND '${secret}' <> '' FOR UPDATE`;
      await observer.query('BEGIN');
      await observer.query("SET LOCAL deadlock_timeout='5s'");
      await observer.query('SELECT id FROM rooms WHERE id=$1 FOR UPDATE', [idB]);
      let waiterLocked!: () => void;
      const waiterReady = new Promise<void>((resolve) => { waiterLocked = resolve; });
      const victim = monitored.transaction(async (tx) => {
        await tx.query("SET LOCAL deadlock_timeout='400ms'");
        await tx.query('SELECT id FROM rooms WHERE id=$1 FOR UPDATE', [idA]);
        waiterLocked();
        await tx.query('SELECT id FROM rooms WHERE id=$1 FOR UPDATE', [idB]);
      });
      const victimFailed = expect(victim).rejects.toMatchObject({ code: '40P01' });
      await waiterReady;
      await waiting(observer, waiterPid, observerPid);
      // Put a long query with an inline literal on the blocking backend, sample it, then close the cycle.
      await observer.query('SELECT pg_sleep(0.12)');
      const blockerRequest = observer.query(blockingSql, [idA]);
      void blockerRequest.catch(() => {});
      await monitored.query('SELECT 1');
      await victimFailed;
      await blockerRequest;
      await observer.query('ROLLBACK');
      const deadlockCall = warn.mock.calls.find(([label]) => label === '[database] deadlock');
      expect(deadlockCall).toBeDefined();
      const logged = JSON.parse(deadlockCall![1]);
      expect(logged).toMatchObject({
        code: '40P01',
        observation: 'captured',
        blockers: [expect.objectContaining({
          blocking_pid: observerPid,
          queryFingerprint: expect.stringMatching(/^[a-f0-9]{16}$/),
          query: expect.stringMatching(/^SELECT id AS c_\?,/),
        })],
      });
      expect(logged.blockers[0].query.length).toBe(200);
      expect(JSON.stringify(logged)).not.toContain(secret);
    } finally {
      await observer.query('ROLLBACK').catch(() => {});
      warn.mockRestore();
      await monitored.close();
      await diagnosticsPool.close();
      await first.query('UPDATE rooms SET archived_at=now() WHERE id=ANY($1::uuid[])', [[idA, idB]]);
    }
  });
});
