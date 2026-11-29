// Proof entry for the running-row-spinner change. Not imported by the shipped
// app. It mounts the production ActivityTimeline for a live turn whose last
// tool is still running. ?theme=light|dark (Brass palette: Bone, Obsidian).
// Captured once through a temporary Expo web entry; see README.md.
import 'react-native-get-random-values';
import '../../sources/polyfills/arrayFindLast';
import '../../sources/polyfills/usePressability';
import * as Font from 'expo-font';
import React, { useEffect, useState } from 'react';
import { registerRootComponent } from 'expo';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { TamaguiProvider, Theme, YStack } from 'tamagui';
import { tamaguiConfig, themeName } from '@/ui/tamagui.config';
import { ActivityTimeline } from '@/components/buzz/ActivityTimeline';

const dark = new URLSearchParams(window.location.search).get('theme') === 'dark';
const items = [
  { kind: 'tool' as const, id: 'read', title: 'read', toolKind: 'read', path: 'apps/mobile/sources/components/buzz/ActivityTimeline.tsx', status: 'ok' },
  {
    kind: 'tool' as const,
    id: 'live',
    title: 'Bash',
    toolKind: 'execute',
    command: 'cat ~/.claude/skills/beeline-threads-and-merging/SKILL.md && npx vitest run sources/components/buzz/',
  },
];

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
  const name = themeName(dark ? 'dark' : 'light', 'brass');
  return (
    <SafeAreaProvider>
      <TamaguiProvider config={tamaguiConfig} defaultTheme={name}>
        <Theme name={name}>
          <YStack flex={1} height="100vh" backgroundColor="canvas" padding={16} testID="proof-root">
            <ActivityTimeline active handle="ruby" items={items as never} />
          </YStack>
        </Theme>
      </TamaguiProvider>
    </SafeAreaProvider>
  );
}

registerRootComponent(Root);
