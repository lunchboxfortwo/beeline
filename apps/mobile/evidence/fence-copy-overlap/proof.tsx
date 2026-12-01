// Android proof entry for the fence copy overlap fix. Not imported by the
// shipped app. It mounts the production MonoMarkdown with the Reproduction R1
// message in Obsidian or Bone, and a "read clipboard" row that shows what the
// copy verb put on the clipboard. Deep link: beeline://proof?mode=dark|light&inset=N.
// inset is the body's left indent in dp: 60 (default) is the chat-body column;
// 20 makes the first line end on "damage", as on the reporter's phone.
// See README.md for the build and capture steps.
import 'react-native-get-random-values';
import '../../sources/polyfills/arrayFindLast';
import '../../sources/polyfills/usePressability';
import * as Clipboard from 'expo-clipboard';
import * as Font from 'expo-font';
import React, { useEffect, useState } from 'react';
import { Linking } from 'react-native';
import { registerRootComponent } from 'expo';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { TamaguiProvider, Theme, YStack } from 'tamagui';
import { tamaguiConfig, themeName } from '@/ui/tamagui.config';
import { T } from '@/ui/grammar';
import { MonoMarkdown } from '@/components/buzz/MonoMarkdown';

// The fence from the reporter's screenshot, character for character.
const FENCE = 'state attacking  targetId 12 want 12  damage dealt 24  workers harvesting 2/3  dragged into fight 0';
const MESSAGE = ['Fence copy proof', '', '```', FENCE, '```'].join('\n');

function Proof({ inset }: { inset: number }) {
  const [clip, setClip] = useState('');
  // Start from an empty clipboard so a match can only come from this run's tap.
  useEffect(() => { void Clipboard.setStringAsync(''); }, []);
  return (
    <SafeAreaView style={{ flex: 1 }}>
      {/* Chat rows indent the body past the author mark; match that column. */}
      <YStack paddingLeft={inset} paddingRight={12} paddingTop={24} gap="3" testID="proof-message">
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
  const [mode, setMode] = useState<'dark' | 'light'>('dark');
  const [inset, setInset] = useState(60);
  useEffect(() => {
    const take = (url: string | null) => {
      if (!url) return;
      const params = new URL(url).searchParams;
      setMode(params.get('mode') === 'light' ? 'light' : 'dark');
      setInset(Number(params.get('inset')) || 60);
    };
    void Linking.getInitialURL().then(take);
    const subscription = Linking.addEventListener('url', (event) => take(event.url));
    return () => subscription.remove();
  }, []);
  useEffect(() => {
    void Font.loadAsync({
      'SpaceGrotesk-Regular': require('../../sources/assets/fonts/SpaceGrotesk-Regular.ttf'),
      'SpaceGrotesk-Medium': require('../../sources/assets/fonts/SpaceGrotesk-Medium.ttf'),
      'SpaceGrotesk-SemiBold': require('../../sources/assets/fonts/SpaceGrotesk-SemiBold.ttf'),
      'IBMPlexMono-Regular': require('../../sources/assets/fonts/IBMPlexMono-Regular.ttf'),
    }).then(() => setFontsReady(true));
  }, []);
  if (!fontsReady) return null;
  // Brass dark is Obsidian; Brass light is Bone.
  const name = themeName(mode, 'brass');
  return (
    <SafeAreaProvider>
      <TamaguiProvider config={tamaguiConfig} defaultTheme={name}>
        <Theme name={name}>
          <YStack key={`${mode}-${inset}`} flex={1} backgroundColor="canvas"><Proof inset={inset} /></YStack>
        </Theme>
      </TamaguiProvider>
    </SafeAreaProvider>
  );
}

registerRootComponent(Root);
