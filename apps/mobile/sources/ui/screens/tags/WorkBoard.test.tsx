import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import type { WorkBoardView } from '@beeline/api-contract/phone';

const platform = vi.hoisted(() => ({ OS: 'ios' as string, select: (choices: any) => choices.ios ?? choices.default }));
vi.mock('react-native', () => ({ Platform: platform, AccessibilityInfo: { announceForAccessibility: vi.fn() } }));
vi.mock('react-native-gesture-handler', async () => (await import('./work-board-drag.test-support')).gestureHandlerHosts());
vi.mock('@/components/buzz/Button', () => ({ Button: (props: any) => React.createElement('Button', props) }));
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('@/components/buzz/IdentityMark', () => ({ IdentityMark: (props: any) => React.createElement('IdentityMark', props) }));
vi.mock('@/ui/shell/TabHeader', () => ({ TabHeader: () => null, useScrolledUnder: () => ({ scrolled: false, scrollProps: {} }) }));
vi.mock('./WorkItemDetail', () => ({ WorkSheet: (props: any) => React.createElement('WorkSheet', props) }));
vi.mock('./NewTaskSheet', () => ({ NewTaskSheet: (props: any) => React.createElement('NewTaskSheet', props) }));
vi.mock('@/components/buzz/CodeBlock', () => ({ CodeBlock: () => null }));
vi.mock('@/buzz/message-link', () => ({ messageLinkId: () => undefined, openMessageLink: vi.fn() }));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: vi.fn().mockResolvedValue(undefined) }));

import { WorkBoard } from './WorkBoard';
import { ProseRun } from '@/ui/grammar';
import { MonoMarkdown } from '@/components/buzz/MonoMarkdown';
import { openExternalUrl } from '@/utils/open-external-url';

it.each([false, true])('renders Needs you markdown with transcript formatting on desktop=%s', (desktop) => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const markdown = '**11 sources**\n\n**What squire has:**\n- `account_id`\n- [Source](https://example.com/source)';
    const person = { pubkey: 'agent', kind: 'agent' as const, name: 'Ruby' };
    const board: WorkBoardView = {
        workspaceId: 'ws', workspaceName: 'Tubing Crew', viewerId: 'viewer', chats: [], people: [],
        items: [{ id: 'ask', roomId: 'chat', chatId: 'chat', chatName: 'grunt', threadName: 'Launch',
            title: 'Launch', state: 'needs-you', openedBy: person, assignee: null, createdAt: 1, updatedAt: 2,
            ask: { messageId: 'ask', workspaceId: 'ws', roomId: 'chat', roomName: 'grunt', roomKind: 'room',
                author: person, text: markdown, createdAt: 1 } }],
    };
    const actions = { open: vi.fn(), reply: vi.fn(), decide: vi.fn(), assign: vi.fn(), clear: vi.fn(), clearAll: vi.fn() };
    let tree: any;
    act(() => { tree = create(<WorkBoard board={board} desktop={desktop} actions={actions} />); });
    try {
        const card = tree.root.find((n: any) => typeof n.type === 'string' && n.props.testID === 'work-ask-ask');
        const runs = card.findAllByType(ProseRun);
        expect(runs.filter((n: any) => n.props.marks?.includes('strong')).map((n: any) => n.props.children))
            .toEqual(['11 sources', 'What squire has:']);
        expect(runs.find((n: any) => n.props.marks?.includes('code')).props.children).toBe('account_id');
        expect(runs.filter((n: any) => n.props.children === '· ')).toHaveLength(2);
        const link = runs.find((n: any) => n.props.accessibilityRole === 'link');
        expect(link.props.children).toBe('Source');
        act(() => link.props.onPress());
        expect(openExternalUrl).toHaveBeenCalledWith('https://example.com/source');
        expect(actions.open).not.toHaveBeenCalled();
        expect(card.findAll((n: any) => n.type === 'Text' && n.props.children === markdown)).toHaveLength(0);
    } finally { act(() => tree.unmount()); }
});

it('expands Done on tap and collapses it on the next tap', () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const board = {
        workspaceId: 'ws', workspaceName: 'Crew', viewerId: 'viewer', chats: [], people: [],
        items: [{ id: 'finished', title: 'Finished work', state: 'done', chatName: 'general', threadName: 'Finished work' }],
    } as unknown as WorkBoardView;
    const actions = { open: vi.fn(), reply: vi.fn(), decide: vi.fn(), assign: vi.fn(), clear: vi.fn(), clearAll: vi.fn() };
    let tree: any;
    act(() => { tree = create(<WorkBoard board={board} desktop={false} actions={actions} />); });
    const host = (id: string) => tree.root.find((node: any) => typeof node.type === 'string' && node.props.testID === id);
    const rows = () => tree.root.findAll((node: any) => typeof node.type === 'string' && node.props.testID === 'work-item-finished');
    try {
        expect(host('work-section-done').props['aria-expanded']).toBe(false);
        expect(rows()).toHaveLength(0);
        act(() => host('work-section-done').props.onPress());
        expect(host('work-section-done').props['aria-expanded']).toBe(true);
        expect(rows()).toHaveLength(1);
        act(() => host('work-section-done').props.onPress());
        expect(host('work-section-done').props['aria-expanded']).toBe(false);
        expect(rows()).toHaveLength(0);
        // An empty section has nothing to open.
        expect(host('work-section-backlog').props.onPress).toBeUndefined();
        expect(host('work-section-backlog').props['aria-expanded']).toBeUndefined();
    } finally { act(() => tree.unmount()); }
});


it.each([false, true])('renders each ask kind with its asking time on desktop=%s and refreshes from now', (desktop) => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const now = 1_800_000_000_000;
    const person = { pubkey: 'agent', kind: 'agent' as const, name: 'Jellybean' };
    const approvals = [
        { kind: 'choice' as const, actor: 'Jellybean', ask: 'asks', subject: 'Which surface?', literal: false,
          actions: [{ kind: 'choice' as const, label: 'Phone', choiceId: 'choice', optionId: 'phone' }] },
        undefined,
        { kind: 'grant' as const, actor: 'Jellybean', ask: 'asks to run', subject: 'npm test', literal: true,
          actions: [{ kind: 'grant' as const, label: 'Allow once', grantId: 'grant', decision: 'once' as const }] },
    ];
    const ages = [120, 3 * 3600, 2 * 86400];
    const board: WorkBoardView = {
        workspaceId: 'ws', workspaceName: 'Crew', viewerId: 'viewer', chats: [], people: [],
        items: approvals.map((approval, index) => ({
            id: String(index), roomId: 'chat', chatId: 'chat', chatName: 'general', threadName: 'Launch',
            title: 'Launch', state: 'needs-you', openedBy: person, assignee: null,
            createdAt: 1, updatedAt: now / 1000,
            ask: { messageId: String(index), workspaceId: 'ws', roomId: 'chat', roomName: 'general',
                roomKind: 'room', author: index === 1 ? { pubkey: 'human', kind: 'human', name: 'Juniper' } : person, text: 'Please report progress?', createdAt: now / 1000 - ages[index]!, approval },
        })),
    };
    const actions = { open: vi.fn(), reply: vi.fn(), decide: vi.fn(), assign: vi.fn(), clear: vi.fn(), clearAll: vi.fn() };
    let tree: any;
    const render = (at: number) => <WorkBoard board={board} desktop={desktop} actions={actions} now={at} />;
    act(() => { tree = create(render(now)); });
    const cardText = (index: number) => tree.root
        .find((n: any) => typeof n.type === 'string' && n.props.testID === `work-ask-${index}`)
        .findAll((n: any) => n.type === 'Text')
        .flatMap((n: any) => [n.props.children].flat(Infinity));
    try {
        ['2m', '3h', '2d'].forEach((stamp, index) => {
            expect(cardText(index)).toContain(stamp);
            expect(cardText(index)).toContain(index === 1 ? 'Juniper' : 'Jellybean');
        });
        expect(tree.root.findAll((n: any) => n.type === 'IdentityMark' && n.props.seed === 'agent')).toHaveLength(2);
        expect(tree.root.findAll((n: any) => n.type === 'IdentityMark' && n.props.seed === 'human' && n.props.kind === 'human')).toHaveLength(1);
        act(() => tree.update(render(now + 60_000)));
        expect(cardText(0)).toContain('3m');
    } finally { act(() => tree.unmount()); }
});

it('never disables the Needs you header or Clear all, and Clear all stays pressable while a clear is pending', () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const board = {
        workspaceId: 'ws', workspaceName: 'Crew', viewerId: 'viewer', chats: [], people: [],
        items: [{ id: 'ask', roomId: 'chat', chatId: 'chat', chatName: 'general', threadName: 'Launch', title: 'Launch', state: 'needs-you',
            openedBy: { pubkey: 'agent', kind: 'agent', name: 'Jellybean' }, assignee: null, createdAt: 1, updatedAt: 2,
            ask: { messageId: 'ask', workspaceId: 'ws', roomId: 'chat', roomName: 'general', roomKind: 'room', text: 'Which surface?', createdAt: 1 } }],
    } as unknown as WorkBoardView;
    const actions = { open: vi.fn(), reply: vi.fn(), decide: vi.fn(), assign: vi.fn(), clear: vi.fn(), clearAll: vi.fn(() => new Promise<void>(() => {})) };
    let tree: any;
    act(() => { tree = create(<WorkBoard board={board} desktop={false} actions={actions} />); });
    const host = (id: string) => tree.root.find((node: any) => typeof node.type === 'string' && node.props.testID === id);
    try {
        expect(host('work-section-needs-you').props.disabled).toBeFalsy();
        expect(host('work-clear-all').props.disabled).toBeFalsy();
        act(() => host('work-clear-all').props.onPress());
        act(() => host('work-clear-all').props.onPress());
        expect(actions.clearAll).toHaveBeenCalledTimes(2);
        expect(host('work-clear-all').props.disabled).toBeFalsy();
    } finally { act(() => tree.unmount()); }
});


it.each([[false, false], [false, true], [true, false], [true, true]])('shows the full post and question once on desktop=%s with question in post=%s', async (desktop, includesQuestion) => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const person = { pubkey: 'agent', kind: 'agent' as const, name: 'Ruby' };
    const question = 'Should I set up Squire?';
    const context = 'I am researching launch sources for you. '.repeat(16) + '\nThe vendor report is missing, so I cannot finish the comparison.';
    const fullPost = includesQuestion ? `${context} ${question}` : context;
    const choices = ['Yes', 'No'].map(label => ({ kind: 'choice' as const, choiceId: 'choice', optionId: label, label }));
    const board: WorkBoardView = {
        workspaceId: 'ws', workspaceName: 'Crew', viewerId: 'viewer', chats: [], people: [],
        items: [{ id: 'ask', roomId: 'chat', chatId: 'chat', chatName: 'general', threadName: 'Launch', title: 'Launch', state: 'needs-you',
            openedBy: person, assignee: null, createdAt: 1, updatedAt: 2, recommendedOptionId: 'Yes',
            ask: { messageId: 'ask', workspaceId: 'ws', roomId: 'chat', roomName: 'general', roomKind: 'room', author: person,
                text: fullPost, createdAt: 1,
                approval: { kind: 'choice', actor: 'Ruby', ask: 'asks', subject: question, literal: false, actions: choices } } }],
    };
    const actions = { open: vi.fn(), reply: vi.fn(), decide: vi.fn(), assign: vi.fn(), clear: vi.fn(), clearAll: vi.fn() };
    let tree: any;
    act(() => { tree = create(<WorkBoard board={board} desktop={desktop} actions={actions} />); });
    try {
        const post = tree.root.findByType(MonoMarkdown);
        expect(post.props.markdown).toBe(fullPost);
        expect(post.props.numberOfLines).toBeUndefined();
        expect(post.props.ellipsizeMode).toBeUndefined();
        const separateQuestions = tree.root.findAll((node: any) => node.type === 'Text' && node.props.children === question);
        expect(separateQuestions).toHaveLength(includesQuestion ? 0 : 1);
        const { Btn } = await import('@/ui/grammar');
        const buttons = tree.root.findAllByType(Btn).filter((node: any) => ['Yes', 'No'].includes(node.props.label));
        expect(buttons.map((node: any) => node.props.kind)).toEqual(['secondary', 'secondary']);
        await act(async () => buttons[0].props.onPress({ stopPropagation() {} }));
        expect(actions.decide).toHaveBeenCalledWith(board.items[0], choices[0]);
    } finally { act(() => tree.unmount()); }
});

it.each([false, true])('shows question, brief and buttons for decision digests on desktop=%s', async desktop => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const person = { pubkey: 'agent', kind: 'agent' as const, name: 'Ruby' };
    const question = 'Open the chat-icon fix as a #beeline thread?';
    const brief = '#grunt shows the repo owner\'s face, not grunt.run\'s foreman, because chat icons skip the repo\'s homepage. Fix: homepage icon first, then a repo file scan, then the owner avatar. Homepage only skips the scan and misses repos with no homepage.';
    const choices = ['Open it', 'Homepage only', 'Hold'].map(label => ({ kind: 'choice' as const, choiceId: 'choice', optionId: label, label }));
    const board: WorkBoardView = {
        workspaceId: 'ws', workspaceName: 'Crew', viewerId: 'viewer', chats: [], people: [],
        items: [{ id: 'ask', roomId: 'chat', chatId: 'chat', chatName: 'general', threadName: 'Icons', title: 'Icons', state: 'needs-you',
            openedBy: person, assignee: null, createdAt: 1, updatedAt: 2, brief,
            ask: { messageId: 'ask', workspaceId: 'ws', roomId: 'chat', roomName: 'general', roomKind: 'room', author: person,
                text: `${question}\n\n${brief}`, createdAt: 1,
                approval: { kind: 'choice', actor: 'Ruby', ask: 'asks', subject: question, literal: false, actions: choices } } }],
    };
    const actions = { open: vi.fn(), reply: vi.fn(), decide: vi.fn(), assign: vi.fn(), clear: vi.fn(), clearAll: vi.fn() };
    let tree: any;
    act(() => { tree = create(<WorkBoard board={board} desktop={desktop} actions={actions} />); });
    try {
        expect(tree.root.findAllByType(MonoMarkdown)).toHaveLength(0);
        const text = (value: string) => tree.root.findAll((node: any) => node.type === 'Text' && node.props.children === value);
        expect(text(question)).toHaveLength(1);
        expect(text(brief)).toHaveLength(1);
        const { Btn } = await import('@/ui/grammar');
        const buttons = tree.root.findAllByType(Btn).filter((node: any) => choices.some(choice => choice.label === node.props.label));
        expect(buttons.map((node: any) => node.props.label)).toEqual(['Open it', 'Homepage only', 'Hold']);
        await act(async () => buttons[0].props.onPress({ stopPropagation() {} }));
        expect(actions.decide).toHaveBeenCalledWith(board.items[0], choices[0]);
        const card = tree.root.find((node: any) => node.props.testID === 'work-ask-ask' && typeof node.props.onPress === 'function');
        act(() => card.props.onPress());
        expect(actions.open).toHaveBeenCalledWith(board.items[0]);
    } finally { act(() => tree.unmount()); }
});

it('TASK-STATE-2: a thread card opens its thread, and its status mark opens the task sheet', () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const item = { id: 'thread', roomId: 'thread', roomKind: 'corner', chatId: 'chat', chatName: 'general', threadName: 'Ship it', title: 'Ship it', state: 'in-progress' };
    const board = { workspaceId: 'ws', workspaceName: 'Crew', viewerId: 'viewer', chats: [], people: [], items: [item] } as unknown as WorkBoardView;
    const actions = { open: vi.fn(), reply: vi.fn(), decide: vi.fn(), assign: vi.fn(), clear: vi.fn(), clearAll: vi.fn() };
    let tree: any;
    act(() => { tree = create(<WorkBoard board={board} desktop={false} actions={actions} />); });
    const host = (id: string) => tree.root.find((node: any) => typeof node.type === 'string' && node.props.testID === id);
    try {
        if (host('work-section-in-progress').props['aria-expanded'] === false) act(() => host('work-section-in-progress').props.onPress());
        act(() => host('work-item-thread').props.onPress());
        expect(actions.open).toHaveBeenCalledOnce();
        expect(tree.root.findByType('WorkSheet').props.item).toBeNull();
        act(() => host('work-state-mark-thread').props.onPress());
        expect(tree.root.findByType('WorkSheet').props.item).toMatchObject({ id: 'thread' });
        expect(actions.open).toHaveBeenCalledOnce();
    } finally { act(() => tree.unmount()); }
});

it('gives desktop WorkBoard an aligned 52px header and min-width scrollable columns', () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const person = { pubkey: 'human', kind: 'human' as const, name: 'lunchboxfortwo' };
    const board: WorkBoardView = {
        workspaceId: 'ws', workspaceName: 'Crew', viewerId: 'viewer', chats: [], people: [],
        items: [{
            id: 'ask', roomId: 'chat', chatId: 'chat', chatName: 'ai-study', threadName: 'ai-study',
            title: 'ai-study', state: 'needs-you', openedBy: person, assignee: null, createdAt: 1, updatedAt: 2,
            ask: { messageId: 'ask', workspaceId: 'ws', roomId: 'chat', roomName: 'ai-study', roomKind: 'room',
                author: person, text: 'Which benchmark?', createdAt: 1 },
        }],
    };
    const actions = { open: vi.fn(), reply: vi.fn(), decide: vi.fn(), assign: vi.fn(), clear: vi.fn(), clearAll: vi.fn() };
    let tree: any;
    act(() => { tree = create(<WorkBoard board={board} desktop actions={actions} />); });
    const host = (id: string) => tree.root.find((node: any) => typeof node.type === 'string' && node.props.testID === id);
    try {
        expect(host('work-board-header').props.height).toBe(52);
        expect(host('work-board-scroll')).toBeDefined();
        expect(host('work-column-needs-you').props.minWidth).toBe(300);
        for (const key of ['progress', 'backlog', 'done']) {
            expect(host(`work-column-${key}`).props.minWidth).toBe(260);
        }
        const desktopRoom = tree.root.find((n: any) => n.type === 'Text' && n.props.children === '#ai-study');
        expect(desktopRoom.props.minWidth).toBe(56);

        act(() => tree.update(<WorkBoard board={board} desktop={false} actions={actions} />));
        const phoneRoom = tree.root.find((n: any) => n.type === 'Text' && n.props.children === '#ai-study');
        expect(phoneRoom.props.minWidth).toBeUndefined();
    } finally { act(() => tree.unmount()); }
});


const ada = { pubkey: 'human', kind: 'human' as const, name: 'Ada' };
const task = (id: string, state: 'backlog' | 'in-progress' | 'done', updatedAt = 2, extra: Record<string, unknown> = {}) => ({
    id, roomId: 'chat-1', chatId: 'chat-1', chatName: 'beeline', threadName: id, title: id, state,
    openedBy: ada, assignee: null, createdAt: 1, updatedAt, ...extra,
});
const dragBoard = (items: any[]): WorkBoardView => ({
    workspaceId: 'ws', workspaceName: 'Crew', viewerId: 'human', chats: [{ id: 'chat-1', name: 'beeline' }], people: [ada], items,
});
const dragActions = (move: any) => ({ open: vi.fn(), reply: vi.fn(), decide: vi.fn(), assign: vi.fn(), move, clear: vi.fn(), clearAll: vi.fn() });
const hostIn = (root: any) => (id: string) => root.find((node: any) => typeof node.type === 'string' && node.props.testID === id);
const hostsIn = (root: any) => (id: string) => root.findAll((node: any) => typeof node.type === 'string' && node.props.testID === id);
const rowOrder = (section: any) => section.findAll((node: any) => typeof node.type === 'string' && /^work-item-/.test(node.props.testID ?? ''))
    .map((node: any) => node.props.testID.replace('work-item-', ''));

it('DND-1: keeps the drop slot in view over a section whose name is scrolled off, and lists the dropped task first', async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    const { dragGesture, measuredNodes } = await import('./work-board-drag.test-support');
    const backlog = Array.from({ length: 20 }, (_, index) => task(`b${index}`, 'backlog', 50 - index));
    const moving = task('mover', 'in-progress', 3);
    const board = dragBoard([moving, ...backlog]);
    const move = vi.fn(async () => true);
    // The list shows window Y 100..700. Backlog's name is 400 px above it; its rows fill the view.
    const boxes: Record<string, [number, number, number, number]> = {
        'work-board-body': [0, 100, 390, 600],
        'work-phone-scroll': [0, 100, 390, 600],
        'work-drop-progress': [0, -500, 390, 100],
        'work-section-in-progress': [0, -488, 390, 44],
        'work-drop-backlog': [0, -400, 390, 1000],
        'work-section-backlog': [0, -388, 390, 44],
        'work-drop-done': [0, 600, 390, 56],
        'work-section-done': [0, 612, 390, 44],
        'work-row-mover': [0, -444, 390, 44],
    };
    let tree: any;
    act(() => { tree = create(<WorkBoard board={board} desktop={false} actions={dragActions(move)} initialChatId="chat-1" />, measuredNodes(() => boxes)); });
    const host = hostIn(tree.root);
    const hosts = hostsIn(tree.root);
    try {
        if (host('work-section-in-progress').props['aria-expanded'] === false) act(() => host('work-section-in-progress').props.onPress());
        const pan = dragGesture(tree.root, 'mover');
        expect(pan.config.activateAfterLongPress).toBe(320);
        act(() => pan.handlers.onStart({ absoluteX: 200, absoluteY: 400 }));
        act(() => pan.handlers.onUpdate({ absoluteX: 200, absoluteY: 420 }));
        expect(host('work-drop-backlog').props.backgroundColor).toBe('highlight');
        expect(host('work-drop-progress').props.backgroundColor).toBeUndefined();
        expect(host('work-drop-done').props.backgroundColor).toBeUndefined();
        // The pinned name and slot sit at the top of the visible list, not beside the scrolled-off name.
        const pinned = host('work-pinned-slot');
        const listTop = boxes['work-phone-scroll']![1] - boxes['work-board-body']![1];
        expect(pinned.props.top).toBe(listTop);
        expect(pinned.props.top + 96).toBeLessThanOrEqual(boxes['work-phone-scroll']![3]);
        expect(pinned.findAll((node: any) => node.props.testID === 'work-drop-slot-backlog')).not.toHaveLength(0);
        expect(pinned.findAll((node: any) => node.props.testID === 'work-pinned-head')).not.toHaveLength(0);
        // No slot is pushed into the off-screen part of the list, so rows under the finger stay put.
        expect(host('work-drop-backlog').findAll((node: any) => node.props.testID === 'work-drop-slot-backlog')).toHaveLength(0);
        act(() => pan.handlers.onEnd({}, true));
        act(() => pan.handlers.onFinalize());
        expect(move).toHaveBeenCalledExactlyOnceWith(moving, 'backlog');
        expect(hosts('work-pinned-slot')).toHaveLength(0);
        expect(rowOrder(host('work-drop-backlog'))[0]).toBe('mover');
        expect(host('work-move-toast').findAll((node: any) => node.type === 'Text').map((node: any) => node.props.children)).toContain('Moved to Backlog');
        await act(async () => { await vi.runAllTimersAsync(); });
    } finally {
        act(() => tree.unmount());
        vi.useRealTimers();
    }
});

it('opens the backlog sheet (not the thread) when tapping a parked former-thread item in Backlog, and wires Open thread from the sheet', () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const parkedThread = {
        id: 'tap-latency',
        roomId: 'tap-latency',
        roomKind: 'corner',
        chatId: 'chat-1',
        chatName: 'beeline',
        threadName: 'tap-latency',
        title: 'tap-latency',
        state: 'backlog',
    };
    const board = {
        workspaceId: 'ws',
        workspaceName: 'Crew',
        viewerId: 'viewer',
        chats: [],
        people: [],
        items: [parkedThread],
    } as unknown as WorkBoardView;
    const actions = { open: vi.fn(), reply: vi.fn(), decide: vi.fn(), assign: vi.fn(), clear: vi.fn(), clearAll: vi.fn() };
    let tree: any;
    act(() => { tree = create(<WorkBoard board={board} desktop={false} actions={actions} />); });
    const host = (id: string) => tree.root.find((node: any) => typeof node.type === 'string' && node.props.testID === id);
    try {
        if (host('work-section-backlog').props['aria-expanded'] === false) {
            act(() => host('work-section-backlog').props.onPress());
        }
        act(() => host('work-item-tap-latency').props.onPress());
        expect(actions.open).not.toHaveBeenCalled();
        const sheet = tree.root.findByType('WorkSheet');
        expect(sheet.props.item).toMatchObject({ id: 'tap-latency', state: 'backlog' });
        act(() => sheet.props.onOpenThread(parkedThread));
        expect(actions.open).toHaveBeenCalledExactlyOnceWith(parkedThread);
        expect(tree.root.findByType('WorkSheet').props.item).toBeNull();
    } finally { act(() => tree.unmount()); }
});

it('DND-2: the drop slot is a downward arrow only, named for screen readers, and a closed section shows it without opening', async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const { dragGesture, measuredNodes } = await import('./work-board-drag.test-support');
    const { WorkStateMark } = await import('./WorkMarks');
    const board = dragBoard([task('live', 'backlog'), task('old', 'done')]);
    const boxes: Record<string, [number, number, number, number]> = {
        'work-board-body': [0, 100, 390, 600],
        'work-phone-scroll': [0, 100, 390, 600],
        'work-drop-progress': [0, 100, 390, 56],
        'work-section-in-progress': [0, 112, 390, 44],
        'work-drop-backlog': [0, 156, 390, 100],
        'work-section-backlog': [0, 168, 390, 44],
        'work-drop-done': [0, 256, 390, 56],
        'work-section-done': [0, 268, 390, 44],
        'work-row-live': [0, 212, 390, 44],
    };
    let tree: any;
    act(() => { tree = create(<WorkBoard board={board} desktop={false} actions={dragActions(vi.fn(async () => true))} initialChatId="chat-1" />, measuredNodes(() => boxes)); });
    const host = hostIn(tree.root);
    try {
        expect(host('work-section-done').props['aria-expanded']).toBe(false);
        const pan = dragGesture(tree.root, 'live');
        act(() => pan.handlers.onStart({ absoluteX: 100, absoluteY: 230 }));
        act(() => pan.handlers.onUpdate({ absoluteX: 100, absoluteY: 280 }));
        const slot = host('work-drop-slot-done');
        expect(slot.props['aria-label']).toBe('Drop in Done');
        expect(slot.findAll((node: any) => node.type === 'Icon.ArrowDown')).toHaveLength(1);
        expect(slot.findAll((node: any) => node.type === 'Text')).toHaveLength(0);
        expect(slot.findAll((node: any) => node.type === WorkStateMark)).toHaveLength(0);
        // Done stays closed: its rows are not shown, only the slot under its name.
        expect(host('work-section-done').props['aria-expanded']).toBe(false);
        expect(hostsIn(tree.root)('work-item-old')).toHaveLength(0);
        // The lifted copy takes the target's state mark; the row leaves a dashed gap.
        expect(host('work-lift-mark').findByType(WorkStateMark).props.state).toBe('done');
        expect(host('work-row-live').findAll((node: any) => typeof node.type === 'string' && node.props.testID === 'work-origin-gap')).toHaveLength(1);
        act(() => pan.handlers.onEnd({}, false));
    } finally { act(() => tree.unmount()); }
});

it('DND-3: drags between desktop columns with a mouse, offers Undo, and leaves archived threads in place', async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    const { dragGesture, measuredNodes } = await import('./work-board-drag.test-support');
    const backlogTask = task('t-backlog', 'backlog');
    const archivedDone = task('t-archived', 'done', 2, { roomId: 't-archived', roomKind: 'corner', roomArchived: true });
    const otherChatTask = task('t-other', 'backlog', 2, { roomId: 'chat-2', chatId: 'chat-2', chatName: 'ops' });
    const board: WorkBoardView = { ...dragBoard([backlogTask, archivedDone, otherChatTask]), chats: [{ id: 'chat-1', name: 'beeline' }, { id: 'chat-2', name: 'ops' }] };
    const move = vi.fn(async () => true);
    const createTask = vi.fn(async () => true);
    const actions = { ...dragActions(move), create: createTask };
    const boxes: Record<string, [number, number, number, number]> = {
        'work-board-body': [0, 53, 1440, 847],
        'work-board-scroll': [0, 53, 1440, 847],
        'work-board-viewport': [0, 53, 1440, 847],
        'work-column-progress': [330, 69, 260, 100],
        'work-section-in-progress': [330, 81, 260, 44],
        'work-column-backlog': [606, 69, 260, 100],
        'work-section-backlog': [606, 81, 260, 44],
        'work-column-done': [882, 69, 260, 100],
        'work-section-done': [882, 81, 260, 44],
        'work-row-t-backlog': [606, 125, 260, 44],
    };
    let tree: any;
    act(() => { tree = create(<WorkBoard board={board} desktop actions={actions} initialChatId="chat-1" />, measuredNodes(() => boxes)); });
    const host = hostIn(tree.root);
    const hosts = hostsIn(tree.root);
    try {
        // initialChatId pre-filters to #beeline
        expect(hosts('work-item-t-backlog')).toHaveLength(1);
        expect(hosts('work-item-t-other')).toHaveLength(0);

        const pan = dragGesture(tree.root, 't-backlog');
        expect(pan.config).toMatchObject({ enabled: true, minDistance: 4 });
        expect(pan.config.activateAfterLongPress).toBeUndefined();
        expect(dragGesture(tree.root, 't-archived').config.enabled).toBe(false);
        act(() => pan.handlers.onStart({ absoluteX: 700, absoluteY: 140 }));
        act(() => pan.handlers.onUpdate({ absoluteX: 400, absoluteY: 600 }));
        expect(host('work-column-progress').props.backgroundColor).toBe('highlight');
        expect(host('work-column-backlog').props.backgroundColor).toBeUndefined();
        expect(rowOrder(host('work-column-progress'))).toEqual([]);
        expect(host('work-column-progress').findAll((node: any) => node.props.testID === 'work-drop-slot-progress')).not.toHaveLength(0);
        act(() => pan.handlers.onEnd({}, true));
        act(() => pan.handlers.onFinalize());
        expect(move).toHaveBeenCalledExactlyOnceWith(backlogTask, 'in-progress');
        expect(rowOrder(host('work-column-progress'))).toEqual(['t-backlog']);
        expect(hosts('work-settle')).toHaveLength(1);
        // A click that ends the drag does not also open the task.
        act(() => host('work-item-t-backlog').props.onPress());
        expect(tree.root.findByType('WorkSheet').props.item).toBeNull();

        const undo = tree.root.find((node: any) => node.type === 'Button' && node.props.label === 'Undo');
        expect(undo.props.size).toBe('inline');
        await act(async () => { undo.props.onPress(); });
        expect(move).toHaveBeenLastCalledWith(expect.objectContaining({ id: 't-backlog' }), 'backlog');
        expect(hosts('work-move-toast')).toHaveLength(0);
        expect(rowOrder(host('work-column-backlog'))).toContain('t-backlog');

        // New task header button opens NewTaskSheet defaulted to the active chat filter
        expect(tree.root.findByType('NewTaskSheet').props).toMatchObject({ open: false, defaultChatId: 'chat-1' });
        act(() => { host('work-new-task').props.onPress(); });
        expect(tree.root.findByType('NewTaskSheet').props).toMatchObject({ open: true, defaultChatId: 'chat-1' });
        expect(tree.root.findByType('WorkSheet').props).toMatchObject({ people: board.people, onAssign: actions.assign });

        // On phone with initialChatId, Backlog starts expanded
        act(() => tree.update(<WorkBoard board={board} desktop={false} actions={actions} initialChatId="chat-1" />));
        expect(host('work-section-backlog').props['aria-expanded']).toBe(true);
    } finally {
        act(() => tree.unmount());
        vi.useRealTimers();
    }
});

it('DND-4: a drop on its own section or outside the list, or a cancel, slides back and moves nothing', async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    const { dragGesture, measuredNodes } = await import('./work-board-drag.test-support');
    const board = dragBoard([task('t-phone', 'backlog')]);
    const move = vi.fn(async () => true);
    const boxes: Record<string, [number, number, number, number]> = {
        'work-board-body': [0, 100, 390, 600],
        'work-phone-scroll': [0, 100, 390, 600],
        'work-drop-progress': [0, 120, 390, 56],
        'work-drop-backlog': [0, 176, 390, 100],
        'work-drop-done': [0, 276, 390, 56],
        'work-row-t-phone': [0, 232, 390, 44],
    };
    let tree: any;
    act(() => { tree = create(<WorkBoard board={board} desktop={false} actions={dragActions(move)} initialChatId="chat-1" />, measuredNodes(() => boxes)); });
    const host = hostIn(tree.root);
    const gaps = () => tree.root.findAll((node: any) => node.props.testID === 'work-origin-gap' && typeof node.type === 'string');
    const scroll = () => host('work-phone-scroll');
    try {
        for (const [y, success] of [[240, true], [40, true], [150, false]] as const) {
            const pan = dragGesture(tree.root, 't-phone');
            act(() => pan.handlers.onStart({ absoluteX: 100, absoluteY: 240 }));
            expect(scroll().props.scrollEnabled).toBe(false);
            expect(gaps()).toHaveLength(1);
            act(() => pan.handlers.onUpdate({ absoluteX: 100, absoluteY: y }));
            act(() => pan.handlers.onEnd({}, success));
            act(() => pan.handlers.onFinalize());
            expect(move).not.toHaveBeenCalled();
            expect(scroll().props.scrollEnabled).toBe(true);
            // The card returns to its row within 240 ms; then the gap closes.
            act(() => { vi.advanceTimersByTime(240); });
            expect(gaps()).toHaveLength(0);
            expect(tree.root.findAll((node: any) => node.props.testID === 'work-lift')).toHaveLength(0);
        }
        expect(tree.root.findAll((node: any) => node.props.testID === 'work-drag-live')[0].props.children).toBe('Move cancelled');
    } finally {
        act(() => tree.unmount());
        vi.useRealTimers();
    }
});

it('DND-5: auto-scrolls near the bottom edge on phone and drops onto a section that scrolled into view', async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    const { dragGesture, measuredNodes } = await import('./work-board-drag.test-support');
    const moving = task('t-offscreen', 'backlog');
    const board = dragBoard([moving]);
    const move = vi.fn(async () => true);
    let offset = 0;
    const scrollTo = vi.fn(({ y }: { y: number }) => { offset = y; });
    const base: Record<string, [number, number, number, number]> = {
        'work-drop-progress': [0, 120, 390, 120],
        'work-drop-backlog': [0, 260, 390, 120],
        'work-drop-done': [0, 920, 390, 100],
        'work-row-t-offscreen': [0, 316, 390, 44],
    };
    const boxes = () => ({
        'work-board-body': [0, 100, 390, 600] as [number, number, number, number],
        'work-phone-scroll': [0, 100, 390, 600] as [number, number, number, number],
        ...Object.fromEntries(Object.entries(base).map(([id, [x, y, w, h]]) => [id, [x, y - offset, w, h] as [number, number, number, number]])),
    });
    let tree: any;
    act(() => { tree = create(<WorkBoard board={board} desktop={false} actions={dragActions(move)} initialChatId="chat-1" />, measuredNodes(boxes, { 'work-phone-scroll': { scrollTo } })); });
    const host = hostIn(tree.root);
    try {
        act(() => host('work-phone-scroll').props.onContentSizeChange(390, 1100));
        const pan = dragGesture(tree.root, 't-offscreen');
        act(() => pan.handlers.onStart({ absoluteX: 100, absoluteY: 330 }));
        act(() => pan.handlers.onUpdate({ absoluteX: 100, absoluteY: 680 }));
        act(() => { vi.advanceTimersByTime(32 * 15); });
        expect(scrollTo).toHaveBeenCalled();
        expect(offset).toBeGreaterThanOrEqual(240);
        // A late native scroll echo does not rewind the offset the drag owns.
        act(() => host('work-phone-scroll').props.onScroll({ nativeEvent: { contentOffset: { y: 48 } } }));
        expect(host('work-drop-done').props.backgroundColor).toBe('highlight');
        act(() => pan.handlers.onEnd({}, true));
        expect(move).toHaveBeenCalledExactlyOnceWith(moving, 'done');
        const calls = scrollTo.mock.calls.length;
        act(() => { vi.advanceTimersByTime(32 * 5); });
        // Only the one reveal of the dropped task's new place may follow the release.
        expect(scrollTo.mock.calls.length - calls).toBeLessThanOrEqual(1);
    } finally {
        act(() => tree.unmount());
        vi.useRealTimers();
    }
});

it('DND-6: a refused move puts the task back and drops the toast', async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const { dragGesture, measuredNodes } = await import('./work-board-drag.test-support');
    const board = dragBoard([task('t', 'backlog')]);
    let refuse!: (value: boolean) => void;
    const move = vi.fn(() => new Promise<boolean>((resolve) => { refuse = resolve; }));
    const boxes: Record<string, [number, number, number, number]> = {
        'work-board-body': [0, 100, 390, 600], 'work-phone-scroll': [0, 100, 390, 600],
        'work-drop-progress': [0, 120, 390, 56], 'work-drop-backlog': [0, 176, 390, 100], 'work-drop-done': [0, 276, 390, 56],
        'work-row-t': [0, 232, 390, 44],
    };
    let tree: any;
    act(() => { tree = create(<WorkBoard board={board} desktop={false} actions={dragActions(move)} initialChatId="chat-1" />, measuredNodes(() => boxes)); });
    const host = hostIn(tree.root);
    try {
        const pan = dragGesture(tree.root, 't');
        act(() => pan.handlers.onStart({ absoluteX: 100, absoluteY: 240 }));
        act(() => pan.handlers.onUpdate({ absoluteX: 100, absoluteY: 140 }));
        await act(async () => pan.handlers.onEnd({}, true));
        expect(rowOrder(host('work-drop-progress'))).toEqual(['t']);
        expect(hostsIn(tree.root)('work-move-toast')).toHaveLength(1);
        await act(async () => { refuse(false); });
        expect(rowOrder(host('work-drop-backlog'))).toEqual(['t']);
        expect(hostsIn(tree.root)('work-move-toast')).toHaveLength(0);
    } finally { act(() => tree.unmount()); }
});

it('DND-7: moves with the keyboard on the web: Space picks up, arrows choose, Enter drops, Esc cancels', async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const listeners: Record<string, ((event: any) => void)[]> = {};
    const previous = (globalThis as any).document;
    (globalThis as any).document = {
        addEventListener: (type: string, fn: any) => { (listeners[type] ??= []).push(fn); },
        removeEventListener: (type: string, fn: any) => { listeners[type] = (listeners[type] ?? []).filter((entry) => entry !== fn); },
    };
    platform.OS = 'web';
    const key = (name: string) => {
        const event = { key: name, timeStamp: Math.random(), preventDefault: vi.fn() };
        act(() => { for (const fn of [...(listeners.keydown ?? [])]) fn(event); });
        return event;
    };
    const board = dragBoard([task('k', 'backlog')]);
    const move = vi.fn(async () => true);
    let tree: any;
    act(() => { tree = create(<WorkBoard board={board} desktop actions={dragActions(move)} />); });
    const host = hostIn(tree.root);
    const live = () => tree.root.findAll((node: any) => node.props.testID === 'work-drag-live')[0].props.children;
    try {
        const space = () => {
            const event = { key: ' ', timeStamp: Math.random(), preventDefault: vi.fn() };
            act(() => host('work-item-k').props.onKeyDown(event));
            act(() => { for (const fn of [...(listeners.keydown ?? [])]) fn(event); });
            return event;
        };
        expect(space().preventDefault).toHaveBeenCalled();
        expect(live()).toContain('Picked up k');
        key('ArrowDown');
        expect(host('work-column-done').props.backgroundColor).toBe('highlight');
        expect(live()).toBe('Over Done');
        key('Escape');
        expect(live()).toBe('Move cancelled');
        expect(move).not.toHaveBeenCalled();
        // The same Space that picks a row up does not also drop it.
        space();
        expect(live()).toContain('Picked up k');
        key('ArrowUp');
        expect(host('work-column-progress').props.backgroundColor).toBe('highlight');
        await act(async () => { key('Enter'); });
        expect(move).toHaveBeenCalledExactlyOnceWith(board.items[0], 'in-progress');
        expect(live()).toBe('k moved to In progress');
    } finally {
        act(() => tree.unmount());
        platform.OS = 'ios';
        (globalThis as any).document = previous;
    }
});
