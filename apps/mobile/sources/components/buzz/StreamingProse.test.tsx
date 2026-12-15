import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { RecyclerViewContextProvider } from '@shopify/flash-list/dist/recyclerview/RecyclerViewContextProvider';
import { createLiveDraftDrainStore } from '@/buzz/live-draft-drain';

vi.mock('@/ui/grammar', () => ({
  ProseRun: (props: Record<string, unknown>) => React.createElement('ProseRun', props, props.children as React.ReactNode),
}));
vi.mock('@/buzz/report-time', () => ({ useReaderZone: () => undefined }));

import { StreamingProse } from './StreamingProse';

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
  if (renderer) {
    act(() => renderer!.unmount());
    renderer = undefined;
  }
});

it('trims trailing newlines while preserving interior breaks in live and static drafts', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  act(() => {
    renderer = create(<StreamingProse markdown={'First paragraph\n\nSecond paragraph\n\n'} textStyle={{}} testID="draft" />);
  });
  expect(renderer!.root.findByType('ProseRun' as never).props.children).toBe('First paragraph\n\nSecond paragraph');
});

it('notifies FlashList layout context on live draft growth without redundant triggers on duplicate text', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const frames: Array<() => void> = [];
  const store = createLiveDraftDrainStore({
    clock: {
      requestFrame: (cb) => {
        frames.push(cb);
        return frames.length;
      },
      cancelFrame: () => undefined,
    },
  });
  const layout = vi.fn();
  const contextValue = {
    layout,
    getRef: () => null,
    getParentRef: () => null,
    getScrollViewRef: () => null,
    getParentScrollViewRef: () => null,
    markChildLayoutAsPending: () => undefined,
    unmarkChildLayoutAsPending: () => undefined,
  };
  store.publish('draft-1', 'Line 1\n\n');
  act(() => {
    renderer = create(
      <RecyclerViewContextProvider value={contextValue}>
        <StreamingProse store={store} streamKey="draft-1" textStyle={{}} testID="live-draft" />
      </RecyclerViewContextProvider>,
    );
  });
  act(() => {
    while (frames.length > 0) frames.shift()!();
  });
  expect(renderer!.root.findByType('ProseRun' as never).props.children).toBe('Line 1');
  expect(layout).toHaveBeenCalledTimes(1);

  store.publish('draft-1', 'Line 1\n\nLine 2\n');
  act(() => {
    while (frames.length > 0) frames.shift()!();
  });
  expect(renderer!.root.findByType('ProseRun' as never).props.children).toBe('Line 1\n\nLine 2');
  expect(layout).toHaveBeenCalledTimes(2);

  // Re-publishing identical text does not trigger an extra FlashList layout pass.
  store.publish('draft-1', 'Line 1\n\nLine 2\n');
  act(() => {
    while (frames.length > 0) frames.shift()!();
  });
  expect(layout).toHaveBeenCalledTimes(2);
});
