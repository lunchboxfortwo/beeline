import React from 'react';
import { ROOM_VIEW_MEMBER_LIMIT, type RoomViewMember } from '@beeline/api-contract/phone';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ useWindowDimensions: () => ({ height: 844, width: 390 }) }));
vi.mock('tamagui', async () => {
    const hosts = (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts();
    const R = await import('react');
    // The shared hosts have no Checkbox.Indicator; add it here.
    const Checkbox = Object.assign((props: any) => R.createElement('Checkbox', props, props.children),
        { Indicator: (props: any) => R.createElement('Checkbox.Indicator', props, props.children) });
    return { ...hosts, Checkbox };
});
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('@/components/buzz/IdentityMark', () => ({ IdentityMark: (props: Record<string, unknown>) => React.createElement('IdentityMark', props) }));
const operation = vi.hoisted(() => vi.fn());
vi.mock('@/sync/transport/monolith-operation', () => ({ monolithPhoneOperation: operation }));

import { AddChatMembersSheet } from './AddChatMembersSheet';

const ROOM = '22222222-2222-4222-8222-222222222222';
const row = (id: string, handle: string) => ({
    identity: { pubkey: id, kind: 'agent', name: handle, handle }, role: 'member',
});
const room = { room: { id: ROOM }, members: [], watchFilters: [] } as unknown as React.ComponentProps<typeof AddChatMembersSheet>['room'];
const roster = (fields: Record<string, unknown> = {}) => ({
    surface: { workspace: { name: 'Beeline Work' } },
    agents: [], people: [], ...fields,
}) as unknown as React.ComponentProps<typeof AddChatMembersSheet>['roster'];
const text = (tree: any) => tree.root.findAll((node: any) => node.type === 'Text').map((node: any) => node.props.children);
const primary = (tree: any) => tree.root.find((node: any) => node.type === 'Button' && node.props.testID === 'add-agents-confirm');

function render(candidates: ReturnType<typeof row>[], onAdded = vi.fn(), close = vi.fn()) {
    let tree: any;
    act(() => {
        tree = create(<AddChatMembersSheet kind="agents" close={close} room={room} roomTag="#beeline" roster={roster({ agents: candidates })} onAdded={onAdded} />);
    });
    return tree;
}

beforeEach(() => { operation.mockReset(); });

describe('Agents + in a chat', () => {
    it('lists only the candidates, ticks them, and adds them in one addRoomMember', async () => {
        const onAdded = vi.fn();
        const close = vi.fn();
        operation.mockResolvedValueOnce({ joined: true });
        const tree = render([row('a'.repeat(64), 'beebee'), row('b'.repeat(64), 'luna')], onAdded, close);
        expect(text(tree)).toContain('Agents in Beeline Work that are not in #beeline yet.');
        expect(primary(tree).props.disabled).toBe(true);
        expect(primary(tree).props['aria-label']).toBe('Choose agents to add');
        await act(async () => { tree.root.find((node: any) => node.props.testID === `pick-${'a'.repeat(64)}` && node.type === 'ListItem').props.onPress(); });
        await act(async () => { tree.root.find((node: any) => node.props.testID === `pick-${'b'.repeat(64)}` && node.type === 'ListItem').props.onPress(); });
        expect(primary(tree).props['aria-label']).toBe('Add 2 agents');
        await act(async () => { await primary(tree).props.onPress(); });
        expect(operation).toHaveBeenCalledTimes(1);
        expect(operation).toHaveBeenCalledWith('addRoomMember', { roomId: ROOM, memberIds: ['a'.repeat(64), 'b'.repeat(64)], includeRoomView: true });
        expect(onAdded).toHaveBeenCalledTimes(1);
        expect(close).toHaveBeenCalledTimes(1);
    });

    it('dismisses immediately while the single write is pending, then uses its Room answer', async () => {
        let finish!: (result: unknown) => void;
        operation.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
        const close = vi.fn();
        const onAdded = vi.fn();
        const tree = render([row('a'.repeat(64), 'beebee')], onAdded, close);
        act(() => tree.root.findByType('ListItem').props.onPress());
        const started = performance.now();
        act(() => primary(tree).props.onPress());
        expect(tree.root.findAllByType('HullModal')).toHaveLength(0);
        expect(close).not.toHaveBeenCalled();
        const interactionMs = performance.now() - started;
        expect(interactionMs).toBeLessThan(150);
        expect(onAdded).not.toHaveBeenCalled();
        expect(operation).toHaveBeenCalledTimes(1);
        const roomView = { room: { id: ROOM }, members: [] };
        await act(async () => finish({ joined: true, roomView }));
        expect(onAdded).toHaveBeenCalledWith(roomView);
        expect(close).toHaveBeenCalledTimes(1);
    });

    it('restores the selection and existing error after a refused add', async () => {
        let refuse!: (reason: Error) => void;
        operation.mockImplementation(() => new Promise((_resolve, reject) => { refuse = reject; }));
        const close = vi.fn();
        const onAdded = vi.fn();
        const tree = render([row('a'.repeat(64), 'beebee')], onAdded, close);
        act(() => tree.root.findByType('ListItem').props.onPress());
        act(() => primary(tree).props.onPress());
        expect(tree.root.findAllByType('HullModal')).toHaveLength(0);
        await act(async () => refuse(new Error('workspace membership required')));
        expect(tree.root.findByType('HullModal').props.visible).toBe(true);
        expect(tree.root.findByType('ListItem').props['aria-checked']).toBe(true);
        expect(text(tree)).toContain('workspace membership required');
        expect(onAdded).not.toHaveBeenCalled();
        expect(close).not.toHaveBeenCalled();
    });

    it('puts a long candidate list inside the bounded Astryx sheet scroll view', () => {
        const tree = render(Array.from({ length: 60 }, (_, i) => row(String(i), `agent-${i}`)));
        const scroll = tree.root.findByType('ScrollView');
        expect(scroll.props.flexShrink).toBe(1);
        expect(scroll.props.minHeight).toBe(0);
        expect(scroll.props.nestedScrollEnabled).toBe(true);
        expect(scroll.findAllByType('ListItem')).toHaveLength(60);
        expect(scroll.findAllByType('Button')).toHaveLength(0);
        expect(primary(tree).props.disabled).toBe(true);
    });

    it('says so and points to People when every agent is already in', () => {
        const tree = render([]);
        expect(text(tree)).toContain('Add agents');
        expect(text(tree)).not.toContain('Agents in Beeline Work that are not in #beeline yet.');
        expect(text(tree)).toContain('Every Beeline Work agent is already in #beeline. To invite an outside agent or create one, use People.');
        expect(tree.root.findAll((node: any) => node.props.testID === 'add-agents-confirm')).toHaveLength(0);
    });

});

describe('People + in a chat', () => {
    const person = (id: string, handle: string): RoomViewMember => ({
        identity: { pubkey: id, kind: 'human', name: handle, handle }, role: 'member',
    });
    const fullDisplay = Array.from({ length: ROOM_VIEW_MEMBER_LIMIT }, (_, i) =>
        person(i.toString(16).padStart(64, '0'), `member-${i}`));
    const beyondDisplay = person('f'.repeat(64), 'jules');
    const newcomer = person('e'.repeat(64), 'kai');

    it('excludes a chat member beyond the room view cap when another workspace page is loaded', async () => {
        const cappedRoom = {
            ...room,
            members: fullDisplay,
            watchFilters: [
                { kinds: [0, 9], '#h': [ROOM] },
                { kinds: [0], authors: [...fullDisplay, beyondDisplay].map(({ identity }) => identity.pubkey) },
            ],
        };
        const loadMore = vi.fn();
        const sheet = (loadedMore: boolean) => <AddChatMembersSheet kind="people" close={vi.fn()} room={cappedRoom}
            roomTag="#beeline" roster={roster({
                people: loadedMore ? [fullDisplay[0], beyondDisplay, newcomer] : [fullDisplay[0]],
                morePeople: !loadedMore,
                loadMore,
            })} onAdded={vi.fn()} />;
        let tree: any;
        act(() => { tree = create(sheet(false)); });
        const more = tree.root.find((node: any) => node.type === 'Button' && node.props['aria-label'] === 'Show more people');
        await act(async () => more.props.onPress());
        expect(loadMore).toHaveBeenCalledWith('human');
        act(() => tree.update(sheet(true)));
        expect(tree.root.findAllByType('ListItem').map((node: any) => node.props.testID)).toEqual([`pick-${newcomer.identity.pubkey}`]);
    });

    it('waits for a complete roster when a cached room view omits the identity watch', () => {
        let tree: any;
        act(() => {
            tree = create(<AddChatMembersSheet kind="people" close={vi.fn()} room={{ ...room, members: fullDisplay }}
                roomTag="#beeline" roster={roster({ people: [beyondDisplay] })} onAdded={vi.fn()} />);
        });
        expect(tree.root.findAllByType('ListItem')).toHaveLength(0);
        expect(text(tree)).toContain('The full chat member list is needed to add members.');
    });

    it('refreshes the picker and clears the selection when the server adds nobody', async () => {
        const close = vi.fn();
        const onAdded = vi.fn();
        const roomView = { ...room, members: [newcomer] };
        operation.mockResolvedValueOnce({ joined: false, joinedIds: [], roomView });
        let tree: any;
        act(() => {
            tree = create(<AddChatMembersSheet kind="people" close={close} room={room}
                roomTag="#beeline" roster={roster({ people: [newcomer] })} onAdded={onAdded} />);
        });
        expect(text(tree)).toContain('People in Beeline Work that are not in #beeline yet.');
        const confirm = () => tree.root.find((node: any) => node.type === 'Button' && node.props.testID === 'add-people-confirm');
        act(() => tree.root.findByType('ListItem').props.onPress());
        await act(async () => confirm().props.onPress());
        expect(onAdded).toHaveBeenCalledWith(roomView);
        expect(close).not.toHaveBeenCalled();
        expect(tree.root.findByType('HullModal').props.visible).toBe(true);
        expect(confirm().props.disabled).toBe(true);
        expect(text(tree)).toContain('The selected people are already in #beeline.');
    });

    it('offers another roster page before showing the empty state', async () => {
        const loadMore = vi.fn();
        let tree: any;
        const sheet = (morePeople: boolean) => <AddChatMembersSheet kind="people" close={vi.fn()} room={room}
            roomTag="#beeline" roster={roster({ morePeople, loadMore })} onAdded={vi.fn()} />;
        act(() => { tree = create(sheet(true)); });
        expect(text(tree)).toContain('People in Beeline Work that are not in #beeline yet.');
        expect(text(tree).join(' ')).not.toContain('Every Beeline Work person');
        const more = tree.root.find((node: any) => node.type === 'Button' && node.props['aria-label'] === 'Show more people');
        await act(async () => more.props.onPress());
        expect(loadMore).toHaveBeenCalledWith('human');
        act(() => tree.update(sheet(false)));
        expect(text(tree)).toContain('Add people');
        expect(text(tree)).not.toContain('People in Beeline Work that are not in #beeline yet.');
        expect(text(tree)).toContain('Every Beeline Work person is already in #beeline. To invite someone new to the workspace, use the People tab.');
        expect(tree.root.findAll((node: any) => node.props.testID === 'add-people-confirm')).toHaveLength(0);
    });
});
