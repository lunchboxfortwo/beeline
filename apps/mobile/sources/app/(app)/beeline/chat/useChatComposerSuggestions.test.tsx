import React from 'react';
// @ts-expect-error Renderer declarations are absent in this workspace.
import {act,create} from 'react-test-renderer';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import type {RoomRosterParticipant} from '@/buzz/room-participants';
import { AGENT_PRESENCE_DORMANT_MS } from '@/buzz/agent-presence';
import {mergeAgentPresenceBatch,type RoomAgentPresence} from '@/buzz/agent-presence';

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('react-native-keyboard-controller', () => ({ useKeyboardState: () => false }));
vi.mock('./ChatSurfaceComposer', () => ({ ChatSurfaceComposer: () => null }));
vi.mock('@/sync/transport',()=>({MonolithRigTransport:vi.fn()}));
vi.mock('@/auth/buzz-identity-storage',()=>({loadBuzzIdentity:vi.fn()}));
vi.mock('expo-haptics',()=>({selectionAsync:vi.fn(),notificationAsync:vi.fn()}));
// `real` runs the actual corner hook and store, so a test can count reads.
const corners=vi.hoisted(()=>({resident:{} as Record<string,any>,subscribed:[] as (string|undefined)[],real:false}));
vi.mock('@/buzz/use-room-corners',async(load)=>{const actual=await load<typeof import('@/buzz/use-room-corners')>();return {useRoomCorners:(...args:Parameters<typeof actual.useRoomCorners>)=>{
  if(corners.real)return actual.useRoomCorners(...args);
  corners.subscribed.push(args[0]);
  return {record:args[0]?corners.resident[args[0]]??null:null};
}};});
vi.mock('@/sync/transport/live-connection',()=>({sharedLiveConnection:()=>({register:async()=>()=>undefined})}));
vi.mock('@/buzz/surface-storage',()=>({mobileSurfaceCache:{read:async()=>null,write:async()=>undefined},surfaceAddress:()=>undefined}));
vi.mock('@/buzz/room-corner-store',async(load)=>{const actual=await load<typeof import('@/buzz/room-corner-store')>();return {...actual,
  getRoomCorners:(roomId:string)=>corners.real?actual.getRoomCorners(roomId):corners.resident[roomId]??{openMore:[]},
  roomCornerListView:(record:any)=>record.header&&record.rows?{room:record.header.room}:undefined,
  roomOpenCornerRows:(record:any)=>[...(record.rows??[]),...record.openMore],
};});
vi.mock('@/components/buzz/StarPromptCard',()=>({useStarPrompt:()=>null}));
vi.mock('./chat-surface-values',()=>({
  CHANNEL_MENTION_OPTION:{pubkey:'@channel',name:'Everyone',handle:'channel',kind:'agent'},
  SYSTEM_MENTION_OPTION:{pubkey:'@system',name:'System',handle:'system',kind:'agent'},
}));
import { useComposerMenus } from './ChatComposerPane';
import { useComposerCommandController } from './chat-composer-commands';
import { deriveRoomRosterDetails, projectRoomRosterInputs } from './chat-roster';

const claude:RoomRosterParticipant={pubkey:'b'.repeat(64),name:'Claude',handle:'claude',kind:'agent'};
const observedAt=1000,now=observedAt*1000+2*AGENT_PRESENCE_DORMANT_MS;
let tree:ReturnType<typeof create>;
let current:ReturnType<typeof useComposerMenus>;
let commands:ReturnType<typeof useComposerCommandController>;
const no=()=>undefined;
function Composer({text='@claude',members=[claude],presences={},roomClient=null}:{text?:string;members?:RoomRosterParticipant[];presences?:Record<string,RoomAgentPresence>;roomClient?:object|null}){
  const room={room:{id:'room',workspaceId:'workspace'},members:members.map(member=>({
    identity:{pubkey:member.pubkey,kind:'agent',name:member.name,handle:member.handle},role:'member'})),
    latestAgentTurns:[],viewer:{permissions:{send:true}}};
  const projected = projectRoomRosterInputs(room as never, new Map());
  const {
    roomParticipants: participants, describedRoomParticipants: described,
  }=deriveRoomRosterDetails({
    ...projected, roomSurface: room as never, userPubkey: 'viewer', workspaceRoster: null, heartbeatPresences: presences,
  });
  const args={
    inputSelection: {start:text.length,end:text.length},
    inputText: text,
    describedRoomParticipants: described,
    composerFocused: true,
    dismissedMentionKey: null,
    isDirectMessage: false,
    parentChannelId: undefined,
    decodedId: 'room',
    roomClient: roomClient,
    workspaceChats: [{room:{id:'room',name:'design'},directMessage:false}],
    channelRooms: [{id:'room',name:'design'}],
    roomSurface: room,
    unprojectedMessages: [],
    participantsHydrated: true,
    participantPickerVisible: false,
    combinedMessages: [],
    roomRepository: null,
  };
  current=useComposerMenus(args as unknown as Parameters<typeof useComposerMenus>[0]);
  commands=useComposerCommandController({
    roomParticipants:participants,inputText:text,decodedId:'room',viewerPubkey:'viewer',roomClient:null,
    activeCommunityId:'workspace',transport:null,setSessionTransport:no,
    replaceInputText:no,setComposerHeight:no,isCorner:false,isDirectMessage:false,
    viewerIsAgent:false,composerRoom:{canSend:true,hasAgentMembers:true},canManageWorkspace:false,pendingCornerRequest:undefined,
    pendingTargetBranchProposal:undefined,targetBranchActionId:null,composerFocused:true,
    dismissedSlashText:null,setHighlightedSlashVerbIndex:no,
  });
  return null;
}
beforeEach(()=>{Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});corners.resident={};corners.subscribed=[];corners.real=false;});
afterEach(()=>{if(tree)act(()=>tree.unmount());});

it('offers @claude when an old disconnected session is cached despite a current connected server projection',()=>{
  const offline:RoomAgentPresence={agentPubkey:claude.pubkey,status:'offline',observedAt};
  // MCP delivery reconnects can reuse created_at. The retained presence merge
  // prefers its offline tie even when the current Room reports a held stream.
  const presences=mergeAgentPresenceBatch({[claude.pubkey]:offline},[{...offline,status:'online',held:true}]);
  expect(presences[claude.pubkey]?.status).toBe('offline');
  act(()=>{tree=create(<Composer presences={presences}/>);});
  expect(current.mentionMenuVisible).toBe(true);
  expect(current.mentionSuggestions.matches).toMatchObject([claude]);
  act(()=>tree.update(<Composer members={[]} presences={presences}/>));
  expect(current.mentionMenuVisible).toBe(false);
  expect(current.mentionSuggestions.matches).toEqual([]);
});

it.each(['online','offline'] as const)('keeps a member addressable with old %s presence',status=>{
  act(()=>{tree=create(<Composer presences={{[claude.pubkey]:{agentPubkey:claude.pubkey,status,observedAt}}}/>);});
  expect(current.mentionSuggestions.matches).toMatchObject([claude]);
});

it('resolves the same @claude member for its command palette while its session is offline',()=>{
  act(()=>{tree=create(<Composer text="@claude /help" presences={{[claude.pubkey]:{agentPubkey:claude.pubkey,status:'offline',observedAt}}}/>);});
  expect(commands.mentionSlashAgentPubkey).toBe(claude.pubkey);
});

it.each(['online','offline'] as const)('offers login before any profile or command catalog read with %s presence',status=>{
  act(()=>{tree=create(<Composer text="@claude /login" presences={{[claude.pubkey]:{agentPubkey:claude.pubkey,status,observedAt}}}/>);});
  expect(commands.mentionAgentCommands).toEqual([{name:'login',description:'Sign in to this agent’s provider'}]);
});

it('shows a resident Room record’s threads on the first # frame, without waiting for its subscription',()=>{
  corners.resident.room={header:{room:{id:'room',name:'design'}},openMore:[],
    rows:[{corner:{id:'corner-1',name:'launch-plan'},stateAt:5}]};
  const frames:string[][]=[];
  function Probe(){React.useLayoutEffect(()=>{frames.push(current.channelSuggestions.matches.map(match=>match.token));});return null;}
  act(()=>{tree=create(<><Composer text="#" roomClient={{}}/><Probe/></>);});
  expect(frames[0]).toContain('design/launch-plan');
  expect(new Set(frames.map(frame=>frame.join(',')))).toHaveLength(1);
});

it('keeps a cold Room’s corner read lazy until the first #',()=>{
  act(()=>{tree=create(<Composer text="hello" roomClient={{}}/>);});
  expect(corners.subscribed.filter(Boolean)).toEqual([]);
  act(()=>tree.update(<Composer text="#" roomClient={{}}/>));
  expect(current.channelSuggestions.matches.map(match=>match.token)).not.toContain('design/launch-plan');
  expect(corners.subscribed.filter(Boolean)).toContain('room');
});

it('reuses a current resident record on the first # and reads a cold Room once',async()=>{
  corners.real=true;
  const store=await import('@/buzz/room-corner-store');
  const view={room:{id:'room',name:'design'},corners:[{corner:{id:'corner-1',name:'launch-plan'},stateAt:5}]};
  store.noteCornerLaneSubscribed('room');
  store.applyCornerListRead('room',view as never,store.cornerReadMark('room'));
  const warm={corners:vi.fn(async()=>view)};
  await act(async()=>{tree=create(<Composer text="#" roomClient={warm}/>);});
  expect(current.channelSuggestions.matches.map(match=>match.token)).toContain('design/launch-plan');
  expect(warm.corners).not.toHaveBeenCalled();
  act(()=>tree.unmount());
  store.noteCornerLaneReleased('room');
  const cold={corners:vi.fn(async()=>view)};
  await act(async()=>{tree=create(<Composer text="#" roomClient={cold}/>);});
  expect(cold.corners).toHaveBeenCalledTimes(1);
});
