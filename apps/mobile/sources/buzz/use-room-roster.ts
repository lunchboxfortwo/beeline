import {yieldToNextPaint} from './host-scheduler';
import {useCallback,useEffect,useMemo,useRef,useState,useSyncExternalStore} from 'react';
import { isWorkspaceView, type WorkspaceView } from '@beeline/api-contract/phone';
import type { SurfaceCacheAddress } from '@/buzz/surface-registry';
import {getEffectiveRelayUrl,peekBuzzViewerContext} from '@/auth/buzz-identity-storage';
import {mobileSurfaceCache,surfaceAddress} from './surface-storage';
import {useWorkspaceRecords,workspaceRecordScope,workspaceRows} from './workspace-records';
import {shouldReadWorkspaceRoster} from './room-participants';
import {appReadErrorCopy} from './app-error-copy';
import {clientResetGeneration,subscribeClientReset} from '@/sync/client-reset';

function peekHotWorkspaceRoster(
  workspaceId: string | null | undefined,
  viewer: string | null | undefined,
): { address: SurfaceCacheAddress; view: WorkspaceView } | null {
  if (!workspaceId || !viewer) return null;
  let hot: ReturnType<typeof peekBuzzViewerContext> = null;
  try {
    hot = typeof peekBuzzViewerContext === 'function' ? peekBuzzViewerContext() : null;
  } catch {
    return null;
  }
  if (!hot || hot.viewerPubkey !== viewer) return null;
  const address = surfaceAddress(hot.relayUrl, viewer, '/workspace/:id', { workspaceId });
  const view = mobileSurfaceCache.peek(address, isWorkspaceView);
  return view ? { address, view } : null;
}

/** The Room's existing picker owner. Closed sheets can observe a held roster
 * for bylines; only a visible picker can ask for the Workspace snapshot. */
export function useRoomRoster(workspaceId:string|null|undefined,viewer:string|null|undefined,visible:boolean,
  read:((workspaceId:string)=>Promise<WorkspaceView>)|undefined,onError:(reason:string)=>void){
  const error=useRef(onError);error.current=onError;
  const open=useCallback(()=>{},[]);
  const generation=useSyncExternalStore(subscribeClientReset,clientResetGeneration);
  const initialHot=useMemo(()=>peekHotWorkspaceRoster(workspaceId,viewer),[workspaceId,viewer,generation]);
  const [held,setHeld]=useState<WorkspaceView|null>(()=>initialHot?.view??null);
  const [resolved,setResolved]=useState<{address:SurfaceCacheAddress;generation:number}|null>(()=>
    initialHot?{address:initialHot.address,generation}:null);
  const resolvedMatches=resolved?.generation===generation&&resolved.address.viewerPubkey===viewer&&resolved.address.params?.workspaceId===workspaceId;
  const address=resolvedMatches?resolved.address:(initialHot?.address??null);
  const activeHeld=resolvedMatches?held:(initialHot?.view??null);
  const scoped=address?workspaceRecordScope(address.relayOrigin,address.viewerPubkey,String(address.params?.workspaceId)):null;
  const records=useWorkspaceRecords(scoped),cached=useRef<string|null>(null);
  useEffect(()=>{
    cached.current=null;
    const hot=peekHotWorkspaceRoster(workspaceId,viewer);
    setHeld(hot?.view??null);
    setResolved(hot?{address:hot.address,generation}:null);
    if((!workspaceId)||!viewer)return;
    let cancelled=false,release:(()=>void)|undefined;
    void(async()=>{
      const next=surfaceAddress(await getEffectiveRelayUrl(),viewer,'/workspace/:id',{workspaceId});
      if(cancelled)return;
      const paint=()=>{if(!cancelled)setHeld(mobileSurfaceCache.peek(next,isWorkspaceView));};
      release=mobileSurfaceCache.subscribe(next,paint);await mobileSurfaceCache.read(next,isWorkspaceView);paint();
      if(!cancelled)setResolved({address:next,generation});
    })().catch(()=>undefined);
    return()=>{cancelled=true;release?.();};
  },[workspaceId, viewer, generation]);
  useEffect(()=>{
    if(!read||!workspaceId||!address||!shouldReadWorkspaceRoster({activeWorkspaceId:workspaceId,cachedWorkspaceId:cached.current,rosterSurfaceVisible:visible}))return;
    const cancel=new AbortController();
    void yieldToNextPaint().then(async()=>{
      if(cancel.signal.aborted)return;
      await mobileSurfaceCache.fetch(address,isWorkspaceView,()=>read(workspaceId));
      if(!cancel.signal.aborted)cached.current=workspaceId;
    }).catch(reason=>{if(!cancel.signal.aborted&&visible)error.current(appReadErrorCopy(reason));});
    return()=>cancel.abort();
  },[workspaceId,visible,read,address]);
  // The records version re-selects canonical rows after another surface writes.
  const cachedValue=useMemo(()=>activeHeld&&scoped?{...activeHeld,members:workspaceRows<WorkspaceView['members'][number]>(scoped,activeHeld.members.map(row=>row.identity.pubkey)),
    agents:workspaceRows<WorkspaceView['agents'][number]>(scoped,activeHeld.agents.map(row=>row.identity.pubkey))}:null,[activeHeld,scoped,records]);
  return {value:(cachedValue),open};
}
