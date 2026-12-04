import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ OS: 'android' }));
vi.mock('react-native', () => ({ Platform: platform }));
import type { ChatDisplayMessage } from './room-view-presentation';
import { RoomPresentationContext } from './room-presentation-context';
import { useDraftSettle } from './use-draft-settle';
import {
  splitsTranscriptRow, TranscriptRowPartContext, transcriptListIds, transcriptListIndex, transcriptRowPart,
  wrapsTranscriptRow, type TranscriptRowPart,
} from './transcript-row-part';

const Prose = React.memo(function Prose(_: { message: { isAgentActivity?: boolean } }) { return null; });
const Swipe = React.memo(function Swipe({ children }: { children: React.ReactNode }) { return <>{children}</>; });
splitsTranscriptRow<React.ComponentProps<typeof Prose>>(Prose, ({ message }) => !message.isAgentActivity);
wrapsTranscriptRow(Swipe);

it('draws agent activity whole in its body row and nothing in its head row', () => {
  const activity = <Prose message={{ isAgentActivity: true }} />;
  expect(transcriptRowPart(activity, 'head')).toBeNull();
  expect(transcriptRowPart(activity, 'body')).toBe(activity);
});

it('splits a message inside its swipe area, so a swipe can start on the byline', () => {
  const swiped = <Swipe><Prose message={{}} /></Swipe>;
  const head = transcriptRowPart(swiped, 'head') as React.ReactElement<{ value: TranscriptRowPart; children: React.ReactNode }>;
  expect(head.type).toBe(TranscriptRowPartContext.Provider);
  expect(head.props.value).toBe('head');
  expect(head.props.children).toBe(swiped);
});

it('spends a settled reply’s draft hand-off in its body row only', () => {
  const store = {
    getReceived: vi.fn(() => ''), rememberProvisionalDraft: vi.fn(),
    takeProvisionalDraft: vi.fn(() => 'what the reader saw'),
  };
  const reply: ChatDisplayMessage = { id: 'reply', text: 'Done.', timestamp: 1, isUser: false, pubkey: 'agent', requestId: 'turn' };
  const seen: Array<string | undefined> = [];
  function Row() { seen.push(useDraftSettle(reply, true)); return null; }
  const row = (part: TranscriptRowPart) => (
    <RoomPresentationContext.Provider value={store as never}>
      <TranscriptRowPartContext.Provider value={part}><Row /></TranscriptRowPartContext.Provider>
    </RoomPresentationContext.Provider>
  );
  act(() => { create(row('head')); });
  expect(store.takeProvisionalDraft).not.toHaveBeenCalled();
  act(() => { create(row('body')); });
  expect(store.takeProvisionalDraft).toHaveBeenCalledOnce();
  expect(seen).toEqual([undefined, 'what the reader saw']);
});

it('splits rows on the phone and keeps desktop web rows whole', () => {
  expect(transcriptListIds(['a', 'b'])).toEqual(['a#head', 'a', 'b#head', 'b']);
  expect(transcriptListIndex(1)).toBe(2);
  platform.OS = 'web';
  try {
    expect(transcriptListIds(['a', 'b'])).toEqual(['a', 'b']);
    expect(transcriptListIndex(1)).toBe(1);
  } finally {
    platform.OS = 'android';
  }
});
