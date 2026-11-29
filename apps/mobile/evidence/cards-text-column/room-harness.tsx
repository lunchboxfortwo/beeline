// Cards on the text column, Room transcript proof. Renders a Room transcript
// through the production row renderer (`useChatTranscriptRenderer` ->
// `useRoomMessageRenderItem` -> `RoomMessageCell`), with speaker runs from the
// production `continuedSpeakerIds` + `ledgerSpeakerKey`. The Room screen itself
// needs a signed-in account; this mounts the same row pipeline with fixture
// rows. Gate rows go through the real phone projection. Load it as the Metro
// entry of a Beeline development build (see README). Web: ?theme=obsidian.
import '../../sources/polyfills/usePressability';
import React, { useEffect, useMemo, useState } from 'react';
import { FlatList, Platform, Text, useColorScheme } from 'react-native';
import { registerRootComponent } from 'expo';
import * as Fonts from 'expo-font';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { TamaguiProvider, Theme, YStack } from 'tamagui';
import { readRoomViewMessage } from '@beeline/api-contract/phone';
import { tamaguiConfig, themeName } from '@/ui/tamagui.config';
import { displayRoomMessage, type ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { continuedSpeakerIds, ledgerSpeakerKey } from '@/buzz/ledger-attribution';
import { useChatTranscriptRenderer } from '@/app/(app)/beeline/chat/useChatTranscriptRenderer';

const query = Platform.OS === 'web' ? new URLSearchParams(globalThis.location?.search ?? '') : new URLSearchParams();
const OWNER = '3'.repeat(64);
const RUBY = 'c'.repeat(64);
const ruby = { pubkey: RUBY, kind: 'agent' as const, name: 'Ruby', handle: 'ruby', face: 'owl' };
const person = { pubkey: OWNER, kind: 'human' as const, name: 'lunchboxfortwo', handle: 'lunchboxfortwo' };
const at = (minute: number) => Math.floor(Date.parse(`2026-11-29T09:${String(minute).padStart(2, '0')}:00Z`) / 1000);
const prompt = "Start today's backlog fixes?";

function prose(id: string, who: 'ruby' | 'owner', text: string, minute: number): ChatDisplayMessage {
  return who === 'ruby'
    ? { id, text, timestamp: at(minute), pubkey: RUBY, isAgentAuthor: true, isUser: false, authorIdentity: ruby }
    : { id, text, timestamp: at(minute), pubkey: OWNER, isUser: true, authorIdentity: person };
}

function gate(id: string, open: boolean, minute: number): ChatDisplayMessage {
  const choice = {
    choiceId: `4d946fe7-10f6-494e-8314-8e5dfea4c18${id[0]}`, mode: 'question', status: open ? 'open' : 'answered', agent: ruby, prompt, ask: prompt,
    runId: 'a'.repeat(64), constraint: 'waits up to 8 h',
    options: [{ optionId: 'A', letter: 'A', label: 'approve_all' }, { optionId: 'B', letter: 'B', label: 'not_now' }],
    electorate: [OWNER], electorateCount: 1, votedCount: open ? 0 : 1, responses: open ? [] : [{ identityId: OWNER, optionId: 'A' }],
    ...(open ? {} : { selectedOptionId: 'A', answeredBy: person, footer: 'picked A · @lunchboxfortwo' }),
  };
  const dto = readRoomViewMessage({
    id, text: `@ruby asked ${prompt}`, presentation: 'card', createdAt: at(minute), author: ruby, choice,
    systemEvent: { kind: 'choice', verb: 'asked', subject: { id: RUBY, kind: 'agent', name: 'Ruby' }, object: { text: prompt } },
  });
  if (!dto) throw new Error('the gate row did not read');
  return displayRoomMessage(dto, OWNER);
}

function grant(id: string, status: 'pending' | 'approved', minute: number): ChatDisplayMessage {
  const request = { grantId: `${id}-grant`, kind: 'command', target: JSON.stringify({ argv: ['npm', 'test'] }),
    reason: 'Run the mobile tests', status: 'pending', requestedBy: ruby, roomId: 'room', createdAt: at(minute), auto: false };
  return {
    id, text: '', timestamp: at(minute), presentation: 'card', isUser: false,
    grantRequest: { agent: ruby, owner: person, grants: [status === 'pending' ? request
      : { ...request, status, decidedBy: person, decidedAt: at(minute) }] },
  } as unknown as ChatDisplayMessage;
}

const MESSAGES: ChatDisplayMessage[] = [
  prose('m1', 'owner', 'Is the morning card up?', 2),
  gate('2'.repeat(64), false, 4),
  prose('m3', 'ruby', 'The 29 Nov morning card is posted in #beeline.', 5),
  prose('m4', 'owner', 'Anything waiting on me?', 6),
  prose('m5', 'ruby', 'Three fixes are ready in Backlog.', 7),
  gate('6'.repeat(64), true, 7),
  prose('m7', 'owner', 'Go ahead and run the tests.', 8),
  grant('m8', 'pending', 9),
  grant('m9', 'approved', 9),
  prose('m10', 'ruby', 'Proposed corner: cards-text-column — Put transcript cards on the text column', 10),
];

const noop = () => {};
const asyncNoop = async () => {};

function Transcript() {
  const agentByPubkey = useMemo(() => new Map([[RUBY, { pubkey: RUBY, displayName: 'Ruby', face: 'owl', handle: 'ruby' }]]), []);
  const continued = useMemo(() => continuedSpeakerIds(MESSAGES.map((message) => ({
    id: message.id, speaker: ledgerSpeakerKey(message, new Set(agentByPubkey.keys())),
    isMachine: message.isAgentActivity, hasReplyReference: Boolean(message.replyToId),
  }))), [agentByPubkey]);
  const preceding = useMemo(() => new Map(MESSAGES.slice(1).map((message, index) => [message.id, MESSAGES[index]!])), []);
  const byId = useMemo(() => new Map(MESSAGES.map((message) => [message.id, message])), []);
  const outbox = useMemo(() => ({ current: () => null, failedIds: new Set<string>(), states: new Map(), retry: asyncNoop, dismiss: noop }), []);
  const people = useMemo(() => new Map([[OWNER, { pubkey: OWNER, name: 'lunchboxfortwo', handle: 'lunchboxfortwo' }]]), []);
  const roster = useMemo(() => [
    { pubkey: OWNER, handle: 'lunchboxfortwo', name: 'lunchboxfortwo', kind: 'human' },
    { pubkey: RUBY, handle: 'ruby', name: 'Ruby', kind: 'agent' },
  ], []);
  const [renderItem] = useChatTranscriptRenderer([
    false, true, null, null, null, null, null, null, null, true, people, new Map(), agentByPubkey,
    roster as never, 'room', OWNER, 'beeline',
    { handleWritePermission: asyncNoop, beginForward: asyncNoop, handleForwardToNewCorner: noop, handleConfirmTargetBranch: asyncNoop,
      handleOpenChannelReference: asyncNoop, handleOpenMention: asyncNoop },
    noop, asyncNoop, false, asyncNoop, noop, 'workspace', asyncNoop, noop, asyncNoop, noop, false, noop, null, noop,
    noop, undefined, ((message: ChatDisplayMessage) => ({ id: message.id })) as never, false, { rooms: [], corners: [] } as never,
    noop, noop, noop, noop, noop, noop, noop, asyncNoop, asyncNoop, false, false, noop, noop, false,
    new Set(), new Set(), new Set(), outbox as never, {}, new Map(), null, new Map(), byId, 'channels',
    MESSAGES, continued, preceding, null, null, null,
  ]);
  return (
    <FlatList
      data={MESSAGES}
      keyExtractor={(item) => item.id}
      renderItem={renderItem}
      contentContainerStyle={{ paddingHorizontal: 18, paddingBottom: 32, width: '100%', maxWidth: 720, alignSelf: 'center' }}
      testID="room-transcript"
    />
  );
}

function Root() {
  const [ready, setReady] = useState(false);
  const scheme = useColorScheme();
  const dark = query.get('theme') ? query.get('theme') === 'obsidian' : scheme === 'dark';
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
  return (
    <SafeAreaProvider>
      <TamaguiProvider config={tamaguiConfig} defaultTheme={name}>
        <Theme name={name}>
          <YStack flex={1} backgroundColor="canvas" paddingTop={Platform.OS === 'web' ? 0 : 40}>
            <Text allowFontScaling={false} style={{ color: '#888', fontSize: 12, paddingHorizontal: 18, paddingTop: 8 }}>
              {`Room transcript · production row renderer · ${dark ? 'Obsidian' : 'Bone'}`}
            </Text>
            <Transcript />
          </YStack>
        </Theme>
      </TamaguiProvider>
    </SafeAreaProvider>
  );
}

registerRootComponent(Root);
