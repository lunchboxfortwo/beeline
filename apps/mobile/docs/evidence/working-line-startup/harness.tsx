// Working line during hosted startup: the real selectComposerAckPresentation
// and the real TurnProgressLine, in the real Tamagui Bone theme and fonts.
// Each panel feeds the selector the inputs useChatTurnPresentation passes for
// one server room state. EXPO_PUBLIC_WLS_SIDE=before|after labels the build;
// the "before" build is bundled with main's room-indicators.ts (see README).
import '../../../sources/polyfills/usePressability';
import React, { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { registerRootComponent } from 'expo';
import * as Fonts from 'expo-font';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { TamaguiProvider, Theme, YStack } from 'tamagui';
import { tamaguiConfig, themeName } from '@/ui/tamagui.config';
import { selectComposerAckPresentation } from '@/buzz/room-indicators';
import { TurnProgressLine } from '@/components/buzz/TurnProgressLine';

const SIDE = process.env.EXPO_PUBLIC_WLS_SIDE === 'before' ? 'BEFORE' : 'AFTER';
const OWNER = '34cf4160723acd12d205dfbe292614bfec9489b78812d1cd9846c00346903334';
const AGENT = 'b'.repeat(64);
const REQUEST = 'd'.repeat(64);
const now = Date.now();
const identities = new Map([[AGENT, { pubkey: AGENT, kind: 'agent' as const, name: 'Beebee', face: 'owl' }]]);
const starting = { agentPubkey: AGENT, requestId: REQUEST, createdAt: Math.floor(now / 1000) - 40,
  runtimePhase: { phase: 'starting' as const, operationId: 'wake' } };
const runningTurn = { agentPubkey: AGENT, requestId: REQUEST, status: 'working' as const,
  startedAt: Math.floor(now / 1000) - 3, createdAt: Math.floor(now / 1000) - 3 };

// The same fields useChatTurnPresentation passes. main's selector reads
// pendingAgentCommands; this branch's ignores them.
const base = { isCorner: false, now, viewerPubkey: OWNER, viewerCanSend: true, conversationIdentities: identities };
const panels = [
  { title: '1. Hosted machine being created: command "starting", no server turn',
    input: { ...base, pendingAgentCommands: [starting], activeTurns: [] } },
  { title: '2. startAgentTurn committed, before first output: server turn "working"',
    input: { ...base, pendingAgentCommands: [], activeTurns: [runningTurn] } },
];

function Panel({ title, input }: (typeof panels)[number]) {
  const ack = selectComposerAckPresentation(input as Parameters<typeof selectComposerAckPresentation>[0]);
  return (
    <View style={{ marginBottom: 28 }}>
      <Text allowFontScaling={false} style={{ color: '#888', fontSize: 12, marginBottom: 8, paddingHorizontal: 12 }}>{title}</Text>
      <View style={{ minHeight: 44, justifyContent: 'center', borderTopWidth: 1, borderBottomWidth: 1, borderColor: '#ddd' }}>
        {ack ? (
          <TurnProgressLine agents={ack.agents} label={ack.label} live={ack.live} startedAt={ack.startedAt}
            received={ack.received} onStop={ack.stop ? () => {} : undefined} testID="turn-progress-line" />
        ) : (
          <Text allowFontScaling={false} style={{ color: '#aaa', fontSize: 12, paddingHorizontal: 12 }}>(no working line)</Text>
        )}
      </View>
    </View>
  );
}

function Root() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    Fonts.loadAsync({
      'IBMPlexMono-Regular': require('../../../sources/assets/fonts/IBMPlexMono-Regular.ttf'),
      'SpaceGrotesk-Regular': require('../../../sources/assets/fonts/SpaceGrotesk-Regular.ttf'),
      'SpaceGrotesk-Medium': require('../../../sources/assets/fonts/SpaceGrotesk-Medium.ttf'),
      'SpaceGrotesk-SemiBold': require('../../../sources/assets/fonts/SpaceGrotesk-SemiBold.ttf'),
    }).then(() => setReady(true));
  }, []);
  if (!ready) return null;
  const name = themeName('light', 'brass');
  return (
    <SafeAreaProvider>
      <TamaguiProvider config={tamaguiConfig} defaultTheme={name}>
        <Theme name={name}>
          <YStack flex={1} backgroundColor="canvas">
            <View style={{ padding: 12, paddingTop: 40, marginBottom: 16 }}>
              <Text allowFontScaling={false} style={{ color: '#888', fontSize: 12 }}>
                {`WORKING LINE DURING HOSTED STARTUP · ${SIDE} · Bone`}
              </Text>
            </View>
            {panels.map(panel => <Panel key={panel.title} {...panel} />)}
          </YStack>
        </Theme>
      </TamaguiProvider>
    </SafeAreaProvider>
  );
}

registerRootComponent(Root);
