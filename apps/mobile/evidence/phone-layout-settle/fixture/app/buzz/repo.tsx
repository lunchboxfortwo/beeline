import React,{useEffect,useRef} from 'react';
import type {View} from 'react-native';
import {YStack} from 'tamagui';
import {T} from '../../../../../sources/ui/grammar';
import {Probe} from '../../lib/probe';
import {RoomActionsSheet,type RoomActionsSheetHandle} from '../../../../../sources/components/buzz/RoomRepositoryChoice';

const installations=['settle-proof','acme-tools','bramble-labs','cedar-works','delta-ops','ember-studio'].map((login,index)=>({
    installationId:index+1,accountId:String(index+1),accountLogin:login,accountType:'Organization' as const,
    repositorySelection:'all' as const,status:'active' as const,repositoryCount:3,manageUrl:'https://github.invalid'}));
const noop=()=>undefined;

/** The Room settings sheet with GitHub connected. Tap Repository, Create, then the owner. */
export default function RepoScene(){
    const sheet=useRef<RoomActionsSheetHandle>(null);
    const background=useRef<View>(null);
    useEffect(()=>{sheet.current?.setVisible(true);},[]);
    return <YStack flex={1} backgroundColor="$canvas" ref={background as never}>
        <YStack padding="4" paddingTop="8"><T v="title">launch-plan</T></YStack>
        <RoomActionsSheet ref={sheet} backgroundRef={background} title="launch-plan" onClose={noop}
            repository={{canManage:true,roomName:'launch-plan',current:null,candidates:[],installations,loading:false,busy:false,
                error:null,notice:null,listOpen:false,setListOpen:noop,onLoad:noop,onConnect:noop,onLink:noop,
                onCreate:async()=>undefined,onUnlink:noop,onCancel:noop,draftContext:'settle-proof'}}>
            {()=><Probe name="sheet-row"><T paddingHorizontal="6" paddingVertical="3">Mute notifications</T></Probe>}
        </RoomActionsSheet>
    </YStack>;
}
