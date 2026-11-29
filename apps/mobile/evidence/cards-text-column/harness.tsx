// Cards on the text column proof: this branch's real ChoiceCard and
// GrantRequestCard, placed the way the Room transcript places them
// (AgentCardLine gutter rows between ordinary transcript lines), in the real
// Tamagui themes and fonts. Gate rows go through the real phone projection
// (readRoomViewMessage -> displayRoomMessage). Web: ?theme=obsidian|bone.
import '../../sources/polyfills/usePressability';
import React, { useEffect, useState } from 'react';
import { Platform, ScrollView, Text, View } from 'react-native';
import { registerRootComponent } from 'expo';
import * as Fonts from 'expo-font';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { TamaguiProvider, Theme, YStack } from 'tamagui';
import { readRoomViewMessage } from '@beeline/api-contract/phone';
import { tamaguiConfig, themeName } from '@/ui/tamagui.config';
import { T } from '@/ui/grammar';
import { displayRoomMessage } from '@/buzz/room-view-presentation';
import { ChoiceCard } from '@/app/(app)/beeline/chat/RoomMessageVariants';
import { GrantRequestCard } from '@/components/buzz/GrantRequestCard';
import { AgentCardLine } from '@/components/buzz/AgentApprovalCard';
import { LedgerEntryFrame } from '@/components/buzz/Ledger';
import { TranscriptLine, type TranscriptSender } from '@/ui/screens/transcript/TranscriptLine';

const query = Platform.OS === 'web' ? new URLSearchParams(globalThis.location?.search ?? '') : new URLSearchParams();
const OWNER = '3'.repeat(64);
const agent = { pubkey: 'c'.repeat(64), kind: 'agent' as const, name: 'Ruby', handle: 'ruby', face: 'owl' };
const prompt = "Start today's backlog fixes?";
const createdAt = Math.floor(Date.parse('2026-11-29T09:04:00Z') / 1000);
const ruby: TranscriptSender = { name: 'Ruby', stamp: '09:03', mark: { kind: 'agent', seed: agent.pubkey, face: 'owl' } };
const rubyFace: TranscriptSender = { ...ruby, stamp: '09:04' };
const owner: TranscriptSender = { name: 'lunchboxfortwo', stamp: '09:02', mark: { kind: 'human', seed: OWNER } };

const openGate = {
  choiceId: '4d946fe7-10f6-494e-8314-8e5dfea4c182', mode: 'question', status: 'open', agent, prompt,
  ask: prompt, runId: 'a'.repeat(64), constraint: 'waits up to 8 h',
  options: [
    { optionId: 'A', letter: 'A', label: 'approve_all' },
    { optionId: 'B', letter: 'B', label: 'not_now' },
  ],
  electorate: [OWNER], electorateCount: 1, votedCount: 0, responses: [],
};
const answeredGate = { ...openGate, status: 'answered', selectedOptionId: 'A',
  answeredBy: { pubkey: OWNER, kind: 'human', name: 'lunchboxfortwo', handle: 'lunchboxfortwo' },
  footer: 'picked A · @lunchboxfortwo', responses: [{ identityId: OWNER, optionId: 'A' }], votedCount: 1 };

function gateRow(choice: Record<string, unknown>, id: string) {
  const dto = readRoomViewMessage({
    id, text: `@ruby asked ${prompt}`, presentation: 'card', createdAt, author: agent, choice,
    systemEvent: { kind: 'choice', verb: 'asked', subject: { id: agent.pubkey, kind: 'agent', name: 'Ruby' }, object: { text: prompt } },
  });
  if (!dto) throw new Error('the stored card did not read');
  return displayRoomMessage(dto, OWNER);
}

const grant = {
  grantId: 'grant-1', kind: 'command', target: JSON.stringify({ argv: ['npm', 'test'] }),
  reason: 'Run the mobile tests', status: 'pending', requestedBy: agent, roomId: 'room', createdAt, auto: false,
};
const grantMessage = (status: string) => ({
  id: `grant-${status}`, text: '', isUser: false, timestamp: createdAt,
  grantRequest: { agent, owner: { pubkey: OWNER, kind: 'human', name: 'lunchboxfortwo' },
    grants: [status === 'pending' ? grant : { ...grant, status, decidedBy: { pubkey: OWNER, kind: 'human', name: 'lunchboxfortwo' }, decidedAt: createdAt }] },
}) as never;

function Line({ sender, children }: { sender?: TranscriptSender; children: string }) {
  return (
    <LedgerEntryFrame hasByline={Boolean(sender)}>
      <TranscriptLine sender={sender}><T v="body">{children}</T></TranscriptLine>
    </LedgerEntryFrame>
  );
}

function Label({ children }: { children: string }) {
  return <Text allowFontScaling={false} style={{ color: '#888', fontSize: 12, paddingTop: 20 }}>{children}</Text>;
}

function Root() {
  const [ready, setReady] = useState(false);
  const dark = query.get('theme') === 'obsidian';
  useEffect(() => {
    Fonts.loadAsync({
      'IBMPlexMono-Regular': require('../../sources/assets/fonts/IBMPlexMono-Regular.ttf'),
      'SpaceGrotesk-Regular': require('../../sources/assets/fonts/SpaceGrotesk-Regular.ttf'),
      'SpaceGrotesk-Medium': require('../../sources/assets/fonts/SpaceGrotesk-Medium.ttf'),
      'SpaceGrotesk-SemiBold': require('../../sources/assets/fonts/SpaceGrotesk-SemiBold.ttf'),
    }).then(() => setReady(true));
  }, []);
  if (!ready) return null;
  const name = themeName(dark ? 'dark' : 'light', 'brass');
  const gate = (choice: Record<string, unknown>, id: string) => (
    <ChoiceCard message={gateRow(choice, id)} viewerIsAgent={false} viewerPubkey={OWNER} actionId={null} onAnswer={() => {}} />
  );
  return (
    <SafeAreaProvider>
      <TamaguiProvider config={tamaguiConfig} defaultTheme={name}>
        <Theme name={name}>
          <YStack flex={1} backgroundColor="canvas">
            <ScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 32, maxWidth: 760, width: '100%', alignSelf: 'center' }}>
              <Label>{`${dark ? 'Obsidian' : 'Bone'} · answered gate, then the same speaker`}</Label>
              <View testID="answered">
                <Line sender={owner}>Is the morning card up?</Line>
                <AgentCardLine gutter continued={false} sender={rubyFace}>{gate(answeredGate, 'f'.repeat(64))}</AgentCardLine>
                <Line>The 29 Nov morning card is posted in #beeline.</Line>
              </View>
              <Label>{`${dark ? 'Obsidian' : 'Bone'} · open gate`}</Label>
              <View testID="open">
                <Line sender={ruby}>Three fixes are ready in Backlog.</Line>
                <AgentCardLine gutter continued sender={rubyFace}>{gate(openGate, 'd'.repeat(64))}</AgentCardLine>
              </View>
              <Label>{`${dark ? 'Obsidian' : 'Bone'} · grant: open ask, then settled`}</Label>
              <View testID="grant">
                <Line sender={owner}>Go ahead and run the tests.</Line>
                <AgentCardLine gutter continued={false} sender={rubyFace}>
                  <GrantRequestCard message={grantMessage('pending')} viewerIsAgent={false} viewerPubkey={OWNER} actionId={null} onDecision={() => {}} />
                </AgentCardLine>
                <AgentCardLine gutter continued sender={rubyFace}>
                  <GrantRequestCard message={grantMessage('approved')} viewerIsAgent={false} viewerPubkey={OWNER} actionId={null} onDecision={() => {}} />
                </AgentCardLine>
                <Line>Tests passed.</Line>
              </View>
            </ScrollView>
          </YStack>
        </Theme>
      </TamaguiProvider>
    </SafeAreaProvider>
  );
}

registerRootComponent(Root);
