// Composer-attach-1 proof: the real send hook (this branch) and main's send hook
// (useChatComposerSend.main.tsx, a verbatim copy from 339c0b7ef) driving the real
// ChatSurfaceComposer and the real transcript row, in the Bone theme. Only the
// network is stood in for: the photo "uploads" for UPLOAD_MS, then signing,
// enqueue and delivery resolve at once. Side comes from the launch URL, e.g.
//   beeline://proof?side=main&reset=1
// so a capture script can switch with `am start -d`.
import '../../../sources/polyfills/usePressability';
import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Linking, ScrollView, Text, View, type TextInput } from 'react-native';
import { registerRootComponent } from 'expo';
import { Asset } from 'expo-asset';
import * as Fonts from 'expo-font';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { TamaguiProvider, Theme, YStack } from 'tamagui';
import { tamaguiConfig } from '@/ui/tamagui.config';
import { TextSizeContext } from '@/ui/grammar';
import { TextDraft } from '@/buzz/text-draft-store';
import type { PickedChatAttachment } from '@/buzz/chat-attachment';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import type { MessageReplyTarget } from '@/buzz/message-reply';
import { ChatSurfaceComposer } from '@/app/(app)/beeline/chat/ChatSurfaceComposer';
import { OrdinaryLedgerMessage } from '@/app/(app)/beeline/chat/RoomMessageVariants';
import { useSendConfirmationState } from '@/app/(app)/beeline/chat/send-confirmation';
import { COMPOSER_MIN_HEIGHT } from '@/app/(app)/beeline/chat/chat-surface-values';
import { useChatComposerSend } from '@/app/(app)/beeline/chat/useChatComposerSend';
import { useChatComposerSend as useMainChatComposerSend } from './useChatComposerSend.main';

const UPLOAD_MS = 6000;
const THEME = 'light_brass'; // Bone
const VIEWER = 'viewer-pubkey';
const DRAFT = 'Here is the screenshot from this morning';
type Side = 'main' | 'pr';
const no = () => undefined;

function fakeUploader() {
  const listeners = new Set<() => void>();
  let state: 'uploading' | 'uploaded' = 'uploading';
  return {
    state: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    start: no, retain: no, hold: () => no,
    uploadAll: (_client: unknown, attachments: readonly PickedChatAttachment[]) =>
      new Promise<object[]>((resolve) => setTimeout(() => {
        state = 'uploaded';
        for (const listener of listeners) listener();
        resolve(attachments.map(({ uri, name, mimeType, size }) => ({ url: uri, name, mimeType, size })));
      }, UPLOAD_MS)),
  };
}

function Session({ side, photo }: { side: Side; photo: PickedChatAttachment }) {
  const useSend = side === 'pr' ? useChatComposerSend : useMainChatComposerSend;
  const [draft] = useState(() => {
    const value = new TextDraft<string>(null, { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined }, '');
    value.set(DRAFT);
    return value;
  });
  const inputText = useSyncExternalStore(draft.subscribe, () => draft.value);
  const inputTextRef = useRef(draft.value);
  const [uploader] = useState(fakeUploader);
  const [pendingAttachments, setPendingAttachments] = useState<PickedChatAttachment[]>([photo]);
  const pendingAttachmentsRef = useRef(pendingAttachments);
  const replacePendingAttachments = useCallback((update: PickedChatAttachment[] | ((current: PickedChatAttachment[]) => PickedChatAttachment[])) =>
    setPendingAttachments((current) => {
      const next = typeof update === 'function' ? update(current) : update;
      pendingAttachmentsRef.current = next;
      return next;
    }), []);
  const [replyTarget, setReplyTarget] = useState<MessageReplyTarget | null>(null);
  const [messages, setMessages] = useState<ChatDisplayMessage[]>([{
    id: 'earlier', text: 'Can you send me what you saw on the release screen?', isUser: false, pubkey: 'ada',
    timestamp: Math.floor(Date.now() / 1000) - 120, authorIdentity: { pubkey: 'ada', kind: 'human', name: 'Ada' },
  } as ChatDisplayMessage]);
  const [sending, setSending] = useState(false);
  const [composerHeight, setComposerHeight] = useState(COMPOSER_MIN_HEIGHT);
  const [composerInputRevision, setComposerInputRevision] = useState(0);
  const composerInputRevisionRef = useRef(0);
  const composerRef = useRef<TextInput | null>(null);
  const sendInFlightRef = useRef(false);
  const activeDraftRef = useRef(draft);
  const confirmation = useSendConfirmationState();
  const [transport] = useState(() => ({
    ensureClient: async () => ({}),
    composeMessage: async () => ({ id: `signed-${Date.now()}`, created_at: Math.floor(Date.now() / 1000) }),
    composeReplyMessage: async () => ({ id: `signed-${Date.now()}`, created_at: Math.floor(Date.now() / 1000) }),
  }));
  const [outbox] = useState(() => {
    const handle = { enqueue: async () => undefined, send: async () => ({}), get: () => undefined };
    return { current: () => handle };
  });
  const addMessages = useCallback((rows: readonly ChatDisplayMessage[]) =>
    setMessages((current) => [...current.filter((message) => !rows.some((row) => row.id === message.id)), ...rows]), []);
  const removeOptimistic = useCallback((id: string) => setMessages((current) => current.filter((message) => message.id !== id)), []);
  const reconcileOptimistic = useCallback((from: string, to: string) =>
    setMessages((current) => current.map((message) => (message.id === from ? { ...message, id: to } : message))), []);
  const args = [draft, inputTextRef, replyTarget, pendingAttachmentsRef, sendInFlightRef, false,
    [], { current: new Map() }, () => no, { current: new Map() }, [], false,
    outbox, false, confirmation.setReceivedSteer, confirmation.setPendingAck,
    setSending, false, no, null, VIEWER, { show: async () => undefined, remove: no, reconcile: no }, { request: no }, no,
    addMessages, false, null, false, null, no, null, [], transport, null, no,
    removeOptimistic, uploader, 'room',
    reconcileOptimistic,
    activeDraftRef, composerInputRevisionRef, composerRef, setComposerInputRevision, setComposerHeight, no,
    replacePendingAttachments, setReplyTarget, no, no, null,
    no, () => true, undefined, VIEWER, undefined, {}, 0, {}, new Map(), no, no];
  const [handleSend] = useSend(args as never);
  const composerProps = {
    commandController: { slashMenuVisible: false, slashVerbs: [], paletteItemCount: 0 },
    desktopExperience: false, setTurnChromeTopInset: no, composerAck: null, stoppingThisTurn: false,
    handleStopTurn: async () => false, settledTurn: null, transcriptHydrationFailed: false, transcriptHydrationError: null,
    retryHydration: no, isReadOnlyDirectMessage: false, readOnlyFooterInset: { marginBottom: 0 },
    composerBottomInset: { height: 0 }, agentByPubkey: new Map(), highlightedSlashVerbIndex: 0, dismissSlashMenu: no,
    runSlashVerb: no, mentionMenuVisible: false, highlightedMentionIndex: 0, keyboardHeight: 0,
    mentionSuggestions: { matches: [], overflow: 0 }, selectMention: no, personProfileByPubkey: new Map(),
    channelMenuVisible: false, channelSuggestions: { matches: [], overflow: 0 }, selectChannel: no, activeChannel: null,
    cornerOpenRepoPrompt: false, roomRepoAccessIssue: null, desktopDeliveryState: null, isDirectMessage: false,
    roomSurface: { room: { name: 'beeline' }, members: [] }, isCorner: false, voice: undefined,
    composerRef, replyTarget, setReplyTarget, composerTagHandles: new Set<string>(), insertedStarterRef: { current: null },
    pendingAttachments, pendingAttachmentsRef, attachmentUploader: uploader, sending, replacePendingAttachments,
    transport: null, speechHints: () => [], inputText, composerInputRevision, composerInputRevisionRef, composerHeight,
    composerFocused: false, chooseAttachment: no, handleDesktopDrop: no, handleDesktopPaste: no, inputTextRef,
    setInputText: draft.set, setComposerHeight, setComposerFocused: no, selectHighlightedPaletteItem: no,
    setHighlightedSlashVerbIndex: no, suggestionCount: 0, handleSend, setHighlightedMentionIndex: no,
    setDismissedMentionKey: no, mentionMenuKey: null, channelMenuKey: null, setInputSelection: no,
  };
  return (
    <YStack flex={1}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1, justifyContent: 'flex-end', paddingBottom: 8 }}>
        {messages.map((message, index) => (
          <OrdinaryLedgerMessage
            key={message.id}
            message={message}
            viewerPubkey={VIEWER}
            personName={message.isUser ? 'You' : 'Ada'}
            participantsHydrated
            speakerWorking={false}
            continued={false}
            firstBylineOfDay={index === 0}
            participantHandles={[]}
            channelIndex={{ rooms: [], corners: [] } as never}
            deliveryFailed={false}
            onChannelReference={no}
            onReply={no}
            onCopy={no}
            onDismiss={no}
          />
        ))}
      </ScrollView>
      <ChatSurfaceComposer {...(composerProps as unknown as React.ComponentProps<typeof ChatSurfaceComposer>)} />
      {/* Stands in for the app's keyboard and safe-area foot, above the gesture bar. */}
      <View style={{ height: 32 }} />
    </YStack>
  );
}

function Root() {
  const [ready, setReady] = useState(false);
  const [photo, setPhoto] = useState<PickedChatAttachment | null>(null);
  const [mode, setMode] = useState<{ side: Side; run: number }>({ side: 'pr', run: 0 });
  const apply = useCallback((url: string | null) => {
    if (!url) return;
    const side = /[?&]side=(main|pr)/.exec(url)?.[1] as Side | undefined;
    setMode((current) => ({ side: side ?? current.side, run: current.run + 1 }));
  }, []);
  useEffect(() => {
    const asset = Asset.fromModule(require('./photo.jpg'));
    void Promise.all([
      Fonts.loadAsync({
        'IBMPlexMono-Regular': require('../../../sources/assets/fonts/IBMPlexMono-Regular.ttf'),
        'SpaceGrotesk-Regular': require('../../../sources/assets/fonts/SpaceGrotesk-Regular.ttf'),
        'SpaceGrotesk-Medium': require('../../../sources/assets/fonts/SpaceGrotesk-Medium.ttf'),
        'SpaceGrotesk-SemiBold': require('../../../sources/assets/fonts/SpaceGrotesk-SemiBold.ttf'),
      }),
      asset.downloadAsync(),
    ]).then(() => {
      setPhoto({ uri: asset.localUri ?? asset.uri, name: 'release-screen.jpg', mimeType: 'image/jpeg', size: 412_000, source: 'photo', width: asset.width ?? 1080, height: asset.height ?? 1920 } as PickedChatAttachment);
      setReady(true);
    });
    void Linking.getInitialURL().then(apply);
    const sub = Linking.addEventListener('url', ({ url }) => apply(url));
    return () => sub.remove();
  }, [apply]);
  if (!ready || !photo) return null;
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <TamaguiProvider config={tamaguiConfig} defaultTheme={THEME}>
          <TextSizeContext.Provider value="medium">
            <Theme name={THEME}>
              <YStack flex={1} backgroundColor="canvas">
                <View style={{ paddingHorizontal: 12, paddingTop: 36, paddingBottom: 4 }}>
                  <Text testID="proof-label" allowFontScaling={false} style={{ color: '#888', fontSize: 11 }}>
                    {`COMPOSER-ATTACH-1 · ${mode.side === 'pr' ? 'after (PR #294)' : 'before (main)'} · Bone`}
                  </Text>
                </View>
                <Session key={`${mode.side}-${mode.run}`} side={mode.side} photo={photo} />
              </YStack>
            </Theme>
          </TextSizeContext.Provider>
        </TamaguiProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

registerRootComponent(Root);
