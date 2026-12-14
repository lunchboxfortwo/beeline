import { localizeReportTimes } from '@beeline/api-contract/report-time';
import { useReaderZone } from '@/buzz/report-time';
import { useLayoutState } from '@shopify/flash-list/dist/recyclerview/hooks/useLayoutState';
import React, { useContext, useEffect, useRef } from 'react';
import type { TextStyle } from 'react-native';
import { ProseRun } from '@/ui/grammar';
import { type LiveDraftDrainStore } from '@/buzz/live-draft-drain';

import { RoomPresentationContext } from '@/buzz/room-presentation-context';

/** Strip trailing newlines that plain Text would render as phantom blank lines below a live draft. */
function trimTrailingNewlines(value: string): string {
  return value.replace(/\n+$/, '');
}

type StreamingProseProps = {
  textStyle: TextStyle;
  testID?: string;
  /** Production lane. Its cumulative text lives only in the drain store. */
  streamKey?: string;
  store?: LiveDraftDrainStore;
  /** Static compatibility seam for stories and component tests. */
  markdown?: string;
};

/**
 * The live text surface for one draft.
 *
 * Arrivals do not enter React. The drain store coalesces them and commits the
 * whole latest value on its frame gate, which is the only thing that changes
 * this row's text state. The committed value renders through ONE plain `Text`,
 * never through a Markdown renderer: rebuilding and reconciling the growing
 * block tree for every cumulative snapshot cost seconds of React work on a long
 * reply (#1588 regression), so the live lane prints its words literally — a
 * half-written `**bold**` reads with its asterisks until the turn ends — and
 * the finished durable reply still renders through `MonoMarkdown`. No
 * character-rate reveal, no throttle, no debounce: the store's frame gate is
 * the only scheduler.
 */
export function StreamingProse({
  markdown,
  streamKey,
  store: suppliedStore,
  textStyle,
  testID,
}: StreamingProseProps) {
  const zone = useReaderZone();
  const visitStore = useContext(RoomPresentationContext);
  const store = suppliedStore ?? visitStore;
  if (!streamKey) {
    return (
      <ProseRun userSelect="text" body={textStyle} testID={testID}>
        {localizeReportTimes(trimTrailingNewlines(markdown ?? ''), zone)}
      </ProseRun>
    );
  }
  return (
    <LiveDraftText store={store} streamKey={streamKey} testID={testID} body={textStyle} />
  );
}

function LiveDraftText({
  store,
  streamKey,
  body,
  testID,
}: Required<Pick<StreamingProseProps, 'store' | 'streamKey'>> & {
  /** The caller's `textStyle`, the run's body. */
  body: TextStyle;
  testID?: string;
}) {
  const zone = useReaderZone();
  // Register live draft growth with FlashList so cells below reposition in the
  // same layout commit instead of overlapping for one frame.
  const [text, setText] = useLayoutState(() => store.getPresentation(streamKey).text);
  const committedRef = useRef(text);
  committedRef.current = text;

  useEffect(() => {
    const commit = (next: string) => {
      if (next === committedRef.current) return;
      committedRef.current = next;
      setText(next);
    };
    commit(store.getPresentation(streamKey).text);
    return store.attach(streamKey, {
      paint(update) {
        commit(update.text);
      },
      replace(presentation) {
        commit(presentation.text);
      },
    });
  }, [store, streamKey, setText]);

  return (
    <ProseRun userSelect="text" body={body} testID={testID}>
      {localizeReportTimes(trimTrailingNewlines(text), zone)}
    </ProseRun>
  );
}
