import React from 'react';
import { createRoot } from 'react-dom/client';
import { TamaguiProvider, Theme, YStack, XStack, Separator } from 'tamagui';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import type { ChatListView, RoomView, RoomViewMessage } from '@beeline/buzz-client';
import { tamaguiConfig } from '../../sources/ui/tamagui.config';
import { Copy } from '../../sources/ui/grammar';
import { RepositoryMark } from '../../sources/components/buzz/RepositoryMark';
import { ThreadsDropdown } from '../../sources/ui/screens/chat/ThreadsDropdown';
import { identityScope } from '../../sources/buzz/identity-records';
import { offerRoomView, roomSurfaceRecords, selectRoomViewRecords } from '../../sources/buzz/room-message-records';
import avatar from '../../sources/assets/images/icon.png';

const params = new URLSearchParams(location.search);
const theme = params.get('theme') ?? 'dark_brass';
const hydrated = params.get('hydrated') === '1';

const ROOM = '11111111-1111-4111-8111-111111111111';
const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const VIEWER = 'a'.repeat(64);
const AGENT = 'b'.repeat(64);
const RELAY = 'https://relay.test';
const scope = identityScope(RELAY, VIEWER);

const viewer = { pubkey: VIEWER, kind: 'human' as const, name: 'Captain' };
const agent = { pubkey: AGENT, kind: 'agent' as const, name: 'Ruby' };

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
  chats: [{ room: { id: ROOM, name: 'beeline', workspaceId: WORKSPACE }, latestMessage: newest }],
  watchFilters: [],
  truncated: false,
} as ChatListView;

const cachedRoom: RoomView = {
  room: { id: ROOM, name: 'beeline', workspaceId: WORKSPACE },
  messages: cachedMessages,
  members: [
    { identity: viewer, role: 'owner' },
    { identity: agent, role: 'member', presence: { status: 'online', observedAt: 1_700_002_000 } },
  ],
  latestAgentTurns: [],
  pendingAgentCommands: [],
  viewer: { identity: viewer, role: 'owner', permissions: { send: true, manage: true } },
  repositoryResolution: 'none',
  watchFilters: [{ '#h': [ROOM] }],
};

// Replicate R1: ChatListView records M30, then cached M1..M29 restores at stamp 0.
roomSurfaceRecords.store(
  { relayOrigin: RELAY, viewerPubkey: VIEWER, endpoint: '/workspace/:id/chats', params: { workspaceId: WORKSPACE } },
  listView,
  10,
);
offerRoomView(scope, cachedRoom, 0);
const opening = selectRoomViewRecords(scope, cachedRoom);
const visibleRows = opening.messages.slice(-8);

createRoot(document.getElementById('root')!).render(
  <SafeAreaProvider>
    <TamaguiProvider config={tamaguiConfig} defaultTheme={theme}>
      <Theme name={theme}>
        <YStack minHeight="100vh" backgroundColor="canvas" paddingTop="4">
          <XStack paddingHorizontal="4" paddingVertical="3" gap="3" alignItems="center" testID="room-header">
            <RepositoryMark avatarUrl={avatar} />
            <YStack flex={1}>
              <Copy strong>#beeline</Copy>
              <Copy small quiet>{`Frame 1 opening · ${opening.messages.length} rows (${hydrated ? 'hydrated summary' : 'pre-hydration'})`}</Copy>
            </YStack>
          </XStack>
          <ThreadsDropdown
            roomId={ROOM}
            chatName="beeline"
            openThread={() => {}}
            onNewThread={() => {}}
          />
          <YStack padding="4" gap="3" testID="opening-transcript" data-row-count={opening.messages.length}>
            <Copy small quiet>{`Showing newest ${visibleRows.length} of ${opening.messages.length} Frame-1 messages`}</Copy>
            {visibleRows.map((row) => (
              <YStack key={row.id} gap="1" testID={`msg-row-${row.id.slice(-2)}`}>
                <XStack gap="2" alignItems="center">
                  <Copy small strong>{row.author.name}</Copy>
                  <Copy small quiet>{row.id === newest.id ? 'newest (deck)' : 'cached history'}</Copy>
                </XStack>
                <Copy>{row.text}</Copy>
              </YStack>
            ))}
          </YStack>
          <Separator borderColor="stroke" />
        </YStack>
      </Theme>
    </TamaguiProvider>
  </SafeAreaProvider>,
);
