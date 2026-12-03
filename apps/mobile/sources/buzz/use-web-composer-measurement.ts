import React from 'react';
import { Platform, type NativeSyntheticEvent, type TextInput, type TextInputContentSizeChangeEventData } from 'react-native';

export const WebComposerMeasured = React.createContext<(() => void) | undefined>(undefined);

export function useWebComposerMeasurement(
  inputRef: React.RefObject<TextInput | null>,
  minHeight: number,
  maxHeight: number,
  inputRevision: number,
  value: string,
  onContentSizeChange: (event: NativeSyntheticEvent<TextInputContentSizeChangeEventData>) => void,
) {
  const onWebInputMeasured = React.useContext(WebComposerMeasured);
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
  const lastInput = React.useRef<{ node: HTMLTextAreaElement; value: string; width: number; revision: number; min: number; max: number } | null>(null);
  React.useLayoutEffect(() => {
    if (Platform.OS !== 'web') return;
    const measuredTextarea = inputRef.current as unknown as HTMLTextAreaElement | null;
    if (!measuredTextarea?.style) return;
    const measure = () => {
      const { clientWidth: width } = measuredTextarea;
      const last = lastInput.current;
      if (last?.node === measuredTextarea && last.value === value && last.width === width &&
          last.revision === inputRevision && last.min === minHeight && last.max === maxHeight) return;
      lastInput.current = { node: measuredTextarea, value, width, revision: inputRevision, min: minHeight, max: maxHeight };
      // scrollHeight includes the assigned height. Read at the one-line minimum
      // so deleting a wrapped line can shrink in this same layout pass.
      measuredTextarea.style.maxHeight = `${maxHeight}px`;
      measuredTextarea.style.height = `${minHeight}px`;
      const contentHeight = measuredTextarea.scrollHeight;
      const measuredHeight = Math.min(maxHeight, Math.max(minHeight, contentHeight));
      measuredTextarea.style.height = `${measuredHeight}px`;
      const contentWidth = measuredTextarea.scrollWidth;
      // Measuring at one line can clamp the transcript offset even if the final height repeats.
      onWebInputMeasured?.();
      const reported = reportedContentSize.current;
      // The parent resets its height when it consumes a draft.
      if (reported && reported.revision === inputRevision && reported.height === contentHeight && reported.width === contentWidth) return;
      reportedContentSize.current = { height: contentHeight, width: contentWidth, revision: inputRevision };
      onContentSizeChange({
        nativeEvent: { contentSize: { height: contentHeight, width: contentWidth } },
      } as NativeSyntheticEvent<TextInputContentSizeChangeEventData>);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(measuredTextarea);
    return () => observer.disconnect();
  }, [inputRef, minHeight, maxHeight, inputRevision, value, onContentSizeChange, onWebInputMeasured]);
}
