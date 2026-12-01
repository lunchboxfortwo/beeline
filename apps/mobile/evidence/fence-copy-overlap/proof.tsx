// Android proof entry for the fence copy overlap fix. Not imported by the
// shipped app. It mounts the production MonoMarkdown with the Reproduction R1
// message at chat-body width, and a "read clipboard" row that shows what the
// copy verb put on the clipboard. See README.md for the build and capture steps.
import 'react-native-get-random-values';
import '../../sources/polyfills/arrayFindLast';
import '../../sources/polyfills/usePressability';
import * as Clipboard from 'expo-clipboard';
import * as Font from 'expo-font';
import React, { useEffect, useState } from 'react';
import { registerRootComponent } from 'expo';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { TamaguiProvider, Theme, YStack } from 'tamagui';
import { tamaguiConfig, themeName } from '@/ui/tamagui.config';
import { T } from '@/ui/grammar';
import { MonoMarkdown } from '@/components/buzz/MonoMarkdown';

const FENCE = 'state attacking  targetId 12 want 12  damage dealt 24 hp left 88 cooldown 3 next tick 41\nsecond line of the fence';
const MESSAGE = ['Fence copy proof', '', '```', FENCE, '```'].join('\n');

function Proof() {
  const [clip, setClip] = useState('');
  return (
    <SafeAreaView style={{ flex: 1 }}>
      {/* Chat rows indent the body past the author mark; match that column. */}
      <YStack paddingLeft={60} paddingRight={12} paddingTop={24} gap="3" testID="proof-message">
        <MonoMarkdown textStyle={{}} markdown={MESSAGE} />
        <YStack accessibilityRole="button" accessibilityLabel="Read clipboard" paddingVertical="2"
          onPress={async () => setClip(await Clipboard.getStringAsync())}>
          <T v="metaStrong" color="needsYou">READ CLIPBOARD</T>
        </YStack>
        <T v="code" testID="proof-clipboard">{clip ? `clipboard (${clip.length} chars, matches fence: ${clip === FENCE}):\n${clip}` : 'clipboard not read'}</T>
      </YStack>
    </SafeAreaView>
  );
}

function Root() {
  const [fontsReady, setFontsReady] = useState(false);
  useEffect(() => {
    void Font.loadAsync({
      'SpaceGrotesk-Regular': require('../../sources/assets/fonts/SpaceGrotesk-Regular.ttf'),
      'SpaceGrotesk-Medium': require('../../sources/assets/fonts/SpaceGrotesk-Medium.ttf'),
      'SpaceGrotesk-SemiBold': require('../../sources/assets/fonts/SpaceGrotesk-SemiBold.ttf'),
      'IBMPlexMono-Regular': require('../../sources/assets/fonts/IBMPlexMono-Regular.ttf'),
    }).then(() => setFontsReady(true));
  }, []);
  if (!fontsReady) return null;
  const name = themeName('dark', 'brass');
  return (
    <SafeAreaProvider>
      <TamaguiProvider config={tamaguiConfig} defaultTheme={name}>
        <Theme name={name}>
          <YStack flex={1} backgroundColor="canvas"><Proof /></YStack>
        </Theme>
      </TamaguiProvider>
    </SafeAreaProvider>
  );
}

registerRootComponent(Root);
