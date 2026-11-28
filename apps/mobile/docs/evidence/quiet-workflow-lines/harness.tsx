// Quiet workflow lines proof: a #beeline-style transcript fed through the real
// phone projection (readRoomViewMessage -> displayRoomMessage), the real
// foldTranscriptRows and the real useChatTranscriptRenderer, in the real
// Tamagui Bone and Obsidian themes and fonts. It opens in Bone and switches to
// Obsidian after 15 seconds (a header press did not fire in the release harness).
// EXPO_PUBLIC_QWL_SIDE=before|after labels the build; the "before" build is
// bundled with main's transcript-pills.ts (see README).
import '../../../sources/polyfills/usePressability';
import React, { useEffect, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { registerRootComponent } from 'expo';
import * as Fonts from 'expo-font';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { TamaguiProvider, Theme, YStack } from 'tamagui';
import { readRoomViewMessage } from '@beeline/api-contract/phone';
import { tamaguiConfig, themeName } from '@/ui/tamagui.config';
import { displayRoomMessage, type ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { foldTranscriptRows } from '@/buzz/room-message-store';
import { useChatTranscriptRenderer } from '@/app/(app)/beeline/chat/useChatTranscriptRenderer';

const SIDE = process.env.EXPO_PUBLIC_QWL_SIDE === 'before' ? 'BEFORE' : 'AFTER';
const OWNER = '34cf4160723acd12d205dfbe292614bfec9489b78812d1cd9846c00346903334';
const person = { pubkey: OWNER, kind: 'human' as const, name: 'lunchboxfortwo', handle: 'lunchboxfortwo' };
const agent = { pubkey: 'c'.repeat(64), kind: 'agent' as const, name: 'Ruby', handle: 'ruby', face: 'owl' };
const system = { pubkey: 'e'.repeat(64), kind: 'agent' as const, name: 'System', handle: 'system' };
const ROOM = '22222222-2222-4222-8222-222222222222';
const base = Date.parse('2026-11-28T14:06:00Z');
const prompt = "Start both of today's Backlog fixes?";
const ruby = { id: agent.pubkey, kind: 'agent', name: 'Ruby' };
const run = (id: string, text: string, systemEvent: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ id, text, author: agent, presentation: 'card', systemTranscript: { origin: 'system', visibility: 'card' },
    systemEvent: { kind: 'workflow-handoff', ...systemEvent }, ...extra });

const source: Record<string, unknown>[] = [
  { id: '1'.repeat(64), author: person, presentation: 'message', text: 'Morning. Run the card when you are ready.' },
  run('2'.repeat(64), 'Ruby started workflow morning-card-2026-11-28 · run 215b8d09', {
    verb: 'started workflow', subject: ruby, object: { text: 'morning-card-2026-11-28' }, consequence: 'run 215b8d09' }),
  { id: '3'.repeat(64), author: agent, presentation: 'card', text: `@ruby asked ${prompt}`,
    systemTranscript: { origin: 'system', visibility: 'card' },
    systemEvent: { kind: 'choice', verb: 'asked', subject: ruby, object: { text: prompt } },
    choice: {
      choiceId: '4d946fe7-10f6-494e-8314-8e5dfea4c182', mode: 'question', status: 'answered', agent, prompt,
      runId: 'a'.repeat(64), selectedOptionId: 'A',
      options: [
        { optionId: 'A', letter: 'A', label: 'start_all' },
        { optionId: 'B', letter: 'B', label: 'not_now' },
      ],
      answeredBy: person, footer: 'picked A · @lunchboxfortwo',
      electorate: [OWNER], electorateCount: 1, votedCount: 1, responses: [{ identityId: OWNER, optionId: 'A' }],
    } },
  run('4'.repeat(64), 'lunchboxfortwo picked start_all · at choose so run 215b8d09 went to fix_all', {
    verb: 'picked', subject: { id: OWNER, kind: 'person', name: 'lunchboxfortwo' }, object: { text: 'start_all' },
    consequence: 'at choose so run 215b8d09 went to fix_all' }),
  { id: '5'.repeat(64), author: person, presentation: 'message', text: 'Thanks. Ping me if either one stalls.' },
  run('6'.repeat(64), 'Ruby handed off done · run 215b8d09 of morning-card-2026-11-28', {
    verb: 'handed off', subject: ruby, object: { text: 'done' }, consequence: 'run 215b8d09 of morning-card-2026-11-28' },
    { workflowRunEnd: 'done' }),
  { id: '7'.repeat(64), author: agent, presentation: 'message', text: 'Both fix threads are open.' },
  run('8'.repeat(64), 'Ruby handed off blocked · run 9a41c2e0 went to failed', {
    verb: 'handed off', subject: ruby, object: { text: 'blocked' }, consequence: 'run 9a41c2e0 went to failed' },
    { workflowRunEnd: 'failed' }),
  { id: '9'.repeat(64), author: system, presentation: 'system', text: 'lunchboxfortwo cancelled run 77c1e4aa',
    systemTranscript: { origin: 'system', visibility: 'notice' }, workflowRunEnd: 'abandoned',
    systemEvent: { verb: 'cancelled', subject: { kind: 'person', name: 'lunchboxfortwo' }, object: { text: 'run 77c1e4aa' } } },
];

const projected: ChatDisplayMessage[] = source.map((row, index) => {
  const createdAtMs = base + index * 60_000;
  const dto = readRoomViewMessage({ ...row, createdAt: Math.floor(createdAtMs / 1000), createdAtMs });
  if (!dto) throw new Error(`row ${index + 1} did not read`);
  return displayRoomMessage(dto, OWNER);
});
const rows = foldTranscriptRows(projected, null).rows;

function Transcript() {
  const args: unknown[] = Array(68).fill(undefined);
  Object.assign(args, {
    0: false, 4: null, 10: new Map(), 11: new Map(), 12: new Map(), 13: [], 14: ROOM, 15: OWNER, 16: 'beeline', 17: {},
    18: () => {}, 20: false, 21: () => {}, 30: () => {}, 50: false, 51: new Set(), 52: new Set(), 53: new Set(),
    36: { rooms: [], corners: [] }, 54: { states: new Map(), retry: () => {} }, 55: {}, 56: new Map(),
    57: null, 58: new Map(), 59: new Map(rows.map(row => [row.id, row])), 60: '', 61: rows, 62: new Set(),
    63: new Map(rows.slice(1).map((row, index) => [row.id, rows[index]])), 64: null, 65: null, 66: null,
  });
  const [render] = useChatTranscriptRenderer(args as Parameters<typeof useChatTranscriptRenderer>[0]);
  return <>{rows.map(row => <View key={row.id} testID={`row-${row.id.slice(0, 1)}`}>{render({ item: row })}</View>)}</>;
}

function Root() {
  const [ready, setReady] = useState(false);
  const [dark, setDark] = useState(false);
  useEffect(() => {
    Fonts.loadAsync({
      'IBMPlexMono-Regular': require('../../../sources/assets/fonts/IBMPlexMono-Regular.ttf'),
      'SpaceGrotesk-Regular': require('../../../sources/assets/fonts/SpaceGrotesk-Regular.ttf'),
      'SpaceGrotesk-Medium': require('../../../sources/assets/fonts/SpaceGrotesk-Medium.ttf'),
      'SpaceGrotesk-SemiBold': require('../../../sources/assets/fonts/SpaceGrotesk-SemiBold.ttf'),
    }).then(() => setReady(true));
    const timer = setTimeout(() => setDark(true), 15_000);
    return () => clearTimeout(timer);
  }, []);
  if (!ready) return null;
  const name = themeName(dark ? 'dark' : 'light', 'brass');
  return (
    <SafeAreaProvider>
      <TamaguiProvider config={tamaguiConfig} defaultTheme={name}>
        <Theme name={name}>
          <YStack flex={1} backgroundColor="canvas">
            <View style={{ padding: 12, paddingTop: 40 }}>
              <Text allowFontScaling={false} style={{ color: '#888', fontSize: 12 }}>
                {`QUIET WORKFLOW LINES · ${SIDE} · ${dark ? 'Obsidian' : 'Bone'}`}
              </Text>
            </View>
            <ScrollView contentContainerStyle={{ paddingHorizontal: 8, paddingBottom: 24 }}>
              <Transcript />
            </ScrollView>
          </YStack>
        </Theme>
      </TamaguiProvider>
    </SafeAreaProvider>
  );
}

registerRootComponent(Root);
