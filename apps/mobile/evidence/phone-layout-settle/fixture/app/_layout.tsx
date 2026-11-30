import React from 'react';
import {Platform} from 'react-native';
import {Stack} from 'expo-router';
import {useFonts} from 'expo-font';
import {SafeAreaProvider,initialWindowMetrics} from 'react-native-safe-area-context';
import {KeyboardProvider} from 'react-native-keyboard-controller';
import {TamaguiProvider,Theme,useTheme} from 'tamagui';
import {tamaguiConfig,themeName} from '../../../../sources/ui/tamagui.config';
import {TextSizeContext} from '../../../../sources/ui/grammar';
import {ModalProvider} from '../../../../sources/modal';
import {WorkspaceTabShell} from '../../../../sources/ui/shell/WorkspaceTabShell';
import {PhoneTabScreen} from '../../../../sources/ui/shell/PhoneTabScreen';

// Bone is the light appearance and Obsidian the dark one, on the default Stone colors.
const bone=process.env.EXPO_PUBLIC_PROOF_THEME==='bone'||(Platform.OS==='web'&&typeof location!=='undefined'&&location.search.includes('theme=bone'));
const name=themeName(bone?'light':'dark','stone');

export default function Layout(){
    const [ready]=useFonts({'SpaceGrotesk-Regular':require('../../../../sources/assets/fonts/SpaceGrotesk-Regular.ttf'),'SpaceGrotesk-Medium':require('../../../../sources/assets/fonts/SpaceGrotesk-Medium.ttf'),'SpaceGrotesk-SemiBold':require('../../../../sources/assets/fonts/SpaceGrotesk-SemiBold.ttf'),'IBMPlexMono-Regular':require('../../../../sources/assets/fonts/IBMPlexMono-Regular.ttf')});
    if(!ready)return null;
    return <SafeAreaProvider initialMetrics={initialWindowMetrics}><KeyboardProvider preload={false}>
        <TamaguiProvider config={tamaguiConfig} defaultTheme={name}><TextSizeContext.Provider value="medium"><Theme name={name}>
            <ModalProvider>
                <WorkspaceTabShell>
                    <ThemedStack/>
                </WorkspaceTabShell>
            </ModalProvider>
        </Theme></TextSizeContext.Provider></TamaguiProvider>
    </KeyboardProvider></SafeAreaProvider>;
}

/** The app paints every screen on the theme's canvas; so does the fixture. */
function ThemedStack(){
    const canvas=(useTheme() as Record<string,{val:string}|undefined>).canvas?.val;
    if(Platform.OS==='web'&&canvas)document.body.style.backgroundColor=canvas;
    return <Stack screenOptions={{headerShown:false,animation:'none',contentStyle:{backgroundColor:canvas}}} screenLayout={PhoneTabScreen as never}/>;
}
