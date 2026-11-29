// Android capture entry for the backlog sheet redesign. Not imported by the
// shipped app. It mounts the production WorkSheet and ThreadTitleBlock with
// fixture data. A deep link picks the colour set, mode, text size and view:
//   beeline://proof?palette=stone|brass&mode=light|dark&size=medium|large&view=sheet|thread
// See README.md for the build and capture steps.
import 'react-native-get-random-values';
import '@/polyfills/arrayFindLast';
import '@/polyfills/usePressability';
import * as Font from 'expo-font';
import React, { useEffect, useState } from 'react';
import { Linking, View } from 'react-native';
import { registerRootComponent } from 'expo';
import { ExpoRoot } from 'expo-router';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { SafeAreaProvider, initialWindowMetrics } from 'react-native-safe-area-context';
import { TamaguiProvider, Theme } from 'tamagui';
import type { RoomViewIdentity, WorkItemView } from '@beeline/api-contract/phone';
import { setAppDisplay } from '@/display';
import { ModalProvider } from '@/modal';
import { TextSizeContext, type TextSize } from '@/ui/grammar';
import { AppRoot } from '@/ui/grammar-root';
import { tamaguiConfig, themeName } from '@/ui/tamagui.config';
import { WorkSheet } from '@/ui/screens/tags/WorkItemDetail';
import { ThreadTitleBlock } from '@/ui/screens/thread/ThreadHeader';

type Palette = 'stone' | 'brass';
type Mode = 'light' | 'dark';
type ProofView = 'sheet' | 'thread';
type Choice = { palette: Palette; mode: Mode; size: TextSize; view: ProofView; key: number };

const NOW = Date.UTC(2026, 10, 28, 18, 0);
const ada: RoomViewIdentity = { pubkey: 'a'.repeat(64), kind: 'human', name: 'Ada' } as RoomViewIdentity;
const kai: RoomViewIdentity = { pubkey: 'b'.repeat(64), kind: 'human', name: 'Kai' } as RoomViewIdentity;
const crayon: RoomViewIdentity = { pubkey: 'c'.repeat(64), kind: 'agent', name: 'Crayon' } as RoomViewIdentity;
const people = [ada, kai, crayon];

const item = {
  id: 'proof-task',
  roomId: 'proof-thread',
  roomKind: 'corner',
  chatId: 'proof-chat',
  chatName: 'beeline',
  title: 'Redesign the backlog sheet',
  threadName: 'backlog-sheet-redesign',
  state: 'in-progress',
  objective: 'Make the sheet match the thread header and grow with **Text size**. Keep `SheetRow` unchanged.',
  assignee: ada,
  openedBy: kai,
  createdAt: NOW - 3 * 3600_000,
  updatedAt: NOW - 600_000,
  entries: [
    { id: 'e1', author: kai, kind: 'event', text: 'opened this task', createdAt: NOW - 3 * 3600_000 },
    { id: 'e2', author: ada, kind: 'event', text: 'moved this to In progress', createdAt: NOW - 2 * 3600_000 },
    { id: 'n1', author: crayon, kind: 'note', text: 'Mock v2 is agreed. The assignee is now the bare `Users` glyph or face.', createdAt: NOW - 1800_000 },
  ],
  attachments: [
    { id: 'a1', kind: 'link', name: 'DESIGN.md', url: 'https://github.com/lunchboxfortwo/beeline/blob/main/docs/DESIGN.md', addedBy: kai, createdAt: NOW - 3000_000 },
    { id: 'a2', kind: 'link', name: '#beeline', url: '#beeline/beeline', addedBy: ada, createdAt: NOW - 2000_000 },
  ],
} as unknown as WorkItemView;

function parse(url: string | null, previous: Choice): Choice {
  if (!url) return previous;
  const query = new URL(url).searchParams;
  return {
    palette: query.get('palette') === 'brass' ? 'brass' : 'stone',
    mode: query.get('mode') === 'dark' ? 'dark' : 'light',
    size: query.get('size') === 'large' ? 'large' : 'medium',
    view: query.get('view') === 'thread' ? 'thread' : 'sheet',
    key: previous.key + 1,
  };
}

function Proof() {
  const [choice, setChoice] = useState<Choice>({ palette: 'stone', mode: 'light', size: 'medium', view: 'sheet', key: 0 });
  useEffect(() => {
    void Linking.getInitialURL().then((url) => setChoice((previous) => parse(url, previous)));
    const subscription = Linking.addEventListener('url', ({ url }) => setChoice((previous) => parse(url, previous)));
    return () => subscription.remove();
  }, []);
  useEffect(() => { setAppDisplay(choice.mode); }, [choice.mode]);
  const name = themeName(choice.mode, choice.palette);
  return (
    <AppRoot desktop={false} mode={choice.mode} palette={choice.palette}>
      <TamaguiProvider config={tamaguiConfig} defaultTheme={name}>
        <TextSizeContext.Provider value={choice.size}>
          <Theme name={name}>
            <ModalProvider>
              <View key={choice.key} style={{ flex: 1, paddingTop: 48 }} testID={`proof-${choice.view}`}>
                {choice.view === 'thread' ? (
                  <ThreadTitleBlock h={{ chatTag: '#beeline', title: item.threadName, state: 'idle', reason: 'backlog', workItem: item, people, workspaceId: 'proof-ws' }} />
                ) : (
                  <WorkSheet item={item} close={() => undefined} workspaceId="proof-ws" viewerId={ada.pubkey} desktop={false} now={NOW} people={people} />
                )}
              </View>
            </ModalProvider>
          </Theme>
        </TextSizeContext.Provider>
      </TamaguiProvider>
    </AppRoot>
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
      'IBMPlexMono-Italic': require('@/assets/fonts/IBMPlexMono-Italic.ttf'),
      'IBMPlexMono-SemiBold': require('@/assets/fonts/IBMPlexMono-SemiBold.ttf'),
    }).then(() => setFontsReady(true));
  }, []);
  if (!fontsReady) return <View style={{ flex: 1 }} />;
  return (
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>
      <KeyboardProvider preload={false}>
        <Proof />
      </KeyboardProvider>
    </SafeAreaProvider>
  );
}

const context = Object.assign(() => ({ default: Root }), {
  // The capture deep links open /proof, so it draws the same root.
  keys: () => ['./index.tsx', './proof.tsx'], resolve: (key: string) => key, id: 'BACKLOG-SHEET',
});
registerRootComponent(() => <ExpoRoot context={context as never} />);
