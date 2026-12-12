import { startQueuedTurn } from './test-fixtures/queued-turn.test-support.js';
import {DaemonService} from './daemon-service.js';
import {PhoneService} from './phone-service.js';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {migratedDatabase,type PgliteDatabase} from './test-support.js';
import {ConnectionPresence,SERVER_LEASE_RENEW_MS} from './connection-presence.js';
import { authorizeCommandOutput, createAgentCommand } from './agent-command.js';
import {LiveHub} from './live.js';
import {interruptAgentTurns} from './agent-turn-end.js';

const ROOM='22222222-2222-4222-8222-222222222222',WORKSPACE='11111111-1111-4111-8111-111111111111';
const AGENT='b'.repeat(64),HUMAN='a'.repeat(64);
let database:PgliteDatabase,live:LiveHub,presence:ConnectionPresence;
beforeEach(async()=>{
  database=await migratedDatabase();live=new LiveHub();
  await database.query(`INSERT INTO identities(id,kind,name,handle) VALUES($1,'human','Owner',NULL),($2,'agent','Bee','bee')`,[HUMAN,AGENT]);
  await database.query('INSERT INTO agents(agent_id,owner_id) VALUES($1,$2)',[AGENT,HUMAN]);
  await database.query(`INSERT INTO workspaces(id,name) VALUES($1,'Hive')`,[WORKSPACE]);
  await database.query(`INSERT INTO rooms(id,workspace_id,name) VALUES($1,$2,'General')`,[ROOM,WORKSPACE]);
  await database.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role)
    VALUES($1,$2,$3,'member'),($1,NULL,$3,'member'),($1,$2,$4,'owner')`,[WORKSPACE,ROOM,AGENT,HUMAN]);
  presence=new ConnectionPresence(database,live);
});
afterEach(async()=>{await presence.stop();vi.restoreAllMocks();await database.close();});
const body=async()=>(await database.query<{body:Record<string,unknown>}>(`SELECT body FROM live_outputs WHERE agent_id=$1 AND kind='presence' LIMIT 1`,[AGENT])).rows[0]?.body;
async function claimed(connectionId='connection'){
  const source={connectionId,epoch:await presence.claimConnection(AGENT,{connectionId})};
  const command=(await createAgentCommand(database,{roomId:ROOM,agentId:AGENT,sourceMessageId:null,reason:'system'}))!;
  await database.transaction(db=>startQueuedTurn(db, ROOM, AGENT, command.id));
  return {source,command};
}
it('keeps a closed connection’s item pending for the same helper to continue',async()=>{
  const {source,command}=await claimed();await presence.releaseConnection(AGENT,source.connectionId);
  expect((await database.query('SELECT state FROM agent_commands WHERE id=$1',[command.id])).rows)
    .toEqual([{state:'pending'}]);
  expect((await database.query('SELECT status FROM agent_turns WHERE request_id=$1',[command.turn_request_id])).rows).toEqual([{status:'cancelled'}]);
  expect(await body()).toMatchObject({status:'offline'});
});
it('a late close of an older socket cannot release the current owner',async()=>{
  await presence.claimConnection(AGENT,{connectionId:'old'});const {source,command}=await claimed('new');
  await presence.releaseConnection(AGENT,'old');
  expect((await database.query('SELECT state FROM agent_commands WHERE id=$1',[command.id])).rows)
    .toEqual([{state:'pending'}]);
  expect(await body()).toMatchObject({status:'online',held:true,connectionId:'new'});
});
it('a replacement connection interrupts the old execution while leaving its answer pending',async()=>{
  const {command}=await claimed('old');
  await presence.claimConnection(AGENT,{connectionId:'new',lifecycleId:'same-process'});
  await presence.claimConnection(AGENT,{connectionId:'restarted',lifecycleId:'new-process'});
  expect((await database.query('SELECT state FROM agent_commands WHERE id=$1',[command.id])).rows)
    .toEqual([{state:'pending'}]);
  expect((await database.query('SELECT status,ended_at FROM agent_turns WHERE request_id=$1',[command.turn_request_id])).rows)
    .toEqual([{status:'cancelled',ended_at:expect.any(Date)}]);
  const daemon=new DaemonService(database,live);
  expect((await daemon.execute('getAgentCommands',{},AGENT)).commands.map(item=>item.id)).toContain(command.id);
  await daemon.execute('startAgentTurn',{roomId:ROOM,requestId:command.turn_request_id},AGENT);
  expect((await database.query('SELECT status,ended_at FROM agent_turns WHERE request_id=$1',[command.turn_request_id])).rows)
    .toEqual([{status:'working',ended_at:null}]);
});
it('turn age and incoming messages never arm a presence or stalled-turn watchdog',async()=>{
  const {command}=await claimed();const schedule=vi.spyOn(globalThis,'setTimeout');
  await database.query(`UPDATE agent_turns SET created_at=now()-interval '1 day' WHERE request_id=$1`,[command.turn_request_id]);
  live.publish({type:'invalidate',roomId:ROOM,reason:'postgres:agent_turns',requestId:command.turn_request_id,agentId:AGENT});
  live.publish({type:'invalidate',roomId:ROOM,reason:'message'});await Promise.resolve();
  expect(schedule).not.toHaveBeenCalled();
  expect((await database.query('SELECT state FROM agent_commands WHERE id=$1',[command.id])).rows).toEqual([{state:'pending'}]);
});
it('a late registration repair and old transport start cannot interrupt or revive the newest execution',async()=>{
  const {source,command}=await claimed('old');
  const current={connectionId:'new',epoch:await presence.claimConnection(AGENT,{connectionId:'new'})};
  const daemon=new DaemonService(database,live);
  await daemon.execute('startAgentTurn',{roomId:ROOM,requestId:command.turn_request_id},AGENT,source);
  expect((await database.query('SELECT status FROM agent_turns WHERE request_id=$1',[command.turn_request_id])).rows).toEqual([{status:'cancelled'}]);
  await daemon.execute('startAgentTurn',{roomId:ROOM,requestId:command.turn_request_id},AGENT,current);
  await interruptAgentTurns(database,AGENT,current.epoch);
  expect((await database.query('SELECT status,connection_epoch FROM agent_turns WHERE request_id=$1',[command.turn_request_id])).rows)
    .toEqual([{status:'working',connection_epoch:current.epoch}]);
});
it('retains one aggregate server lease while actual connections are held',async()=>{
  const release=presence.holdServerConnection();await presence.renewLease();
  expect((await database.query('SELECT 1 FROM live_server_instances WHERE instance_id=$1',[presence.instanceId])).rowCount).toBe(1);
  release();release();await presence.stop();
});
// Reproduction emberus-picker: an idle helper's server let its lease lapse, so the model picker said offline.
it('keeps an idle server lease current so the model picker reaches a connected helper',async()=>{
  vi.useFakeTimers({toFake:['setInterval','clearInterval']});
  try {
    await presence.start();
    await presence.claimConnection(AGENT,{connectionId:'connection'});
    await database.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,NULL,$2,'owner')`,[WORKSPACE,HUMAN]);
    const phone=new PhoneService(database,'http://test');
    const check=()=>phone.execute('refreshAgentModelCatalog',{workspaceId:WORKSPACE,agentId:AGENT,check:true},HUMAN);
    // No socket traffic for two minutes: only the timer renews the lease.
    await database.query(`UPDATE live_server_instances SET renewed_at=clock_timestamp()-interval '120 seconds' WHERE instance_id=$1`,[presence.instanceId]);
    await expect(check()).resolves.toEqual({status:'offline'});
    await vi.advanceTimersByTimeAsync(SERVER_LEASE_RENEW_MS);
    const fresh=async()=>(await database.query(`SELECT 1 FROM live_server_instances WHERE instance_id=$1
      AND renewed_at>clock_timestamp()-interval '10 seconds'`,[presence.instanceId])).rowCount;
    for (let attempt=0;attempt<50&&!await fresh();attempt++) await new Promise(resolve=>setTimeout(resolve,20));
    await expect(check()).resolves.toEqual({status:'requested'});
    // A stopped (crashed) server renews nothing; its held row lapses with its lease.
    await presence.stop();
    await database.query(`UPDATE live_server_instances SET renewed_at=clock_timestamp()-interval '120 seconds' WHERE instance_id=$1`,[presence.instanceId]);
    await vi.advanceTimersByTimeAsync(SERVER_LEASE_RENEW_MS*3);
    await expect(check()).resolves.toEqual({status:'offline'});
  } finally { vi.useRealTimers(); }
});
// Reproduction turn-write-reject: a stale server lease no longer refuses a claimed turn's output.
it('accepts a claimed turn’s output while its server instance lease is stale',async()=>{
  const {command}=await claimed();
  const daemon=new DaemonService(database,live);
  await database.query(`UPDATE live_server_instances SET renewed_at=clock_timestamp()-interval '161 seconds' WHERE instance_id=$1`,[presence.instanceId]);
  await daemon.postCornerMessage({ roomId:ROOM, cornerId:ROOM, requestId:command.turn_request_id, text:'Live turn write' },AGENT);
  await database.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,NULL,$2,'owner')`,[WORKSPACE,HUMAN]);
  const room=await new PhoneService(database,'http://test').readRoom(ROOM,HUMAN);
  expect(room?.messages.filter(message=>message.text==='Live turn write')).toHaveLength(1);
});
it.each([
  ["DELETE FROM agent_commands",'no command row'],
])('explains output refusal after %s',async(sql,reason)=>{
  const {command}=await claimed();vi.spyOn(console,'error').mockImplementation(()=>{});
  await database.query(sql);
  await expect(database.transaction(db=>authorizeCommandOutput(db,ROOM,AGENT,command.turn_request_id)))
    .rejects.toThrow('command output authority rejected: '+reason);
});
