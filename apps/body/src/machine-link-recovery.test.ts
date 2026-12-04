import {EventEmitter} from 'node:events';
import type WebSocket from 'ws';
import {afterEach,expect,it,vi} from 'vitest';
import { LIVE_LINK_TIMING } from './live-link.js';
import {MachineLink} from './machine-link.js';

class Socket extends EventEmitter{
  readyState=0;onopen?:()=>void;onclose?:()=>void;onmessage?:(event:{data:string})=>void;
  frames:Record<string,any>[]=[];
  ping = vi.fn();
  send(raw:string){this.frames.push(JSON.parse(raw));}
  open(){this.readyState=1;this.onopen?.();}
  close(){this.readyState=3;this.onclose?.();}
  terminate(){this.close();}
  receive(frame:Record<string,unknown>){this.onmessage?.({data:JSON.stringify(frame)});}
}
const cleanups:(()=>void)[]=[];
afterEach(()=>{for(const cleanup of cleanups.splice(0))cleanup();vi.useRealTimers();});
function fixture(count=1,resumes?:EventEmitter){
  const sockets:Socket[]=[],opened=vi.fn(),closed=vi.fn(),updated=vi.fn();
  const machine=new MachineLink({baseUrl:'http://synthetic.invalid',factory:()=>{const socket=new Socket();sockets.push(socket);return socket as unknown as WebSocket;},
    ...(resumes?{subscribeResume:(listener:()=>void)=>{resumes.on('resume',listener);return()=>{resumes.off('resume',listener);};}}:{})});
  const agents=Array.from({length:count},(_,index)=>machine.attach(`agent-${index}`,{
    registration:()=>({token:`bdt_${index}`}),onOpen:opened,onClose:closed,onMessage:()=>{},onUpdateRequired:updated}));
  for(const agent of agents)agent.start();cleanups.push(()=>machine.stop());
  const register=(socket:Socket)=>{socket.open();socket.receive({type:'registered-machine',agents:agents.map(agent=>({type:'registered',agentId:agent.agentId,capabilities:{}}))});};
  return {machine,sockets,agents,opened,closed,updated,register};
}
it('uses one handshake for all machine agents and reconnects once per actual close',async()=>{
  const {machine,sockets,opened,closed,register}=fixture(24);register(sockets[0]!);
  expect(sockets[0]!.frames).toHaveLength(1);expect(sockets[0]!.frames[0]!.agents).toHaveLength(24);expect(opened).toHaveBeenCalledTimes(24);
  for(let drop=1;drop<=4;drop++){
    sockets.at(-1)!.close();await Promise.resolve();expect(sockets).toHaveLength(drop+1);register(sockets.at(-1)!);
    expect(machine.link.reconnects).toBe(drop);expect(closed).toHaveBeenCalledTimes(24*drop);
  }
});
it('closes the socket restored by a VM resume and immediately registers on one successor',async()=>{
  const resumes=new EventEmitter();const {machine,sockets,opened,closed,register}=fixture(1,resumes);
  register(sockets[0]!);
  resumes.emit('resume');await Promise.resolve();
  expect(sockets[0]!.readyState).toBe(3);
  expect(sockets).toHaveLength(2);expect(machine.link.reconnects).toBe(1);
  expect(closed).toHaveBeenCalledOnce();register(sockets[1]!);
  expect(opened).toHaveBeenCalledTimes(2);
  machine.stop();resumes.emit('resume');await Promise.resolve();
  expect(sockets).toHaveLength(2);expect(resumes.listenerCount('resume')).toBe(0);
});
it('terminates a socket that accepts writes but goes silent and registers on its successor', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
  const { pingIntervalMs, inboundTimeoutMs } = LIVE_LINK_TIMING;
  const { sockets, machine, opened, closed, register } = fixture(2);
  const original = sockets[0]!;
  const terminate = vi.spyOn(original, 'terminate');
  register(original);

  await vi.advanceTimersByTimeAsync(inboundTimeoutMs - 1);
  const pingsBeforeDeadline = Math.floor((inboundTimeoutMs - 1) / pingIntervalMs);
  expect(original.ping.mock.calls).toEqual(Array.from({ length: pingsBeforeDeadline }, () => []));
  expect(original.frames.map(frame => frame.type)).toEqual(['register-machine']);
  expect(terminate).not.toHaveBeenCalled();
  expect(sockets).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(1);
  expect(terminate).toHaveBeenCalledOnce();
  expect(closed).toHaveBeenCalledTimes(2);
  expect(machine.link.reconnects).toBe(1);
  expect(sockets).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);

  register(sockets[1]!);
  expect(opened).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(pingIntervalMs);
  expect(sockets[1]!.ping.mock.calls).toEqual([[]]);
  expect(terminate).toHaveBeenCalledOnce();
});

it.each(['pong', 'ping', 'message'])('keeps a quiet socket open with intermittent %s frames', async (frame) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
  const { pingIntervalMs, inboundTimeoutMs } = LIVE_LINK_TIMING;
  const { sockets, machine } = fixture();
  const socket = sockets[0]!;
  const terminate = vi.spyOn(socket, 'terminate');
  socket.open();

  const responseDelay = inboundTimeoutMs - pingIntervalMs;
  for (let reply = 0; reply < 4; reply++) {
    await vi.advanceTimersByTimeAsync(responseDelay);
    if (frame === 'message') socket.receive({ type: 'hello' });
    else socket.emit(frame, Buffer.alloc(0));
  }
  expect(socket.ping).toHaveBeenCalledTimes(4 * responseDelay / pingIntervalMs);
  expect(terminate).not.toHaveBeenCalled();
  expect(sockets).toHaveLength(1);
  expect(machine.link.state).toBe('connected');

  machine.stop();
  expect(vi.getTimerCount()).toBe(0);
});
it('a refused registration neither reopens nor closes the machine connection',()=>{
  const {sockets,machine}=fixture();sockets[0]!.open();
  for(const code of ['registration_failed','too_many_agents','daemon_token_required'])sockets[0]!.receive({type:'register-refused',agentId:'agent-0',code});
  expect(sockets).toHaveLength(1);expect(machine.link.state).toBe('connected');
});
it('an explicit process stop or required version update leaves the connection disconnected',async()=>{
  const {machine,sockets,register,updated}=fixture();register(sockets[0]!);
  sockets[0]!.receive({type:'force-update',minVersion:'v999.0.0'});await Promise.resolve();
  expect(updated).toHaveBeenCalledWith('v999.0.0');expect(sockets).toHaveLength(1);expect(machine.link.state).toBe('disconnected');
  machine.stop();sockets[0]!.close();await Promise.resolve();expect(sockets).toHaveLength(1);
});

it('does not register an awaiting agent again when another agent joins the same machine',()=>{
  const {machine,sockets}=fixture();sockets[0]!.open();
  const second=machine.attach('late-agent',{registration:()=>({token:'bdt_late'}),onOpen:()=>{},onClose:()=>{},onMessage:()=>{},onUpdateRequired:()=>{}});
  second.start();
  const handshakes=sockets[0]!.frames.filter(frame=>frame.type==='register-machine');
  expect(handshakes.map(frame=>frame.agents.map((agent:{agentId:string})=>agent.agentId))).toEqual([['agent-0'],['late-agent']]);
  expect(sockets).toHaveLength(1);
});
