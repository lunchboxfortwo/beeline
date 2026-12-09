import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FlyMachines } from './fly-machines.js';
import { FreeAgentService, freeAgentConfigFromEnv, tokenHash } from './free-agents.js';
import { LiveHub } from './live.js';
import { PhoneService } from './phone-service.js';
import { DaemonService } from './daemon-service.js';
import { claimAgentConnection, releaseAgentConnection } from './connection-presence.js';
import {
  MODEL_AGENT,
  MODEL_OWNER,
  MODEL_ROOM,
  MODEL_WORKSPACE,
  ownedModelFixture,
} from './test-fixtures/owned-model.js';
import { selectComposerAckPresentation } from '../../mobile/sources/buzz/room-indicators.js';

let fixture: Awaited<ReturnType<typeof ownedModelFixture>>, phone: PhoneService, live: LiveHub;
const image = 'new-release';
beforeEach(async () => {
  fixture = await ownedModelFixture();
  live = new LiveHub();
  phone = new PhoneService(fixture.db, 'https://synthetic.test');
  await fixture.db.query(`UPDATE agent_connections SET released_at=clock_timestamp()`);
  await fixture.db.query(
    `UPDATE agent_commands SET state='complete',completed_at=clock_timestamp()`,
  );
  await fixture.db.query('DELETE FROM agent_turns');
  await fixture.db.query(`UPDATE identities SET name='Beebee',handle='beebee' WHERE id=$1`, [
    MODEL_AGENT,
  ]);
  await fixture.db.query(
    `UPDATE free_agents SET state='sleeping',fly_machine_id='m1' WHERE agent_id=$1`,
    [MODEL_AGENT],
  );
  await fixture.db.query(
    `INSERT INTO memberships(workspace_id,room_id,identity_id,role)
    VALUES($1,NULL,$3,'owner'),($1,$2,$3,'owner')`,
    [MODEL_WORKSPACE, MODEL_ROOM, MODEL_OWNER],
  );
});
afterEach(async () => {
  vi.useRealTimers();
  await fixture.db.close();
});
const config = () =>
  freeAgentConfigFromEnv(
    { BEELINE_FREE_AGENT_SEAL_KEY: 'synthetic', FLY_FREE_AGENT_IMAGE: image },
    'https://synthetic.test',
  )!;
/** The composer line the app draws from a server room view: working turns only. */
const composerLine = async () => {
  const room = (await phone.readRoom(MODEL_ROOM, MODEL_OWNER))!;
  return selectComposerAckPresentation({ isCorner: false, now: Date.now(), viewerPubkey: MODEL_OWNER, viewerCanSend: true,
    activeTurns: room.latestAgentTurns.filter(turn => turn.status === 'working'),
    conversationIdentities: new Map([[MODEL_AGENT, { pubkey: MODEL_AGENT, kind: 'agent', name: 'Beebee' }]]) });
};
const send = (text: string) =>
  phone.execute('sendRoomMessage', { roomId: MODEL_ROOM, text: `@beebee ${text}` }, MODEL_OWNER);

it('queues the first message before a machine exists and completes it after boot', async () => {
  const daemon = new DaemonService(fixture.db, live);
  await fixture.db.query('UPDATE free_agents SET fly_machine_id=NULL');
  const sent = await send('my first message');
  const queued = await daemon.execute('getAgentCommands', {}, MODEL_AGENT);
  expect(queued.commands).toHaveLength(1);
  const item = queued.commands[0]!;
  expect((await fixture.db.query('SELECT fly_machine_id FROM free_agents')).rows).toEqual([{ fly_machine_id: null }]);
  expect(item).not.toHaveProperty('modelCredential');
  const create = vi.fn(async () => {
    expect(await phone.liveRoomCommands(MODEL_ROOM, MODEL_OWNER)).toEqual([
      expect.objectContaining({ requestId: item.turnRequestId, runtimePhase: { phase: 'starting', operationId: expect.any(String) } }),
    ]);
    // The machine is still being created: nothing runs, so no working line and no Stop.
    expect(await composerLine()).toBeNull();
    return Response.json({ id: 'first-machine' });
  });
  const provider = new FlyMachines('synthetic', 'first-boot', async (url, init) =>
    init?.method === 'POST' ? create() : Response.json(new URL(String(url)).pathname.endsWith('/machines') ? [] : { id: 'first-machine', state: 'started', config: { image } }));
  await new FreeAgentService(fixture.db, config(), provider, async () => ({ exchangeToken: 'synthetic' })).reconcile(MODEL_AGENT);
  expect(create).toHaveBeenCalledTimes(1);
  await daemon.execute('startAgentTurn', { roomId: MODEL_ROOM, requestId: item.turnRequestId }, MODEL_AGENT);
  // The turn is running before its first output: the line and Stop appear now.
  const running = await composerLine();
  expect(running?.label).toBe(`Beebee ${running!.verb!.gerund.toLowerCase()}…`);
  expect(running?.stop).toEqual({ agentPubkey: MODEL_AGENT, requestId: item.turnRequestId });
  await daemon.execute('postRoomMessage', { roomId: MODEL_ROOM, requestId: item.turnRequestId, text: 'First message answered.' }, MODEL_AGENT);
  expect(await composerLine()).toBeNull();
  expect((await fixture.db.query('SELECT state FROM agent_commands WHERE source_message_id=$1', [sent.messageId])).rows).toEqual([{ state: 'complete' }]);
  const room = await phone.readRoom(MODEL_ROOM, MODEL_OWNER);
  expect(room?.messages.some(message => message.text === 'First message answered.')).toBe(true);
  expect(room?.pendingAgentCommands).toEqual([]);
});

it('uses the provisioned model credential through runtime catch-up', async () => {
  const daemon = new DaemonService(fixture.db, live);
  const first = await send('original first message'), second = await send('original second message');
  const source = { connectionId: 'current-image-helper', epoch: await claimAgentConnection(
    fixture.db, live, MODEL_AGENT, {}, { connectionId: 'current-image-helper', instanceId: 'synthetic-server' }) };
  const provider = new FlyMachines('synthetic', 'proof', async (url) => Response.json(String(url).endsWith('/machines') ? [] : {
    id: 'm1', state: 'started', instance_id: 'current', config: { image },
  }));
  const service = new FreeAgentService(fixture.db, config(), provider, async () => ({ exchangeToken: 'synthetic' }));
  // Registration and listener catch-up both admit this acquisition while the
  // original messages are still pending. A serving helper must remain ready.
  await service.reconcileAll();
  const pending = await daemon.execute('getAgentCommands', { roomId: MODEL_ROOM }, MODEL_AGENT);
  const generationId = 'original-messages';
  await daemon.execute('startAgentTurn',{roomId:MODEL_ROOM,requestId:pending.commands[0]!.turnRequestId},MODEL_AGENT);
  const workingRoom = (await phone.readRoom(MODEL_ROOM, MODEL_OWNER))!;
  const working = workingRoom.latestAgentTurns.find(turn => turn.status === 'working')!;
  expect(workingRoom.pendingAgentCommands).toHaveLength(1);
  const workingAck = selectComposerAckPresentation({ isCorner: false, now: Date.now(),
    activeTurnPubkey: working.agentPubkey, activeTurnRequestId: working.requestId,
    conversationIdentities: new Map([[MODEL_AGENT, { pubkey: MODEL_AGENT, kind: 'agent', name: 'Beebee' }]]) });
  expect(workingAck?.label).not.toContain('starting');
  expect(workingAck).not.toBeNull();
  expect(pending.commands.map(command => command.source.id)).toEqual([first.messageId, second.messageId]);
  const actor = await fixture.credentials.authenticate(fixture.db, fixture.token, MODEL_ROOM);
  expect(actor.binding.commandId).toBe(pending.commands[0]!.id);
  for(const item of pending.commands)await daemon.execute('postRoomMessage',{roomId:MODEL_ROOM,requestId:item.turnRequestId,text:'Both original messages answered.'},MODEL_AGENT);
  expect((await fixture.db.query('SELECT state FROM free_agents WHERE agent_id=$1', [MODEL_AGENT])).rows)
    .toEqual([{ state: 'sleeping' }]);
  expect((await fixture.db.query('SELECT state FROM agent_commands WHERE source_message_id=ANY($1::text[])',
    [[first.messageId, second.messageId]])).rows).toEqual([{ state: 'complete' }, { state: 'complete' }]);
  expect((await phone.readRoom(MODEL_ROOM, MODEL_OWNER))?.messages.some(message => message.text === 'Both original messages answered.')).toBe(true);
});


function lab(initial = 'stopped', oldImage = 'old-release', createdTarget = 'started') {
  let state=initial, currentImage=oldImage, version='original';
  const calls:string[]=[];
  const hooks:{update?:()=>Promise<void>;suspend?:()=>Promise<void>;failUpdate?:boolean}={};
  const machine=()=>({id:'m1',state,instance_id:version,config:{image:currentImage,rootfs:{persist:'always'}}});
  const provider=new FlyMachines('synthetic','lab',async(url,init)=>{
    const address=new URL(String(url)),path=address.pathname.split('/machines')[1]!;
    if(init?.method==='GET'&&path==='/m1')return Response.json(machine());
    if(init?.method==='GET'&&path==='')return Response.json([machine()]);
    calls.push(`${init?.method} ${path}`);
    if(init?.method==='POST'&&path==='/m1'){
      await hooks.update?.();if(hooks.failUpdate)return new Response('unavailable',{status:500});
      const update=JSON.parse(String(init.body));expect(update.current_version).toBe(version);
      expect(update.config.rootfs).toEqual({persist:'always'});
      currentImage=update.config.image;version='replacement';state=state==='started'?'started':'stopped';return Response.json(machine());
    }
    if(path==='/m1/wait'){
      expect(address.searchParams.get('instance_id')).toBe(version);
      const states=address.searchParams.getAll('state');
      if(state==='created'&&states.includes(createdTarget))state=createdTarget;
      if(!states.includes(state))return new Response('state not reached',{status:408});
    }
    else if(path==='/m1/start'){expect(['stopped','suspended','created']).toContain(state);state='started';}
    else if(path==='/m1/suspend'){await hooks.suspend?.();state='suspended';}
    else throw new Error(`Unexpected Fly call ${path}`);
    return Response.json({});
  });
  const service=(owner='synthetic-server')=>new FreeAgentService(fixture.db,config(),provider,async()=>({exchangeToken:'synthetic'}),undefined,owner);
  return {calls,hooks,service,state:()=>state};
}

it.each(['stopped','suspended','created','started'])('observes the replaced %s machine and starts it only when required',async initial=>{
  const runtime=lab(initial);await send('saved message');
  await Promise.all([runtime.service().reconcile(MODEL_AGENT,true),runtime.service().reconcile(MODEL_AGENT,true)]);
  expect(runtime.calls).toEqual(['POST /m1','GET /m1/wait',...(initial==='started'?[]:['POST /m1/start','GET /m1/wait'])]);expect(runtime.state()).toBe('started');
  expect((await fixture.db.query(`SELECT state,runtime_owner FROM free_agents`)).rows).toEqual([{state:'sleeping',runtime_owner:null}]);
  expect((await fixture.db.query(`SELECT 1 FROM agent_commands WHERE state='pending'`)).rowCount).toBe(1);
});

it('visits old-image idle mappings independently of retired state without provisioning idle identities',async()=>{
  const runtime=lab();await runtime.service().reconcileAll();expect(runtime.state()).toBe('stopped');
  runtime.calls.length=0;await fixture.db.query(`UPDATE free_agents SET fly_machine_id=NULL`);
  await runtime.service().reconcileAll();expect(runtime.calls).toEqual([]);
});

it('registration and release never erase in-flight operation ownership',async()=>{
  const runtime=lab();let unblock!:()=>void;
  const wait=new Promise<void>(resolve=>{unblock=resolve;});runtime.hooks.update=()=>wait;
  await send('during preparation');const operation=runtime.service().reconcile(MODEL_AGENT,true);
  await vi.waitFor(()=>expect(runtime.calls).toContain('POST /m1'));
  const owner=(await fixture.db.query(`SELECT runtime_owner,runtime_operation_id FROM free_agents`)).rows;
  await claimAgentConnection(fixture.db,live,MODEL_AGENT,{}, {connectionId:'replacement',instanceId:'synthetic-server'});
  await releaseAgentConnection(fixture.db,live,MODEL_AGENT,'replacement');
  expect((await fixture.db.query(`SELECT runtime_owner,runtime_operation_id FROM free_agents`)).rows).toEqual(owner);
  await runtime.service().reconcile(MODEL_AGENT,true);unblock();await operation;
  expect(runtime.calls.filter(call=>call==='POST /m1')).toHaveLength(1);
});

it('hands a peer work committed during suspension and resumes the completed snapshot',async()=>{
  const runtime=lab('started',image);const service=runtime.service(),peer=runtime.service();
  await claimAgentConnection(fixture.db,live,MODEL_AGENT,{}, {connectionId:'serving',instanceId:'synthetic-server'});
  const off=await fixture.db.client.listen('beeline_live_v1',payload=>{
    const event=JSON.parse(payload);if(event.table==='free_agents'&&event.agentId)peer.kick(event.agentId);
  });
  runtime.hooks.suspend=async()=>{await send('while suspending');await peer.reconcile(MODEL_AGENT);};
  await service.reconcile(MODEL_AGENT);
  await vi.waitFor(()=>expect(runtime.state()).toBe('started'));
  expect(runtime.calls).toEqual(['POST /m1/suspend','GET /m1/wait','POST /m1/start','GET /m1/wait']);
  await off();await peer.reconcile(MODEL_AGENT);
});

it('free-thinking-1 projects startup before the VM responds without a working line, and clears it on wake failure', async () => {
  const runtime = lab();
  const receipt = await send('saved');
  const notifications: { table: string; roomId: string; agentId?: string }[] = [];
  const unsubscribe = await fixture.db.client.listen('beeline_live_v1', raw => notifications.push(JSON.parse(raw)));
  const startupLine = async () => {
    const commands = await phone.liveRoomCommands(MODEL_ROOM, MODEL_OWNER);
    const room = await phone.readRoom(MODEL_ROOM, MODEL_OWNER);
    expect(commands).toEqual(room!.pendingAgentCommands);
    expect(commands?.[0]?.requestId).toBe(receipt.pendingAgentCommands![0]!.requestId);
    return composerLine();
  };
  runtime.hooks.update = async () => {
    const progress = await startupLine();
    expect(notifications.filter(event => event.table === 'agent_commands')).toEqual([
      expect.objectContaining({ roomId: MODEL_ROOM }),
    ]);
    expect(notifications.find(event => event.table === 'agent_commands')).not.toHaveProperty('agentId');
    // The command is projected as starting, but no turn runs yet: no line, no Stop.
    expect((await phone.liveRoomCommands(MODEL_ROOM, MODEL_OWNER))?.[0]?.runtimePhase?.phase).toBe('starting');
    expect(progress).toBeNull();
  };
  runtime.hooks.failUpdate = true;
  await expect(runtime.service().reconcile(MODEL_AGENT, true)).rejects.toThrow('HTTP 500');
  expect(runtime.calls).toEqual(['POST /m1']);
  expect(await startupLine()).toBeNull();
  expect(notifications.filter(event => event.table === 'agent_commands')).toHaveLength(2);
  await unsubscribe();
  expect((await fixture.db.query(`SELECT 1 FROM agent_commands WHERE state='pending'`)).rowCount).toBe(1);
  expect((await fixture.db.query(`SELECT runtime_owner FROM free_agents`)).rows).toEqual([{ runtime_owner: null }]);
});

it('full read and send receipt show the accepted pending command without a synthetic working turn',async()=>{
  const receipt=await send('before boot');const room=(await phone.readRoom(MODEL_ROOM,MODEL_OWNER))!;
  expect(room.pendingAgentCommands).toEqual(receipt.pendingAgentCommands);
  expect((await fixture.db.query(`SELECT 1 FROM agent_turns WHERE status='working'`)).rowCount).toBe(0);
  const pending=room.pendingAgentCommands![0]!;
  const ack=await composerLine();
  expect(pending.runtimePhase).toBeUndefined();
  expect(ack).toBeNull();
});

it('adopts a lost create result using the original bootstrap without replaying create',async()=>{
  await fixture.db.query('UPDATE free_agents SET fly_machine_id=NULL');await send('first boot');
  let created:import('./fly-machines.js').FreeAgentMachineSpec|undefined;let creates=0;
  const machine=()=>created?{id:'created',state:'started',instance_id:'v1',config:{image,env:created.env}}:undefined;
  const provider:import('./fly-machines.js').FreeAgentMachines={
    async list(){return[];},async find(){return machine();},async read(){return machine();},
    async create(spec){creates++;created=spec;throw new TypeError('create reply lost');},
    async update(){throw new Error('must not update');},async start(){throw new Error('must not start');},
    async suspend(){throw new Error('must not suspend');},async waitFor(){},async destroy(){throw new Error('must not destroy');},reconnect(){return this;},
  };
  const service=new FreeAgentService(fixture.db,config(),provider,async()=>({exchangeToken:'fixture'}));
  await expect(service.reconcile(MODEL_AGENT)).rejects.toThrow('create reply lost');
  await service.reconcile(MODEL_AGENT);
  expect(creates).toBe(1);
  expect((await fixture.db.query('SELECT fly_machine_id,bootstrap_hash FROM free_agents')).rows)
    .toEqual([{fly_machine_id:'created',bootstrap_hash:tokenHash(created!.env.BEELINE_FREE_AGENT_BOOTSTRAP!)}]);
});

it('Stop during image preparation withdraws the pending command without a synthetic working turn',async()=>{
  const runtime=lab();let unblock!:()=>void;
  const wait=new Promise<void>(resolve=>{unblock=resolve;});runtime.hooks.update=()=>wait;
  const receipt=await send('please stop');const service=runtime.service();const operation=service.reconcile(MODEL_AGENT,true);
  await vi.waitFor(()=>expect(runtime.calls).toContain('POST /m1'));
  await phone.execute('cancelAgentTurn',{roomId:MODEL_ROOM,agentId:MODEL_AGENT,requestId:receipt.pendingAgentCommands![0]!.requestId},MODEL_OWNER);
  unblock();await operation;
  expect((await phone.readRoom(MODEL_ROOM,MODEL_OWNER))!.pendingAgentCommands).toEqual([]);
  expect((await fixture.db.query("SELECT state FROM agent_commands WHERE source_message_id=$1",[receipt.messageId])).rows).toEqual([{state:'cancelled'}]);
});

it('removal during create retains the tombstone, refuses bootstrap and cleans only that machine',async()=>{
  await fixture.db.query('UPDATE free_agents SET fly_machine_id=NULL');await send('during create');
  let unblock!:()=>void;const wait=new Promise<void>(resolve=>{unblock=resolve;});let started=false,exists=false;
  let bootstrap='';const destroyed:string[]=[];
  const machine=()=>exists?{id:'retired-machine',state:'started',instance_id:'v1',config:{image}}:undefined;
  const provider:import('./fly-machines.js').FreeAgentMachines={
    async list(){return[];},async find(){return machine();},async read(){return machine();},
    async create(spec){bootstrap=spec.env.BEELINE_FREE_AGENT_BOOTSTRAP!;started=true;await wait;exists=true;return{id:'retired-machine'};},
    async update(){throw new Error('must not update');},async start(){throw new Error('must not start');},
    async suspend(){throw new Error('must not suspend');},async waitFor(){},async destroy(id){destroyed.push(id);exists=false;},reconnect(){return this;},
  };
  const service=new FreeAgentService(fixture.db,config(),provider,async()=>({exchangeToken:'fixture'}));
  const operation=service.reconcile(MODEL_AGENT);await vi.waitFor(()=>expect(started).toBe(true));
  await phone.execute('removeAgent',{workspaceId:MODEL_WORKSPACE,agentId:MODEL_AGENT},MODEL_OWNER);
  unblock();await operation;await service.cleanupRemoved(MODEL_AGENT);
  expect(await service.bootstrap(bootstrap)).toBeUndefined();expect(destroyed).toEqual(['retired-machine']);
  expect((await fixture.db.query('SELECT fly_machine_id,removal_cleaned_at FROM free_agents')).rows)
    .toEqual([{fly_machine_id:null,removal_cleaned_at:expect.any(Date)}]);
});

it('replaces a busy snapshot immediately and retains its queued work',async()=>{
  const runtime=lab('suspended');
  await fixture.db.query("UPDATE agent_commands SET state='pending' WHERE id='synthetic-command'");
  await runtime.service().reconcile(MODEL_AGENT,true);
  expect(runtime.calls).toEqual(['POST /m1','GET /m1/wait','POST /m1/start','GET /m1/wait']);expect(runtime.state()).toBe('started');
  expect((await fixture.db.query("SELECT state FROM agent_commands WHERE id='synthetic-command'")).rows).toEqual([{state:'pending'}]);
});

it('records a hosted startup failure visibly and terminates the item without an offline notice', async () => {
  const daemon = new DaemonService(fixture.db, live);
  await send('first message');
  await lab('suspended', image).service().reconcile(MODEL_AGENT);
  expect((await phone.liveRoomCommands(MODEL_ROOM, MODEL_OWNER))?.[0]?.runtimePhase?.phase).toBe('starting');
  const item = (await daemon.execute('getAgentCommands', {}, MODEL_AGENT)).commands[0]!;
  const reason = 'ACP error -32000: Authentication required: Configure an API key or log in';
  await daemon.execute('startAgentTurn', { roomId: MODEL_ROOM, requestId: item.id, available: false, failureReason: reason }, MODEL_AGENT);
  expect((await daemon.execute('getAgentCommands', {}, MODEL_AGENT)).commands).toEqual([]);
  const room = (await phone.readRoom(MODEL_ROOM, MODEL_OWNER))!;
  expect(room.latestAgentTurns.find(turn => turn.requestId === item.id)).toMatchObject({ status: 'failed' });
  expect(room.pendingAgentCommands).toEqual([]);
  expect(room.messages.some(message => message.systemEvent?.consequence === reason)).toBe(true);
  expect((await fixture.db.query('SELECT failure_reason FROM agent_turns WHERE request_id=$1', [item.id])).rows).toEqual([{ failure_reason: reason }]);
  expect(room.messages.some(message => message.text?.includes('connect again'))).toBe(false);
});

it('closes an older hosted helper empty-turn report quietly', async () => {
  const daemon = new DaemonService(fixture.db, live);
  await send('first message');
  await lab('suspended', image).service().reconcile(MODEL_AGENT);
  const item = (await daemon.execute('getAgentCommands', {}, MODEL_AGENT)).commands[0]!;
  await daemon.execute('startAgentTurn', { roomId: MODEL_ROOM, requestId: item.id, available: false,
    failureReason: 'Agent harness ended without a public answer' }, MODEL_AGENT);
  expect((await daemon.execute('getAgentCommands', {}, MODEL_AGENT)).commands).toEqual([]);
  const room = (await phone.readRoom(MODEL_ROOM, MODEL_OWNER))!;
  expect(room.latestAgentTurns.find(turn => turn.requestId === item.id)).toMatchObject({ status: 'complete' });
  expect(room.messages.some(message => message.systemEvent)).toBe(false);
});

it('does not replace the image on queue or reconnect signals', async () => {
  const runtime = lab('started');
  await send('saved work');
  await runtime.service().reconcile(MODEL_AGENT);
  await runtime.service().reconcile(MODEL_AGENT);
  expect(runtime.calls).toEqual([]);
  await runtime.service().reconcileAll();
  expect(runtime.calls).toEqual(['POST /m1', 'GET /m1/wait']);
});

it.each(['started','stopped'])('observes a just-created machine become %s and starts it once if needed', async createdTarget => {
  const runtime = lab('created', image, createdTarget);
  await send('first work while Fly is preparing the Machine');
  await Promise.all([runtime.service().reconcile(MODEL_AGENT), runtime.service().reconcile(MODEL_AGENT)]);
  expect(runtime.calls).toEqual(['GET /m1/wait', ...(createdTarget==='stopped' ? ['POST /m1/start','GET /m1/wait'] : [])]);
  expect(runtime.state()).toBe('started');
});
