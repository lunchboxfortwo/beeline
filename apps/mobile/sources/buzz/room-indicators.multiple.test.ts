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

it('keeps a starting free agent beside a regular turn through helper pickup', () => {
  const ruby = turns[0]!;
  const beebee = { ...turns[1]!, agentPubkey: 'Beebee', requestId: ruby.requestId };
  const pending = { agentPubkey: beebee.agentPubkey, requestId: beebee.requestId, createdAt: 90,
    runtimePhase: { phase: 'starting' as const, operationId: 'wake' } };
  const mixed = { ...input, conversationIdentities: new Map([...conversationIdentities,
    ['Beebee', { pubkey: 'Beebee', kind: 'agent', name: 'Beebee' } as RoomViewIdentity]]),
    activeTurnPubkey: ruby.agentPubkey, activeTurnRequestId: ruby.requestId,
    activeTurnStartedAt: ruby.startedAt, pendingAgentCommands: [pending] };
  for (const activeTurns of [undefined, [ruby], [ruby, beebee]]) {
    const ack = selectComposerAckPresentation({ ...mixed, activeTurns });
    expect(ack?.label).toBe('Ruby, Beebee brewing…');
    expect(ack?.agents?.map(agent => [agent.pubkey, agent.startedAt, agent.stop])).toEqual([
      ['Ruby', ruby.startedAt, { agentPubkey: 'Ruby', requestId: ruby.requestId }],
      ['Beebee', activeTurns?.includes(beebee) ? beebee.startedAt : undefined,
        { agentPubkey: 'Beebee', requestId: beebee.requestId }],
    ]);
    expect(ack?.startedAt).toBe(ruby.startedAt);
  }
});

it('shows no working line for a queued command that no agent is running', () => {
  const queued = [
    { agentPubkey: 'Ruby', requestId: 'queued-0', createdAt: 90 },
    { agentPubkey: 'Jellybean', requestId: 'queued-1', createdAt: 95,
      runtimePhase: { phase: 'unavailable' as const, operationId: 'offline' } },
  ];
  expect(selectComposerAckPresentation({ ...input, pendingAgentCommands: queued })).toBeNull();
  expect(selectComposerAckPresentation({ ...input, pendingAgentCommands: queued, activeTurns: [] })).toBeNull();
});
