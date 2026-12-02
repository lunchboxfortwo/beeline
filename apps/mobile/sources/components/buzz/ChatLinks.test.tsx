import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { beforeEach, expect, it, vi } from 'vitest';
import { CHAT_LINK_TOKEN_LIMIT, readRoomChatLinks, type ChatLinkView, type RoomChatLinks } from '@beeline/api-contract/phone';

vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('@/ui/lower-keyboard', () => ({ lowerKeyboard: vi.fn() }));
vi.mock('@/components/buzz/IdentityMark', () => ({ IdentityMark: () => null }));
vi.mock('@/components/buzz/IndexRow', () => ({ ContentTarget: 'ContentTarget' }));
vi.mock('@/components/buzz/CodeBlock', () => ({ CodeBlock: () => null }));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/components/buzz/HullDialog', () => ({
  HullModal: (props: Record<string, unknown>) => React.createElement('HullModal', props),
  HullFloatingSurface: (props: Record<string, unknown>) => React.createElement('HullFloatingSurface', props),
}));
vi.mock('@/components/buzz/Button', () => ({ Button: (props: Record<string, unknown>) => React.createElement('Button', props) }));
const { navigate, resolveMessageLink, resolveChatLinks } = vi.hoisted(() => ({ navigate: vi.fn(), resolveMessageLink: vi.fn(), resolveChatLinks: vi.fn(async () => ({ links: [] })) }));
vi.mock('expo-router', () => ({ router: { navigate } }));
vi.mock('@/auth/buzz-identity-storage', () => ({
  loadBuzzIdentity: async () => ({}), getEffectiveRelayUrl: async () => 'http://local.test',
}));
vi.mock('@/sync/transport/room-view-client', () => ({ RoomViewClient: class { resolveChatLinks = resolveChatLinks; resolveMessageLink = resolveMessageLink; } }));
vi.mock('@/sync/transport/live-connection', () => ({ sharedLiveConnection: () => ({ subscribeConnected: vi.fn() }) }));
import { openExternalUrl } from '@/utils/open-external-url';
import { useRoomMessageStore } from '@/buzz/room-message-store';
import type { RoomViewMessage } from '@beeline/api-contract/phone';
import { createChatLinkStore, sharedChatLinkStore } from '@/buzz/chat-link-store';
import { ChatLinkProvider } from './ChatLinkProvider';
import { MessageContextSheet } from '@/app/(app)/beeline/chat/MessageContextSheet';
import { RoomViewHttpError } from '@/sync/transport/phone-socket-error';
import type { RoomHistoryView } from '@beeline/api-contract/phone';
import { MonoMarkdown } from './MonoMarkdown';

beforeEach(() => { (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; });

const preview = { author: 'Candy', createdAt: Date.UTC(2026, 10, 12, 8, 15) / 1000, firstLine: 'Send button stays grey after the first message on Android.' };
const skirmishId = 'c3f4dbe8978a21bd63d7b7c23bf939e76317e019c5eb8996975f293ab661cbe5';
const LINKS: Record<string, ChatLinkView> = {
  [skirmishId]: { key: skirmishId, kind: 'thread', roomId: 'skirmish', parentRoomId: 'apm', name: 'siege-up-skirmish' },
  '↳sending-new-message': { key: '↳sending-new-message', kind: 'thread', roomId: 'thread-1', parentRoomId: 'room-1', name: 'sending-new-message' },
  '¶candy-2773': { key: '¶candy-2773', kind: 'message', messageId: 'f'.repeat(64), roomId: 'thread-1', workspaceId: 'w1', threadName: 'sending-new-message', preview },
  '¶bbc-118': { key: '¶bbc-118', kind: 'message', messageId: 'e'.repeat(64), roomId: 'room-2', workspaceId: 'w1', chatName: 'issues-triage', preview },
  '↳notes': { key: '↳notes', kind: 'private' },
  '¶eve-4': { key: '¶eve-4', kind: 'private' },
};

async function renderMessage(markdown: string) {
  const resolve = vi.fn(async (_roomId: string, tokens: readonly string[]) => ({
    links: tokens.flatMap((token) => LINKS[token.toLowerCase()] ? [LINKS[token.toLowerCase()]!] : []),
  }));
  const onOpenThread = vi.fn();
  const onOpenMessage = vi.fn();
  let tree: any;
  await act(async () => {
    tree = create(
      <ChatLinkProvider roomId="room-1" store={createChatLinkStore(resolve)} onOpenThread={onOpenThread} onOpenMessage={onOpenMessage}>
        <MonoMarkdown textStyle={{}} markdown={markdown} />
      </ChatLinkProvider>,
    );
  });
  await act(async () => { await Promise.resolve(); });
  return { tree, resolve, onOpenThread, onOpenMessage };
}

const textOf = (node: any): string => React.Children.toArray(node.props.children)
  .map((child: any) => typeof child === 'string' ? child : child?.props ? textOf(child) : '').join('');

it('renders Room links beyond one resolver batch in the first commit and updates them without a request', async () => {
  const resolve = vi.fn(async () => ({ links: [] }));
  const store = createChatLinkStore(resolve);
  const misses = Array.from({ length: CHAT_LINK_TOKEN_LIMIT }, (_, index) => `¶missing-${index + 1}`);
  const layouts: unknown[] = [];
  let tree: any;
  const draw = (roomLinks: RoomChatLinks) => (
    <React.Profiler id="transcript" onRender={() => layouts.push(tree.toJSON())}>
      <ChatLinkProvider roomId="room-1" store={store} roomLinks={roomLinks} onOpenThread={vi.fn()} onOpenMessage={vi.fn()}>
        <MonoMarkdown textStyle={{}} markdown={misses.join(' ')} />
        <MonoMarkdown textStyle={{}} markdown="See ↳sending-new-message, ¶bbc-118, ↳notes, and ¶ruby-9999." />
      </ChatLinkProvider>
    </React.Profiler>
  );
  const snapshot = readRoomChatLinks({
    ...Object.fromEntries(misses.map((key) => [key, null])),
    ...LINKS,
    '¶ruby-9999': null,
  })!;
  act(() => { tree = create(draw(snapshot)); });
  const firstCommit = JSON.stringify(layouts[0]);
  expect(firstCommit).toContain('chat-link-thread');
  expect(firstCommit).toContain('chat-link-private');
  expect(firstCommit).toContain(' · #issues-triage');
  expect(snapshot['¶ruby-9999']).toBeNull();
  await act(async () => { await Promise.resolve(); });
  expect(resolve).not.toHaveBeenCalled();

  const updated = { ...snapshot, '¶bbc-118': { key: '¶bbc-118', kind: 'private' } as const };
  await act(async () => { store.seed('room-1', updated); tree.update(draw(updated)); });
  expect(tree.root.findAllByProps({ testID: 'chat-link-message' })).toHaveLength(0);
  expect(store.read('room-1', '¶bbc-118')).toEqual(updated['¶bbc-118']);
  expect(resolve).not.toHaveBeenCalled();
  await act(async () => { store.seed('room-1', { '↳sending-new-message': null }); });
  expect(tree.root.findAllByProps({ testID: 'chat-link-thread' })).toHaveLength(0);
  expect(resolve).not.toHaveBeenCalled();
  act(() => tree.unmount());
});

it('commits paged prose and Markdown labels together without a resolver request', async () => {
  const store = sharedChatLinkStore();
  store.reset();
  const missing = 'a'.repeat(64);
  const row: RoomViewMessage = {
    id: 'old', author: { pubkey: 'a', kind: 'human', name: 'Ada' }, createdAt: 1,
    presentation: 'message',
    text: `Earlier report: ¶bbc-118 [Notes](#beeline/thread/${skirmishId}) [Missing](#beeline/thread/${missing})`,
  };
  const tail = Array.from({ length: 30 }, (_, i) => ({ ...row, id: String(i), text: `Recent message ${i}`, createdAt: i + 2 }));
  const roomClient = { history: async () => ({
    roomId: 'room-1', messages: [row], chatLinks: { ...LINKS, [missing]: null },
  }) };
  const commits: string[] = [];
  let tree: any;
  let load!: () => void;
  function History() {
    const page = useRoomMessageStore({ roomId: 'room-1', roomClient, enabled: true, tailMessages: tail, initialVisibleCount: 30 });
    load = () => page.loadOlder(30);
    return <ChatLinkProvider roomId="room-1" store={store} onOpenThread={vi.fn()} onOpenMessage={vi.fn()}>
      {[...page.rows, ...tail].map(message => <MonoMarkdown key={message.id} markdown={message.text} textStyle={{}} />)}
    </ChatLinkProvider>;
  }
  await act(async () => {
    tree = create(<React.Profiler id="history" onRender={() => {
      const nodes = tree.toJSON();
      if (nodes) commits.push(JSON.stringify(nodes));
    }}><History /></React.Profiler>);
  });
  await act(async () => { load(); });
  const firstPageCommit = commits.find(commit => commit.includes('Earlier report:'));
  expect(firstPageCommit).toContain(' · #issues-triage');
  expect(firstPageCommit).toContain('↳Notes');
  expect(store.read('room-1', missing)).toBeNull();
  expect(resolveChatLinks).not.toHaveBeenCalled();
  act(() => tree.unmount());
});

it('opens context once, seeds links, and replies to its original room and message', async () => {
  const reference = { channelId: 'room-1', eventId: 'old', rootId: 'root' };
  const target: RoomViewMessage = { id: 'old', reference, text: 'Earlier: ¶bbc-118',
    createdAt: 1, presentation: 'message', author: { pubkey: 'agent', kind: 'agent', name: 'Ada' } };
  const neighbors = Array.from({ length: 30 }, (_, i) => ({ ...target, id: String(i), text: 'Neighbor ' + i }));
  const roomClient = { history: vi.fn(), historyAround: vi.fn(async () => ({
    roomId: 'room-1', messages: [...neighbors.slice(0, 15), target, ...neighbors.slice(15)], chatLinks: LINKS,
  })) };
  const reply = vi.fn();
  const store = sharedChatLinkStore();
  store.reset();
  let page!: ReturnType<typeof useRoomMessageStore>;
  function Room() {
    page = useRoomMessageStore({ roomId: 'room-1', roomClient, enabled: true, initialVisibleCount: 30, tailMessages: undefined });
    return <ChatLinkProvider roomId="room-1" store={store} onOpenMessage={vi.fn()} onOpenThread={vi.fn()}>
      {page.jump && <MessageContextSheet context={page.jump} viewer="reader" close={page.endJump} reply={reply} />}
    </ChatLinkProvider>;
  }
  let tree: any;
  await act(async () => { tree = create(<Room />); });
  await act(async () => { await page.jumpTo('old'); });
  expect(roomClient.historyAround).toHaveBeenCalledExactlyOnceWith('room-1', 'old');
  expect(tree.root.findByProps({ testID: 'chat-link-message' })).toBeDefined();
  expect(tree.root.findByProps({ testID: 'message-context-target' })).toBeDefined();
  expect(JSON.stringify(tree.toJSON())).not.toContain('Neighbor 14');
  expect(page.rows).toEqual([]);
  act(() => tree.root.findByProps({ label: 'Reply' }).props.onPress());
  expect(reply).toHaveBeenCalledWith(expect.objectContaining({ id: 'old', reference }));
  expect(tree.root.findAllByType(MessageContextSheet)).toEqual([]);
  act(() => tree.unmount());
});

it('ignores late context after close, another tap, or a room switch and distinguishes read failures', async () => {
  let resolve!: (page: RoomHistoryView) => void;
  const client = { history: vi.fn(), historyAround: vi.fn(() => new Promise<RoomHistoryView>(done => { resolve = done; })) };
  let page!: ReturnType<typeof useRoomMessageStore>;
  function Room({ id }: { id: string }) {
    page = useRoomMessageStore({ roomId: id, roomClient: client, enabled: true, initialVisibleCount: 30, tailMessages: undefined });
    return null;
  }
  let tree: any;
  act(() => { tree = create(<Room id="one" />); });
  act(() => { void page.jumpTo('old'); });
  act(() => page.endJump());
  await act(async () => resolve({ roomId: 'one', messages: [] }));
  expect(page.jump).toBeNull();
  act(() => { void page.jumpTo('second'); });
  const stale = resolve;
  act(() => { void page.jumpTo('third'); });
  await act(async () => stale({ roomId: 'one', messages: [] }));
  expect(page.jump).toMatchObject({ messageId: 'third', status: 'loading' });
  act(() => tree.update(<Room id="two" />));
  await act(async () => resolve({ roomId: 'one', messages: [] }));
  expect(page.jump).toBeNull();
  client.historyAround.mockResolvedValueOnce({ roomId: 'two', messages: [] });
  await act(async () => { await page.jumpTo('absent'); });
  expect(page.jump?.status).toBe('missing');
  for (const [error, status] of [[new RoomViewHttpError(403, 'access_denied'), 'denied'], [new Error('disconnected'), 'offline']] as const) {
    client.historyAround.mockRejectedValueOnce(error);
    await act(async () => { await page.jumpTo('old'); });
    expect(page.jump?.status).toBe(status);
  }
  act(() => tree.unmount());
});

it('draws resolved thread and message links like a mention, and opens them', async () => {
  const { tree, resolve, onOpenThread, onOpenMessage } = await renderMessage(
    'The fix landed in ↳sending-new-message. Candy\'s report was ¶candy-2773.',
  );
  expect(resolve).toHaveBeenCalledExactlyOnceWith('room-1', ['↳sending-new-message', '¶candy-2773']);
  const thread = tree.root.findByProps({ testID: 'chat-link-thread' });
  const message = tree.root.findByProps({ testID: 'chat-link-message' });
  expect(textOf(thread)).toBe('↳sending-new-message');
  expect(textOf(message)).toBe('¶candy-2773');
  expect(thread.props.accessibilityRole).toBe('link');
  act(() => thread.props.onPress());
  expect(onOpenThread).toHaveBeenCalledWith(LINKS['↳sending-new-message']);
  act(() => message.props.onPress());
  expect(onOpenMessage).toHaveBeenCalledWith(LINKS['¶candy-2773']);
  act(() => tree.unmount());
});

it('names another chat, shows a private thread or message as private, and leaves a miss as plain text', async () => {
  const { tree } = await renderMessage('Same cause as ¶bbc-118. Notes are in ↳notes, see ¶eve-4. The old ¶ruby-9999 did not match.');
  expect(textOf(tree.root.findByProps({ testID: 'chat-link-message' }))).toBe('¶bbc-118 · #issues-triage');
  const hidden = tree.root.findAllByProps({ testID: 'chat-link-private' });
  expect([...new Set(hidden.map(textOf))]).toEqual(['↳ private thread', '¶ private message']);
  expect(hidden.every((node: any) => node.props.onPress === undefined)).toBe(true);
  const flat = (node: any): string => !node ? '' : typeof node === 'string' ? node
    : Array.isArray(node) ? node.map(flat).join('') : flat(node.children);
  expect(flat(tree.toJSON())).toContain('The old ¶ruby-9999 did not match.');
  expect(tree.root.findAllByProps({ testID: 'chat-link-message' }).some((node: any) => textOf(node).includes('ruby'))).toBe(false);
  act(() => tree.unmount());
});

it('long press previews the author, place, time and first line, and Open follows the link', async () => {
  const { tree, onOpenMessage } = await renderMessage('Report: ¶candy-2773');
  // On Android a selectable paragraph would also start native text selection
  // under the held link, so prose holding a link is not selectable there.
  expect(tree.root.findAll((node: any) => node.props.userSelect !== undefined && node.props.userSelect !== 'none')).toHaveLength(0);
  act(() => tree.root.findByProps({ testID: 'chat-link-message' }).props.onLongPress());
  const card = tree.root.findByProps({ testID: 'chat-link-preview' });
  const lines = card.findAll((node: any) => node.type === 'Text').map(textOf);
  expect(lines[0]).toMatch(/^Candy · ↳sending-new-message · \d\d:\d\d$/);
  expect(lines).toContain('Send button stays grey after the first message on Android.');
  act(() => tree.root.findByProps({ testID: 'chat-link-preview-open' }).props.onPress());
  expect(onOpenMessage).toHaveBeenCalledWith(LINKS['¶candy-2773']);
  expect(tree.root.findAllByProps({ testID: 'chat-link-preview' })).toHaveLength(0);
  act(() => tree.unmount());
});

it('keeps tokens as plain text outside a chat', () => {
  let tree: any;
  act(() => { tree = create(<MonoMarkdown textStyle={{}} markdown="See ↳notes" />); });
  expect(tree.root.findAllByProps({ testID: 'chat-link-thread' })).toHaveLength(0);
  act(() => tree.unmount());
});

it('prefixes labeled thread destinations once and presses each label through its normal route', async () => {
  const roomId = 'a'.repeat(64);
  const url = `#beeline/siege-up-skirmish/${skirmishId}`;
  const { tree, onOpenThread } = await renderMessage([
    `[siege-up-skirmish](${url}) [Art pass](${url}) [↳Art pass](${url})`,
    `[Room](#beeline/siege-up-skirmish/${roomId}) [Site](https://example.com) ↳sending-new-message`,
  ].join(' '));
  const links = tree.root.findAll((node: any) => node.type === 'Text' && node.props.accessibilityRole === 'link');
  const words = (node: any): string => typeof node === 'string' ? node : node.children.map(words).join('');
  expect(links.map(words)).toEqual(['↳siege-up-skirmish', '↳Art pass', '↳Art pass', 'Room', 'Site', '↳sending-new-message']);
  for (const [index, id, channelId] of [[0, skirmishId, 'skirmish'], [1, skirmishId, 'skirmish'], [3, roomId, 'apm']] as const) {
    resolveMessageLink.mockResolvedValueOnce({ messageId: id, roomId: channelId, workspaceId: 'w1' });
    act(() => links[index].props.onPress());
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith({
      pathname: '/beeline/chat/[channelId]', params: { channelId, communityId: 'w1', notificationMessageId: id, notificationResponseId: expect.any(String) },
    }));
    expect(resolveMessageLink).toHaveBeenLastCalledWith(id);
    navigate.mockClear();
  }
  vi.mocked(openExternalUrl).mockResolvedValueOnce(undefined);
  act(() => links[4].props.onPress());
  expect(openExternalUrl).toHaveBeenCalledWith('https://example.com');
  act(() => links[5].props.onPress());
  expect(onOpenThread).toHaveBeenCalledWith(LINKS['↳sending-new-message']);
  act(() => tree.unmount());
});
