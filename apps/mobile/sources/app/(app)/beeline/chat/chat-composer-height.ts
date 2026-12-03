import * as React from 'react';
import type { NativeSyntheticEvent, TextInputContentSizeChangeEventData } from 'react-native';
import { COMPOSER_MAX_HEIGHT, COMPOSER_MIN_HEIGHT } from './chat-surface-values';

/**
 * Keeps composer height aligned with the live draft text:
 * - Clearing the draft collapses height immediately instead of waiting on a late native layout pass.
 * - Stale oversized native content-size events arriving while the draft is empty cannot re-expand it.
 * - The content-size callback stays referentially stable so RN-web does not reattach and measure in a loop.
 */
export function useComposerHeightSync(
  inputTextRef: React.MutableRefObject<string>,
  setInputText: React.Dispatch<React.SetStateAction<string>>,
  setComposerHeight: React.Dispatch<React.SetStateAction<number>>,
) {
  const handleContentSizeChange = React.useCallback(
    (event: NativeSyntheticEvent<TextInputContentSizeChangeEventData>) => {
      if (!inputTextRef.current) {
        setComposerHeight(COMPOSER_MIN_HEIGHT);
        return;
      }
      const contentHeight = Math.ceil(event.nativeEvent.contentSize.height);
      setComposerHeight(Math.min(COMPOSER_MAX_HEIGHT, Math.max(COMPOSER_MIN_HEIGHT, contentHeight)));
    },
    [inputTextRef, setComposerHeight],
  );

  const handleChangeText = React.useCallback(
    (value: string) => {
      inputTextRef.current = value;
      setInputText(value);
      if (!value) setComposerHeight(COMPOSER_MIN_HEIGHT);
    },
    [inputTextRef, setComposerHeight, setInputText],
  );

  return { handleContentSizeChange, handleChangeText };
}
