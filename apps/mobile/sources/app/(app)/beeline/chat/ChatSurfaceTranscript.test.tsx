import { createRoomTranscriptStore } from '@/buzz/room-transcript-store';
import { useNewMessageControl } from '@/buzz/use-new-message-control';
import React from 'react';
import { Platform } from 'react-native';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { createTranscriptPositions } from '@/buzz/transcript-positions';

vi.mock('react-native', () => ({ View: 'View', FlatList: 'FlatList', Platform: { OS: 'android' } }));
vi.mock('tamagui', () => ({ YStack: 'YStack' }));
vi.mock('@/ui/grammar', () => ({
  KeyboardChatControls: 'KeyboardChatControls',
  STEP: { '3': 12, '4': 16 },
}));
vi.mock('@/buzz/activity-timeline', () => ({ buildTurnActivity: vi.fn() }));
vi.mock('@/components/buzz/ConversationComposer', () => ({ COMPOSER_MAX_INPUT_HEIGHT: 100, COMPOSER_SINGLE_LINE_INPUT_HEIGHT: 40 }));
vi.mock('@/buzz/room-send-list', () => ({ RoomSendList: 'RoomSendList' }));

vi.mock('@/components/buzz/StarPromptCard', () => ({ StarPromptCard: () => null }));
vi.mock('@/components/buzz/RoomUnreadControls', () => ({ RoomUnreadControls: () => null }));

import { ChatSurfaceTranscript } from './ChatSurfaceTranscript';
import { TRANSCRIPT_TAIL_PADDING } from '@/buzz/room-bottom-chrome';

type Props = React.ComponentProps<typeof ChatSurfaceTranscript>;
let renderer: ReactTestRenderer;
afterEach(() => { if (renderer) act(() => renderer.unmount()); });

const navigation = () => ({
  listRef: { current: null }, initialRowId: undefined, onLoad: vi.fn(), observeScroll: vi.fn(),
  readerScrolled: vi.fn(), isJumping: () => false, isReaderScrolling: () => false, followTail: vi.fn(),
  syncTailLayout: vi.fn(), subscribeTailPinned: vi.fn(() => () => undefined),
});
const base = () => ({
  transcriptStore: createRoomTranscriptStore(), navigation: navigation(), starPrompt: { prompt: null },
  transcriptPositions: createTranscriptPositions(), allowOlderHistoryRef: { current: false },
  loadOlderTranscriptMessages: vi.fn(), retryOlderTranscriptMessages: vi.fn(), renderItem: () => null,
});

it.each(['onWheel', 'onTouchMove'])('pages older history after a web %s gesture (history-14)', (gesture) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const previous = Platform.OS;
  Object.assign(Platform, { OS: 'web' });
  try {
    const props = { ...base(), hasTranscriptMessages: false } as unknown as Props;
    act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
    const list = renderer.root.findByType('RoomSendList');
    act(() => list.props.onStartReached());
    expect(props.retryOlderTranscriptMessages).not.toHaveBeenCalled();
    act(() => list.props[gesture]());
    act(() => list.props.onStartReached());
    expect(props.retryOlderTranscriptMessages).toHaveBeenCalledOnce();
    expect(props.loadOlderTranscriptMessages).not.toHaveBeenCalled();
    expect(props.navigation.readerScrolled).toHaveBeenCalledExactlyOnceWith(true);
  } finally {
    Object.assign(Platform, { OS: previous });
  }
});

it('floats older-history loading over the transcript instead of in the list', () => {
  const line = <span>Loading earlier messages…</span>;
  const props = { ...base(), transcriptHistoryLine: line, hasTranscriptMessages: true } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
  const holders = renderer.root.findAll((node: any) => node.props.position === 'absolute' && node.findAllByType('span').length > 0);
  expect(holders).toHaveLength(1);
  expect(holders[0]!.props.pointerEvents).toBe('none');
  const list = renderer.root.findByType('RoomSendList');
  expect(list.findAllByType('span')).toHaveLength(0);
  expect(list.props.ListHeaderComponent).toBeNull();
});

it('keeps leadBlock mounted in ListHeaderComponent across 0 -> 1 -> 2 messages', () => {
  const onLayout = vi.fn();
  const props = {
    ...base(), leadBlock: { content: <header>Thread</header>, onLayout }, hasTranscriptMessages: false,
    emptyLedger: <aside>Start this thread</aside>,
  } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
  const empty = renderer.root.findByType('RoomSendList').props;
  expect(empty.tailPadding).toBe(TRANSCRIPT_TAIL_PADDING);
  expect(empty.ListHeaderComponent).toBeTruthy();
  act(() => empty.onLoad());
  expect(onLayout).not.toHaveBeenCalled();
  act(() => renderer.update(<ChatSurfaceTranscript {...props} hasTranscriptMessages />));
  const one = renderer.root.findByType('RoomSendList').props;
  expect(one.ListHeaderComponent).toBeTruthy();
  act(() => one.onLoad());
  expect(onLayout).toHaveBeenCalledOnce();
  expect(props.navigation.onLoad).toHaveBeenCalledTimes(2);
});

it('waits for first visibility and counts off-tail arrivals until the newest row is visible', () => {
  const row = (id: string): ChatDisplayMessage => ({ id, timestamp: 1, text: id, isUser: false });
  const old = row('old');
  const newest = row('new');
  const latest = row('latest');
  let pinned = false;
  let control!: ReturnType<typeof useNewMessageControl>;
  function Room({ arrived }: { arrived: boolean }) {
    const arrivals = React.useMemo(() => new Set(arrived ? ['latest'] : []), [arrived]);
    const messages = React.useMemo(() => arrived ? [old, newest, latest] : [old, newest], [arrived]);
    control = useNewMessageControl({ roomId: 'r', newestMessageId: messages.at(-1)!.id,
      queueableMessages: messages, arrivingIds: arrivals, isPinnedToTail: () => pinned });
    return null;
  }
  act(() => { renderer = create(<Room arrived={false} />); });
  // At offset zero the list can report rows before emitting any scroll frame.
  expect(control.discVisible).toBe(false);
  act(() => control.observeVisibleMessages([old]));
  expect(control.discVisible).toBe(true);
  expect(control.badgeCount).toBe(0);
  act(() => renderer.update(<Room arrived />));
  expect(control.badgeCount).toBe(1);
  pinned = true;
  act(() => { control.observeVisibleMessages([latest]); control.observeTailPinned(true); });
  expect(control.discVisible).toBe(false);
  expect(control.badgeCount).toBe(0);
});

it('keeps the jump-to-newest control hidden when a Room opens pinned and viewability transiently omits the tail row', () => {
  const row = (id: string): ChatDisplayMessage => ({ id, timestamp: 1, text: id, isUser: false });
  const earlier = row('earlier');
  const newest = row('newest');
  let pinned = true;
  let control!: ReturnType<typeof useNewMessageControl>;
  function Room() {
    const arrivals = React.useMemo(() => new Set<string>(), []);
    const messages = React.useMemo(() => [earlier, newest], []);
    control = useNewMessageControl({
      roomId: 'r-pinned-open',
      newestMessageId: newest.id,
      queueableMessages: messages,
      arrivingIds: arrivals,
      isPinnedToTail: () => pinned,
    });
    return null;
  }
  act(() => { renderer = create(<Room />); });
  // No observeTailPinned transition has fired yet because the Room opened pinned.
  act(() => control.observeVisibleMessages([earlier]));
  expect(control.discVisible).toBe(false);

  // Explicitly unpinning shows the control until the reader returns to the tail.
  pinned = false;
  act(() => control.observeTailPinned(false));
  expect(control.discVisible).toBe(true);
  pinned = true;
  act(() => control.observeTailPinned(true));
  expect(control.discVisible).toBe(false);
});

it('keeps a reader at the newest message there when rows finish measuring taller', () => {
  const props = { ...base(), hasTranscriptMessages: true } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
  const list = renderer.root.findByType('RoomSendList');
  expect(list.props.onCommitLayoutEffect).toBe(props.navigation.syncTailLayout);
  expect(list.props.subscribeTailPinned).toBe(props.navigation.subscribeTailPinned);
  expect(list.props.initialTailPinned).toBe(true);
  act(() => list.props.onContentSizeChange(390, 1200));
  expect(props.navigation.followTail).toHaveBeenCalledOnce();
});

it('keeps a reader at the newest message there when the composer grows and the list gets shorter', () => {
  const props = { ...base(), hasTranscriptMessages: true } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
  const layout = (height: number) => act(() => renderer.root.findByType('RoomSendList').props.onLayout({ nativeEvent: { layout: { height } } }));
  layout(700);
  layout(760);
  expect(props.navigation.followTail).not.toHaveBeenCalled();
  layout(640);
  expect(props.navigation.followTail).toHaveBeenCalledOnce();
});

it('settles web reader scrolling after idle so tail following resumes once back at bottom', () => {
  vi.useFakeTimers();
  const previous = Platform.OS;
  Object.assign(Platform, { OS: 'web' });
  try {
    let dragging = false;
    const nav = navigation();
    nav.readerScrolled = vi.fn((active: boolean) => { dragging = active; });
    nav.isReaderScrolling = () => dragging;
    const props = { ...base(), navigation: nav, hasTranscriptMessages: true } as unknown as Props;
    act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
    const list = renderer.root.findByType('RoomSendList');

    act(() => list.props.onWheel());
    expect(dragging).toBe(true);

    // Continued scroll events keep postponing settle until input stops.
    act(() => { vi.advanceTimersByTime(100); });
    act(() => list.props.onScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 1200 },
        contentSize: { width: 390, height: 1800 },
        layoutMeasurement: { width: 390, height: 600 },
      },
    }));
    act(() => { vi.advanceTimersByTime(100); });
    expect(dragging).toBe(true);
    expect(nav.syncTailLayout).not.toHaveBeenCalled();

    // Once scrolling stays idle for 150ms, reader scrolling ends and tail sync catches up.
    act(() => { vi.advanceTimersByTime(50); });
    expect(dragging).toBe(false);
    expect(nav.readerScrolled).toHaveBeenLastCalledWith(false);
    expect(nav.syncTailLayout).toHaveBeenCalledOnce();
  } finally {
    Object.assign(Platform, { OS: previous });
    vi.useRealTimers();
  }
});
