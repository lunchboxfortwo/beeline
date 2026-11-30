import React from 'react';
import {YStack} from 'tamagui';

/** Logs each layout of the wrapped region: a settle shows as a second, different line. */
export function Probe({name,children,...rest}:{name:string;children?:React.ReactNode}&React.ComponentProps<typeof YStack>){
    return <YStack {...rest} testID={`probe-${name}`} onLayout={event=>{
        const {x,y,width,height}=event.nativeEvent.layout;
        console.log('SETTLE '+JSON.stringify({name,at:Math.round(performance.now()),x:Math.round(x),y:Math.round(y),width:Math.round(width),height:Math.round(height)}));
    }}>{children}</YStack>;
}
