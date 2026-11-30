// Proof entry for Reproduction single-turn-progress-1. Not imported by the
// shipped app. Mounts the production OrdinaryLedgerMessage (settled agent
// message + human reply + live ActivityTimeline with running activeTool) and
// TurnProgressLine in Bone and Obsidian across native Android (Expo Go) and web.
import 'react-native-get-random-values';
import '@/polyfills/arrayFindLast';
import '@/polyfills/usePressability';
import * as Font from 'expo-font';
import * as Linking from 'expo-linking';
import React, { useEffect, useState } from 'react';
import { LogBox, Platform, Pressable } from 'react-native';

LogBox.ignoreAllLogs();
import { registerRootComponent } from 'expo';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { TamaguiProvider, Theme, XStack, YStack } from 'tamagui';
import { tamaguiConfig, themeName } from '@/ui/tamagui.config';
import { T } from '@/ui/grammar';
import { OrdinaryLedgerMessage } from '@/app/(app)/beeline/chat/RoomMessageVariants-ordinary-ledger-message';
import { TurnProgressLine } from '@/components/buzz/TurnProgressLine';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';

const webParams =
  Platform.OS === 'web' && typeof window !== 'undefined' && window.location?.search
    ? new URLSearchParams(window.location.search)
    : null;
const initialDark = webParams?.get('theme') === 'dark';
const desktop = webParams?.get('desktop') === '1';

const VIEWER = '34cf4160723acd12d205dfbe292614bfec9489b78812d1cd9846c00346903334';
const CRAYON = '784c9656dbf5b4ca97f1ffc471981766a88e86ae2c965df213c6bbe1421146f4';
const NOOP = () => undefined;

const CRAYON_AGENT = {
  pubkey: CRAYON,
  displayName: 'Crayon',
  face: 'fox',
};

const NOW_SEC = Math.floor(Date.now() / 1000);
const PARTICIPANTS = [
  { pubkey: VIEWER, handle: 'lunchboxfortwo' },
  { pubkey: CRAYON, handle: 'crayon' },
];

const SETTLED_AGENT_MSG: ChatDisplayMessage = {
  id: 'settled-agent-1',
  text: 'Yes — showing two live progress indicators on the same page splits attention. Keeping the spinner solely in the status line makes active work read cleanly.',
  isUser: false,
  isAgentAuthor: true,
  pubkey: CRAYON,
  timestamp: NOW_SEC - 120,
  authorIdentity: {
    pubkey: CRAYON,
    kind: 'agent',
    name: 'Crayon',
    handle: 'crayon',
    face: 'fox',
  },
};

const HUMAN_MSG: ChatDisplayMessage = {
  id: 'human-2',
  text: '@crayon yep keep it only in the status line',
  isUser: true,
  pubkey: VIEWER,
  timestamp: NOW_SEC - 20,
  mentionPubkeys: [CRAYON],
  authorIdentity: {
    pubkey: VIEWER,
    kind: 'human',
    name: 'lunchboxfortwo',
    handle: 'lunchboxfortwo',
  },
};

const LIVE_ACTIVITY_MSG: ChatDisplayMessage = {
  id: 'live-turn-3',
  text: '',
  isUser: false,
  isAgentAuthor: true,
  isAgentActivity: true,
  isAgentLiveTurn: true,
  pubkey: CRAYON,
  timestamp: NOW_SEC - 9,
  authorIdentity: {
    pubkey: CRAYON,
    kind: 'agent',
    name: 'Crayon',
    handle: 'crayon',
    face: 'fox',
  },
  activity: [],
  activeTool: {
    id: 'a'.repeat(64),
    kind: 'command',
  },
  agentMessageDraft: 'Removing the duplicate indicators from transcript avatars and live tool rows…',
};

function ProofChat() {
  const [dark, setDark] = useState(initialDark);
  const url = Linking.useURL();
  useEffect(() => {
    if (!url) return;
    if (url.includes('theme=dark')) setDark(true);
    else if (url.includes('theme=light')) setDark(false);
  }, [url]);
  const insets = useSafeAreaInsets();
  const name = themeName(dark ? 'dark' : 'light', 'brass');
  const commonProps = {
    participantsHydrated: true,
    viewerPubkey: VIEWER,
    continued: false,
    firstBylineOfDay: false,
    participantHandles: PARTICIPANTS,
    channelIndex: { rooms: [], corners: [] },
    deliveryFailed: false,
    desktopLayout: desktop,
    onChannelReference: NOOP,
    onReply: NOOP,
    onCopy: NOOP,
    onDismiss: NOOP,
  };
  // Pass legacy speakerWorking through spread so this same proof entry compiles
  // and captures both before (main) and after (branch) states faithfully.
  const legacyWorkingProp = { speakerWorking: true } as Record<string, unknown>;

  return (
    <TamaguiProvider config={tamaguiConfig} defaultTheme={name}>
      <Theme name={name}>
        <YStack
          flex={1}
          {...(Platform.OS === 'web' ? { height: '100vh' as never } : {})}
          paddingTop={Platform.OS === 'web' ? 0 : insets.top}
          paddingBottom={Platform.OS === 'web' ? 0 : insets.bottom}
          backgroundColor="canvas"
          alignItems="center"
          testID="proof-root"
        >
          <YStack
            flex={1}
            width="100%"
            maxWidth={desktop ? 760 : undefined}
            backgroundColor="canvas"
            borderLeftWidth={desktop ? 1 : 0}
            borderRightWidth={desktop ? 1 : 0}
            borderColor="stroke"
          >
            <XStack
              height={52}
              paddingHorizontal="4"
              alignItems="center"
              justifyContent="space-between"
              borderBottomWidth={1}
              borderColor="stroke"
            >
              <T v="metaStrong" color="ink">#beeline</T>
              <Pressable
                onPress={() => setDark((current) => !current)}
                hitSlop={12}
                accessibilityRole="button"
                accessibilityLabel="Switch proof theme"
                testID="proof-theme-toggle"
              >
                <T v="meta" color="secondary">{dark ? 'Obsidian' : 'Bone'}</T>
              </Pressable>
            </XStack>
            <YStack flex={1} paddingHorizontal="4" paddingVertical="3" gap="2">
              <OrdinaryLedgerMessage
                {...commonProps}
                {...(legacyWorkingProp as any)}
                message={SETTLED_AGENT_MSG}
                agent={CRAYON_AGENT}
              />
              <OrdinaryLedgerMessage
                {...commonProps}
                {...({ speakerWorking: false } as any)}
                message={HUMAN_MSG}
                personName="lunchboxfortwo"
              />
              <OrdinaryLedgerMessage
                {...commonProps}
                {...(legacyWorkingProp as any)}
                message={LIVE_ACTIVITY_MSG}
                agent={CRAYON_AGENT}
              />
            </YStack>
            <YStack paddingBottom="3">
              <TurnProgressLine
                label="Crayon mulling..."
                startedAt={NOW_SEC - 9}
                agents={[{ pubkey: CRAYON, name: 'Crayon', face: 'fox', startedAt: NOW_SEC - 9 }]}
                onStop={NOOP}
                testID="turn-progress"
              />
              <XStack
                marginHorizontal="4"
                marginTop="2"
                height={44}
                paddingHorizontal="3"
                alignItems="center"
                borderWidth={1}
                borderColor="stroke"
                borderRadius="lg"
                backgroundColor="raised"
              >
                <T v="body" color="secondary">Message #beeline</T>
              </XStack>
            </YStack>
          </YStack>
        </YStack>
      </Theme>
    </TamaguiProvider>
  );
}

function Root() {
  const [fontsReady, setFontsReady] = useState(false);
  useEffect(() => {
    void Font.loadAsync({
      'SpaceGrotesk-Regular': require('@/assets/fonts/SpaceGrotesk-Regular.ttf'),
      'SpaceGrotesk-Medium': require('@/assets/fonts/SpaceGrotesk-Medium.ttf'),
      'SpaceGrotesk-SemiBold': require('@/assets/fonts/SpaceGrotesk-SemiBold.ttf'),
      'IBMPlexMono-Regular': require('@/assets/fonts/IBMPlexMono-Regular.ttf'),
    }).then(() => setFontsReady(true));
  }, []);
  if (!fontsReady) return null;
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <ProofChat />
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

registerRootComponent(Root);
