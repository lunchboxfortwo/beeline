// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/components/buzz/RepositoryMark', () => ({ RepositoryMark: 'RepositoryMark' }));
vi.mock('tamagui', () => ({ ListItem: 'ListItem', XStack: 'XStack', YStack: 'YStack' }));
vi.mock('lucide-react-native', () => ({ ArrowLeft: 'ArrowLeft', Hash: 'Hash', MoreHorizontal: 'MoreHorizontal', Settings: 'Settings' }));
vi.mock('@/ui/grammar', async () => {
  const { createElement } = await import('react');
  return {
    useTextSize: () => 'medium',
    typeStyle: (variant: string) => ({ lineHeight: variant === 'title' ? 31 : 25 }),
    Btn: 'Btn', Glyph: 'Glyph', T: 'T', SafeTop: 'SafeTop', ChatMark: 'ChatMark',
    PlaceHeader: (p: any) => createElement('PlaceHeader', { testID: p.testID, desktop: p.desktop },
      p.back ? createElement('Btn', { testID: p.backTestID, onPress: p.back }) : null, p.mark, p.title, p.meta, p.right),
  };
});
vi.mock('@/components/buzz/IdentityMark', () => ({ IdentityMark: 'IdentityMark' }));
vi.mock('@/ui/screens/thread/ThreadHeader', () => ({ ThreadBar: 'ThreadBar' }));
vi.mock('@/ui/screens/thread/WorkTitleRow', async () => {
  const { createElement } = await import('react');
  return { ChatName: ({ name, v, numberOfLines, testID }: any) => createElement('ChatName', { v, numberOfLines, testID }, name) };
});
import { ChatSurfaceHeaderView, ChatSurfaceErrorHeader } from './ChatSurfaceHeader';

const byTestID = (tree: any, testID: string) => tree.root.findAll((node: any) => node.props.testID === testID && typeof node.type === 'string');
const base = {
  isCorner: false, isDirectMessage: false, showBack: true, handleBack: vi.fn(), title: '#beeline', memberCount: 5,
  openChatInfo: vi.fn(), openMembers: vi.fn(), dmHeaderPresence: '', threadCollapsed: false,
};

beforeEach(() => { (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; });

it('W3 explains an inaccessible chat and keeps its back action', () => {
  const back = vi.fn();
  let tree: any;
  act(() => { tree = create(<ChatSurfaceErrorHeader title="Chat" showBack handleBack={back} error="This request was refused." />); });
  expect(byTestID(tree, 'room-read-error')[0].props.children).toBe("This chat can't be opened.");
  act(() => byTestID(tree, 'chat-back')[0].props.onPress());
  expect(back).toHaveBeenCalledOnce();
  act(() => tree.unmount());
});

it('is #name over a plain member count with ⚙, and no faces or repository', () => {
  const openChatInfo = vi.fn(), openMembers = vi.fn();
  let tree: any;
  act(() => { tree = create(<ChatSurfaceHeaderView {...base} openChatInfo={openChatInfo} openMembers={openMembers} />); });
  expect(byTestID(tree, 'chat-title')[0].props.children).toBe('#beeline');
  expect(byTestID(tree, 'chat-members-link')[0].findByType('T').props.children).toBe('5 members');
  expect(tree.root.findAllByType('IdentityMark')).toHaveLength(0);
  act(() => byTestID(tree, 'chat-title-link')[0].props.onPress());
  act(() => byTestID(tree, 'chat-settings')[0].props.onPress());
  expect(openChatInfo).toHaveBeenCalledTimes(2);
  act(() => byTestID(tree, 'chat-members-link')[0].props.onPress());
  expect(openMembers).toHaveBeenCalledTimes(1);
  expect(byTestID(tree, 'chat-back')).toHaveLength(1);
  act(() => tree.update(<ChatSurfaceHeaderView {...base} showBack={false} memberCount={1} title={null} />));
  expect(byTestID(tree, 'chat-back')).toHaveLength(0);
  expect(byTestID(tree, 'chat-title-skeleton')[0].props.height).toBe(31);
  expect(byTestID(tree, 'chat-members-link')[0].findByType('T').props.children).toBe('1 member');
  act(() => tree.unmount());
});

it('names a DM’s peer with its mark and presence, and keeps its actions', () => {
  const openDmActions = vi.fn();
  let tree: any;
  act(() => {
    tree = create(<ChatSurfaceHeaderView {...base} isDirectMessage title="@alan" dmHeaderPresence="Yours · Claude Opus 5.5"
      dmPeer={{ kind: 'agent', seed: 'alan' }} openDmActions={openDmActions} />);
  });
  expect(tree.root.findByType('IdentityMark').props.kind).toBe('agent');
  expect(byTestID(tree, 'room-header-meta')[0].props.children).toBe('Yours · Claude Opus 5.5');
  expect(byTestID(tree, 'chat-settings')).toHaveLength(0);
  act(() => byTestID(tree, 'dm-actions-menu')[0].props.onPress());
  expect(openDmActions).toHaveBeenCalledTimes(1);
  act(() => tree.unmount());
});

it.each([false, true])('gives a thread header B (desktop=%s)', desktop => {
  const thread = { chatTag: '#beeline', title: 'Reconnect keeps place', state: 'review' as const, running: 0 };
  let tree: any;
  act(() => { tree = create(<ChatSurfaceHeaderView {...base} isCorner thread={thread} threadCollapsed desktop={desktop} />); });
  const bar = tree.root.findByType('ThreadBar');
  expect(bar.props.h).toBe(thread);
  expect(bar.props.collapsed).toBe(true);
  expect(bar.props.desktop).toBe(desktop);
  expect(bar.props.openChat).toBe(bar.props.back);
  expect(byTestID(tree, 'chat-header')).toHaveLength(0);
  act(() => tree.unmount());
});

it('shows the chat list\'s stored repository icon on the chat header, and nothing else', () => {
  let tree: any;
  const icon = `https://api/v1/repository-icons/${'2'.repeat(8)}-2222-4222-8222-${'2'.repeat(12)}/${'a'.repeat(64)}`;
  act(() => { tree = create(<ChatSurfaceHeaderView {...base} repositoryHomepageIcon={icon} />); });
  expect(tree.root.findByType('RepositoryMark').props).toEqual({ homepageIconUrl: icon, size: 36 });
  act(() => tree.unmount());
});

it('constrains desktop chat titles to one line while preserving multi-line phone titles', () => {
  let tree: any;
  act(() => { tree = create(<ChatSurfaceHeaderView {...base} desktop showBack={false} title="#very-long-room-name-that-must-not-push-the-divider" />); });
  expect(byTestID(tree, 'chat-header')[0].props.desktop).toBe(true);
  expect(byTestID(tree, 'chat-title')[0].props).toMatchObject({ v: 'listTitle', numberOfLines: 1 });
  act(() => tree.update(<ChatSurfaceHeaderView {...base} desktop title={null} />));
  expect(byTestID(tree, 'chat-title-skeleton')[0].props.height).toBe(25);
  act(() => tree.update(<ChatSurfaceHeaderView {...base} desktop={false} title="#very-long-room-name-that-wraps-on-phone" />));
  expect(byTestID(tree, 'chat-header')[0].props.desktop).toBe(false);
  expect(byTestID(tree, 'chat-title')[0].props).toMatchObject({ v: 'title', numberOfLines: undefined });
  act(() => tree.unmount());
});
