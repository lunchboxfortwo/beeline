import { appErrorCopy } from '@/buzz/app-error-copy';
import React from 'react';
import { Platform, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { AttachmentReference } from '@beeline/api-contract/phone';
import type { RoomViewMessage } from '@beeline/api-contract/phone';
import { currentViewerConversation, subscribeViewerConversation, viewerAgentHandle, viewerContext, viewerContextLabel, viewerContextSwitchLabel } from '@/buzz/viewer-conversation';
import { useKeyboardState } from 'react-native-keyboard-controller';
import { COMPOSER_SINGLE_LINE_INPUT_HEIGHT, ConversationComposer, type DictatedSend } from '@/components/buzz/ConversationComposer';
import { TalkDock } from '@/ui/screens/viewers/TalkDock';

type Entry = { id: string; speaker: string; text: string; mine: boolean; context?: string; contextChange?: string };

function matchesTrackedReply(message: RoomViewMessage, trackedIds: ReadonlySet<string>): boolean {
  if (!trackedIds.size) return false;
  const replyTo = message.reply?.eventId;
  const rootId = message.reply?.rootId;
  return Boolean((replyTo && trackedIds.has(replyTo)) || (rootId && trackedIds.has(rootId)));
}

/** Small conversation controls that float above a full-height viewer. */
export function ViewerConversationDock({
  kind, title, roomId, agentHandle, artifact, captureScreen, keyboardAvoidedByParent = false, bottomInset = 0,
}: {
  kind: 'artifact' | 'computer';
  title: string;
  roomId?: string;
  agentHandle?: string;
  artifact?: AttachmentReference;
  captureScreen?: () => Promise<string | null>;
  /** HullModal already moves its content above the keyboard; warm viewers do not. */
  keyboardAvoidedByParent?: boolean;
  /** Height of bottom chrome (such as a pager) the dock must float above, safe area included. */
  bottomInset?: number;
}) {
  const insets = useSafeAreaInsets();
  const floor = Math.max(insets.bottom, bottomInset);
  const { height: windowHeight } = useWindowDimensions();
  const conversation = React.useSyncExternalStore(
    subscribeViewerConversation,
    () => currentViewerConversation(roomId),
    () => currentViewerConversation(roomId),
  );
  const initialIds = React.useRef(new Set(conversation?.messages.map((message) => message.id) ?? []));
  const initialTranscriptSeen = React.useRef(Boolean(conversation));
  const receivedIds = React.useRef(new Set<string>());
  const trackedIds = React.useRef(new Set<string>());
  const lastSentTargetKey = React.useRef<string | null>(null);
  const [entries, setEntries] = React.useState<Entry[]>([]);
  const [draft, setDraft] = React.useState('');
  const draftRef = React.useRef('');
  const [height, setHeight] = React.useState(COMPOSER_SINGLE_LINE_INPUT_HEIGHT);
  const [revision, setRevision] = React.useState(0);
  const [focused, setFocused] = React.useState(false);
  const [open, setOpen] = React.useState(false);
  const [tickerVisible, setTickerVisible] = React.useState(false);
  const [sending, setSending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const keyboardHeight = useKeyboardState((state) => state.height);
  const keyboardLift = Platform.OS !== 'web' && focused && open ? keyboardHeight : 0;
  const bottom = keyboardLift > 0
    ? (keyboardAvoidedByParent ? 12 : keyboardLift + 12)
    : floor + (kind === 'computer' ? 12 + 44 + 12 : 12);
  // The transcript rises above a pill at least one control tall. A taller
  // compact pill shrinks the transcript in its own layout pass.
  const top = insets.top + 12;
  const transcriptMaxHeight = Math.max(0, Math.min(
    windowHeight * 0.4, windowHeight - top - (keyboardAvoidedByParent ? keyboardLift : 0) - bottom - 44 - 9,
  ));
  const context = viewerContext(kind, title);
  const targetKey = artifact ? `${context}\0${artifact.url}\0${artifact.sha256 ?? ''}` : context;
  const currentAgent = viewerAgentHandle(kind, agentHandle, conversation?.messages ?? []);
  const currentAgentName = React.useMemo(() => {
    if (!currentAgent) return undefined;
    const match = [...(conversation?.messages ?? [])].reverse().find((message) =>
      message.author.kind === 'agent' && message.author.handle?.replace(/^@/, '') === currentAgent);
    return match?.author.name?.trim() || currentAgent;
  }, [conversation?.messages, currentAgent]);

  React.useEffect(() => {
    if (conversation && !initialTranscriptSeen.current) {
      initialTranscriptSeen.current = true;
      initialIds.current = new Set(conversation.messages.map((message) => message.id));
      return;
    }
    const arrivals = (conversation?.messages ?? []).filter((message: RoomViewMessage) =>
      message.author.kind === 'agent' && message.presentation === 'message' &&
      !initialIds.current.has(message.id) && !receivedIds.current.has(message.id));
    if (!arrivals.length) return;
    for (const message of arrivals) receivedIds.current.add(message.id);
    if (!trackedIds.current.size) return;
    const replies: RoomViewMessage[] = [];
    for (const message of arrivals) {
      if (matchesTrackedReply(message, trackedIds.current)) {
        trackedIds.current.add(message.id);
        replies.push(message);
      }
    }
    if (!replies.length) return;
    setEntries((current) => [...current, ...replies.map((message) => ({
      id: message.id,
      speaker: message.author.name?.trim() || message.author.handle?.replace(/^@/, '') || 'Agent',
      text: message.text,
      mine: false,
    }))].slice(-8));
  }, [conversation?.messages]);

  React.useEffect(() => {
    if (!entries.length) return;
    if (entries.at(-1)?.mine) { setTickerVisible(false); return; }
    setTickerVisible(true);
    const timeout = setTimeout(() => setTickerVisible(false), 5500);
    return () => clearTimeout(timeout);
  }, [entries]);

  const send = async (dictated?: DictatedSend) => {
    const text = draftRef.current.trim();
    if (!text || !conversation || sending) return false;
    setSending(true);
    setError(null);
    let preparedId: string | null = null;
    const previousTargetKey = lastSentTargetKey.current;
    const contextChange = kind === 'artifact' && previousTargetKey && previousTargetKey !== targetKey
      ? viewerContextSwitchLabel(context)
      : undefined;
    const appendSentEntry = (id: string) => {
      lastSentTargetKey.current = targetKey;
      setEntries((current) => [...current, {
        id,
        speaker: 'You',
        text,
        mine: true,
        ...(kind === 'computer' ? { context } : {}),
        ...(contextChange ? { contextChange } : {}),
      }].slice(-8));
    };
    const rollbackPrepared = () => {
      if (!preparedId) return;
      const id = preparedId;
      preparedId = null;
      trackedIds.current.delete(id);
      lastSentTargetKey.current = previousTargetKey;
      setEntries((current) => current.filter((entry) => entry.id !== id));
    };
    try {
      const screenshotBase64 = kind === 'computer' ? await captureScreen?.() : undefined;
      if (kind === 'computer' && !screenshotBase64) throw new Error('The browser screen is not ready to capture. Try again.');
      const succeeded = await conversation.send({
        text, context, agentHandle: currentAgent,
        ...(artifact ? { artifact } : {}),
        ...(screenshotBase64 ? { screenshotBase64 } : {}),
        onPrepared: (messageId) => {
          preparedId = messageId;
          trackedIds.current.add(messageId);
          appendSentEntry(messageId);
        },
      }, dictated);
      if (!succeeded) {
        rollbackPrepared();
        return false;
      }
      if (!preparedId) appendSentEntry(`local:${Date.now()}`);
      setDraft('');
      draftRef.current = '';
      setHeight(COMPOSER_SINGLE_LINE_INPUT_HEIGHT);
      setRevision((current) => current + 1);
      return true;
    } catch (caught) {
      rollbackPrepared();
      setError(appErrorCopy(caught, 'Could not send this message.'));
      return false;
    } finally {
      setSending(false);
    }
  };
  const agentReplies = entries.filter((entry) => !entry.mine);
  const showTranscript = Boolean(error || (open && entries.length) || (tickerVisible && agentReplies.length));
  const recent = open ? entries.slice(-3) : agentReplies.slice(-2);
  const composerPlaceholder = kind === 'artifact'
    ? (currentAgentName ? `Ask ${currentAgentName} about this…` : 'Ask about this…')
    : undefined;
  return (
    <TalkDock
      compact={kind === 'computer'}
      open={open}
      onToggle={() => {
        if (open) setTickerVisible(false);
        setOpen(!open);
      }}
      bottom={bottom}
      top={top}
      maxTranscriptHeight={transcriptMaxHeight}
      heading={kind === 'computer' ? `Recent conversation · ${currentAgent ?? 'agent'}` : (currentAgentName ?? 'Agent')}
      scopeLabel={kind === 'artifact' ? 'This artifact' : undefined}
      entries={recent.map((entry) => ({
        id: entry.id,
        speaker: entry.speaker,
        text: entry.text,
        mine: entry.mine,
        ...(entry.context ? { context: viewerContextLabel(entry.context) } : {}),
        ...(entry.contextChange ? { contextChange: entry.contextChange } : {}),
      }))}
      showTranscript={showTranscript}
      error={error}
      composer={
        <ConversationComposer
          viewerPill value={draft} height={height} focused={focused} disabled={sending || !conversation}
          inputRevision={revision} testIDPrefix="viewer" speechEnabled placeholder={composerPlaceholder}
          onBlur={() => setFocused(false)} onFocus={() => setFocused(true)}
          onChangeText={(text) => { draftRef.current = text; setDraft(text); }}
          onContentSizeChange={(event) => setHeight(draft.trim()
            ? Math.max(COMPOSER_SINGLE_LINE_INPUT_HEIGHT,
                Math.min(120, Math.ceil(event.nativeEvent.contentSize.height)))
            : COMPOSER_SINGLE_LINE_INPUT_HEIGHT)}
          onKeyPress={(event) => { if (Platform.OS === 'web' && event.nativeEvent.key === 'Enter' &&
            !(event.nativeEvent as unknown as { shiftKey?: boolean }).shiftKey) {
            event.preventDefault(); void send();
          } }}
          onSend={send}
        />
      }
    />
  );
}
