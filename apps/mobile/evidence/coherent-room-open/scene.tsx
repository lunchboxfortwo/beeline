import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Pressable, TextInput } from 'react-native';
import { TamaguiProvider, Theme, YStack, XStack, Separator } from 'tamagui';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { isChatListView, isRoomView, type ChatListView, type RoomView, type RoomViewMessage } from '@beeline/buzz-client';
import { tamaguiConfig } from '../../sources/ui/tamagui.config';
import { Copy } from '../../sources/ui/grammar';
import { dispatchRoomOpenTap } from '../../sources/buzz/room-open-prefetch';
import { mobileSurfaceCache, surfaceAddress } from '../../sources/buzz/surface-storage';
import { nextSurfaceStamp } from '../../sources/buzz/surface-clock';
import BuzzChat from '../../sources/app/(app)/beeline/chat/[channelId]';

type ProofHarnessState = {
  channelId: string;
  diskReads: number;
  jsonParses: number;
  networkReads: string[];
  tapToNavigateMs: number | null;
  diskReadsBeforeNavigate: number | null;
  jsonParsesBeforeNavigate: number | null;
  roomLabels: Record<string, { title: string; kind: 'chat' | 'thread' }>;
  setChannelId?: (id: string) => void;
};

declare global {
  interface Window {
    __proof: ProofHarnessState;
  }
}

const params = new URLSearchParams(location.search);
const theme = params.get('theme') ?? 'dark_brass';

const CACHED_ROOM = '11111111-1111-4111-8111-111111111111';
const COLD_CHAT = '11111111-1111-4111-8111-111111111122';
const COLD_THREAD = '11111111-1111-4111-8111-111111111133';
const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const VIEWER = 'a'.repeat(64);
const AGENT = 'b'.repeat(64);
const RELAY = 'https://relay.test';

const viewer = { pubkey: VIEWER, kind: 'human' as const, name: 'Captain' };
const agent = { pubkey: AGENT, kind: 'agent' as const, name: 'Ruby' };

window.__proof.roomLabels = {
  [CACHED_ROOM]: { title: '#beeline', kind: 'chat' },
  [COLD_CHAT]: { title: '#new-room', kind: 'chat' },
  [COLD_THREAD]: { title: '↳ fix-open', kind: 'thread' },
};

function makeMessage(index: number): RoomViewMessage {
  const bodies = [
    'Shipped the zero-flicker opening cache design.',
    'Verified cached rows stay coherent before the network read lands.',
    'Checked Bone and Obsidian themes across phone and web.',
    'Confirmed thread dropdown stays calm before summary hydration.',
    'Latest message arrived while sitting on the chat list.',
  ];
  return {
    id: String(index).padStart(64, '0'),
    text: index === 30 ? bodies[4]! : `(#${index}) ${bodies[(index - 1) % 4]!}`,
    createdAt: 1_700_000_000 + index * 60,
    presentation: 'message',
    author: index % 2 === 0 ? agent : viewer,
  };
}

const cachedMessages = Array.from({ length: 29 }, (_, idx) => makeMessage(idx + 1));
const newest = makeMessage(30);

const listView: ChatListView = {
  workspace: { id: WORKSPACE, name: 'Beeline', role: 'owner', updatedAt: 1 },
  viewer,
  chats: [
    { room: { id: CACHED_ROOM, name: 'beeline', workspaceId: WORKSPACE }, latestMessage: newest },
    { room: { id: COLD_CHAT, name: 'new-room', workspaceId: WORKSPACE } },
  ],
  watchFilters: [],
  truncated: false,
} as ChatListView;

const cachedRoom: RoomView = {
  room: { id: CACHED_ROOM, name: 'beeline', workspaceId: WORKSPACE },
  messages: cachedMessages,
  members: [
    { identity: viewer, role: 'owner' },
    { identity: agent, role: 'member', presence: { status: 'online', observedAt: 1_700_002_000 } },
  ],
  latestAgentTurns: [],
  pendingAgentCommands: [],
  viewer: { identity: viewer, role: 'owner', permissions: { send: true, manage: true } },
  repositoryResolution: 'none',
  watchFilters: [{ '#h': [CACHED_ROOM] }],
};

// Seed R1 state identically before user taps:
// 1) Previous visit saved M1..M29 to disk (stamp 0 restore / warm RAM).
// 2) ChatListView arrived with newer M30.
const roomAddress = surfaceAddress(RELAY, VIEWER, `/room/${CACHED_ROOM}`);
const listAddress = surfaceAddress(RELAY, VIEWER, '/workspace/:id/chats', { workspaceId: WORKSPACE });
mobileSurfaceCache.publish(listAddress, listView, isChatListView, nextSurfaceStamp());
mobileSurfaceCache.restoreStored(roomAddress, isRoomView, () => cachedRoom);

// Instrument JSON.parse to verify zero synchronous JSON parsing on the tap stack.
const nativeParse = JSON.parse;
JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
  window.__proof.jsonParses += 1;
  return nativeParse(...args);
}) as typeof JSON.parse;

function EntryAndRouteApp() {
  const [activeRoomId, setActiveRoomId] = useState<string>('');
  window.__proof.setChannelId = (nextId: string) => {
    window.__proof.channelId = nextId;
    setActiveRoomId(nextId);
  };

  const openViaTap = (roomId: string) => {
    const startMs = performance.now();
    const diskBefore = window.__proof.diskReads;
    const parsesBefore = window.__proof.jsonParses;
    dispatchRoomOpenTap(roomId, {
      navigate: (targetId) => {
        window.__proof.tapToNavigateMs = performance.now() - startMs;
        window.__proof.diskReadsBeforeNavigate = window.__proof.diskReads - diskBefore;
        window.__proof.jsonParsesBeforeNavigate = window.__proof.jsonParses - parsesBefore;
        window.__proof.channelId = targetId;
        setActiveRoomId(targetId);
      },
    });
  };

  if (activeRoomId) {
    return <BuzzChat />;
  }

  return (
    <YStack minHeight="100vh" backgroundColor="canvas" padding="4" gap="3" testID="sidebar-entry">
      <Copy strong>Beeline Workspace</Copy>
      <Copy small quiet>Select a chat or thread to open via dispatchRoomOpenTap (held network read):</Copy>
      <Pressable testID="tap-cached-chat" onPress={() => openViaTap(CACHED_ROOM)}>
        <YStack padding="3" borderWidth={1} borderColor="stroke" borderRadius="card" backgroundColor="raised">
          <Copy strong>#beeline (cached M1..M29 + deck M30)</Copy>
          <Copy small quiet>{newest.text}</Copy>
        </YStack>
      </Pressable>
      <Pressable testID="tap-cold-chat" onPress={() => openViaTap(COLD_CHAT)}>
        <YStack padding="3" borderWidth={1} borderColor="stroke" borderRadius="card" backgroundColor="raised">
          <Copy strong>#new-room (cold uncached chat)</Copy>
          <Copy small quiet>Zero cached rows · network held</Copy>
        </YStack>
      </Pressable>
      <Pressable testID="tap-cold-thread" onPress={() => openViaTap(COLD_THREAD)}>
        <YStack padding="3" borderWidth={1} borderColor="stroke" borderRadius="card" backgroundColor="raised">
          <Copy strong>↳ fix-open (cold uncached thread)</Copy>
          <Copy small quiet>Zero cached rows · network held</Copy>
        </YStack>
      </Pressable>
      <Separator borderColor="stroke" />
      <TextInput editable={false} value="Tap an entry above to open the route." />
    </YStack>
  );
}

createRoot(document.getElementById('root')!).render(
  <SafeAreaProvider>
    <TamaguiProvider config={tamaguiConfig} defaultTheme={theme}>
      <Theme name={theme}>
        <EntryAndRouteApp />
      </Theme>
    </TamaguiProvider>
  </SafeAreaProvider>,
);
