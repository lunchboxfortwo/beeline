import React,{useEffect} from 'react';
import {YStack} from 'tamagui';
import {T} from '../../../../../sources/ui/grammar';
import {ViewerConversationDock} from '../../../../../sources/components/buzz/ViewerConversationDock';
import {publishViewerConversation} from '../../../../../sources/buzz/viewer-conversation';

const roomId='5e771e00-0000-4000-8000-0000000000aa';
let messages:any[]=[];
let replies=0;
function publish(){
    publishViewerConversation({roomId,messages,send:async()=>{
        // The agent answers each send, so the open dock shows a transcript.
        setTimeout(()=>{replies+=1;messages=[...messages,{id:`reply-${replies}`,presentation:'message',
            author:{kind:'agent',handle:'@agent',name:'Agent'},text:replies===1?'Opened the pricing page. The annual plan is listed first.':'Done.'}];publish();},300);
        return true;
    }});
}

/** The shared browser viewer's compact dock over a stand-in page. */
export default function TalkScene(){
    useEffect(()=>{publish();},[]);
    return <YStack flex={1} backgroundColor="$highlight">
        <YStack padding="4" paddingTop="8"><T v="title">Browser</T><T>A page the agent is driving.</T></YStack>
        <ViewerConversationDock kind="computer" title="pricing.example" roomId={roomId} agentHandle="agent"
            captureScreen={async()=> 'iVBORw0KGgo='}/>
    </YStack>;
}
