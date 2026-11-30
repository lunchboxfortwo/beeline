import React,{useState} from 'react';
import {ScrollView,YStack} from 'tamagui';
import {T} from '../../../../sources/ui/grammar';
import {TabHeader} from '../../../../sources/ui/shell/TabHeader';
import {Probe} from './probe';

const CLOSED={open:false,query:'',chips:[]};

/** A tab root as the shell hosts it: its header controls, then a list that fills the page. */
export function TabPage({label,search=false}:{label:string;search?:boolean}){
    const [state,setState]=useState(CLOSED);
    return <>
        <TabHeader workspaceName="Settle Proof" scrolled={false} onNew={()=>undefined}
            {...(search?{search:state as never,onSearch:setState as never}:{})}/>
        <Probe name={`page-${label}`} flex={1} minHeight={0}>
            <ScrollView flex={1}>
                {Array.from({length:24},(_,index)=><YStack key={index} paddingHorizontal="4" paddingVertical="3" testID={index===0?'first-row':undefined}>
                    <T v="listTitle">{`${label} row ${index+1}`}</T>
                </YStack>)}
            </ScrollView>
        </Probe>
    </>;
}

