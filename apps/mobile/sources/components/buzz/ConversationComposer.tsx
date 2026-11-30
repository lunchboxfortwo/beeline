import { ErrorBanner } from '@/components/buzz/ErrorBanner';
import type { DictationTiming } from '@/buzz/dictation-timing';
import * as React from 'react';
import {
  type TextInput,
  findNodeHandle,
  Keyboard,
  Linking,
  Platform,
  type NativeSyntheticEvent,
  type TextInputChangeEventData,
  type TextInputContentSizeChangeEventData,
  type TextInputKeyPressEventData,
  type TextInputSelectionChangeEventData,
} from 'react-native';
import { getComposerInput } from '../../../modules/composer-input';
import { runOnUISync } from 'react-native-worklets';
import { dispatchCommand, useAnimatedRef, useEvent, useSharedValue } from 'react-native-reanimated';
import { useWindowDimensions } from '@/ui/window-dimensions';
import { ScrollView, XStack, YStack, useTheme } from 'tamagui';
import { Spinner, typeStyle, useTextSize } from '@/ui/grammar';
import { NativeTypeInput } from '@/ui/grammar-root';
import { typeRoles } from '@beeline/design-tokens';
import { HullDialog } from './HullDialog';
import { COMPOSER_GLYPH_SIZE } from './MicGlyph';
import { VoiceBar } from './VoiceBar';
import { RuntimeErrorBoundary } from './RuntimeErrorBoundary';
import type { VoiceCallState } from '@/buzz/use-voice-call';
import { SurfaceGlyphLoader } from './SurfaceGlyphLoader';
import { useSpeechInput } from '@/buzz/speech-input';
import { composerBackspaceCursor, deleteComposerTagBackward, splitComposerTags } from '@/buzz/composer-tags';
import { ArrowUp, AudioLines, Mic, Plus, Square } from 'lucide-react-native';
import {
  ComposerAdjuncts,
  ComposerAttachment,
  ComposerButton,
  ComposerGlyph,
  ComposerControls,
  ComposerFrame,
  ComposerListening,
  ComposerNote,
  ComposerReply,
  ComposerStatus,
} from '@/ui/screens/composer/ComposerChrome';

/**
 * A dictated message on its way out. Stop sets `cancelled` until the parent sets
 * `committed`, the moment the message enters the Room.
 */
export type DictatedSend = { cancelled: boolean; committed: boolean; timing?: DictationTiming; removeDictation?(text: string): string };

export type ComposerInputRevision = React.RefObject<number> & { replaceNativeText?(text: string): void };

/** Native changes can cross a render in either direction. Record the edit
 * count when replacing text so the callback can identify the current draft. */
function useNativeInputEvents(
  input: React.RefObject<TextInput | null>,
  revision: ComposerInputRevision | undefined,
  consumed: React.RefObject<number>,
  fieldMounted: boolean,
) {
  const nativeInput = useAnimatedRef<TextInput>();
  const replacedRevision = React.useRef<number | null>(null);
  const count = useSharedValue(-1);
  const handler = useEvent<{ eventCount: number }>(event => {
    'worklet';
    count.value = event.eventCount;
  }, ['onChange']);
  React.useLayoutEffect(() => {
    if (Platform.OS === 'web' || !revision || !fieldMounted) return;
    const tag = findNodeHandle(input.current);
    if (tag == null) return;
    const androidInput = Platform.OS === 'android' ? getComposerInput() : null;
    if (androidInput) {
      revision.replaceNativeText = text => {
        const applied = androidInput.replaceText(tag, text);
        if (applied === null) return;
        consumed.current = applied;
        replacedRevision.current = revision.current;
      };
      return () => {
        replacedRevision.current = null;
        delete revision.replaceNativeText;
      };
    }
    nativeInput(input.current);
    count.value = 0;
    // Register on the existing TextInput, as Reanimated's useScrollOffset does.
    const { workletEventHandler } = handler as unknown as {
      workletEventHandler: { registerForEvents(tag: number): void; unregisterFromEvents(tag: number): void };
    };
    workletEventHandler.registerForEvents(tag);
    revision.replaceNativeText = text => {
      // Read the watermark and issue the same command as TextInput.clear()
      // together on the UI thread. A following IME edit has a higher count.
      consumed.current = runOnUISync((lastSeen: number) => {
        'worklet';
        const boundary = Math.max(0, lastSeen, count.value);
        dispatchCommand(nativeInput, 'setTextAndSelection', [boundary, text, text.length, text.length]);
        return boundary;
      }, consumed.current);
      replacedRevision.current = revision.current;
    };
    return () => {
      replacedRevision.current = null;
      delete revision.replaceNativeText;
      workletEventHandler.unregisterFromEvents(tag);
    };
  }, [input, revision, consumed, count, handler, fieldMounted, nativeInput]);
  return replacedRevision;
}

type Props = {
  voice?: VoiceCallState;
  value: string;
  /** Whether the server member roster contains an agent. */
  hasAgentMembers?: boolean;
  isDirectMessage?: boolean;
  height: number;
  maxHeight?: number;
  focused: boolean;
  disabled: boolean;
  attachDisabled?: boolean;
  canSend?: boolean;
  containerProps?: Record<string, unknown>;
  /**
   * react-native-web's View only forwards a fixed allowlist of DOM props
   * (clicks, pointers, keys, focus) to its underlying element, silently
   * dropping `onPaste` passed through `containerProps` — a real Ctrl+V never
   * reaches it. This is wired straight onto the container node instead.
   */
  onDesktopPaste?(event: ClipboardEvent): void;
  onAttach?(): void;
  onBlur(): void;
  onChangeText(value: string): void;
  onContentSizeChange(event: NativeSyntheticEvent<TextInputContentSizeChangeEventData>): void;
  onFocus(): void;
  onKeyPress(event: NativeSyntheticEvent<TextInputKeyPressEventData>): void;
  onSelectionChange?(event: NativeSyntheticEvent<TextInputSelectionChangeEventData>): void;
  /** A dictated send passes its Stop handle; the call may return the send's promise. */
  onSend(dictated?: DictatedSend): unknown;
  /**
   * Speech recognition is available when the hook can use the browser or native
   * platform recogniser. Pass `false` to disable it (e.g. when the parent
   * environment already tested availability).
   */
  speechEnabled?: boolean;
  /** Names spoken in this conversation, so dictation spells them as written. */
  speechHints?: readonly string[] | (() => readonly string[]);
  /**
   * Only supplied for a server-authorized, current working turn. The plain
   * tap-to-send composer takes no stop gesture of its own — the stop control
   * lives on `TurnProgressLine` — so this stays an accepted no-op kept for
   * the shared Room/corner call-site shape.
   */
  onStop?(): Promise<boolean>;
  inputRef?: React.Ref<TextInput>;
  /** Identifies the draft that owns this render’s input callbacks. */
  inputRevision?: number;
  nativeInputRevision?: ComposerInputRevision;
  isInputRevisionCurrent?(inputRevision: number): boolean;
  testIDPrefix?: string;
  /** One-line viewer pill: the same controls and speech state with centered type. */
  viewerPill?: boolean;
  reply?: {
    handle: string;
    preview: string;
  };
  onCancelReply?(): void;
  /**
   * Room member handles. One backspace right after an `@handle` for one of
   * them deletes the whole tag.
   */
  tagHandles?: ReadonlySet<string>;
  attachments?: readonly {
    uri: string;
    name: string;
    mimeType: string;
    sizeLabel: string;
    /** Background upload state; undefined before the upload starts reads as uploading. */
    uploadState?: 'uploading' | 'uploaded' | 'failed';
  }[];
  attachmentsUploading?: boolean;
  onRemoveAttachment?(index: number): void;
  onRetryAttachment?(index: number): void;
  /** The field's hint: "Message #chat" in a chat, "Reply in thread" in a corner. */
  placeholder?: string;
};

function removeSpokenParts(value: string, parts: readonly string[]) {
  return parts.reduceRight((text, part) => {
    const at = text.lastIndexOf(part);
    return at < 0 ? text : text.slice(0, at) + text.slice(at + part.length);
  }, value);
}

export const COMPOSER_SINGLE_LINE_INPUT_HEIGHT = 26;
export const COMPOSER_MAX_INPUT_HEIGHT = 4 * typeRoles.body.lineHeight;
const NO_TAG_HANDLES: ReadonlySet<string> = new Set();

export function ConversationComposer(props: Props) {
  return <RuntimeErrorBoundary scope="conversation" onError={() => props.voice?.end()}
    onRetry={() => props.voice?.join()}>
    <ConversationComposerContent {...props} />
  </RuntimeErrorBoundary>;
}

/** The one text-entry row used by both desktop Room and embedded Corner conversations. */
function ConversationComposerContent({
  voice,
  hasAgentMembers = false,
  isDirectMessage = false,
  value,
  height,
  maxHeight = 120,
  focused,
  disabled,
  attachDisabled = false,
  canSend,
  containerProps,
  onDesktopPaste,
  onAttach,
  onBlur,
  onChangeText,
  onContentSizeChange,
  onFocus,
  onKeyPress,
  onSelectionChange,
  onSend,
  speechEnabled = true,
  speechHints,
  inputRef,
  inputRevision = 0,
  nativeInputRevision,
  isInputRevisionCurrent,
  testIDPrefix = 'chat',
  viewerPill = false,
  reply,
  onCancelReply,
  tagHandles = NO_TAG_HANDLES,
  attachments = [],
  attachmentsUploading = false,
  onRemoveAttachment,
  onRetryAttachment,
  placeholder,
}: Props) {
  const textSize = useTextSize();
  const containerRef = React.useRef<HTMLElement | null>(null);
  const ownInputRef = React.useRef<TextInput | null>(null);
  const body = typeStyle('body', textSize);
  const { fontScale = 1 } = useWindowDimensions();
  const em = body.fontSize * (Platform.OS === 'web' ? 1 : fontScale);
  // Space Grotesk Regular uses 1000 units per em, ascent 984, descent 292,
  // and cap height 700. Center the caps within the natural line fragment.
  const capOffset = em * (700 - 984 + 292) / 2000;
  const lineHeight = Platform.OS === 'android' ? em * 1.276 : body.lineHeight * fontScale;
  const inputHeight = Platform.OS === 'android' ? Math.max(height, Math.ceil(lineHeight)) : height;
  const multiline = height > Math.max(COMPOSER_SINGLE_LINE_INPUT_HEIGHT, Math.ceil(lineHeight));
  const webLineHeight = 20;
  const extraLeading = Platform.OS === 'web' ? COMPOSER_SINGLE_LINE_INPUT_HEIGHT - webLineHeight
    : Platform.OS === 'ios' && !multiline ? Math.max(0, COMPOSER_SINGLE_LINE_INPUT_HEIGHT - lineHeight) : 0;
  const drawingOffset = capOffset + extraLeading / 2;
  const placeholderText = placeholder ?? (!isDirectMessage && hasAgentMembers ? 'Tag an agent with @' : 'Message');
  const latestNativeEvent = React.useRef(-1);
  const lastMountedInput = React.useRef<TextInput | null>(null);
  const setInputRef = React.useCallback(
    (node: TextInput | null) => {
      if (node && node !== lastMountedInput.current) {
        lastMountedInput.current = node;
        latestNativeEvent.current = -1;
      }
      ownInputRef.current = node;
      if (typeof inputRef === 'function') inputRef(node);
      else if (inputRef) (inputRef as React.MutableRefObject<TextInput | null>).current = node;
    },
    [inputRef],
  );
  // Web growth loop (typing reached the wrap point, then "Maximum update depth
  // exceeded" and the composer's error boundary). With the changing height in
  // the Unistyles style array, each height change made the textarea render
  // without its stylesheet rule, in the browser's default font. Where Space
  // Grotesk wraps the text and the default font does not, RN-web's
  // content-size reading flipped between two lines and one (40px, 32px), and
  // every reading resized the composer again. RN-web also measures inside its
  // ref callback, which re-attaches on every render here, so nothing settled.
  // On web the height is therefore set on the element, outside Unistyles, and
  // the content size is read after commit, once that height is in place, and
  // reported only when it changes.
  const reportedContentSize = React.useRef<{ height: number; width: number; revision: number } | null>(null);
  const contentSizeHandler = React.useRef(onContentSizeChange);
  contentSizeHandler.current = onContentSizeChange;
  React.useLayoutEffect(() => {
    if (Platform.OS !== 'web') return;
    const measuredTextarea = ownInputRef.current as unknown as HTMLTextAreaElement | null;
    if (!measuredTextarea?.style) return;
    // scrollHeight includes the assigned height. Read at the one-line minimum
    // so deleting a wrapped line can shrink in this same layout pass.
    measuredTextarea.style.maxHeight = `${maxHeight}px`;
    measuredTextarea.style.height = `${COMPOSER_SINGLE_LINE_INPUT_HEIGHT}px`;
    const contentHeight = measuredTextarea.scrollHeight;
    const measuredHeight = Math.min(maxHeight, Math.max(COMPOSER_SINGLE_LINE_INPUT_HEIGHT, contentHeight));
    measuredTextarea.style.height = `${measuredHeight}px`;
    const contentWidth = measuredTextarea.scrollWidth;
    const reported = reportedContentSize.current;
    // The parent resets its height when it consumes a draft.
    if (reported && reported.revision === inputRevision && reported.height === contentHeight && reported.width === contentWidth) return;
    reportedContentSize.current = { height: contentHeight, width: contentWidth, revision: inputRevision };
    contentSizeHandler.current({
      nativeEvent: { contentSize: { height: contentHeight, width: contentWidth } },
    } as NativeSyntheticEvent<TextInputContentSizeChangeEventData>);
  });
  const commitInputChange = (nextValue: string) => {
    if (isInputRevisionCurrent?.(inputRevision) === false) return;
    onChangeText(nextValue);
  };

  // Tags are plain text. Send and dictation still read the leading ones:
  // tags alone are not a message.
  const tagSplit = splitComposerTags(value, tagHandles);
  // The selection the input last reported, for a backspace after a tag.
  const selectionRef = React.useRef({ start: 0, end: 0 });
  // Where the cursor goes once the input holds the text without a deleted tag.
  const pendingCursorRef = React.useRef<number | null>(null);
  /** Deletes the whole tag that ends at `cursor`, if one does. */
  const deleteTagBackward = (cursor: number) => {
    const next = deleteComposerTagBackward(value, cursor, tagHandles);
    if (!next) return false;
    if (isInputRevisionCurrent?.(inputRevision) !== false) {
      pendingCursorRef.current = next.cursor;
      selectionRef.current = { start: next.cursor, end: next.cursor };
    }
    commitInputChange(next.text);
    return true;
  };
  const commitNativeChange = (event: NativeSyntheticEvent<TextInputChangeEventData>) => {
    const { eventCount, text: nextText } = event.nativeEvent;
    if (eventCount <= latestNativeEvent.current) return;
    latestNativeEvent.current = eventCount;
    if (isInputRevisionCurrent?.(inputRevision) === false) {
      // This callback still has the consumed text and tag selection. The
      // native count identifies a new edit even before React renders it.
      if (replacedRevision.current === nativeInputRevision?.current) onChangeText(nextText);
      return;
    }
    // Android keyboards often send no Backspace key event, so a one-character
    // deletion at the end of a tag is read from the text instead.
    const cursor = composerBackspaceCursor(value, nextText, selectionRef.current);
    if (cursor !== null && deleteTagBackward(cursor)) return;
    commitInputChange(nextText);
  };
  React.useLayoutEffect(() => {
    const cursor = pendingCursorRef.current;
    if (cursor === null) return;
    pendingCursorRef.current = null;
    const input = ownInputRef.current as unknown as {
      setSelection?(start: number, end: number): void;
      setSelectionRange?(start: number, end: number): void;
    } | null;
    if (Platform.OS === 'web') input?.setSelectionRange?.(cursor, cursor);
    else input?.setSelection?.(cursor, cursor);
  }, [value]);

  // Speech recognition — internal hook, scoped to the composer.
  // What the current take added to the text, so Stop can take exactly that out.
  const takeTextRef = React.useRef<string[]>([]);
  const speech = useSpeechInput((transcript) => {
    const separator = value && transcript && !/\s$/.test(value) ? ' ' : '';
    takeTextRef.current.push(separator + transcript);
    commitInputChange(value + separator + transcript);
  }, speechHints);
  const isListening = speech.state === 'listening';
  const isFinalizing = speech.state === 'finalizing';
  const isCapturingSpeech = isListening || isFinalizing;
  // A dictated message stays cancellable while it is sent, until it enters the Room.
  const [sendingTake, setSendingTake] = React.useState<DictatedSend | null>(null);
  // Keep Stop available through local preparation, then release the waveform.
  const takeCommitted = sendingTake?.committed;
  React.useEffect(() => {
    if (takeCommitted) setSendingTake(null);
  }, [takeCommitted]);
  const dictationBusy = isCapturingSpeech || sendingTake !== null;
  const speechAvailable = speech.capability === 'available' && speechEnabled !== false;
  // Tags alone are not a message: the field reads as empty and keeps the mic.
  const hasSomethingToSend = canSend ?? Boolean(tagSplit.rest.trim());
  const sendingSpeech = isFinalizing || sendingTake !== null;
  // Fixed places: ＋ on the left; the voice spot holds the mic, or Stop while
  // a take is live; the far right is the go action — Conversation while there
  // is nothing to send, Send otherwise. While dictating, Send posts the take.
  // Without Conversation the far right is always Send, disabled when empty,
  // so it still never moves — including while an agent is working, when a
  // tap queues the next instruction.
  const showConversation = Boolean(voice) && (voice?.connecting || (!hasSomethingToSend && !dictationBusy));
  const sendDisabled = disabled || sendingSpeech || (!hasSomethingToSend && !isListening);
  const dailyLimitError = voice?.error?.startsWith('Calls resume at ') ? voice.error : null;
  const conversationActive = Boolean(!voice?.connecting && voice?.call);
  const replacedRevision = useNativeInputEvents(ownInputRef, nativeInputRevision, latestNativeEvent, !conversationActive);
  React.useEffect(() => {
    if (Platform.OS !== 'web' || !showConversation || conversationActive) return;
    containerRef.current?.querySelector(`[data-testid="${testIDPrefix}-conversation"]`)
      ?.setAttribute('title', 'Conversation mode');
  }, [showConversation, conversationActive, testIDPrefix]);

  // Dictation shows a waveform, never live words. Only a failure that needs
  // the person to act has a line under the composer.
  const statusLine: string =
    speech.state === 'permission-denied'
      ? Platform.OS === 'web'
        ? 'allow microphone in browser site settings \u00b7 tap mic to try again'
        : 'microphone off in settings \u00b7 tap to open settings'
      : speech.state === 'nothing-recognised'
        ? "didn't catch that \u00b7 tap mic to try again"
        : '';

  React.useEffect(() => {
    if (!onDesktopPaste) return;
    const node = containerRef.current;
    if (!node) return;
    const listener = (event: Event) => onDesktopPaste(event as ClipboardEvent);
    node.addEventListener('paste', listener);
    return () => node.removeEventListener('paste', listener);
  }, [onDesktopPaste]);
  const discardTake = () => {
    if (sendingTake?.committed) return;
    if (sendingTake) sendingTake.cancelled = true;
    if (isCapturingSpeech) speech.cancel();
    setSendingTake(null);
    const added = takeTextRef.current;
    takeTextRef.current = [];
    if (added.length === 0) return;
    // Tags, typed text and the reply stay; only the take's words go.
    commitInputChange(removeSpokenParts(value, added));
  };
  // Send while dictating: stop, wait for the final words, then send them with
  // any typed text and staged files.
  const sendTake = () => {
    const timing = speech.dictationTiming?.();
    timing?.mark('send_tapped');
    const hadTypedText = Boolean(tagSplit.rest.trim());
    // Held from the press, so the field stays a waveform from the
    // transcription through the send.
    const send: DictatedSend = { cancelled: false, committed: false, timing };
    const settle = () =>
      setSendingTake((current) => (current === send ? null : current));
    setSendingTake(send);
    void speech.stop().then((captured) => {
      if (send.cancelled || captured === null || !(hadTypedText || captured)) {
        settle();
        return;
      }
      const parts = [...takeTextRef.current];
      send.removeDictation = text => removeSpokenParts(text, parts);
      void Promise.resolve(onSend(send)).finally(settle);
    });
  };
  const permissionDeniedNative = speech.state === 'permission-denied' && Platform.OS !== 'web';
  return (
    <>
    <YStack ref={containerRef as never} {...containerProps}>
      <ComposerFrame focused={focused} pill={viewerPill}>
      {(reply || attachments.length > 0) && (
        <ComposerAdjuncts testID={`${testIDPrefix}-composer-adjuncts`}>
          {reply && <ComposerReply handle={reply.handle} preview={reply.preview} onCancel={onCancelReply} />}
          {attachments.length > 0 && <ScrollView horizontal keyboardShouldPersistTaps="handled" keyboardDismissMode="none" showsHorizontalScrollIndicator={false} testID={`${testIDPrefix}-attachment-scroll`}>
          {/* Under a reply the reply's own 8 px is the gap; a second padding would make it 16. */}
          <XStack gap="2" paddingHorizontal="2" paddingTop={reply ? 0 : '2'} paddingBottom="2" testID={`${testIDPrefix}-attachment-row`}>
          {attachments.map((attachment, index) => (
            <ComposerAttachment
              key={`${attachment.uri}:${index}`}
              index={index}
              uri={attachment.uri}
              name={attachment.name}
              sizeLabel={attachment.sizeLabel}
              mimeType={attachment.mimeType}
              uploadState={attachment.uploadState}
              busy={attachmentsUploading}
              onRetry={() => onRetryAttachment?.(index)}
              onRemove={() => onRemoveAttachment?.(index)}
            />
          ))}
          </XStack></ScrollView>}
        </ComposerAdjuncts>
      )}
      {conversationActive && voice ? (
        <VoiceBar voice={voice} testIDPrefix={testIDPrefix} />
      ) : (
        <ComposerControls multiline={multiline} testID={`${testIDPrefix}-composer-input-row`}>
        {/* Room attachments remain available while dictating. */}
        {!viewerPill && (
          <ComposerButton
            label="Attach photo or document"
            disabled={attachDisabled || !onAttach}
            onPress={onAttach}
            testID={`${testIDPrefix}-attach-button`}
          >
            <ComposerGlyph icon={Plus} />
          </ComposerButton>
        )}
        <YStack flex={1} position="relative" minWidth={0} justifyContent="center" minHeight={44} paddingVertical="1" paddingLeft={viewerPill ? '2' : undefined}>
          <NativeTypeInput
            ref={setInputRef}
            autoFocus={focused}
            // Not the body line height on web: kept below Space Grotesk's real
            // glyph bounds so centering never crops accents or descenders
            // (`chat.composer-layout.test.ts`). Android unsets it: an inline tag
            // starts the text span mid-line and Android's partial relayout then
            // drops the tag's line from the measured height on alternate keystrokes.
            line={Platform.OS === 'ios' ? 'type' : Platform.OS === 'android' ? 'unset' : webLineHeight}
            centered={Platform.OS === 'android'}
            // Web sets the changing height on the element (growth loop note above).
            // Native layout measures the wrapped placeholder at the actual field width.
            box={{
              minHeight: COMPOSER_SINGLE_LINE_INPUT_HEIGHT,
              maxHeight: Platform.OS === 'android' ? maxHeight : COMPOSER_MAX_INPUT_HEIGHT,
              height: Platform.OS === 'android' && value ? inputHeight : undefined,
            }}
            translateY={drawingOffset}
            // The input stays mounted under the listening line; its typed text
            // returns when dictation ends.
            hidden={dictationBusy}
            value={value}
            onChangeText={Platform.OS === 'web' ? commitInputChange : undefined}
            onChange={Platform.OS === 'web' ? undefined : commitNativeChange}
            // Web reads its content size after commit (growth loop note above).
            onContentSizeChange={Platform.OS === 'web' ? undefined : event => {
              if (isInputRevisionCurrent?.(inputRevision) !== false) onContentSizeChange(event);
            }}
            onFocus={onFocus}
            onBlur={onBlur}
            onKeyPress={(event) => {
              // The web gets every Backspace as a key event, before the
              // browser deletes anything; a word or line delete keeps its own.
              const key = event.nativeEvent as TextInputKeyPressEventData & {
                altKey?: boolean;
                ctrlKey?: boolean;
                metaKey?: boolean;
              };
              if (
                Platform.OS === 'web' &&
                key.key === 'Backspace' &&
                !key.altKey &&
                !key.ctrlKey &&
                !key.metaKey
              ) {
                const node = (event as unknown as { target?: HTMLTextAreaElement }).target;
                const selection =
                  typeof node?.selectionStart === 'number'
                    ? { start: node.selectionStart, end: node.selectionEnd }
                    : selectionRef.current;
                if (selection.start === selection.end && deleteTagBackward(selection.start)) {
                  event.preventDefault();
                  return;
                }
              }
              onKeyPress(event);
            }}
            onSelectionChange={(event) => {
              selectionRef.current = event.nativeEvent.selection;
              onSelectionChange?.(event);
            }}
            placeholder={placeholderText}
            multiline
            // Android keyboards otherwise take the whole screen in landscape and
            // type into the OS extract editor instead of this composer. The prop
            // sets IME_FLAG_NO_FULLSCREEN; it is a no-op on the other platforms.
            disableFullscreenUI
            returnKeyType="default"
            scrollEnabled={height >= maxHeight}
            submitBehavior="newline"
            testID={`${testIDPrefix}-input`}
            accessibilityLabel="Message"
          />
          {dictationBusy ? (
            <ComposerListening
              tags={tagSplit.tags.length > 0 ? tagSplit.prefix.trimEnd() : undefined}
              level={speech.volumeLevel}
              live={isListening}
              testID={`${testIDPrefix}-speech-waveform`}
              tagsTestID={`${testIDPrefix}-dictation-tags`}
            />
          ) : null}
        </YStack>
        {speechAvailable && dictationBusy ? (
          // Keyed apart from the mic, so a press in flight on one never lands on the other.
          <ComposerButton
            key="stop"
            label="Stop recording"
            hint="Discards this take; typed text stays"
            disabled={sendingTake?.committed}
            onPress={discardTake}
            testID={`${testIDPrefix}-speech-discard`}
          >
            <ComposerGlyph icon={Square} />
          </ComposerButton>
        ) : speechAvailable ? (
          <ComposerButton
            key="mic"
            label={permissionDeniedNative ? 'Open microphone settings' : 'Start speech input'}
            hint="Dictates into the message field"
            dimmed={speech.state === 'permission-denied'}
            onHold={voice && !disabled ? () => {
              Keyboard.dismiss();
              void voice.join();
            } : undefined}
            onPress={() => {
              if (permissionDeniedNative) {
                void Linking.openSettings();
                return;
              }
              takeTextRef.current = [];
              // A take needs no keyboard; lowering it shows the whole Room.
              Keyboard.dismiss();
              speech.start();
            }}
            testID={`${testIDPrefix}-mic`}
          >
            <ComposerGlyph icon={Mic} />
          </ComposerButton>
        ) : null}
        {showConversation ? (
          <ComposerButton
            label={voice?.connecting ? 'Connecting conversation mode' : 'Conversation mode'}
            disabled={disabled || voice?.connecting}
            busy={voice?.connecting}
            onPress={() => {
              Keyboard.dismiss();
              void voice?.join();
            }}
            testID={`${testIDPrefix}-conversation`}
          >
            {voice?.connecting ? <SurfaceGlyphLoader compact size={COMPOSER_GLYPH_SIZE} testID="voice-startup-loader" />
              : <ComposerGlyph icon={AudioLines} />}
          </ComposerButton>
        ) : (
          <ComposerButton
            primary
            label={sendingSpeech ? 'Finishing speech input' : 'Send message'}
            hint={
              sendingSpeech
                ? 'Waits for the final transcription before sending'
                : isListening
                  ? 'Stops dictation and sends'
                  : undefined
            }
            disabled={sendDisabled}
            busy={sendingSpeech}
            // Never pass the responder event itself: the Room's handleSend
            // reads its first argument as a MessageShortcut, and a PressEvent
            // (truthy, no `.text`) made it skip the composer-clear block so
            // the field kept its text after every send.
            onPress={() => (isListening ? sendTake() : onSend?.())}
            testID={`${testIDPrefix}-send`}
          >
            {sendingSpeech ? (
              <Spinner testID={`${testIDPrefix}-speech-finalizing`} accessibilityLabel="Finishing speech input" />
            ) : (
              <ComposerGlyph icon={ArrowUp} primary />
            )}
          </ComposerButton>
        )}
        </ComposerControls>
      )}
      {dailyLimitError && <ComposerNote>
        <ErrorBanner inline title={dailyLimitError} titleTestID="voice-connection-error" />
      </ComposerNote>}
      {statusLine ? (
        <ComposerStatus
          text={statusLine}
          onPress={permissionDeniedNative ? () => void Linking.openSettings() : undefined}
          testID={`${testIDPrefix}-speech-status`}
        />
      ) : null}
      </ComposerFrame>
      <HullDialog
        visible={speech.modelDownloadOffered}
        title="Download the voice model?"
        body="Android punctuates dictation with its on-device voice model, which is not on this phone yet. Android may ask to confirm the download."
        onRequestClose={() => void speech.declineModelDownload()}
        actions={[
          {
            label: 'Not now',
            onPress: () => void speech.declineModelDownload(),
            testID: `${testIDPrefix}-speech-model-decline`,
          },
          {
            label: 'Download',
            variant: 'primary',
            onPress: speech.acceptModelDownload,
            testID: `${testIDPrefix}-speech-model-download`,
          },
        ]}
        testID={`${testIDPrefix}-speech-model-dialog`}
      />
    </YStack>
    </>
  );
}
