import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import type { WorkItemView } from '@beeline/api-contract/phone';

const keyboard = vi.hoisted(() => ({ height: { value: 0 } }));
const viewport = vi.hoisted(() => ({ height: 844, width: 390 }));
vi.mock('react-native-keyboard-controller', () => ({ useReanimatedKeyboardAnimation: () => keyboard }));
vi.mock('@/ui/window-dimensions', () => ({ useWindowDimensions: () => viewport }));
vi.mock('react-native', () => ({ useWindowDimensions: () => viewport, Platform: { OS: 'web' }, Text: 'Text', TextInput: 'TextInput', View: 'View', Pressable: 'Pressable' }));
vi.mock('react-native-gesture-handler', () => ({ GestureHandlerRootView: 'GestureHandlerRootView' }));
vi.mock('@/components/buzz/MonoMarkdown', () => ({ MonoMarkdown: (props: any) => React.createElement('MonoMarkdown', props) }));
vi.mock('@/components/buzz/Ledger', () => ({
  LedgerSystemLine: (props: any) => React.createElement('LedgerSystemLine', props),
  LedgerEntryFrame: (props: any) => React.createElement('LedgerEntryFrame', props, props.children),
}));
vi.mock('@/components/buzz/RepositoryMark', () => ({ RepositoryMark: () => null }));
vi.mock('@/ui/lower-keyboard', () => ({ lowerKeyboard: vi.fn() }));
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 24, bottom: 34, left: 0, right: 0 }) }));
vi.mock('@/components/buzz/IdentityMark', () => ({ IdentityMark: () => null }));
const work = vi.hoisted(() => ({
  loadWorkBoard: vi.fn(async () => undefined),
  monolithPhoneOperation: vi.fn(async () => undefined),
  openExternalUrl: vi.fn(async () => undefined),
  openMessageLink: vi.fn(async () => undefined),
  prompt: vi.fn(async (): Promise<string | null> => null),
  alert: vi.fn(),
  actionSheet: vi.fn(),
  navigate: vi.fn(),
  resolveChatLinks: vi.fn(async () => ({ links: [] as any[] })),
  chats: vi.fn(async () => ({ chats: [] as any[] })),
}));
vi.mock('@/buzz/work-board-store', () => ({ loadWorkBoard: work.loadWorkBoard }));
vi.mock('@/sync/transport/monolith-operation', () => ({
  MonolithPhoneOperationError: class MonolithPhoneOperationError extends Error {
    constructor(readonly operation: string, readonly status: number, readonly code: string) {
      super(code);
    }
  },
  monolithPhoneOperation: work.monolithPhoneOperation,
  phoneOperationFailureReason: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: work.openExternalUrl }));
vi.mock('@/buzz/message-link', () => ({
  messageLinkId: (url: string) => /^#beeline\/[^\s/()<>]+\/([0-9a-f]{64})$/.exec(url)?.[1] ?? null,
  openMessageLink: work.openMessageLink,
  openChatMessageLink: vi.fn(),
}));
vi.mock('@/modal', () => ({
  Modal: { prompt: work.prompt, alert: work.alert, actionSheet: work.actionSheet },
}));
vi.mock('expo-router', () => ({ router: { navigate: work.navigate } }));
vi.mock('@/auth/buzz-identity-storage', () => ({
  loadBuzzIdentity: vi.fn(async () => ({ publicKey: 'viewer', secretKey: new Uint8Array(32) })),
  getEffectiveRelayUrl: vi.fn(async () => 'https://server.test'),
}));
vi.mock('@/sync/transport/room-view-client', () => ({
  RoomViewClient: class {
    resolveChatLinks = work.resolveChatLinks;
    chats = work.chats;
  },
}));
import { KeyboardBody, TextSizeContext } from '@/ui/grammar';
import { ThreadTitleBlock } from '@/ui/screens/thread/ThreadHeader';
import { WorkTitleRow } from '@/ui/screens/thread/WorkTitleRow';
import { WorkSheet } from './WorkItemDetail';

type SheetProps = Partial<React.ComponentProps<typeof WorkSheet>> & { item: WorkItemView };
const Sheet = (props: SheetProps) => (
  <WorkSheet close={vi.fn()} workspaceId="ws" viewerId="viewer" desktop={false} now={0} {...props} />
);
const host = (tree: any, testID: string) =>
  tree.root.find((node: any) => typeof node.type === 'string' && node.props.testID === testID);

it('keeps the note and Send inside the shared keyboard body on phone and centers on desktop via HullModal', () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    viewport.width = 390;
    viewport.height = 844;
    const item = { id: 'test', roomId: 'room', title: 'Test backlog item', state: 'backlog', entries: [], attachments: [] } as unknown as WorkItemView;
    let tree: any;
    const sheet = (desktop = false) => <WorkSheet item={item} close={vi.fn()} workspaceId="ws" viewerId="viewer" desktop={desktop} now={0} />;
    act(() => { tree = create(sheet(false)); });
    try {
        const body = tree.root.findByType(KeyboardBody);
        expect(body.props.maxHeight).toBe(844 - 24 - 24);
        const modal = tree.root.findByType('HullModal');
        expect(modal.props.visible).toBe(true);
        expect(modal.props.placement).toBe('bottom');
        for (const id of ['work-note-input', 'work-note-send']) {
            expect(body.findAll((node: any) => typeof node.type === 'string' && node.props.testID === id)).toHaveLength(1);
        }
        const scroll = body.findByType('ScrollView');
        expect(scroll.props.flexShrink).toBe(1);
        expect(scroll.props.keyboardShouldPersistTaps).toBe('handled');
        keyboard.height.value = -300;
        act(() => { tree.update(sheet(false)); });
        const padded = tree.root.findByType(KeyboardBody).findByType('View');
        expect(Object.assign({}, ...padded.props.style).paddingBottom).toBe(300);
        keyboard.height.value = 0;
        act(() => { tree.update(sheet(false)); });
        expect(Math.abs(Object.assign({}, ...tree.root.findByType(KeyboardBody).findByType('View').props.style).paddingBottom)).toBe(0);

        // Desktop viewport centers the same WorkSheet without a drag grip in the shared HullModal stack.
        viewport.width = 1440;
        viewport.height = 900;
        act(() => { tree.update(sheet(true)); });
        expect(tree.root.findByType('HullModal').props.placement).toBe('center');
        expect(tree.root.findByType('HullFloatingSurface').props.borderRadius).toBe('house');
        expect(tree.root.findAll((node: any) => node.props.testID === 'work-sheet-grip')).toHaveLength(0);
    } finally {
        viewport.width = 390;
        viewport.height = 844;
        act(() => tree.unmount());
    }
});

it('TASK-STATE-1: the task sheet sets Backlog, In progress or Done through updateWorkItem', async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const item = { id: 'task', roomId: 'room', title: 'Ship it', state: 'in-progress', entries: [], attachments: [] } as unknown as WorkItemView;
    let tree: any;
    act(() => { tree = create(<Sheet item={item} />); });
    const choice = (state: string) => host(tree, `work-state-${state}`);
    // One collapsed State row shows the value; its three choices open in place.
    // The focusable State button itself reports whether the choices are open.
    expect(host(tree, 'work-state-row').props['aria-expanded']).toBe(false);
    expect(host(tree, 'work-state-row').props.accessibilityState).toEqual({ expanded: false });
    expect(tree.root.findAll((node: any) => node.props.testID === 'work-state-done')).toHaveLength(0);
    act(() => host(tree, 'work-state-row').props.onPress());
    expect(host(tree, 'work-state-row').props['aria-expanded']).toBe(true);
    expect(host(tree, 'work-state-row').props.accessibilityState).toEqual({ expanded: true });
    expect(['backlog', 'in-progress', 'done'].map((state) => choice(state).props['aria-checked'])).toEqual([false, true, false]);
    await act(async () => { choice('done').props.onPress(); });
    expect(work.monolithPhoneOperation).toHaveBeenCalledExactlyOnceWith('updateWorkItem', { roomId: 'room', id: 'task', state: 'done' });
    expect(work.loadWorkBoard).toHaveBeenCalledWith('ws', true);
    // The current state is not sent again.
    act(() => host(tree, 'work-state-row').props.onPress());
    await act(async () => { choice('in-progress').props.onPress(); });
    expect(work.monolithPhoneOperation).toHaveBeenCalledOnce();
    act(() => tree.unmount());
});


it.each([false, true])('hides archived task transitions on desktop=%s', async (desktop) => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    work.monolithPhoneOperation.mockClear();
    const item = { id: 'archived', roomId: 'thread', title: 'Closed work', state: 'done', roomArchived: true, entries: [], attachments: [] } as unknown as WorkItemView;
    let tree: any;
    act(() => { tree = create(<Sheet item={item} desktop={desktop} />); });
    expect(tree.root.findAll((node: any) => node.props.testID === 'work-state-picker')).toHaveLength(0);
    expect(work.monolithPhoneOperation).not.toHaveBeenCalled();
    act(() => { tree.update(<Sheet item={{ ...item, roomArchived: undefined }} desktop={desktop} />); });
    act(() => host(tree, 'work-state-row').props.onPress());
    const choice = host(tree, 'work-state-backlog');
    await act(async () => { choice.props.onPress(); });
    expect(work.monolithPhoneOperation).toHaveBeenCalledExactlyOnceWith('updateWorkItem', { roomId: 'thread', id: 'archived', state: 'backlog' });
    act(() => tree.unmount());
});

it('attaches pasted Beeline links, refuses invalid links clearly, and opens message links in-app', async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    work.monolithPhoneOperation.mockClear();
    work.alert.mockClear();
    work.actionSheet.mockClear();
    work.openMessageLink.mockClear();
    work.openExternalUrl.mockClear();
    const messageUrl = `#beeline/beeline/${'a'.repeat(64)}`;
    const item = {
        id: 'task-links',
        roomId: 'room',
        title: 'Task links',
        state: 'backlog',
        entries: [],
        attachments: [
            { id: 'att-1', kind: 'link', name: '#beeline', url: messageUrl, addedBy: { pubkey: 'viewer', kind: 'human', name: 'Ada' }, createdAt: 1 },
        ],
    } as unknown as WorkItemView;
    let tree: any;
    act(() => { tree = create(<Sheet item={item} />); });
    try {
        const addBtn = tree.root.find((node: any) => typeof node.type === 'string' && node.props.testID === 'work-attachment-add');
        // Invalid link shows a clear alert and sends no operation.
        work.prompt.mockResolvedValueOnce('not a valid link');
        await act(async () => { addBtn.props.onPress(); });
        const linkOption = work.actionSheet.mock.calls[0]![1].find((o: any) => o.text === 'Link');
        await act(async () => { linkOption.onPress(); });
        expect(work.alert).toHaveBeenCalledWith('Invalid link', expect.any(String));
        expect(work.monolithPhoneOperation).not.toHaveBeenCalled();

        // Beeline message token attaches cleanly.
        work.prompt.mockResolvedValueOnce('¶ada-42');
        await act(async () => { linkOption.onPress(); });
        expect(work.monolithPhoneOperation).toHaveBeenCalledWith('attachToWorkItem', {
            roomId: 'room',
            id: 'task-links',
            attachment: { kind: 'link', name: '¶ada-42', url: '¶ada-42' },
        });

        // Tapping an attached Beeline message link opens it in-app instead of externally.
        const attBtn = tree.root.find((node: any) => node.props['aria-label'] === '#beeline');
        await act(async () => { attBtn.props.onPress(); });
        expect(work.openMessageLink).toHaveBeenCalledWith(messageUrl);
        expect(work.openExternalUrl).not.toHaveBeenCalled();
    } finally { act(() => tree.unmount()); }
});

it('routes saved #beeline/<place> links to threads, chats, and room ids when tapped', async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    work.navigate.mockClear();
    work.resolveChatLinks.mockReset();
    work.chats.mockReset();
    work.openExternalUrl.mockClear();
    const roomUuid = '22222222-2222-4222-8222-222222222222';
    const item = {
        id: 'task-places',
        roomId: 'room',
        title: 'Task places',
        state: 'backlog',
        entries: [],
        attachments: [
            { id: 'att-thread', kind: 'link', name: 'Thread place', url: '#beeline/fix-thread', addedBy: { pubkey: 'viewer', kind: 'human', name: 'Ada' }, createdAt: 1 },
            { id: 'att-chat', kind: 'link', name: 'Chat place', url: '#beeline/general', addedBy: { pubkey: 'viewer', kind: 'human', name: 'Ada' }, createdAt: 2 },
            { id: 'att-uuid', kind: 'link', name: 'Room id place', url: `#beeline/${roomUuid}`, addedBy: { pubkey: 'viewer', kind: 'human', name: 'Ada' }, createdAt: 3 },
        ],
    } as unknown as WorkItemView;
    let tree: any;
    act(() => { tree = create(<Sheet item={item} />); });
    try {
        // Thread place resolves through resolveChatLinks and navigates to the corner route.
        work.resolveChatLinks.mockResolvedValueOnce({
            links: [{ key: '↳fix-thread', kind: 'thread', roomId: 'thread-1', parentRoomId: 'room', name: 'fix-thread' }],
        });
        await act(async () => {
            tree.root.find((node: any) => node.props['aria-label'] === 'Thread place').props.onPress();
        });
        await vi.waitFor(() => {
            expect(work.resolveChatLinks).toHaveBeenCalledWith('room', ['↳fix-thread']);
            expect(work.navigate).toHaveBeenCalledWith({
                pathname: '/beeline/chat/[channelId]',
                params: { channelId: 'thread-1', parent: 'room', title: 'fix-thread' },
            });
        });

        // Chat place falls back to the workspace chat list and navigates to the chat room.
        work.resolveChatLinks.mockResolvedValueOnce({ links: [] });
        work.chats.mockResolvedValueOnce({
            chats: [{ room: { id: 'chat-general', name: 'general' } }],
        });
        await act(async () => {
            tree.root.find((node: any) => node.props['aria-label'] === 'Chat place').props.onPress();
        });
        await vi.waitFor(() => {
            expect(work.navigate).toHaveBeenCalledWith({
                pathname: '/beeline/chat/[channelId]',
                params: { channelId: 'chat-general', communityId: 'ws' },
            });
        });

        // Direct room UUID navigates straight to the room.
        await act(async () => {
            tree.root.find((node: any) => node.props['aria-label'] === 'Room id place').props.onPress();
        });
        await vi.waitFor(() => {
            expect(work.navigate).toHaveBeenCalledWith({
                pathname: '/beeline/chat/[channelId]',
                params: { channelId: roomUuid, communityId: 'ws' },
            });
        });
        expect(work.openExternalUrl).not.toHaveBeenCalled();
    } finally { act(() => tree.unmount()); }
});

it('routes https://web.usebeeline.app attachment links in-app and allows changing assignee via WorkAssigneePicker', async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    work.navigate.mockClear();
    work.openExternalUrl.mockClear();
    const onAssign = vi.fn(async () => true);
    const ada = { pubkey: 'human-1', kind: 'human' as const, name: 'Ada' };
    const ruby = { pubkey: 'agent-1', kind: 'agent' as const, name: 'Ruby' };
    const item = {
        id: 'task-assign',
        roomId: 'room',
        title: 'Task assign',
        state: 'backlog',
        assignee: ada,
        entries: [],
        attachments: [
            { id: 'att-web', kind: 'link', name: 'Web thread', url: 'https://web.usebeeline.app/beeline/chat/thread-42?communityId=ws-9', addedBy: ada, createdAt: 1 },
            { id: 'att-ext', kind: 'link', name: 'External', url: 'https://example.org/spec', addedBy: ada, createdAt: 2 },
        ],
    } as unknown as WorkItemView;
    let tree: any;
    act(() => {
        tree = create(
            <Sheet item={item} workspaceId="ws-9" viewerId="human-1" people={[ada, ruby]} onAssign={onAssign} />,
        );
    });
    try {
        await act(async () => {
            tree.root.find((node: any) => node.props['aria-label'] === 'Web thread').props.onPress();
        });
        await vi.waitFor(() => {
            expect(work.navigate).toHaveBeenCalledWith({
                pathname: '/beeline/chat/[channelId]',
                params: { channelId: 'thread-42', communityId: 'ws-9' },
            });
        });
        expect(work.openExternalUrl).not.toHaveBeenCalled();

        await act(async () => {
            tree.root.find((node: any) => node.props['aria-label'] === 'External').props.onPress();
        });
        expect(work.openExternalUrl).toHaveBeenCalledWith('https://example.org/spec');

        const toggle = host(tree, 'work-assignee');
        expect(toggle.props['aria-label']).toBe('Change assignee Ada');
        act(() => { toggle.props.onPress(); });
        // Plain rows with a check on the current person, Unassigned last.
        const rows = tree.root.findAll((node: any) => typeof node.type === 'string' && /^work-assignee-(?:human-1|agent-1|none)$/.test(node.props.testID));
        expect(rows.map((row: any) => [row.props.testID, row.props['aria-checked']])).toEqual([
            ['work-assignee-human-1', true], ['work-assignee-agent-1', false], ['work-assignee-none', false],
        ]);
        await act(async () => { host(tree, 'work-assignee-agent-1').props.onPress(); });
        expect(onAssign).toHaveBeenCalledWith(item, 'agent-1');

        // Archived items cannot change assignee.
        act(() => {
            tree.update(
                <Sheet item={{ ...item, roomArchived: true }} workspaceId="ws-9" viewerId="human-1" people={[ada, ruby]} onAssign={onAssign} />,
            );
        });
        expect(tree.root.findAll((node: any) => node.type === 'Button' && node.props.testID === 'work-assignee')).toHaveLength(0);
        expect(host(tree, 'work-assignee').props['aria-label']).toBe('Assignee Ada');
    } finally { act(() => tree.unmount()); }
});

it('draws the same WorkTitleRow assignee control in the sheet and the thread title block, with no boxed toggle', () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const ada = { pubkey: 'human-1', kind: 'human' as const, name: 'Ada' };
    const item = { id: 'task', roomId: 'thread', chatId: 'chat-1', chatName: 'beeline', roomKind: 'corner', title: 'Ship it', state: 'backlog', assignee: ada, openedBy: ada, entries: [], attachments: [] } as unknown as WorkItemView;
    let tree: any;
    act(() => {
        tree = create(<>
            <Sheet item={item} people={[ada]} />
            <ThreadTitleBlock h={{ chatTag: '#beeline', title: 'Ship it', state: 'idle', workItem: item, people: [ada], workspaceId: 'ws' }} />
        </>);
    });
    try {
        const rows = tree.root.findAllByType(WorkTitleRow);
        expect(rows).toHaveLength(2);
        const [sheet, thread] = rows.map((row: any) => row.findAll((node: any) => node.type === 'Button' && /-assignee$/.test(node.props.testID))[0]);
        expect(sheet.props.testID).toBe('work-assignee');
        expect(thread.props.testID).toBe('thread-assignee');
        for (const key of ['kind', 'aria-label', 'height', 'minHeight', 'hitSlop', 'paddingHorizontal']) {
            expect(sheet.props[key]).toEqual(thread.props[key]);
        }
        expect(sheet.props['aria-label']).toBe('Change assignee Ada');
        // Only the sheet carries the chat name above the title; only the thread draws the arrow.
        expect(rows.map((row: any) => row.props.chatTag)).toEqual(['#beeline', undefined]);
        expect(tree.root.findAll((node: any) => node.props?.testID === 'work-assignee-toggle')).toHaveLength(0);
        expect(tree.root.findAll((node: any) => node.props?.testID === 'work-arrow-box')).toHaveLength(0);
        expect(tree.root.findAll((node: any) => typeof node.type === 'string' && node.props?.testID === 'thread-arrow-box')).toHaveLength(1);
    } finally { act(() => tree.unmount()); }
});

it('grows the state value, note text and note input with Large Text size', () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const ada = { pubkey: 'human-1', kind: 'human' as const, name: 'Ada' };
    const item = {
        id: 'task', roomId: 'room', chatId: 'chat', chatName: 'beeline', title: 'Large', state: 'backlog', objective: 'Ship `it`',
        entries: [{ id: 'n1', kind: 'note', text: 'Use `npm test`', author: ada, createdAt: 0 }], attachments: [],
    } as unknown as WorkItemView;
    let tree: any;
    act(() => { tree = create(<TextSizeContext.Provider value="large"><Sheet item={item} /></TextSizeContext.Provider>); });
    try {
        // Large `body` is 19/28; Large `meta` is 15/22.
        const value = host(tree, 'work-state-value');
        expect(value.props.fontSize).toBe(19);
        const markdown = tree.root.findAllByType('MonoMarkdown');
        expect(markdown.map((node: any) => [node.props.markdown, node.props.textStyle.fontSize])).toEqual([
            ['Ship `it`', 19],
            ['Use `npm test`', 19],
        ]);
        const input = host(tree, 'work-note-input');
        expect(Object.assign({}, ...input.props.style.filter(Boolean)).fontSize).toBe(19);
    } finally { act(() => tree.unmount()); }
});

it('reads activity as system lines and bylined notes, attachments as plain rows, and opens the chat from the title', async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    work.navigate.mockClear();
    const close = vi.fn();
    const crayon = { pubkey: 'agent-1', kind: 'agent' as const, name: 'Crayon' };
    const item = {
        id: 'task', roomId: 'room', chatId: 'chat-1', chatName: 'beeline', title: 'Activity', state: 'backlog',
        entries: [
            { id: 'e1', kind: 'event', text: 'created this item in Backlog', author: crayon, createdAt: 0 },
            { id: 'n1', kind: 'note', text: 'Origin', author: crayon, createdAt: 0 },
        ],
        attachments: [
            { id: 'f', kind: 'file', name: 'plan.md', file: { id: 'obj' }, addedBy: crayon, createdAt: 1 },
            { id: 'x', kind: 'link', name: 'Spec', url: 'https://example.org/spec', addedBy: crayon, createdAt: 2 },
        ],
    } as unknown as WorkItemView;
    let tree: any;
    act(() => { tree = create(<Sheet item={item} close={close} />); });
    try {
        const line = tree.root.findByType('LedgerSystemLine');
        expect(line.props.event).toEqual({ subject: { kind: 'agent', id: 'agent-1', name: 'Crayon' }, verb: 'created this item in Backlog' });
        expect(line.props.onOpenIdentity).toEqual(expect.any(Function));
        expect(host(tree, 'chat-byline-name').props.children).toBe('Crayon');
        expect(tree.root.findAll((node: any) => typeof node.type === 'string' && node.props.testID === 'work-note-n1')).toHaveLength(1);
        // Files open a Beeline screen (chevron); a link that leaves Beeline shows the external mark.
        expect(host(tree, 'work-attachment-f').findAll((node: any) => node.props.glyph?.name === 'ChevronGlyph')).toHaveLength(1);
        expect(host(tree, 'work-attachment-x').findAll((node: any) => node.props.glyph?.name === 'ExternalGlyph')).toHaveLength(1);
        await act(async () => { host(tree, 'work-chat-link').props.onPress(); });
        expect(close).toHaveBeenCalled();
        await vi.waitFor(() => expect(work.navigate).toHaveBeenCalledWith({
            pathname: '/beeline/chat/[channelId]',
            params: { channelId: 'chat-1', communityId: 'ws' },
        }));
    } finally { act(() => tree.unmount()); }
});

it('opens the thread header assignee picker in a sheet and refreshes the board through the shared change', async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    work.monolithPhoneOperation.mockClear();
    work.loadWorkBoard.mockClear();
    const ada = { pubkey: 'human-1', kind: 'human' as const, name: 'Ada' };
    const ruby = { pubkey: 'agent-1', kind: 'agent' as const, name: 'Ruby' };
    const workItem = { id: 'task', roomId: 'thread', chatId: 'chat', chatName: 'beeline', title: 'Ship it', state: 'backlog', assignee: null, openedBy: ada } as unknown as WorkItemView;
    let tree: any;
    act(() => { tree = create(<ThreadTitleBlock h={{ chatTag: '#beeline', title: 'Ship it', state: 'idle', workItem, people: [ada, ruby], workspaceId: 'ws' }} />); });
    try {
        expect(host(tree, 'thread-assignee').props['aria-label']).toBe('Assign');
        act(() => host(tree, 'thread-assignee').props.onPress());
        expect(tree.root.findByType('HullModal').props.visible).toBe(true);
        expect(host(tree, 'work-assignee-none').props['aria-checked']).toBe(true);
        await act(async () => { host(tree, 'work-assignee-agent-1').props.onPress(); });
        expect(work.monolithPhoneOperation).toHaveBeenCalledExactlyOnceWith('updateWorkItem', { roomId: 'thread', id: 'task', assigneeId: 'agent-1' });
        expect(work.loadWorkBoard).toHaveBeenCalledWith('ws', true);
        expect(tree.root.findByType('HullModal').props.visible).toBe(false);
    } finally { act(() => tree.unmount()); }
});

it('shows an archived thread assignee read-only in the thread header, with no picker sheet', () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const ada = { pubkey: 'human-1', kind: 'human' as const, name: 'Ada' };
    const workItem = { id: 'task', roomId: 'thread', chatId: 'chat', chatName: 'beeline', title: 'Closed', state: 'done', roomArchived: true, assignee: ada, openedBy: ada } as unknown as WorkItemView;
    let tree: any;
    act(() => { tree = create(<ThreadTitleBlock h={{ chatTag: '#beeline', title: 'Closed', state: 'archived', workItem, people: [ada], workspaceId: 'ws' }} />); });
    try {
        const assignee = host(tree, 'thread-assignee');
        expect(assignee.type).not.toBe('Button');
        expect(assignee.props.onPress).toBeUndefined();
        expect(assignee.props['aria-label']).toBe('Assignee Ada');
        expect(tree.root.findAll((node: any) => node.type === 'HullModal')).toHaveLength(0);
    } finally { act(() => tree.unmount()); }
});

it('offers a quiet Open thread row only for items with an underlying thread, without changing state on press', () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    work.monolithPhoneOperation.mockClear();
    const onOpenThread = vi.fn();
    const parkedThread = {
        id: 'thread-1',
        roomId: 'thread-1',
        roomKind: 'corner',
        title: 'tap-latency',
        state: 'backlog',
        entries: [],
        attachments: [],
    } as unknown as WorkItemView;
    const freshTask = {
        id: 'task-1',
        roomId: 'chat-1',
        roomKind: 'room',
        title: 'fresh-task',
        state: 'backlog',
        entries: [],
        attachments: [],
    } as unknown as WorkItemView;
    let tree: any;
    act(() => {
        tree = create(<Sheet item={parkedThread} onOpenThread={onOpenThread} />);
    });
    try {
        const row = host(tree, 'work-open-thread');
        act(() => { row.props.onPress(); });
        expect(onOpenThread).toHaveBeenCalledExactlyOnceWith(parkedThread);
        expect(work.monolithPhoneOperation).not.toHaveBeenCalled();

        act(() => {
            tree.update(<Sheet item={freshTask} onOpenThread={onOpenThread} />);
        });
        expect(tree.root.findAll((node: any) => node.props.testID === 'work-open-thread')).toHaveLength(0);
    } finally { act(() => tree.unmount()); }
});
