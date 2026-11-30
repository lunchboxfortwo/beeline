import { expect, it } from 'vitest';
import { selectComposerAckPresentation } from './room-indicators';
import type { RoomViewAgentTurn, RoomViewIdentity } from '@beeline/api-contract/phone';
const names = ['Ruby', 'Jellybean', 'Grunt', 'Bee'];
const turns = names.map((name, index) => ({agentPubkey:name, requestId:`request-${index}`, status:'working', startedAt:100+index*20, createdAt:100+index*20}) as RoomViewAgentTurn);
const conversationIdentities = new Map(names.map(name => [name, {pubkey:name, name,kind:'agent',avatar:`/${name}.png`,face:'owl'} as RoomViewIdentity]));
const input = {isCorner:true, now:200_000, viewerPubkey:'viewer',viewerCanSend:true,conversationIdentities};
it('joins two names and carries each server receipt time and cancellation coordinates', () => {
  const ack = selectComposerAckPresentation({...input,activeTurns:turns.slice(0,2)});
  expect(ack?.label).toBe('Ruby, Jellybean brewing…');
  expect(ack?.startedAt).toBe(100);
  expect(ack?.agents?.map(agent => [agent.name,agent.startedAt,agent.stop])).toEqual([
    ['Ruby',100,{agentPubkey:'Ruby',requestId:'request-0'}],['Jellybean',120,{agentPubkey:'Jellybean',requestId:'request-1'}],
  ]);
});
it('counts three or more and keeps unauthorized cancellation controls absent', () => {
  const ack = selectComposerAckPresentation({...input,viewerCanSend:false,activeTurns:turns});
  expect(ack?.label).toBe('4 agents brewing…');
  expect(ack?.agents).toHaveLength(4);
  expect(ack?.agents?.every(agent => !agent.stop)).toBe(true);
});
it('keeps a single agent on its existing presentation', () => {
  const single={...input,activeTurnPubkey:'Ruby',activeTurnRequestId:'request-0',activeTurnStartedAt:100};
  const ack = selectComposerAckPresentation({...single,activeTurns:turns.slice(0,1)});
  expect(ack).toEqual(selectComposerAckPresentation(single));
  expect(ack?.agents).toEqual([{pubkey:'Ruby',name:'Ruby',avatar:'/Ruby.png',face:'owl',startedAt:100}]);
  expect(ack?.startedAt).toBe(100);
  expect(ack?.stop).toEqual({agentPubkey:'Ruby',requestId:'request-0'});
});

it('keeps the server-assigned face when only membership detail is available', () => {
  const agentsByPubkey = new Map(names.map(name => [name, {pubkey:name,displayName:name,face:'owl'}]));
  const ack=selectComposerAckPresentation({...input,conversationIdentities:new Map(),agentsByPubkey,activeTurns:turns});
  expect(ack?.agents?.map(agent=>agent.face)).toEqual(['owl','owl','owl','owl']);
});

it('lights a starting free agent only once its server turn is running', () => {
  const ruby = turns[0]!;
  const beebee = { ...turns[1]!, agentPubkey: 'Beebee', requestId: 'beebee-request' };
  const starting = { agentPubkey: beebee.agentPubkey, requestId: beebee.requestId, createdAt: 90,
    runtimePhase: { phase: 'starting' as const, operationId: 'wake' } };
  const withBeebee = { ...input, conversationIdentities: new Map([...conversationIdentities,
    ['Beebee', { pubkey: 'Beebee', kind: 'agent', name: 'Beebee' } as RoomViewIdentity]]) };
  // The server projects the queued command as starting while its machine is created.
  // Before startAgentTurn there is no running turn, so no line and no Stop.
  const projected = { ...withBeebee, pendingAgentCommands: [starting] };
  expect(selectComposerAckPresentation(projected)).toBeNull();
  const beside = selectComposerAckPresentation({ ...projected, activeTurns: [ruby] });
  expect(beside?.agents?.map(agent => agent.pubkey)).toEqual(['Ruby']);
  expect(beside?.stop).toEqual({ agentPubkey: 'Ruby', requestId: ruby.requestId });
  // startAgentTurn commits the WORKING turn before any output streams; the line lights then.
  const started = selectComposerAckPresentation({ ...withBeebee, activeTurns: [beebee] });
  expect(started?.label).toMatch(/^Beebee \w+…$/);
  expect(started?.startedAt).toBe(beebee.startedAt);
  expect(started?.stop).toEqual({ agentPubkey: 'Beebee', requestId: beebee.requestId });
});

it('shows no working line for a queued command that no agent is running', () => {
  const queued = [
    { agentPubkey: 'Ruby', requestId: 'queued-0', createdAt: 90 },
    { agentPubkey: 'Jellybean', requestId: 'queued-1', createdAt: 95,
      runtimePhase: { phase: 'unavailable' as const, operationId: 'offline' } },
  ];
  const projected = { ...input, pendingAgentCommands: queued };
  expect(selectComposerAckPresentation(projected)).toBeNull();
  expect(selectComposerAckPresentation({ ...projected, activeTurns: [] })).toBeNull();
});
