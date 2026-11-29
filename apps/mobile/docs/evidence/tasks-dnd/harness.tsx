// Tasks drag-and-drop proof: the real WorkBoard (this branch) and main's
// WorkBoard (WorkBoard.main.tsx, a copy from 622061db7) on the same synthetic
// board, in the real Tamagui themes and fonts, inside the real gesture root.
// Side and theme come from the launch URL, e.g.
//   beeline://proof?side=pr&theme=light_stone
// so a capture script can switch them with `am start -d`. A move updates the
// local board after 150 ms in the server's order, standing in for the server.
import '../../../sources/polyfills/usePressability';
import React, { useCallback, useEffect, useState } from 'react';
import { Linking, Text, View } from 'react-native';
import { registerRootComponent } from 'expo';
import * as Fonts from 'expo-font';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { TamaguiProvider, Theme, YStack } from 'tamagui';
import type { WorkBoardView, WorkItemView } from '@beeline/api-contract/phone';
import { tamaguiConfig } from '@/ui/tamagui.config';
import { TextSizeContext } from '@/ui/grammar';
import { WorkBoard } from '@/ui/screens/tags/WorkBoard';
import { compareBoardOrder } from '@/ui/screens/tags/work-board-dnd';
import { WorkBoard as MainWorkBoard } from './WorkBoard.main';

const NOW = Date.UTC(2026, 10, 29, 13, 0, 0);
const ada = { pubkey: 'human', kind: 'human' as const, name: 'Ada' };
const ruby = { pubkey: 'ruby', kind: 'agent' as const, name: 'Ruby' };
const task = (id: string, title: string, state: 'backlog' | 'in-progress' | 'done', minutesAgo: number): WorkItemView => ({
  id, roomId: 'chat-1', chatId: 'chat-1', chatName: 'beeline', threadName: id, title, state,
  openedBy: ada, assignee: state === 'in-progress' ? ruby : null,
  createdAt: NOW / 1000 - minutesAgo * 60 - 600, updatedAt: NOW / 1000 - minutesAgo * 60,
} as WorkItemView);

const BACKLOG = [
  'Trim the room list header', 'Retry failed uploads once', 'Show who is typing in threads',
  'Add a search hint to People', 'Cache avatars on first paint', 'Keep drafts per chat',
  'Explain grant cards in one line', 'Collapse long code blocks', 'Group wake notices by thread',
  'Read receipts for DMs', 'Snooze a task until Monday', 'Pin a message in a chat',
  'Mute a thread for a day', 'Copy a task link', 'Sort People by last seen',
  'Show the release in Settings', 'Filter tasks by chat', 'Mark all chats read',
  'Quiet hours for agents', 'Export a thread as text', 'Undo send for 5 seconds',
  'Attach a file from the clipboard',
];
const initialItems = (): WorkItemView[] => [
  task('p1', 'Fix the drop slot position', 'in-progress', 5),
  task('p2', 'Tasks drag and drop on Android', 'in-progress', 30),
  task('p3', 'Rebuild the backlog sheet', 'in-progress', 90),
  ...BACKLOG.map((title, index) => task(`b${index}`, title, 'backlog', 120 + index * 45)),
  task('d1', 'Line up opened-thread rows', 'done', 600),
  task('d2', 'Hide routine workflow lines', 'done', 900),
  task('d3', 'Recover interrupted model calls', 'done', 1300),
];

const board = (items: WorkItemView[]): WorkBoardView => ({
  workspaceId: 'ws', workspaceName: 'Beeline', viewerId: 'human', items,
  chats: [{ id: 'chat-1', name: 'beeline' }], people: [],
});

type Side = 'main' | 'pr';
const THEMES = ['light_stone', 'dark_stone', 'light_brass', 'dark_brass'] as const;
type ThemeKey = (typeof THEMES)[number];
const THEME_LABEL: Record<ThemeKey, string> = {
  light_stone: 'Stone Light', dark_stone: 'Stone Dark', light_brass: 'Bone', dark_brass: 'Obsidian',
};

function readUrl(url: string | null, current: { side: Side; theme: ThemeKey }) {
  if (!url) return current;
  const side = /[?&]side=(main|pr)/.exec(url)?.[1] as Side | undefined;
  const theme = /[?&]theme=(\w+)/.exec(url)?.[1] as ThemeKey | undefined;
  return {
    side: side ?? current.side,
    theme: theme && (THEMES as readonly string[]).includes(theme) ? theme : current.theme,
  };
}

function Root() {
  const [ready, setReady] = useState(false);
  const [mode, setMode] = useState<{ side: Side; theme: ThemeKey; run: number }>({ side: 'pr', theme: 'light_stone', run: 0 });
  const [items, setItems] = useState(initialItems);
  const apply = useCallback((url: string | null) => {
    if (!url) return;
    setMode((current) => ({ ...readUrl(url, current), run: current.run + 1 }));
    if (/[?&]reset=1/.test(url)) setItems(initialItems());
  }, []);
  useEffect(() => {
    Fonts.loadAsync({
      'IBMPlexMono-Regular': require('../../../sources/assets/fonts/IBMPlexMono-Regular.ttf'),
      'SpaceGrotesk-Regular': require('../../../sources/assets/fonts/SpaceGrotesk-Regular.ttf'),
      'SpaceGrotesk-Medium': require('../../../sources/assets/fonts/SpaceGrotesk-Medium.ttf'),
      'SpaceGrotesk-SemiBold': require('../../../sources/assets/fonts/SpaceGrotesk-SemiBold.ttf'),
    }).then(() => setReady(true));
    void Linking.getInitialURL().then(apply);
    const sub = Linking.addEventListener('url', ({ url }) => apply(url));
    return () => sub.remove();
  }, [apply]);
  const move = useCallback(async (item: WorkItemView, state: string) => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    // Like the server: the moved task is the newest change, and each section lists newest first.
    setItems((current) => current.map((entry) =>
      entry.id === item.id ? ({ ...entry, state, updatedAt: Date.now() / 1000 } as WorkItemView) : entry)
      .sort(compareBoardOrder));
    return true;
  }, []);
  const actions = {
    open: () => {}, reply: async () => true, decide: async () => true, assign: async () => true,
    move, clear: async () => true, clearAll: async () => true,
  };
  if (!ready) return null;
  const Board = mode.side === 'pr' ? WorkBoard : MainWorkBoard;
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <TamaguiProvider config={tamaguiConfig} defaultTheme={mode.theme}>
          <TextSizeContext.Provider value="medium">
            <Theme name={mode.theme}>
              <YStack flex={1} backgroundColor="canvas">
                <View style={{ paddingHorizontal: 12, paddingTop: 36, paddingBottom: 4 }}>
                  <Text testID="proof-label" allowFontScaling={false} style={{ color: '#888', fontSize: 11 }}>
                    {`TASKS DND · ${mode.side === 'pr' ? 'after (PR #269)' : 'before (main)'} · ${THEME_LABEL[mode.theme]}`}
                  </Text>
                </View>
                <Board key={`${mode.side}-${mode.run}`} board={board(items)} desktop={false} actions={actions as never} now={NOW} />
              </YStack>
            </Theme>
          </TextSizeContext.Provider>
        </TamaguiProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

registerRootComponent(Root);
