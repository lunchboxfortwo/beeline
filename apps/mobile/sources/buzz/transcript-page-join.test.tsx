import { afterEach, expect, it, vi } from 'vitest';
import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { ChatDisplayMessage } from './room-view-presentation';


vi.mock('react-native-keyboard-controller', () => ({ KeyboardChatScrollView: 'KeyboardChatScrollView' }));
vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Keyboard: { addListener: () => ({ remove() {} }) },
  PixelRatio: { getPixelSizeForLayoutSize: (size: number) => Math.round(size * 2) },
  Platform: { OS: 'android' },
  StyleSheet: {
    flatten: (style: unknown) => {
      if (!style) return {};
      if (Array.isArray(style)) return Object.assign({}, ...style.filter(Boolean));
      return style;
    },
  },
  View: (props: Record<string, unknown>) => React.createElement('view', props),
}));

vi.mock('@shopify/flash-list', async () => {
  const ReactMod = await import('react');
  const FlashList = ReactMod.forwardRef((props: Record<string, unknown>, _ref: React.Ref<unknown>) => {
    const render = props.renderItem as (info: { item: string; index: number }) => React.ReactNode;
    return ReactMod.createElement('flash-list', props, (props.data as string[]).map((item, index) =>
      ReactMod.createElement('cell', { key: item, id: item }, render({ item, index }))));
  });
  return { FlashList };
});

vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

// The row's own drawing is replaced by each test's render function.
vi.mock('@/app/(app)/beeline/chat/MessageRow-card', () => ({ renderCardRow: () => null }));
vi.mock('@/app/(app)/beeline/chat/MessageRow-ordinary', () => ({ OrdinaryRow: () => null }));
vi.mock('@/app/(app)/beeline/chat/MessageRow-swipe', () => ({ SwipeToReply: () => null }));
vi.mock('@/components/buzz/IdentityMark', () => ({ IdentityMark: () => null }));
vi.mock('@/components/buzz/IndexRow', () => ({ ContentTarget: (props: Record<string, unknown>) => React.createElement('Pressable', props, props.children as React.ReactNode) }));
vi.mock('@/components/buzz/MonoMarkdown', () => ({ MonoMarkdown: ({ markdown, testID }: { markdown: string; testID?: string }) => React.createElement('Text', { testID }, markdown) }));

import { AgentCardLine } from '@/components/buzz/AgentApprovalCard';
import { LedgerEntry } from '@/components/buzz/Ledger';
import { isLedgerDayOpener } from './message-dates';
import { useMessageRowRenderItem } from '@/app/(app)/beeline/chat/MessageRow';
import type { RoomMessageRenderContext, RoomMessageRenderer } from '@/app/(app)/beeline/chat/message-row-types';
import { RoomSendList } from './room-send-list';
import { createRoomTranscriptStore } from './room-transcript-store';
import { splitsTranscriptRow } from './transcript-row-part';

let tree: ReactTestRenderer | undefined;

/** The host elements a cell draws, with their layout props: what its height comes from. */
function drawn(node: any): unknown {
  if (typeof node === 'string') return node;
  const children = node.children.map(drawn).flat();
  if (typeof node.type !== 'string') return children;
  const props = Object.fromEntries(Object.entries(node.props).filter(([key, value]) =>
    key !== 'children' && typeof value !== 'function'));
  return { type: node.type, props, children };
}
afterEach(() => { if (tree) act(() => tree!.unmount()); tree = undefined; });

const at = new Date(2026, 11, 3, 10, 0).getTime() / 1000;
const said = (id: string, minutes: number, text: string): ChatDisplayMessage =>
  ({ id, text, timestamp: at + minutes * 60, isUser: false, pubkey: 'ruby' });

// Prose drawn as the transcript draws it: the byline only opens a speaker run.
const Prose = React.memo(function Prose({ item, ctx }: { item: ChatDisplayMessage; ctx: RoomMessageRenderContext }) {
  return (
    <LedgerEntry
      itemId={item.id}
      byline={ctx.continued ? undefined : { name: 'Ruby', stamp: '10:00' }}
      continued={ctx.continued}
      precededByDayCaption={isLedgerDayOpener(item.timestamp, ctx.immediatelyPrecedingMessage?.timestamp)}
      bodyText={item.text}
      bodyTestID={`chat-message-text-${item.id}`}
    />
  );
});
splitsTranscriptRow(Prose);
// A card in the speaker gutter, as the transcript draws one (its own stamp, the face beside it).
splitsTranscriptRow<React.ComponentProps<typeof AgentCardLine>>(AgentCardLine, ({ gutter }) => Boolean(gutter));
const renders: Record<'prose' | 'card', RoomMessageRenderer> = {
  prose: (item, ctx) => <Prose item={item} ctx={ctx} />,
  card: (item, ctx) => (
    <AgentCardLine gutter continued={ctx.continued} sender={{ name: 'Ruby', stamp: '10:00', mark: { seed: 'ruby', kind: 'agent' } }}>
      {React.createElement('Text', { testID: `chat-message-text-${item.id}` }, item.text)}
    </AgentCardLine>
  ),
};

function Transcript({ store, rows, render }: { store: ReturnType<typeof createRoomTranscriptStore>; rows: ChatDisplayMessage[]; render: RoomMessageRenderer }) {
  // The page join is a speaker run: every row after the first continues it.
  const continuedIds = React.useMemo(() => new Set(rows.slice(1).map(row => row.id)), [rows]);
  const precedingMessageById = React.useMemo(() => new Map(rows.slice(1).map((row, index) => [row.id, rows[index]!])), [rows]);
  const messageById = React.useMemo(() => new Map(rows.map(row => [row.id, row])), [rows]);
  const renderItem = useMessageRowRenderItem({ store, render, continuedIds, precedingMessageById, messageById });
  React.useLayoutEffect(() => store.projectTranscriptRows(rows), [rows, store]);
  return <RoomSendList store={store} followThreshold={0} renderItem={renderItem} />;
}

it.each(['prose', 'card'] as const)('drops the caption and name an older page makes redundant, and leaves the %s row under the reader unchanged', kind => {
  const render = renders[kind];
  const store = createRoomTranscriptStore();
  const newest = [said('send', 0, 'I’ll send it now.')];
  store.projectTranscriptRows(newest);
  act(() => { tree = create(<Transcript store={store} rows={newest} render={render} />); });
  const cell = (id: string) => tree!.root.find((node: any) => node.type === 'cell' && node.props.id === id);
  const captions = () => tree!.root.findAll((node: any) => node.props.testID === 'ledger-day-caption' && typeof node.type === 'string');
  const names = () => tree!.root.findAll((node: any) => node.props.testID === 'chat-byline-name' && typeof node.type === 'string');
  expect(captions()).toHaveLength(1);
  // A gutter card shows the face alone; its card carries the name and time.
  expect(names()).toHaveLength(kind === 'prose' ? 1 : 0);
  const bodyBefore = JSON.stringify(drawn(cell('send')));
  expect(bodyBefore).toContain('I’ll send it now.');

  // The older page ends with the same speaker on the same day.
  const joined = [said('draft', -5, 'The draft is ready.'), ...newest];
  act(() => tree!.update(<Transcript store={store} rows={joined} render={render} />));
  expect(captions()).toHaveLength(1);
  expect(names()).toHaveLength(kind === 'prose' ? 1 : 0);
  // The caption and name now open the group, above the older message.
  expect(cell('draft#head').findAll((node: any) => node.props.testID === 'chat-byline-name' && typeof node.type === 'string')).toHaveLength(kind === 'prose' ? 1 : 0);
  expect(cell('send#head').findAll((node: any) => node.props.testID === 'chat-byline-name' && typeof node.type === 'string')).toHaveLength(0);
  // The message the reader was on draws exactly as before, so its height and
  // the list's anchor on it do not move.
  expect(JSON.stringify(drawn(cell('send')))).toBe(bodyBefore);
});
