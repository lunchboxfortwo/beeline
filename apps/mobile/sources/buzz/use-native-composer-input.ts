import * as React from 'react';
import { findNodeHandle, Platform, type TextInput } from 'react-native';
import {
  dispatchCommand,
  useAnimatedRef,
  useAnimatedStyle,
  useEvent,
  useSharedValue,
} from 'react-native-reanimated';
import { runOnUISync } from 'react-native-worklets';
import { getComposerInput } from '../../modules/composer-input';

export type ComposerInputRevision = React.RefObject<number> & { replaceNativeText?(text: string): void };

/**
 * Coordinates native composer edits and UI-thread collapse bounds across renders.
 * - Records the native edit count when replacing text so JS callbacks ignore stale drafts.
 * - Listens to native `onChange` on the UI thread on Android so clearing or sending a
 *   multiline draft immediately collapses the input wrapper to single-line height before
 *   the React/Fabric round-trip commits.
 */
export function useNativeComposerInput({
  input,
  revision,
  consumed,
  fieldMounted,
  value,
  singleLineHeight,
  maxHeight,
}: {
  input: React.RefObject<TextInput | null>;
  revision: ComposerInputRevision | undefined;
  consumed: React.RefObject<number>;
  fieldMounted: boolean;
  value: string;
  singleLineHeight: number;
  maxHeight: number;
}) {
  const nativeInput = useAnimatedRef<TextInput>();
  const replacedRevision = React.useRef<number | null>(null);
  const count = useSharedValue(-1);
  const nativeEmpty = useSharedValue(value.length === 0 ? 1 : 0);
  React.useLayoutEffect(() => {
    nativeEmpty.value = value.length === 0 ? 1 : 0;
  }, [nativeEmpty, value]);
  const handler = useEvent<{ eventCount: number; text?: string }>(event => {
    'worklet';
    count.value = event.eventCount;
    if (typeof event.text === 'string') {
      nativeEmpty.value = event.text.length === 0 ? 1 : 0;
    }
  }, ['onChange']);
  React.useLayoutEffect(() => {
    if (Platform.OS === 'web' || !fieldMounted) return;
    const tag = findNodeHandle(input.current);
    if (tag == null) return;
    const { workletEventHandler } = handler as unknown as {
      workletEventHandler: { registerForEvents(tag: number): void; unregisterFromEvents(tag: number): void };
    };
    const androidInput = Platform.OS === 'android' ? getComposerInput() : null;
    if (androidInput) {
      workletEventHandler.registerForEvents(tag);
      if (revision) {
        revision.replaceNativeText = text => {
          nativeEmpty.value = text.length === 0 ? 1 : 0;
          const applied = androidInput.replaceText(tag, text);
          if (applied === null) return;
          consumed.current = applied;
          replacedRevision.current = revision.current;
        };
      }
      return () => {
        replacedRevision.current = null;
        if (revision) delete revision.replaceNativeText;
        workletEventHandler.unregisterFromEvents(tag);
      };
    }
    if (!revision) return;
    nativeInput(input.current);
    count.value = 0;
    // Register on the existing TextInput, as Reanimated's useScrollOffset does.
    workletEventHandler.registerForEvents(tag);
    revision.replaceNativeText = text => {
      nativeEmpty.value = text.length === 0 ? 1 : 0;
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
  }, [input, revision, consumed, count, handler, fieldMounted, nativeInput, nativeEmpty]);
  const androidEmptyBounds = useAnimatedStyle(() => ({
    maxHeight: nativeEmpty.value ? singleLineHeight : maxHeight,
  }), [maxHeight, singleLineHeight]);
  return { replacedRevision, androidEmptyBounds };
}
