import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ currentState: 'active', platform: 'android', listeners: new Set<(value: string) => void>(), network: new Set<(value: { isConnected: boolean; isInternetReachable?: boolean; type?: string; details?: Record<string, unknown> | null }) => void>() }));
vi.mock('react-native', () => ({
  Platform: { get OS() { return state.platform; } }, NativeModules: { RNCNetInfo: {} },
  NativeEventEmitter: class { addListener(_name: string, listener: (value: { isConnected: boolean; isInternetReachable?: boolean; type?: string; details?: Record<string, unknown> | null }) => void) {
    state.network.add(listener); return { remove: () => state.network.delete(listener) };
  } }, AppState: { get currentState() { return state.currentState; },
  addEventListener: (_event: string, listener: (value: string) => void) => {
    state.listeners.add(listener); return { remove: () => state.listeners.delete(listener) };
  } } }));
vi.mock('@/auth/monolith-session', () => ({
  MonolithRequestTimeoutError: class MonolithRequestTimeoutError extends Error {},
  MonolithSessionChangedError: class MonolithSessionChangedError extends Error {},
  monolithSession: { authorization: async () => 'fixture-access', invalidateAuthorization: vi.fn() },
}));
vi.mock('react', () => ({ useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot() }));
import { LiveConnection, useConnectionFailure, subscribeNetworkOnline, sharedLiveConnection, resetSharedLiveConnection, reconnectNow } from './live-connection';
import { handleNotificationAction } from '@/push/notification-actions';
import { PhoneSocketDisconnectedError } from './phone-socket-error';
import { MonolithRequestTimeoutError } from '@/auth/monolith-session';
import { createDiagnosticClient } from '@beeline/api-contract/diagnostics-client';
import { randomUUID } from 'node:crypto';

class Socket {
  static readonly OPEN = 1;
  static instances: Socket[] = [];
  readyState = 0;
  sent: string[] = [];
  autoPong = true;
  onopen?: () => void;
  onmessage?: (event: { data: string; wireFirstByteAt?: number }) => void;
  onclose?: () => void;
  onerror?: () => void;
  constructor(readonly url: string, readonly protocols: string[]) { Socket.instances.push(this); }
  send(frame: string) { this.sent.push(frame); if (frame === '{"type":"ping"}' && this.autoPong) this.emit({type:'pong'}); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  emit(frame: unknown) { this.onmessage?.({data:JSON.stringify(frame)}); }
  drop() { this.readyState = 3; this.onclose?.(); }
  fail() { this.onerror?.(); }
  requests() { return this.sent.map(value=>JSON.parse(value)).filter(frame=>frame.t==='req'); }
  reply(result: unknown, index = 0) { this.emit({t:'res',id:this.requests()[index].id,ok:true,result}); }
  refuse(index = 0) { this.emit({t:'res',id:this.requests()[index].id,ok:false,error:{code:'unavailable',message:'Read unavailable',retryable:true}}); }
}
const connections: LiveConnection[] = [];
function setup(authorization = vi.fn(async () => 'fixture-access')) {
  let changed = () => {};
  const invalidate = vi.fn();
  const connection = new LiveConnection({ authorization, invalidateAuthorization:invalidate,
    subscribeNetworkOnline, liveUrl:()=> 'ws://fixture.invalid/v1/phone/live', subscribeIdentityChange: listener => { changed=listener; return ()=>{}; } });
  connections.push(connection);
  return {connection,authorization,invalidate,changeIdentity:()=>changed()};
}
const tick = () => vi.advanceTimersByTimeAsync(0);

it('sends the tapped Room before pending background reads on a cold socket', async () => {
  const { connection } = setup();
  const deck = connection.request('readWorkspaces', {});
  const room = connection.request('readRoom', { roomId: 'selected', opening: true });
  const socket = await open();
  expect(socket.requests().map(request => request.op)).toEqual(['readRoom', 'readWorkspaces']);
  socket.reply({}, 0);
  socket.reply([], 1);
  await Promise.all([deck, room]);
});

it('matches native receipt timing to the request id when replies arrive out of order', async () => {
  const { connection } = setup();
  const earlier = vi.fn();
  const later = vi.fn();
  const first = connection.request('readRoom', { roomId: 'first' }, { onReceived: earlier });
  const second = connection.request('readRoom', { roomId: 'second' }, { onReceived: later });
  const socket = await open();
  const [a, b] = socket.requests();
  const firstByte = performance.now();
  socket.onmessage?.({ data: JSON.stringify({ t: 'res', id: b.id, ok: true, result: {} }), wireFirstByteAt: firstByte });
  await second;
  expect(later).toHaveBeenCalledExactlyOnceWith(expect.any(Number), firstByte);
  expect(earlier).not.toHaveBeenCalled();
  socket.emit({ t: 'res', id: a.id, ok: true, result: {}, wireFirstByteAt: firstByte });
  await first;
  expect(earlier).toHaveBeenCalledExactlyOnceWith(expect.any(Number), undefined);
});

it('does not attribute an old account request outcome to the next account',async()=>{
  let changed=()=>{};
  const record=vi.fn();
  const connection=new LiveConnection({authorization:async()=> 'fixture-access',liveUrl:()=> 'ws://fixture.invalid/v1/phone/live',
    subscribeIdentityChange:listener=>{changed=listener;return()=>{};},
    telemetry:{origin:()=>undefined,record,flush:()=>{}}});
  connections.push(connection);
  const old=connection.request('readRoom',{roomId:'old-account-room'}).catch(error=>error);
  await open();changed();await old;
  expect(record.mock.calls.some(([step])=>step.name==='operation_failed')).toBe(false);
  const current=connection.request('readWorkspaces',{});
  const socket=await open();socket.reply([]);await current;
  expect(record.mock.calls.filter(([step])=>step.name==='operation_completed').map(([step])=>step.operation)).toEqual(['readWorkspaces']);
});

it('acceptance 8: batches share the established socket, never recurse, poll or wait on ingestion before completing an action',async()=>{
  const values=new Map<string,string>();
  let connection!: LiveConnection;
  const telemetry=createDiagnosticClient({storage:{getItem:async k=>values.get(k)??null,setItem:async(k,v)=>{values.set(k,v);},getAllKeys:async()=>[...values.keys()],removeItem:async k=>{values.delete(k);}},
    uuid:randomUUID,descriptor:{platform:'android',client:'expo_native',version:'0.2.22',environment:'lab'},
    send:async batch=>{
      if(!connection.commandState().ready)throw new Error('offline');
      return connection.request('reportDiagnostics',batch);
    }});
  await telemetry.identify('fixture-viewer');
  const origin=await telemetry.context();
  connection=new LiveConnection({authorization:async()=> 'fixture-access',liveUrl:()=> 'ws://fixture.invalid/v1/phone/live',subscribeIdentityChange:()=>()=>{},
    telemetry:{origin:()=>({...origin,requestId:randomUUID()}),record:step=>{void telemetry.record(step);},flush:()=>{void telemetry.flush();}}});
  connections.push(connection);
  const action=connection.request('readWorkspaces',{});
  const socket=await open();await tick();
  const domain=socket.requests().find(r=>r.op==='readWorkspaces');
  expect(domain.diagnostic).toEqual(expect.objectContaining({sessionId:expect.any(String),actionId:expect.any(String)}));
  socket.emit({t:'res',id:domain.id,ok:true,result:[]});
  await expect(action).resolves.toEqual([]); // Telemetry acknowledgement is still withheld.
  await tick();
  expect(Socket.instances).toHaveLength(1);
  const batches=socket.requests().filter(r=>r.op==='reportDiagnostics');
  expect(batches).toHaveLength(1);
  expect(batches[0].args.events.length).toBeLessThanOrEqual(32);
  for(let i=0;i<4;i++) {
    const unanswered=socket.requests().filter(r=>r.op==='reportDiagnostics' && !r.acknowledged);
    for(const r of unanswered) { r.acknowledged=true;socket.emit({t:'res',id:r.id,ok:true,result:{accepted:r.args.events.map((e:{eventId:string})=>e.eventId)}}); }
    await tick();
  }
  const before=socket.sent.length;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(socket.sent).toHaveLength(before);
  expect(Socket.instances).toHaveLength(1);
  const events=socket.requests().filter(r=>r.op==='reportDiagnostics').flatMap(r=>r.args.events);
  expect(events.some(e=>e.operation==='reportDiagnostics')).toBe(false);
});
it('telemetry waits until the person’s reads and writes, including a follow-up read, are answered',async()=>{
  const {connection}=setup();
  const create=connection.request('createHumanCorner',{roomId:'room',title:'Thread'} as never);
  const socket=await open();
  let idle=false;
  void connection.whenIdle().then(()=>{idle=true;});
  // The created thread's first read starts in the write's own continuation.
  const read=create.then(()=>connection.request('readRoom',{roomId:'thread'}));
  socket.reply({id:'thread'});
  await tick();
  expect(socket.requests().map(frame=>frame.op)).toEqual(['createHumanCorner','readRoom']);
  expect(idle).toBe(false);
  socket.reply({room:{id:'thread'}},1);
  await read;
  await tick();
  expect(idle).toBe(true);
  await expect(connection.whenIdle()).resolves.toBeUndefined();
});
it('disposal releases telemetry still waiting for an answer',async()=>{
  const {connection}=setup();
  void connection.request('readRoom',{roomId:'room'}).catch(()=>undefined);
  await open();
  const waiting=connection.whenIdle();
  connection.dispose();
  await expect(waiting).resolves.toBeUndefined();
});
async function open() { await tick(); const socket=Socket.instances.at(-1)!;socket.open();return socket; }
function appState(next: string) { state.currentState=next;for(const listener of state.listeners)listener(next); }
beforeEach(()=>{vi.useFakeTimers();Socket.instances=[];state.currentState='active';state.platform='android';vi.stubGlobal('WebSocket',Socket);});
afterEach(()=>{resetSharedLiveConnection();for(const connection of connections.splice(0))connection.dispose();state.listeners.clear();vi.useRealTimers();vi.unstubAllGlobals();});

async function recoverRead(result: unknown = { room: { id: 'a' } }) {
  const replacement = await open();
  expect(useConnectionFailure()).toBe(false);
  expect(replacement.requests().map(frame => frame.op)).toEqual(['readWorkspaces']);
  replacement.reply({ workspaces: [] });
  await tick();
  replacement.reply(result, 1);
  return replacement;
}
async function failRecovery() {
  await tick();
  Socket.instances.at(-1)!.fail();
  await tick();
}

describe('the one phone socket', () => {
  it('reconnects once and rereads without ever announcing a recovered blip', async () => {
    const { connection, invalidate } = setup();
    const read = connection.request('readRoom', { roomId: 'a' });
    const first = await open(); first.drop();
    expect(useConnectionFailure()).toBe(false);
    await recoverRead();
    await expect(read).resolves.toEqual({ room: { id: 'a' } });
    expect(Socket.instances).toHaveLength(2);
    expect(invalidate).not.toHaveBeenCalled();
    expect(useConnectionFailure()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['open', 'read'] as const)('shows one failure only when the replacement %s fails, then readmits the socket while it shows', async stage => {
    const { connection } = setup();
    const listener = vi.fn(); await connection.register([{ '#h': ['a'] }], listener);
    const read = connection.request('readRoom', { roomId: 'a' }).catch(error => error);
    (await open()).drop();
    if (stage === 'read') await open();
    await failRecovery();
    expect(await read).toBeInstanceOf(PhoneSocketDisconnectedError);
    expect(useConnectionFailure()).toBe(true);
    expect(Socket.instances).toHaveLength(2);
    listener.mockClear();
    // Linux F07: the server is still down; each paused admission fails without a write or HTTP probe.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(Socket.instances).toHaveLength(3);
    Socket.instances[2].fail(); await tick();
    expect(useConnectionFailure()).toBe(true); expect(listener).not.toHaveBeenCalled();
    // The server is back: the next admission is the one reconcile read, and the banner clears.
    await vi.advanceTimersByTimeAsync(5_000);
    const socket = Socket.instances[3]; socket.open(); await tick();
    expect(socket.requests().map(frame => frame.op)).toEqual(['readWorkspaces']);
    socket.reply({ workspaces: [] }); await tick();
    expect(useConnectionFailure()).toBe(false);
    expect(listener).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(Socket.instances).toHaveLength(4); expect(vi.getTimerCount()).toBe(0);
  });
  it('stops readmitting the socket in the background', async () => {
    const { connection } = setup();
    const read = connection.request('readRoom', { roomId: 'a' }).catch(error => error);
    (await open()).drop(); await failRecovery(); await read;
    expect(useConnectionFailure()).toBe(true);
    appState('background');
    await vi.advanceTimersByTimeAsync(90_000);
    expect(Socket.instances).toHaveLength(2);
  });
  it('initial socket admission gets only one replacement', async () => {
    const { connection } = setup();
    const read = connection.request('readRoom', { roomId: 'a' }).catch(error => error);
    await tick(); Socket.instances[0].fail();
    expect(useConnectionFailure()).toBe(false);
    await failRecovery();
    expect(await read).toBeInstanceOf(PhoneSocketDisconnectedError);
    expect(Socket.instances).toHaveLength(2); expect(useConnectionFailure()).toBe(true);
  });
  it('shares one replacement and confirming read across concurrent failures', async () => {
    const { connection } = setup();
    const room = connection.request('readRoom', { roomId: 'a' });
    const list = connection.request('readWorkspaces', {});
    (await open()).drop();
    const socket = await open();
    expect(socket.requests()).toHaveLength(1);
    socket.reply({ workspaces: [] }); await tick();
    expect(socket.requests().map(frame => frame.op)).toEqual(['readWorkspaces', 'readRoom', 'readWorkspaces']);
    socket.reply({ workspaces: [] }, 2); socket.reply({}, 1);
    await room; await list;
    expect(Socket.instances).toHaveLength(2); expect(useConnectionFailure()).toBe(false);
  });
  it('a failed confirming read shared by several screens never starts a third socket', async () => {
    const { connection } = setup();
    const room = connection.request('readRoom', { roomId: 'a' }).catch(error => error);
    const list = connection.request('readWorkspaces', {}).catch(error => error);
    (await open()).drop(); await open(); await failRecovery();
    await room; await list;
    expect(Socket.instances).toHaveLength(2); expect(useConnectionFailure()).toBe(true);
  });
  it.each(['reactToMessage', 'sendRoomMessage', 'sendRoomReply'] as const)('does not replay an uncertain %s; it confirms connectivity with a read', async operation => {
    const { connection } = setup();
    const write = connection.request(operation, { roomId: 'a', messageId: 'm', emoji: '👍', text: 'Hello', parentMessageId: 'parent' }).catch(error => error);
    const first = await open(); first.drop();
    const replacement = await open(); replacement.reply({ workspaces: [] });
    expect(await write).toBeInstanceOf(PhoneSocketDisconnectedError);
    expect(replacement.requests().map(frame => frame.op)).toEqual(['readWorkspaces']);
    expect(useConnectionFailure()).toBe(false);
  });
  it('a socket write exception uses the same one replacement budget', async () => {
    const { connection } = setup(); await connection.register([], () => {});
    const socket = await open(); socket.send = () => { throw Error('write failed'); };
    const write = connection.request('reactToMessage', { roomId: 'a', messageId: 'm', emoji: '👍' }).catch(error => error);
    await failRecovery(); await write;
    expect(useConnectionFailure()).toBe(true); expect(Socket.instances).toHaveLength(2);
  });
  it('a failed reread cannot silently create another reconnect', async () => {
    const { connection } = setup();
    const read = connection.request('readRoom', { roomId: 'a' }).catch(error => error);
    (await open()).drop(); const socket = await open(); socket.reply({}); await tick(); socket.drop();
    await read; await tick();
    expect(useConnectionFailure()).toBe(true); expect(Socket.instances).toHaveLength(2);
  });
  it.each(['readRoom', 'reactToMessage'] as const)('%s deadlines never infer an outage or reconnect', async operation => {
    const { connection } = setup();
    const read = connection.request(operation, { roomId: 'a', messageId: 'm', emoji: '👍' }, { timeoutMs: 100 }).catch(error => error);
    const socket = await open();
    const join = connection.request('voiceJoin', { roomId: 'a' });
    await vi.advanceTimersByTimeAsync(100);
    expect(await read).toBeInstanceOf(MonolithRequestTimeoutError);
    expect(useConnectionFailure()).toBe(false); expect(socket.readyState).toBe(1);
    socket.reply({ call: { id: 'call' } }, 1); await join;
    expect(Socket.instances).toHaveLength(1);
  });
  it('replaces a half-open silent socket after a timed-out Stop using only the recovery readRoom, without readWorkspaces, replayed Stop, or idle polls', async () => {
    const { connection } = setup();
    const roomAListener = vi.fn();
    const roomBListener = vi.fn();
    await connection.register([{ '#h': ['a'] }], roomAListener);
    await connection.register([{ '#h': ['b'] }], roomBListener);
    const silent = await open();
    silent.autoPong = false;
    const stop = connection
      .request('cancelAgentTurn', { roomId: 'a', requestId: 'req-1', agentId: 'carbon' }, { timeoutMs: 100, recoverSilentSocket: true })
      .catch(error => error);
    await vi.advanceTimersByTimeAsync(100);
    // One-shot zero-DB ping is sent only after the explicit timeout.
    expect(silent.sent).toContain('{"type":"ping"}');
    expect(Socket.instances).toHaveLength(1);
    expect(useConnectionFailure()).toBe(false);
    // No pong arrives: the half-open socket is dropped and replaced before rejection settles.
    await vi.advanceTimersByTimeAsync(2_500);
    expect(await stop).toBeInstanceOf(MonolithRequestTimeoutError);
    expect(silent.readyState).toBe(3);
    expect(Socket.instances).toHaveLength(2);
    expect(useConnectionFailure()).toBe(false);
    // The recovery Room read itself confirms the replacement socket without an extra readWorkspaces.
    const recoveryRead = connection.request('readRoom', { roomId: 'a' });
    const replacement = await open();
    expect(replacement).not.toBe(silent);
    expect(replacement.requests().map(frame => frame.op)).toEqual(['readRoom']);
    expect(replacement.requests().some(frame => frame.op === 'readWorkspaces')).toBe(false);
    expect(replacement.requests().some(frame => frame.op === 'cancelAgentTurn')).toBe(false);
    replacement.reply({ room: { id: 'a', archived: true }, latestAgentTurns: [] }, 0);
    await expect(recoveryRead).resolves.toEqual({ room: { id: 'a', archived: true }, latestAgentTurns: [] });
    await tick();
    expect(roomAListener).not.toHaveBeenCalled();
    expect(roomBListener).toHaveBeenCalledWith({
      monolithLive: { type: 'invalidate', roomId: 'b', reason: 'reconnect' },
    });
    expect(useConnectionFailure()).toBe(false);
    // No periodic polls or heartbeats ever run afterward.
    const sentBeforeIdle = replacement.sent.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(replacement.sent).toHaveLength(sentBeforeIdle);
    expect(replacement.sent).not.toContain('{"type":"ping"}');
    expect(Socket.instances).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('binds silent-socket replacement confirmation strictly to Stop’s recovery readRoom even when an unrelated RPC replies first', async () => {
    const { connection } = setup();
    const roomAListener = vi.fn();
    const roomBListener = vi.fn();
    await connection.register([{ '#h': ['a'] }], roomAListener);
    await connection.register([{ '#h': ['b'] }], roomBListener);
    const silent = await open();
    silent.autoPong = false;

    // A subscribeConnected listener fires an unrelated RPC as soon as the replacement opens.
    let connectedRpc: Promise<unknown> | undefined;
    const unsubscribeConnected = connection.subscribeConnected(() => {
      connectedRpc = connection.request('readChats', { workspaceId: 'w' });
    });
    try {
      const stop = connection
        .request('cancelAgentTurn', { roomId: 'a', requestId: 'req-1', agentId: 'carbon' }, { timeoutMs: 100, recoverSilentSocket: true })
        .catch(error => error);
      await vi.advanceTimersByTimeAsync(2_600);
      expect(await stop).toBeInstanceOf(MonolithRequestTimeoutError);

      const recoveryRead = connection.request('readRoom', { roomId: 'a' });
      const replacement = await open();
      await tick();
      expect(replacement.requests().map(frame => frame.op)).toEqual(['readRoom', 'readChats']);
      expect(replacement.requests().some(frame => frame.op === 'readWorkspaces')).toBe(false);

      // The unrelated RPC replies first: it must NOT claim confirmation or invalidate Room a.
      replacement.reply({ chats: [] }, 1);
      await expect(connectedRpc).resolves.toEqual({ chats: [] });
      await tick();
      expect(roomAListener).not.toHaveBeenCalled();
      expect(roomBListener).not.toHaveBeenCalled();
      expect(replacement.requests().filter(frame => frame.op === 'readRoom')).toHaveLength(1);

      // Only Stop's recovery readRoom confirms the replacement and refreshes other open rooms.
      replacement.reply({ room: { id: 'a', archived: true }, latestAgentTurns: [] }, 0);
      await expect(recoveryRead).resolves.toEqual({ room: { id: 'a', archived: true }, latestAgentTurns: [] });
      await tick();
      expect(roomAListener).not.toHaveBeenCalled();
      expect(roomBListener).toHaveBeenCalledTimes(1);
      expect(roomBListener).toHaveBeenCalledWith({
        monolithLive: { type: 'invalidate', roomId: 'b', reason: 'reconnect' },
      });
      expect(replacement.requests().filter(frame => frame.op === 'readRoom')).toHaveLength(1);
      expect(useConnectionFailure()).toBe(false);
    } finally {
      unsubscribeConnected();
    }
  });
  it('preserves a healthy socket and in-flight voiceJoin when Stop times out but the socket answers ping', async () => {
    const { connection } = setup();
    const stop = connection
      .request('cancelAgentTurn', { roomId: 'a', requestId: 'req-1', agentId: 'carbon' }, { timeoutMs: 100, recoverSilentSocket: true })
      .catch(error => error);
    const socket = await open();
    const join = connection.request('voiceJoin', { roomId: 'a' });
    await vi.advanceTimersByTimeAsync(100);
    expect(await stop).toBeInstanceOf(MonolithRequestTimeoutError);
    expect(socket.sent).toContain('{"type":"ping"}');
    expect(socket.readyState).toBe(1);
    expect(Socket.instances).toHaveLength(1);
    expect(useConnectionFailure()).toBe(false);
    socket.reply({ call: { id: 'call' } }, 1);
    await expect(join).resolves.toEqual({ call: { id: 'call' } });
    expect(vi.getTimerCount()).toBe(0);
  });
  it('skips even the one-shot ping when frames arrived recently during the timed-out Stop wait', async () => {
    const { connection } = setup();
    const stop = connection
      .request('cancelAgentTurn', { roomId: 'a', requestId: 'req-1', agentId: 'carbon' }, { timeoutMs: 100, recoverSilentSocket: true })
      .catch(error => error);
    const socket = await open();
    socket.autoPong = false;
    await vi.advanceTimersByTimeAsync(50);
    socket.emit({ type: 'draft', roomId: 'a', agentId: 'carbon', turnId: 'req-1', text: 'still streaming' });
    await vi.advanceTimersByTimeAsync(50);
    expect(await stop).toBeInstanceOf(MonolithRequestTimeoutError);
    expect(socket.sent).not.toContain('{"type":"ping"}');
    expect(socket.readyState).toBe(1);
    expect(Socket.instances).toHaveLength(1);
    expect(useConnectionFailure()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('fails writes on a dead OPEN socket within 4 s instead of the 15 s deadline, with one shared ping', async () => {
    const { connection } = setup(); await connection.register([], () => {});
    const dead = await open();
    dead.autoPong = false;
    const sends = ['m1', 'm2', 'm3'].map(messageId => connection
      .request('sendRoomReply', { roomId: 'a', messageId, text: 'Hello', parentMessageId: 'p' } as never, { timeoutMs: 15_000, reconnectOwnedByOutbox: true })
      .catch(error => error));
    // The write goes out immediately; nothing waits on the check.
    expect(dead.requests().map(frame => frame.op)).toEqual(['sendRoomReply', 'sendRoomReply', 'sendRoomReply']);
    await vi.advanceTimersByTimeAsync(999);
    expect(dead.sent).not.toContain('{"type":"ping"}');
    await vi.advanceTimersByTimeAsync(2_501);
    expect(dead.sent.filter(frame => frame === '{"type":"ping"}')).toHaveLength(1);
    for (const send of sends) expect(await send).toBeInstanceOf(PhoneSocketDisconnectedError);
    expect(dead.readyState).toBe(3);
  });
  it('a read on the dead socket fails early too and retries once on the replacement', async () => {
    const { connection } = setup(); await connection.register([], () => {});
    const dead = await open();
    dead.autoPong = false;
    const read = connection.request('readRoom', { roomId: 'a' });
    void connection.request('sendRoomReply', { roomId: 'a', messageId: 'm', text: 'Hello', parentMessageId: 'p' } as never,
      { timeoutMs: 15_000, reconnectOwnedByOutbox: true }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(3_500);
    expect(dead.readyState).toBe(3);
    await recoverRead();
    await expect(read).resolves.toEqual({ room: { id: 'a' } });
    expect(Socket.instances).toHaveLength(2);
    expect(useConnectionFailure()).toBe(false);
  });
  it.each(['inactive', 'background'])('a silent write gets no ping once the app is %s', async next => {
    const { connection } = setup(); await connection.register([], () => {});
    const socket = await open();
    socket.autoPong = false;
    const write = (messageId: string) => void connection.request('sendRoomReply',
      { roomId: 'a', messageId, text: 'Hello', parentMessageId: 'p' } as never, { timeoutMs: 15_000, reconnectOwnedByOutbox: true }).catch(() => undefined);
    write('foreground');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(socket.sent.filter(frame => frame === '{"type":"ping"}')).toHaveLength(1);
    socket.emit({ type: 'pong' });
    appState(next);
    write('suspended');
    await vi.advanceTimersByTimeAsync(3_500);
    expect(socket.sent.filter(frame => frame === '{"type":"ping"}')).toHaveLength(1);
    expect(socket.readyState).toBe(1);
    expect(Socket.instances).toHaveLength(1);
  });
  it('a slow server on a healthy socket answers the ping and the write keeps waiting for its reply', async () => {
    const { connection } = setup(); await connection.register([], () => {});
    const socket = await open();
    const send = connection.request('sendRoomReply', { roomId: 'a', messageId: 'm', text: 'Hello', parentMessageId: 'p' } as never,
      { timeoutMs: 15_000, reconnectOwnedByOutbox: true });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(socket.sent).toContain('{"type":"ping"}');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.readyState).toBe(1);
    socket.reply({ messageId: 'm' });
    await expect(send).resolves.toEqual({ messageId: 'm' });
    expect(Socket.instances).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['open', 'read'] as const)('announces the connection banner only if the silent-socket replacement %s fails, without a third socket or readWorkspaces', async stage => {
    const { connection } = setup();
    const stop = connection
      .request('cancelAgentTurn', { roomId: 'a', requestId: 'req-1', agentId: 'carbon' }, { timeoutMs: 100, recoverSilentSocket: true })
      .catch(error => error);
    const silent = await open();
    silent.autoPong = false;
    await vi.advanceTimersByTimeAsync(2_600);
    expect(await stop).toBeInstanceOf(MonolithRequestTimeoutError);
    const recoveryRead = connection.request('readRoom', { roomId: 'a' }).catch(error => error);
    if (stage === 'read') {
      const replacement = await open();
      expect(replacement.requests().map(frame => frame.op)).toEqual(['readRoom']);
    }
    await failRecovery();
    expect(await recoveryRead).toBeInstanceOf(PhoneSocketDisconnectedError);
    expect(Socket.instances).toHaveLength(2);
    expect(Socket.instances[1]!.requests().some(frame => frame.op === 'readWorkspaces')).toBe(false);
    expect(useConnectionFailure()).toBe(true);
  });
  it('a confirming read deadline never diagnoses a broken socket or schedules another attempt', async () => {
    const { connection } = setup();
    const read = connection.request('readRoom', { roomId: 'a' }).catch(error => error);
    (await open()).drop(); const replacement = await open();
    await vi.advanceTimersByTimeAsync(20_000); await read;
    expect(useConnectionFailure()).toBe(false); expect(Socket.instances).toHaveLength(2);
    expect(replacement.readyState).toBe(1); expect(vi.getTimerCount()).toBe(0);
  });
  it('returns server refusals once without reconnecting', async () => {
    const { connection } = setup();
    const read = connection.request('readRoom', { roomId: 'a' }).catch(error => error);
    const socket = await open(); socket.refuse();
    expect(await read).toMatchObject({ code: 'unavailable' });
    expect(useConnectionFailure()).toBe(false); expect(Socket.instances).toHaveLength(1);
  });
  it('a server refusal on the confirming read proves the socket answered', async () => {
    const { connection } = setup();
    const read = connection.request('readRoom', { roomId: 'a' }).catch(error => error);
    (await open()).drop(); (await open()).refuse(); await read;
    expect(useConnectionFailure()).toBe(false); expect(Socket.instances).toHaveLength(2);
  });
  it('invalidates credentials only on the explicit authorization refusal', async () => {
    const { connection, invalidate } = setup();
    const read = connection.request('readRoom', { roomId: 'a' }).catch(error => error);
    const socket = await open();
    socket.emit({ t: 'res', id: socket.requests()[0].id, ok: false, error: { code: 'unauthorized', message: 'Sign in again', retryable: false } });
    expect(await read).toMatchObject({ code: 'unauthorized' }); expect(invalidate).toHaveBeenCalledWith('fixture-access');
    expect(Socket.instances).toHaveLength(1); expect(useConnectionFailure()).toBe(false);
  });
  it('authorization failures and deadlines before socket admission cannot infer connectivity', async () => {
    const { connection } = setup(vi.fn(async () => { throw new MonolithRequestTimeoutError(); }));
    await expect(connection.request('readRoom', { roomId: 'a' })).rejects.toBeInstanceOf(MonolithRequestTimeoutError);
    expect(Socket.instances).toHaveLength(0); expect(useConnectionFailure()).toBe(false);
  });
  it('never retries background or old-identity work', async () => {
    const { connection, changeIdentity } = setup();
    const old = connection.request('readRoom', { roomId: 'a' }).catch(error => error);
    (await open()); changeIdentity(); await old;
    expect(Socket.instances).toHaveLength(1); expect(useConnectionFailure()).toBe(false);
    const read = connection.request('readRoom', { roomId: 'b' }).catch(error => error);
    const socket = await open(); appState('background'); socket.drop(); await read;
    expect(Socket.instances).toHaveLength(2); expect(useConnectionFailure()).toBe(false);
  });
  it('an identity change during reconnect cannot replay the old read or show an old failure', async () => {
    const { connection, changeIdentity } = setup();
    const read = connection.request('readRoom', { roomId: 'a' }).catch(error => error);
    (await open()).drop(); await open(); changeIdentity(); await read;
    expect(useConnectionFailure()).toBe(false); expect(Socket.instances).toHaveLength(2);
  });
  it('a new foreground session clears an old confirmed failure', async () => {
    const { connection } = setup();
    const read = connection.request('readRoom', { roomId: 'a' }).catch(error => error);
    (await open()).drop(); await failRecovery(); await read;
    expect(useConnectionFailure()).toBe(true);
    appState('background'); appState('active'); expect(useConnectionFailure()).toBe(false);
  });
  it('abort does not close the shared socket or reconnect', async () => {
    const { connection } = setup(); const cancel = new AbortController();
    const read = connection.request('readRoom', { roomId: 'a' }, { signal: cancel.signal }).catch(error => error);
    const socket = await open(); const other = connection.request('readWorkspaces', {}); cancel.abort();
    expect(await read).toMatchObject({ name: 'AbortError' }); socket.reply({}, 1); await other;
    expect(Socket.instances).toHaveLength(1); expect(useConnectionFailure()).toBe(false);
  });
  it('idle time, offline signals and missing heartbeats never infer failure', async () => {
    const { connection } = setup(); await connection.register([], () => {}); const socket = await open();
    for (const listener of state.network) listener({ isConnected: false, isInternetReachable: false });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(socket.sent).not.toContain('{"type":"ping"}'); expect(useConnectionFailure()).toBe(false);
    expect(vi.getTimerCount()).toBe(0); expect(Socket.instances).toHaveLength(1);
  });
  it('concurrent online and foreground events share a replacement and invoke the subscribed read without probes', async () => {
    const { connection } = setup(); const listener = vi.fn(); await connection.register([{ '#h': ['a'] }], listener); await open();
    for (const online of state.network) online({ isConnected: true, isInternetReachable: true });
    appState('background'); appState('active');
    expect(listener).toHaveBeenCalledTimes(2);
    await tick();
    expect(Socket.instances).toHaveLength(2);
    expect((await open()).requests()).toHaveLength(0);
  });
  it.each([true, false])('foreground joins the notification wake even before its Room request replies (socket open=%s)', async (socketAlreadyOpen) => {
    const { connection } = setup();
    const destination = vi.fn();
    const otherRoom = vi.fn();
    await connection.register([{ '#h': ['room'] }], destination);
    await connection.register([{ '#h': ['other'] }], otherRoom);
    const oldSocket = await open();
    appState('background');
    connection.prepareNotificationRoomOpen('room');
    connection.prepareNotificationRoomOpen('room');
    const read = connection.request('readRoom', { roomId: 'room', opening: true });
    const replacement = socketAlreadyOpen ? await open() : undefined;
    appState('active');
    const socket = replacement ?? await open();
    expect(socket).not.toBe(oldSocket);
    expect(oldSocket.requests()).toHaveLength(0);
    expect(socket.requests()).toHaveLength(1);
    socket.reply({});
    await read;
    expect(Socket.instances).toHaveLength(2);
    expect(destination).not.toHaveBeenCalled();
    expect(otherRoom).toHaveBeenCalledOnce();
  });
  it('idle socket failure asks the screen to read, but does not itself show a banner', async () => {
    const { connection } = setup(); const listener = vi.fn(); await connection.register([{ '#h': ['a'] }], listener);
    (await open()).drop(); expect(listener).toHaveBeenCalledOnce(); expect(useConnectionFailure()).toBe(false);
  });
  it.each(['android', 'ios', 'web'])('%s reopens idle push coverage without a pre-admission read or repeating failed admission', async platform => {
    state.platform = platform;
    const { connection } = setup();
    await connection.register([{ '#h': ['a'] }], () => {});
    const first = await open();
    const upload = connection.request('reportDiagnostics', {} as never, { reconnectOwnedByOutbox: true })
      .catch(() => undefined);
    first.drop();
    await upload;
    await tick();
    expect(Socket.instances).toHaveLength(2);
    const replacement = Socket.instances[1]!;
    expect(replacement.requests()).toHaveLength(0);
    replacement.fail();
    await tick();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(Socket.instances).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(useConnectionFailure()).toBe(false);
  });
  it('a diagnostic upload cannot hide a socket close from the Room covering read', async () => {
    const { connection } = setup();
    let room = { working:true, replies:[] as string[] };
    const reads:Promise<unknown>[]=[];
    await connection.register([{ '#h':['a'] }], () => {
      reads.push(connection.request('readRoom',{roomId:'a'}).then(view=>{ room=view as unknown as typeof room; }));
    });
    const first=await open();
    const upload=connection.request('reportDiagnostics',{} as never,{reconnectOwnedByOutbox:true}).catch(error=>error);
    first.drop();
    await upload;await tick();
    expect(Socket.instances).toHaveLength(2);
    const next=await open();
    next.reply({working:false,replies:['Yes. 14:00 UTC is 9:00 AM EST.']});
    await Promise.all(reads);
    expect(room).toEqual({working:false,replies:['Yes. 14:00 UTC is 9:00 AM EST.']});
    await vi.advanceTimersByTimeAsync(600_000);
    expect(Socket.instances).toHaveLength(2);
    expect(next.requests()).toHaveLength(1);
    expect(useConnectionFailure()).toBe(false);
  });
  it.each([
    ['foreground', 'sendRoomMessage'], ['foreground', 'sendRoomReply'],
    ['online', 'sendRoomMessage'], ['online', 'sendRoomReply'],
  ] as const)('recovers a silently lost native socket on %s before %s', async (trigger, operation) => {
    const { connection } = setup();
    const reads: Promise<unknown>[] = [];
    await connection.register([{ '#h': ['a'] }], () => {
      reads.push(connection.request('readRoom', { roomId: 'a' }).catch(error => error));
    });
    const lost = await open();
    const release = connection.view('a');
    // The OS lost this TCP path while JavaScript retained OPEN and received
    // neither error nor close. It can still accept frames without delivering them.
    if (trigger === 'foreground') {
      appState('background');
      await vi.advanceTimersByTimeAsync(125_000);
      appState('active');
    } else {
      for (const online of state.network) online({ isConnected: true, isInternetReachable: true });
    }
    await tick();
    expect(Socket.instances).toHaveLength(2);
    const replacement = await open();
    expect(replacement).not.toBe(lost);
    expect(replacement.sent.map(frame => JSON.parse(frame))).toContainEqual({ type: 'viewing', roomId: 'a', viewing: true });
    replacement.reply({ room: { id: 'a' } });
    await Promise.all(reads);
    const input = { roomId: 'a', messageId: 'next-send', text: 'After returning' };
    const sending = operation === 'sendRoomReply'
      ? connection.request(operation, { ...input, parentMessageId: 'parent' })
      : connection.request(operation, input);
    replacement.reply({ messageId: 'next-send' }, 1);
    await expect(sending).resolves.toEqual({ messageId: 'next-send' });
    expect(lost.requests()).toHaveLength(0);
    expect(useConnectionFailure()).toBe(false);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(Socket.instances).toHaveLength(2);
    expect(replacement.requests()).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
    release();
  });
  it('a native-closed socket without its callback is replaced by the next read', async () => {
    const { connection } = setup(); await connection.register([], () => {}); const first = await open(); first.readyState = 3;
    const read = connection.request('readRoom', { roomId: 'a' }); const next = await open(); next.reply({}); await read;
    expect(next).not.toBe(first); expect(useConnectionFailure()).toBe(false);
  });
  it('preserves Room subscriptions and view ownership across replacement', async () => {
    const { connection } = setup(); const stop = await connection.register([{ '#h': ['a'] }], () => {});
    const first = await open(); const release = connection.view('a'); const read = connection.request('readRoom', { roomId: 'a' });
    first.drop(); const next = await recoverRead(); await read;
    expect(next.sent.map(value => JSON.parse(value))).toContainEqual({ type: 'viewing', roomId: 'a', viewing: true });
    release(); stop(); expect(next.sent.map(value => JSON.parse(value))).toContainEqual({ type: 'unsubscribe', roomId: 'a' });
  });
  it('delivers live events as-is without a client replay cache', async () => {
    const { connection } = setup(); const first = vi.fn(); await connection.register([{ '#h': ['a'] }], first); const socket = await open();
    const event = { type: 'draft', roomId: 'a', agentId: 'agent', turnId: 'turn', text: 'Current text' };
    socket.emit(event); expect(first).toHaveBeenCalledWith({ monolithLive: event });
    const later = vi.fn(); await connection.register([{ '#h': ['a'] }], later); expect(later).not.toHaveBeenCalled();
  });
  it('the shared production owner removes native online listeners on dispose', () => {
    sharedLiveConnection(); expect(state.network.size).toBe(1); resetSharedLiveConnection(); expect(state.network.size).toBe(0);
  });
});

describe('unchanged socket ownership guarantees', () => {
it('an old request deadline cannot announce a failure after resume', async () => {
    const { connection } = setup();
    const old = connection.request('readRoom', { roomId: 'a' }, { timeoutMs: 100 }).catch(error => error);
    const socket = await open();
    appState('background'); appState('active');
    await vi.advanceTimersByTimeAsync(100); await old;
    expect(useConnectionFailure()).toBe(false);
    const read = connection.request('readRoom', { roomId: 'a' });
    const replacement = await open(); replacement.reply({}); await read;
    socket.fail(); socket.drop();
    expect(Socket.instances).toHaveLength(2);
    expect(replacement.readyState).toBe(1);
    expect(useConnectionFailure()).toBe(false);
  });
it('foreground replacement never replays a write whose acceptance is unknown', async () => {
    const { connection } = setup();
    const writing = connection.request('sendRoomMessage', { roomId: 'a', messageId: 'uncertain', text: 'Before backgrounding' }).catch(error => error);
    const first = await open();
    appState('background'); appState('active');
    expect(await writing).toBeInstanceOf(PhoneSocketDisconnectedError);
    const replacement = await open();
    expect(first.requests()).toHaveLength(1);
    expect(replacement.requests()).toHaveLength(0);
    expect(useConnectionFailure()).toBe(false);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(replacement.requests()).toHaveLength(0);
    expect(Socket.instances).toHaveLength(2);
  });
it('a request deadline waiting for authorization cannot announce a socket failure', async () => {
    const { connection } = setup(vi.fn(() => new Promise<string>(() => {})));
    const read = connection.request('readRoom', { roomId: 'a' }, { timeoutMs: 100 }).catch(error => error);
    await vi.advanceTimersByTimeAsync(100);
    expect(await read).toBeInstanceOf(MonolithRequestTimeoutError);
    expect(Socket.instances).toHaveLength(0);
    expect(useConnectionFailure()).toBe(false);
  });
it('browser online invokes the same read and disposal removes its listener',async()=>{
    state.platform='web';const browser=new EventTarget();vi.stubGlobal('window',browser);
    const {connection}=setup();const listener=vi.fn();await connection.register([{'#h':['a']}],listener);await open();
    browser.dispatchEvent(new Event('online'));expect(listener).toHaveBeenCalledTimes(1);
    connection.dispose();browser.dispatchEvent(new Event('online'));expect(listener).toHaveBeenCalledTimes(1);
  });
it('a rejected image metadata read cannot disconnect a send awaiting its acknowledgement',async()=>{
    const {connection}=setup();const send=connection.request('sendRoomMessage',{roomId:'a',messageId:'image',text:''});
    const socket=await open();const metadata=connection.request('readMediaMetadata',{objectId:'media'}).catch(error=>error);
    socket.emit({t:'res',id:socket.requests()[1].id,ok:false,error:{code:'unknown_phone_operation',message:'unknown_phone_operation',retryable:false}});
    expect(await metadata).toMatchObject({code:'unknown_phone_operation'});
    expect(socket.readyState).toBe(1);expect(useConnectionFailure()).toBe(false);
    socket.reply({messageId:'image'});await expect(send).resolves.toEqual({messageId:'image'});
    expect(Socket.instances).toHaveLength(1);
  });
it('never opens with authorization completed after sign-out',async()=>{
    let release!:(token:string)=>void;const authorization=vi.fn(()=>new Promise<string>(resolve=>{release=resolve;}));const {connection,changeIdentity}=setup(authorization);
    await connection.register([],()=>{});changeIdentity();release('old-access');await tick();expect(Socket.instances).toHaveLength(0);
  });
it('an old view release cannot hide the new identity’s view',async()=>{
    const {connection,changeIdentity}=setup();await connection.register([],()=>{});await open();const oldRelease=connection.view('a');changeIdentity();
    connection.reconnectNow();const socket=await open();connection.view('a');oldRelease();
    expect(socket.sent.map(value=>JSON.parse(value)).filter(frame=>frame.type==='viewing')).toEqual([{type:'viewing',roomId:'a',viewing:true}]);
  });
it('subscribes open Rooms without resume cursors and asks the server again for a joining screen',async()=>{
    const {connection}=setup();const listener=vi.fn();const stop=await connection.register([{'#h':['a']}],listener);const socket=await open();
    expect(socket.sent.map(value=>JSON.parse(value))[0]).toEqual({type:'subscribe',roomIds:['a'],sidebarPreviews:false,roomStateProjections:true});
    const other=await connection.register([{'#h':['a']}],()=>{});expect(socket.sent.map(value=>JSON.parse(value)).filter(frame=>frame.type==='subscribe')).toHaveLength(2);
    stop();expect(socket.sent.some(value=>JSON.parse(value).type==='unsubscribe')).toBe(false);other();expect(socket.sent.some(value=>JSON.parse(value).type==='unsubscribe')).toBe(true);
  });
});


describe('inline notification actions resume the background connection', () => {
  const response = (grantId: string) => ({
    actionIdentifier: 'grant-once',
    notification: { request: { identifier: grantId, content: {
      data: { categoryId: 'beeline-grant', grantId },
    } } },
  });
  it.each(['android', 'ios'] as const)('%s sends concurrent actions once on a fresh socket without foregrounding', async platform => {
    const { connection } = setup();
    const warm = connection.request('readWorkspaces', {});
    const stale = await open(); stale.reply({ workspaces: [] }); await warm;
    appState('background');
    const present = vi.fn(async () => {});
    const dismiss = vi.fn(async () => {});
    const decideGrant = vi.fn((grantId: string, decision: 'once' | 'always' | 'deny') =>
      connection.runNotificationAction(() => connection.request('decideAgentGrant', { grantId, decision })));
    const deps = { platform, decideGrant, present, dismiss, sendReply: vi.fn(), newMessageId: () => 'unused',
      handled: { claim: async () => true }, inFlight: new Map() };
    const first = handleNotificationAction(response('grant-a'), deps);
    const duplicate = handleNotificationAction(response('grant-a'), deps);
    const second = handleNotificationAction(response('grant-b'), deps);
    const fresh = await open();
    expect(fresh).not.toBe(stale);
    expect(stale.requests().map(frame => frame.op)).toEqual(['readWorkspaces']);
    expect(fresh.requests().map(frame => frame.args.grantId)).toEqual(['grant-a', 'grant-b']);
    fresh.reply({ status: 'once' }); fresh.reply({ status: 'once' }, 1);
    await expect(Promise.all([first, duplicate, second])).resolves.toEqual(['done', null, 'done']);
    expect(decideGrant).toHaveBeenCalledTimes(2);
    expect(dismiss.mock.calls).toEqual([['grant-a', 'grant'], ['grant-b', 'grant']]);
    expect(present).not.toHaveBeenCalled();
    expect(state.currentState).toBe('background');
    expect(useConnectionFailure()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    // Another later press has its own background wake, not the old OPEN path.
    const later = handleNotificationAction(response('grant-c'), deps);
    const newest = await open(); expect(newest).not.toBe(fresh);
    newest.reply({ status: 'once' }); await expect(later).resolves.toBe('done');
    expect(dismiss).toHaveBeenLastCalledWith('grant-c', 'grant');
    expect(dismiss).toHaveBeenCalledTimes(3);
  });
  it('keeps the foreground socket and shares a cold background handshake', async () => {
    const { connection } = setup();
    const warm = connection.request('readWorkspaces', {});
    const socket = await open(); socket.reply({}); await warm;
    const foreground = connection.runNotificationAction(() => connection.request('decideAgentGrant', { grantId: 'a', decision: 'deny' }));
    socket.reply({}, 1); await foreground;
    expect(Socket.instances).toHaveLength(1);
    appState('background'); socket.drop();
    const cold = connection.request('readWorkspaces', {});
    await tick();
    const action = connection.runNotificationAction(() => connection.request('decideAgentGrant', { grantId: 'b', decision: 'once' }));
    const opening = await open(); opening.reply({}); opening.reply({}, 1);
    await Promise.all([cold, action]);
    expect(Socket.instances).toHaveLength(2);
  });
});


it('a rejected notification operation releases ownership so the next press gets a fresh connection', async () => {
  const { connection } = setup();
  appState('background');
  const refused = connection.runNotificationAction(() =>
    connection.request('decideAgentGrant', { grantId: 'denied', decision: 'once' })).catch(error => error);
  const previous = await open(); previous.refuse();
  expect(await refused).toBeInstanceOf(Error);
  const next = connection.runNotificationAction(() =>
    connection.request('decideAgentGrant', { grantId: 'next', decision: 'deny' }));
  const fresh = await open();
  expect(fresh).not.toBe(previous);
  fresh.reply({ status: 'denied' });
  await expect(next).resolves.toEqual({ status: 'denied' });
  expect(previous.requests()).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('attaches sinceWatermarks on subscribe and reconnect, marks watermarkReplayed only when a token was sent without a gap, and clears watermarks on watermark-gap and identity reset', async () => {
  const { connection, changeIdentity } = setup();
  const admissions: Array<{ watermark?: string; replayed?: boolean }> = [];
  const stop = await connection.register([{ '#h': ['room-a'] }], (event) => {
    if ('monolithLive' in event && event.monolithLive.type === 'subscribed') {
      admissions.push({
        watermark: event.monolithLive.coverageWatermark,
        replayed: event.watermarkReplayed,
      });
    }
  });
  const first = await open();
  const initialSubscribe = first.sent.map((frame) => JSON.parse(frame)).find((frame) => frame.type === 'subscribe');
  expect(initialSubscribe).toEqual({
    type: 'subscribe',
    roomIds: ['room-a'],
    sidebarPreviews: false,
    roomStateProjections: true,
  });

  // Initial subscribe sent no token: fresh watermark is recorded, but not marked replayed.
  first.emit({ type: 'subscribed', roomId: 'room-a', coverageWatermark: 'wm-sub-1' });
  expect(admissions.at(-1)).toEqual({ watermark: 'wm-sub-1', replayed: undefined });

  // Reconnect attaches sinceWatermarks automatically and marks clean admission replayed.
  first.drop();
  const second = await open();
  const reconnectSubscribe = second.sent.map((frame) => JSON.parse(frame)).find((frame) => frame.type === 'subscribe');
  expect(reconnectSubscribe).toEqual({
    type: 'subscribe',
    roomIds: ['room-a'],
    sidebarPreviews: false,
    roomStateProjections: true,
    sinceWatermarks: { 'room-a': 'wm-sub-1' },
  });
  second.emit({ type: 'subscribed', roomId: 'room-a', coverageWatermark: 'wm-sub-2' });
  expect(admissions.at(-1)).toEqual({ watermark: 'wm-sub-2', replayed: true });

  // readRoom response updates watermark; watermark-gap clears it and blocks replay proof on that admission.
  const readPromise = connection.request('readRoom', { roomId: 'room-a' });
  second.reply({ coverageWatermark: 'wm-read-2' });
  await readPromise;
  second.drop();
  const gapped = await open();
  gapped.emit({ type: 'invalidate', roomId: 'room-a', reason: 'watermark-gap' });
  gapped.emit({ type: 'subscribed', roomId: 'room-a', coverageWatermark: 'wm-post-gap' });
  expect(admissions.at(-1)).toEqual({ watermark: 'wm-post-gap', replayed: undefined });

  // A gap without a subsequent subscribed clears the token so the next reconnect omits sinceWatermarks.
  gapped.emit({ type: 'invalidate', roomId: 'room-a', reason: 'watermark-gap' });
  gapped.drop();
  const third = await open();
  const postGapSubscribe = third.sent.map((frame) => JSON.parse(frame)).find((frame) => frame.type === 'subscribe');
  expect(postGapSubscribe.sinceWatermarks).toBeUndefined();
  third.emit({ type: 'subscribed', roomId: 'room-a', coverageWatermark: 'wm-before-reset' });
  expect(admissions.at(-1)).toEqual({ watermark: 'wm-before-reset', replayed: undefined });

  // Identity reset clears watermarks too.
  changeIdentity();
  connection.reconnectNow();
  const fourth = await open();
  const postResetSubscribe = fourth.sent.map((frame) => JSON.parse(frame)).find((frame) => frame.type === 'subscribe');
  expect(postResetSubscribe.sinceWatermarks).toBeUndefined();
  stop();
});

it('does not report watermarkReplayed when a token-bearing subscribe is silently skipped before a tokenless admission', async () => {
  let storedWatermark: string | undefined = 'wm-prior';
  const connection = new LiveConnection({
    authorization: async () => 'fixture-access',
    liveUrl: () => 'ws://fixture.invalid/v1/phone/live',
    subscribeIdentityChange: () => () => {},
    coverageWatermark: (roomId) => (roomId === 'room-a' ? storedWatermark : undefined),
    onCoverageWatermark: (roomId, watermark) => {
      if (roomId === 'room-a') storedWatermark = watermark;
    },
    onWatermarkGap: (roomId) => {
      if (roomId === 'room-a') storedWatermark = undefined;
    },
  });
  connections.push(connection);
  const admissions: Array<{ watermark?: string; replayed?: boolean }> = [];
  const stopFirst = await connection.register([{ '#h': ['room-a'] }], (event) => {
    if ('monolithLive' in event && event.monolithLive.type === 'subscribed') {
      admissions.push({
        watermark: event.monolithLive.coverageWatermark,
        replayed: event.watermarkReplayed,
      });
    }
  });
  const socket = await open();
  const firstSubscribe = socket.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === 'subscribe');
  expect(firstSubscribe).toHaveLength(1);
  expect(firstSubscribe[0].sinceWatermarks).toEqual({ 'room-a': 'wm-prior' });

  // Server silently skips the token-bearing subscribe (no subscribed frame emitted).
  // Later on the same socket, the token is gone and another subscribe sends no sinceWatermarks.
  storedWatermark = undefined;
  const stopSecond = await connection.register([{ '#h': ['room-a'] }], () => undefined);
  const subscribes = socket.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === 'subscribe');
  expect(subscribes).toHaveLength(2);
  expect(subscribes[1].sinceWatermarks).toBeUndefined();

  // The server admits the tokenless subscribe with a fresh watermark; replay must NOT be claimed.
  socket.emit({ type: 'subscribed', roomId: 'room-a', coverageWatermark: 'wm-fresh' });
  expect(storedWatermark).toBe('wm-fresh');
  expect(admissions).toEqual([{ watermark: 'wm-fresh', replayed: undefined }]);

  // After a clean socket reconnect, single-flight replay proof works again.
  socket.drop();
  const nextSocket = await open();
  const reconnectSubscribe = nextSocket.sent.map((frame) => JSON.parse(frame)).find((frame) => frame.type === 'subscribe');
  expect(reconnectSubscribe.sinceWatermarks).toEqual({ 'room-a': 'wm-fresh' });
  nextSocket.emit({ type: 'subscribed', roomId: 'room-a', coverageWatermark: 'wm-replayed' });
  expect(admissions.at(-1)).toEqual({ watermark: 'wm-replayed', replayed: true });

  stopSecond();
  stopFirst();
});

// Defensive: RNCNetInfo 11.4.1 Android emits on type/generation/reachability changes, not strength/linkSpeed alone.
it('Reproduction netinfo-capability-drop (defensive): injected Android same-Wi-Fi capability payloads do not drop a live send, while interface switches still refresh', async () => {
  const { connection } = setup(); await connection.register([{ '#h': ['a'] }], () => {}); await open();
  const wifi = (strength: number, linkSpeed: number) => ({ type: 'wifi', isConnected: true, isInternetReachable: true,
    details: { ssid: 'Office', bssid: 'aa:bb', ipAddress: '10.0.0.2', subnet: '255.255.255.0', strength, linkSpeed, frequency: 5180 } });
  for (const listener of state.network) listener(wifi(90, 433));
  const socket = await open();
  const send = connection.request('sendRoomMessage', { roomId: 'a', messageId: 'm1', text: 'Hello' });
  for (const listener of state.network) { listener(wifi(74, 300)); listener(wifi(68, 240)); }
  expect(socket.readyState).toBe(1); expect(Socket.instances).toHaveLength(2);
  socket.reply({ messageId: 'm1' }); await expect(send).resolves.toEqual({ messageId: 'm1' });
  for (const listener of state.network) listener({ type: 'cellular', isConnected: true, isInternetReachable: true, details: { cellularGeneration: '5g' } });
  await tick(); expect(socket.readyState).toBe(3); expect(Socket.instances).toHaveLength(3);
});

it('Reproduction post-activity-silent-write: an unrelated frame after a write re-arms watchWriteSilence instead of waiting on the 15 s deadline', async () => {
  const { connection } = setup(); await connection.register([], () => {}); const dead = await open(); dead.autoPong = false;
  const send = connection.request('sendRoomMessage', { roomId: 'a', messageId: 'm1', text: 'Hello' }, { timeoutMs: 15_000, reconnectOwnedByOutbox: true }).catch(error => error);
  await vi.advanceTimersByTimeAsync(200); dead.emit({ type: 'draft', roomId: 'a', agentId: 'carbon', turnId: 't1', text: 'hi' });
  await vi.advanceTimersByTimeAsync(999); expect(dead.sent).not.toContain('{"type":"ping"}');
  await vi.advanceTimersByTimeAsync(1); expect(dead.sent.filter(frame => frame === '{"type":"ping"}')).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(2_500);
  expect(await send).toBeInstanceOf(PhoneSocketDisconnectedError); expect(dead.readyState).toBe(3); expect(Socket.instances).toHaveLength(2);
});
