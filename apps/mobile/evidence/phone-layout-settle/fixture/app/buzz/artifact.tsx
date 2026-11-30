import React from 'react';
import {ScrollView,YStack} from 'tamagui';
import {T} from '../../../../../sources/ui/grammar';
import {ArtifactCard} from '../../../../../sources/components/buzz/ArtifactCard';
import {Probe} from '../../lib/probe';

// The fixture's phone operations refuse this file after 700 ms: the card
// shows its loading frame, then "Preview unavailable".
const attachment={url:'/v1/media/5e771e00-0000-4000-8000-000000000001',name:'launch-plan.html',title:'Launch plan',
    mimeType:'text/html',size:48_213,author:'agent',kind:'artifact' as const};

export default function ArtifactScene(){
    return <ScrollView flex={1} backgroundColor="$canvas">
        <YStack padding="4" gap="3" paddingTop="8">
            <T v="title">Single file card</T>
            <T>Here is the plan for review.</T>
            <Probe name="card"><ArtifactCard attachment={attachment} authorHandle="agent"/></Probe>
            <Probe name="after-card"><T>The message after the card.</T></Probe>
        </YStack>
    </ScrollView>;
}
