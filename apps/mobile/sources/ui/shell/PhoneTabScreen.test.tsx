import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('tamagui', () => ({ YStack: (props: any) => React.createElement('YStack', props, props.children) }));
vi.mock('@/buzz/work-board-store', () => ({ useWorkBoardNeedsYouCount: () => 2 }));
vi.mock('@/buzz/use-active-community', () => ({ useActiveCommunityId: () => 'w1' }));
vi.mock('./TabBar', () => ({ TabBar: (props: any) => React.createElement('TabBar', props) }));

import { PhoneTabScreen, SharedTabBarHeight, SharedTabHeaderHeight, SharedTabHeaderStandIn } from './PhoneTabScreen';

beforeEach(() => { (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; });

const Body = () => null;

function screen(name: string) {
    let tree: any;
    act(() => { tree = create(<PhoneTabScreen route={{ name }}><Body /></PhoneTabScreen>); });
    return tree.root;
}

// A bar shared under the whole stack disappeared only after a pushed chat's
// first frame, so the chat laid out above it and its composer then dropped by
// one bar height. Each screen now carries the bar its own route draws.
it('draws no bar under a chat or thread screen, whatever else is on the stack', () => {
    const chat = screen('beeline/chat/[channelId]');
    expect(chat.findAllByType('TabBar' as any)).toHaveLength(0);
    expect(chat.findAllByType(Body)).toHaveLength(1);
});

it('draws the lit bar under a place screen', () => {
    expect(screen('beeline/channels').findByType('TabBar' as any).props).toMatchObject({ active: 'chats', tagsCount: 2 });
    expect(screen('beeline/tray').findByType('TabBar' as any).props.active).toBe('tags');
});

it('reserves the shared header and bar only on tab roots', () => {
    const shared = (name: string) => {
        let tree: any;
        act(() => {
            tree = create(
                <SharedTabBarHeight.Provider value={64}>
                    <SharedTabHeaderHeight.Provider value={77}>
                        <PhoneTabScreen route={{ name }}><Body /></PhoneTabScreen>
                    </SharedTabHeaderHeight.Provider>
                </SharedTabBarHeight.Provider>,
            );
        });
        return tree.root;
    };
    for (const name of ['index', 'beeline/channels', 'beeline/tray', 'beeline/people', 'beeline/settings/index']) {
        const root = shared(name);
        expect(root.findAllByType('TabBar' as any)).toHaveLength(0);
        expect(root.findAllByType('YStack' as any)[0].children.map((node: any) =>
            node.type === Body ? Body : node.props.height,
        )).toEqual([77, Body, 64]);
    }
    expect(shared('beeline/members').findByType('TabBar' as any).props.active).toBe('chats');
    expect(shared('beeline/chat/[channelId]').findAllByType('TabBar' as any)).toHaveLength(0);
    for (const name of ['beeline/members', 'beeline/chat/[channelId]']) {
        expect(shared(name).findAll((node: any) => node.type === 'YStack' && node.props.height !== undefined)).toHaveLength(0);
    }
});


it('keeps a Room scene out of the workspace tab chrome subscriptions', () => {
    let renders = 0;
    const route = { get name() { renders += 1; return 'beeline/chat/[channelId]'; } };
    const MemoScreen = React.memo(PhoneTabScreen);
    const scene = <MemoScreen route={route}><Body /></MemoScreen>;
    const shell = (height: number) => (
        <SharedTabBarHeight.Provider value={height}>
            <SharedTabHeaderHeight.Provider value={height}>
                <SharedTabHeaderStandIn.Provider value={<Body />}>{scene}</SharedTabHeaderStandIn.Provider>
            </SharedTabHeaderHeight.Provider>
        </SharedTabBarHeight.Provider>
    );
    let tree: any;
    try {
        act(() => { tree = create(shell(42)); });
        expect(renders).toBe(1);
        act(() => tree.update(shell(80)));
        expect(renders).toBe(1);
    } finally {
        if (tree) act(() => tree.unmount());
    }
});
