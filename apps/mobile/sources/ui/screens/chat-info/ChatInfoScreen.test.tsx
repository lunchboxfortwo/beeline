const catalogLive = vi.hoisted(() => ({ listener: null as null | ((event: any) => void) }));
vi.mock('@/sync/transport/live-connection', () => ({ sharedLiveConnection: () => ({ register: async (_rooms: unknown, listener: (event: any) => void) => { catalogLive.listener = listener; return () => { catalogLive.listener = null; }; } }) }));
vi.mock('@/auth/github-installation-host', () => ({ runHostGitHubInstallationSession: vi.fn() }));
vi.mock('@/auth/github-auth-session', () => ({ githubInstallationRedirectUri: () => 'beeline://github-callback' }));
import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('@/components/buzz/RepositoryMark', () => ({ RepositoryMark: (props: any) => React.createElement('RepositoryMark', props) }));
vi.mock('tamagui', async () => {
    const hosts = (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts();
    const R = await import('react');
    // The shared hosts have no Switch.Thumb; add it here.
    const Switch = Object.assign((props: any) => R.createElement('Switch', props, props.children),
        { Thumb: (props: any) => R.createElement('Switch.Thumb', props) });
    return { ...hosts, Switch };
});
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('@/utils/responsive', () => ({ useIsDesktop: () => false }));
vi.mock('@/buzz/latency-route-hook', () => ({ useLatencyRouteFrame: () => undefined }));
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
vi.mock('expo-router', () => ({ router }));
const panel = vi.hoisted(() => ({ openPlace: vi.fn(), closePanel: vi.fn() }));
vi.mock('@/ui/shell/panel', () => panel);
const operation = vi.hoisted(() => vi.fn());
const infoReads = vi.hoisted(() => vi.fn());
const refresh = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@/sync/transport/monolith-operation', () => ({ monolithPhoneOperation: operation }));
const leave = vi.hoisted(() => vi.fn(async (_title: string, _deletes: boolean, run: (confirm: boolean) => Promise<unknown>) => { await run(false); return true; }));
vi.mock('@/buzz/room-leave', () => ({ leaveRoomWithConfirmation: leave }));
const modal = vi.hoisted(() => ({ confirm: vi.fn(async () => true) }));
vi.mock('@/modal', () => ({ Modal: modal }));
vi.mock('@/buzz/corner-navigation', () => ({ cornerHref: (id: string, parent: string, title: string) => ({ pathname: 'corner', params: { id, parent, title } }) }));
vi.mock('@/components/buzz/RepoList', () => ({ RepoList: (props: any) => React.createElement('RepoList', props) }));
const data = vi.hoisted(() => ({ room: null as any, archived: [] as any[], openCorners: 0, total: 27 }));
vi.mock('@/ui/screens/members/use-room-view', () => ({ useRoomView: () => { infoReads(); return { room: data.room, error: null, refresh, viewerPubkey: 'a', relayUrl: 'https://relay.test' }; } }));
const chatList = vi.hoisted(() => ({ refreshChatList: vi.fn() }));
vi.mock('@/buzz/chat-list-store', () => chatList);
vi.mock('@/ui/screens/people/use-workspace-roster', () => ({ useWorkspaceRoster: () => ({ surface: { workspace: { name: 'Beeline Work' } } }) }));
vi.mock('@/buzz/scheduled-work', () => ({
    useScheduledWork: () => ({ work: null }),
    scheduleTitle: () => '', scheduleTrigger: () => '', subscriptionTitle: () => '', subscriptionWhen: () => '',
}));
const loadArchived = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('@/buzz/use-room-corners', () => ({ useRoomCorners: () => ({ record: { archived: { corners: data.archived, total: data.total }, summary: { cornerCount: data.openCorners } }, loadArchived }) }));

import { ChatInfoScreen } from './ChatInfoScreen';
import { WorkStateMark } from '@/ui/screens/tags/WorkMarks';
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ROOM = '22222222-2222-4222-8222-222222222222';
const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const CORNER = '33333333-3333-4333-8333-333333333333';
const flat = (tree: any) => tree.root.findAll((node: any) => node.type === 'Text').map((node: any) => node.props.children)
    .flat(3).filter((value: unknown) => typeof value === 'string').join('|');
const control = (tree: any, id: string) => tree.root.find((node: any) => typeof node.type === 'string' && node.props.testID === id);
const pressable = (tree: any, testID: string) => tree.root.find((node: any) => node.type === 'ListItem' && node.props.testID === testID);

function render() {
    let tree: any;
    act(() => { tree = create(<ChatInfoScreen roomId={ROOM} close={vi.fn()} />); });
    return tree;
}

beforeEach(() => {
    vi.clearAllMocks();
    operation.mockReset().mockResolvedValue(undefined);
    modal.confirm.mockResolvedValue(true);
    data.openCorners = 0;
    refresh.mockImplementation(async () => {
        const [name, input] = operation.mock.calls.at(-1) ?? [];
        if (name === 'updateRoom') { const { roomId: _roomId, ...changes } = input; data.room = { ...data.room, room: { ...data.room.room, ...changes } }; }
        if (name === 'setRoomRepository') data.room = { ...data.room, repository: input };
        if (name === 'removeRoomRepository') data.room = { ...data.room, repository: undefined };
    });
    data.room = {
        room: { id: ROOM, workspaceId: WORKSPACE, name: 'beeline', visibility: 'public' },
        members: [{ identity: { pubkey: 'a', kind: 'human', name: 'a' }, role: 'owner' }, { identity: { pubkey: 'b', kind: 'agent', name: 'b' }, role: 'member' }],
        viewer: { identity: { kind: 'human', pubkey: 'a' }, permissions: { manage: true, send: true } },
    };
    data.archived = [{ corner: { id: CORNER, name: 'agent-identity-tiles' }, closedAt: undefined }];
});

describe('Chat info', () => {
    it('says public or private, counts members and opens Members', () => {
        const tree = render();
        expect(flat(tree)).toContain('Public · anyone in Beeline Work can join · 2 members');
        act(() => { pressable(tree, 'chat-members').props.onPress(); });
        expect(panel.openPlace).toHaveBeenCalledWith({ kind: 'members', roomId: ROOM }, false);
    });

    it('lets a workspace admin switch the chat between Public and Private from a Visibility row', async () => {
        const tree = render();
        expect(control(tree, 'chat-visibility').props['aria-label']).toBe('Visibility');
        expect(flat(tree)).toContain('Visibility|Public');
        act(() => pressable(tree, 'chat-visibility').props.onPress());
        expect(pressable(tree, 'visibility-public').props['aria-checked']).toBe(true);
        expect(flat(tree)).toContain('Existing members keep their access.');
        await act(async () => pressable(tree, 'visibility-invite-only').props.onPress());
        expect(operation).toHaveBeenLastCalledWith('updateRoom', { roomId: ROOM, visibility: 'invite-only' });
        expect(refresh).toHaveBeenCalled();
        expect(chatList.refreshChatList).toHaveBeenCalledWith({ relayUrl: 'https://relay.test', viewerPubkey: 'a', workspaceId: WORKSPACE });
        act(() => tree.update(<ChatInfoScreen roomId={ROOM} close={vi.fn()} />));
        expect(flat(tree)).toContain('Visibility|Private');
        expect(flat(tree)).toContain('Private · 2 members');
    });

    it('shows Visibility read-only to people who cannot manage the workspace, and not on threads', () => {
        data.room.viewer.permissions.manage = false;
        data.room.room.visibility = 'invite-only';
        const tree = render();
        expect(flat(tree)).toContain('Visibility|Private');
        expect(tree.root.findAll((node: any) => node.type === 'ListItem' && node.props.testID === 'chat-visibility')).toHaveLength(0);
        act(() => tree.unmount());
        data.room.viewer.permissions.manage = true;
        data.room.room.parentId = CORNER;
        const thread = render();
        expect(flat(thread)).not.toContain('Visibility');
        expect(flat(thread)).not.toContain('Leave chat');
    });

    it('keeps all 25 reviewers in the sheet scroll body and selects the last agent or None', async () => {
        data.room.repository = { name: 'owner/repo' };
        data.room.members = Array.from({ length: 25 }, (_, index) => ({
            identity: { pubkey: `agent-${index}`, kind: 'agent', name: `Agent ${index}`, handle: `agent${index}`, face: 'fox' }, role: 'member',
        }));
        data.room.room.reviewerAgentId = 'agent-0';
        const tree = render();
        act(() => pressable(tree, 'chat-reviewer').props.onPress());
        const scroll = tree.root.find((node: any) => node.type === 'ScrollView' && node.props.testID === 'sheet-reviewer-scroll');
        const rows = scroll.findAll((node: any) => node.type === 'ListItem');
        expect(rows).toHaveLength(26);
        expect(rows[0].props.testID).toBe('reviewer-none');
        expect(rows[1].props['aria-checked']).toBe(true);
        expect(rows[25].props['aria-label']).toBe('Agent 24, @agent24');
        expect(rows.every((row: any) => row.props.minHeight >= 44)).toBe(true);
        expect(flat(tree)).toContain('Agent 24');
        await act(async () => rows[25].props.onPress());
        expect(operation).toHaveBeenLastCalledWith('updateRoom', { roomId: ROOM, reviewerAgentId: 'agent-24' });
        expect(refresh).toHaveBeenCalled();
        act(() => pressable(tree, 'chat-reviewer').props.onPress());
        await act(async () => pressable(tree, 'reviewer-none').props.onPress());
        expect(operation).toHaveBeenLastCalledWith('updateRoom', { roomId: ROOM, reviewerAgentId: null });
        act(() => tree.unmount());
    });

    it('renames a chat from Chat info with the existing update operation', async () => {
        const tree = render();
        act(() => pressable(tree, 'chat-name').props.onPress());
        act(() => control(tree, 'chat-name-input').props.onChangeText('new room'));
        await act(async () => control(tree, 'chat-name-save').props.onPress());
        expect(operation).toHaveBeenCalledWith('updateRoom', { roomId: ROOM, name: 'new-room' });
        expect(refresh).toHaveBeenCalled();
        expect(flat(tree)).toContain('#new-room');
        expect(tree.root.findAll((node: any) => node.props.testID === 'chat-name-input')).toHaveLength(0);
    });

    it('links a repository from Chat info with the existing repository operation', async () => {
        operation.mockResolvedValueOnce({ installations: [], repositories: [{ id: 9, fullName: 'owner/repo', installationId: 77, defaultBranch: 'develop', private: true }] });
        const tree = render();
        await act(async () => pressable(tree, 'chat-repository').props.onPress());
        expect(operation).toHaveBeenCalledWith('listGitHubRepositories', { refresh: true, includeAccount: true });
        expect(operation).toHaveBeenCalledWith('listGitHubRepositories', { refresh: false, includeAccount: true });
        const list = tree.root.findByType('RepoList');
        expect(tree.root.findAllByProps({ testID: 'chat-repository-pill' })).toHaveLength(0);
        expect(tree.root.findAllByProps({ testID: 'chat-repository-none' })).toHaveLength(0);
        act(() => list.props.onSelect(list.props.getCandidate(list.props.candidates[0])));
        expect(control(tree, 'chat-repository-pill')).toBeDefined();
        await act(async () => control(tree, 'chat-repository-save').props.onPress());
        expect(operation).toHaveBeenCalledWith('setRoomRepository', {
            roomId: ROOM, key: 'github:9', name: 'owner/repo', remote: 'git://github.com/owner/repo', targetBranch: 'develop', githubInstallationId: 77,
        });
        expect(refresh).toHaveBeenCalled();
        expect(flat(tree)).toContain('owner/repo');
    });

    it('keeps the full multi-page repository catalog available through selection and Save', async () => {
        const repositories = Array.from({ length: 237 }, (_, index) => ({
            id: index + 1, fullName: `owner/repo-${index}`, installationId: 77, defaultBranch: 'main',
        }));
        operation.mockResolvedValue({ repositories });
        const tree = render();
        await act(async () => pressable(tree, 'chat-repository').props.onPress());
        const list = tree.root.findByType('RepoList');
        expect(list.props.candidates).toBe(repositories);
        act(() => list.props.onSelect(list.props.getCandidate(list.props.candidates[236])));
        await act(async () => control(tree, 'chat-repository-save').props.onPress());
        expect(operation).toHaveBeenCalledWith('setRoomRepository', expect.objectContaining({
            key: 'github:237', name: 'owner/repo-236',
        }));
        act(() => tree.unmount());
    });

    it.each([1, 1000])('CHAT-REPO-1: opens and selects without rerendering Chat info or mapping %i repositories', async (count) => {
        let resolve!: (result: unknown) => void;
        operation.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
        const tree = render();
        infoReads.mockClear();
        act(() => pressable(tree, 'chat-repository').props.onPress());
        expect(tree.root.findAllByType('HullModal')[0].props.visible).toBe(true);
        expect(infoReads).not.toHaveBeenCalled();
        expect(tree.root.findByType('RepoList').props.loading).toBe(true);
        const nameRead = vi.fn(() => 'owner/repo');
        const repositories = Array.from({ length: count }, (_, index) => ({
            id: index + 9, get fullName() { return nameRead(); }, installationId: 77, defaultBranch: 'main',
        }));
        await act(async () => resolve({ repositories }));
        // The list owns individual row conversion; loading a response must not
        // visit every repository before the picker can draw its first window.
        expect(nameRead).not.toHaveBeenCalled();
        const list = tree.root.findByType('RepoList');
        act(() => list.props.onSelect(list.props.getCandidate(list.props.candidates[0])));
        expect(infoReads).not.toHaveBeenCalled();
        act(() => tree.root.findAllByType('Button').find((node: any) => node.props['aria-label'] === 'Cancel').props.onPress());
        expect(tree.root.findAllByType('HullModal')[0].props.visible).toBe(false);
        expect(infoReads).not.toHaveBeenCalled();
    });

    it.each(['success', 'failure'] as const)('shows the stored catalog while refreshing on each opening, then handles GitHub %s', async outcome => {
        const cached = { repositories: [{ id: 1373962491, fullName: 'bananaman614305/milo', installationId: 77, defaultBranch: 'main' }] };
        const fresh = { repositories: [{ ...cached.repositories[0], fullName: 'bananaman614305/grunt' }] };
        let resolve!: (value: typeof fresh) => void;
        let reject!: (error: Error) => void;
        operation.mockImplementation((_name, input) => input.refresh
            ? new Promise((yes, no) => { resolve = yes; reject = no; }) : Promise.resolve(cached));
        const tree = render();
        infoReads.mockClear();
        await act(async () => pressable(tree, 'chat-repository').props.onPress());
        expect(tree.root.findByType('RepoList').props.candidates).toEqual(cached.repositories);
        expect(tree.root.findByType('RepoList').props.loading).toBe(true);
        await act(async () => { if (outcome === 'success') resolve(fresh); else reject(new Error('GitHub unavailable')); });
        expect(tree.root.findByType('RepoList').props.candidates).toEqual(outcome === 'success' ? fresh.repositories : cached.repositories);
        expect(flat(tree)).not.toContain('Could not load repos');
        expect(infoReads).not.toHaveBeenCalled();
        act(() => tree.root.findAllByType('Button').find((node: any) => node.props['aria-label'] === 'Cancel').props.onPress());
        await act(async () => pressable(tree, 'chat-repository').props.onPress());
        expect(operation.mock.calls.filter(([, input]) => input.refresh === true)).toHaveLength(2);
        await act(async () => resolve(fresh));
        act(() => tree.unmount());
    });

    it('accepts a committed helper catalog without allowing an older refresh response to replace it', async () => {
        let staleRefresh!: (value: unknown) => void;
        const stored = { repositories: [{ id: 1, fullName: 'person/one', installationId: 77, defaultBranch: 'main' }] };
        const complete = { repositories: Array.from({ length: 237 }, (_, index) => ({ id: index + 1, fullName: `owner-${index % 3}/repo-${index}`, defaultBranch: 'main' })) };
        operation.mockImplementation((_name, input) => input.refresh
            ? new Promise(resolve => { staleRefresh = resolve; }) : Promise.resolve(stored));
        const tree = render();
        await act(async () => pressable(tree, 'chat-repository').props.onPress());
        operation.mockImplementation((_name, input) => input.refresh ? Promise.resolve(stored) : Promise.resolve(complete));
        await act(async () => catalogLive.listener?.({ monolithLive: { type: 'resource-change', resource: 'workbench' } }));
        expect(tree.root.findByType('RepoList').props.candidates).toHaveLength(237);
        await act(async () => staleRefresh(stored));
        expect(tree.root.findByType('RepoList').props.candidates).toHaveLength(237);
        act(() => tree.unmount());
    });

    it('keeps a fast fresh picker result when the stored catalog arrives later', async () => {
        let cached!: (value: unknown) => void;
        const repositories = [{ id: 1373962491, fullName: 'bananaman614305/grunt', installationId: 77, defaultBranch: 'main' }];
        operation.mockImplementation((_name, input) => input.refresh
            ? Promise.resolve({ repositories }) : new Promise(resolve => { cached = resolve; }));
        const tree = render();
        await act(async () => pressable(tree, 'chat-repository').props.onPress());
        expect(tree.root.findByType('RepoList').props.candidates).toEqual(repositories);
        await act(async () => cached({ repositories: [{ ...repositories[0], fullName: 'bananaman614305/milo' }] }));
        expect(tree.root.findByType('RepoList').props.candidates).toEqual(repositories);
        act(() => tree.unmount());
    });

    it.each([
        ['human', true, true, true],
        ['human', false, false, false],
        ['agent', true, false, true],
    ] as const)('keeps existing edit permissions for %s with manage=%s', (kind, manage, rename, repository) => {
        data.room.viewer = { ...data.room.viewer, identity: { kind }, permissions: { manage, send: true } };
        const tree = render();
        expect(typeof control(tree, 'chat-name').props.onPress === 'function').toBe(rename);
        expect(typeof control(tree, 'chat-repository').props.onPress === 'function').toBe(repository);
    });

    it('validates a name and preserves the editor on a refused rename', async () => {
        const tree = render();
        act(() => pressable(tree, 'chat-name').props.onPress());
        act(() => control(tree, 'chat-name-input').props.onChangeText('Invalid!'));
        expect(control(tree, 'chat-name-save').props.disabled).toBe(true);
        await act(async () => control(tree, 'chat-name-save').props.onPress());
        expect(operation).not.toHaveBeenCalled();
        act(() => control(tree, 'chat-name-input').props.onChangeText('new-name'));
        operation.mockRejectedValueOnce(Object.assign(new Error('You no longer manage this Workspace.'), { status: 403 }));
        await act(async () => control(tree, 'chat-name-save').props.onPress());
        expect(flat(tree)).toContain('You no longer manage this Workspace.');
        expect(control(tree, 'chat-name-input').props.value).toBe('new-name');
        expect(refresh).not.toHaveBeenCalled();
    });

    it('does not replace a repository with open threads when the existing confirmation is declined', async () => {
        data.room.repository = { key: 'github:8', name: 'owner/old', remote: 'git://github.com/owner/old', targetBranch: 'main' };
        data.openCorners = 2;
        modal.confirm.mockResolvedValueOnce(false);
        operation.mockResolvedValueOnce({ installations: [], repositories: [{ id: 9, fullName: 'owner/new', installationId: 77, defaultBranch: 'main' }] });
        const tree = render();
        await act(async () => pressable(tree, 'chat-repository').props.onPress());
        const list = tree.root.findByType('RepoList');
        act(() => list.props.onSelect(list.props.getCandidate(list.props.candidates[0])));
        await act(async () => control(tree, 'chat-repository-save').props.onPress());
        expect(modal.confirm).toHaveBeenCalledWith('Change chat repo?', expect.stringContaining('owner/old'), expect.objectContaining({ confirmText: 'Change anyway' }));
        expect(operation.mock.calls.map(call => call[0])).toEqual(['listGitHubRepositories', 'listGitHubRepositories']);
        expect(refresh).not.toHaveBeenCalled();
    });

    it('unlinks the current repository after confirmation using the existing remove operation', async () => {
        data.room.repository = { key: 'github:8', name: 'owner/old', remote: 'git://github.com/owner/old', targetBranch: 'main' };
        operation.mockResolvedValueOnce({ installations: [], repositories: [] });
        const tree = render();
        await act(async () => pressable(tree, 'chat-repository').props.onPress());
        expect(control(tree, 'chat-repository-save').props.disabled).toBe(true);
        expect(flat(tree)).toContain('owner/old');
        act(() => control(tree, 'chat-repository-clear').props.onPress());
        expect(tree.root.findAllByProps({ testID: 'chat-repository-pill' })).toHaveLength(0);
        expect(control(tree, 'chat-repository-save').props.disabled).toBe(false);
        expect(operation.mock.calls.map(call => call[0])).toEqual(['listGitHubRepositories', 'listGitHubRepositories']);
        await act(async () => control(tree, 'chat-repository-save').props.onPress());
        expect(modal.confirm).toHaveBeenCalledWith('Unlink owner/old?', expect.stringContaining('chat-only'), expect.objectContaining({ destructive: true }));
        expect(operation).toHaveBeenCalledWith('removeRoomRepository', { roomId: ROOM });
        expect(refresh).toHaveBeenCalled();
    });

    it('does not write if edit permission disappears while the repository picker is open', async () => {
        operation.mockResolvedValueOnce({ installations: [], repositories: [{ id: 9, fullName: 'owner/new', installationId: 77, defaultBranch: 'main' }] });
        const tree = render();
        await act(async () => pressable(tree, 'chat-repository').props.onPress());
        const list = tree.root.findByType('RepoList');
        act(() => list.props.onSelect(list.props.getCandidate(list.props.candidates[0])));
        data.room.viewer.permissions.manage = false;
        act(() => tree.update(<ChatInfoScreen roomId={ROOM} close={vi.fn()} />));
        expect(tree.root.findAllByType('HullModal')[0].props.visible).toBe(false);
        expect(tree.root.findAll((node: any) => typeof node.type === 'string' && node.props.testID === 'chat-repository-save')).toHaveLength(0);
        expect(operation.mock.calls.map(call => call[0])).toEqual(['listGitHubRepositories', 'listGitHubRepositories']);
    });

    it('lists finished threads (read on open) and opens one', () => {
        const tree = render();
        expect(loadArchived).toHaveBeenCalledWith(false);
        expect(flat(tree)).toContain('Finished threads · 27');
        act(() => { pressable(tree, `finished-${CORNER}`).props.onPress(); });
        expect(router.push).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({ id: CORNER, parent: ROOM }) }));
    });

    it.each([
        { homepageIcon: 'https://example.com/v1/repository-icons/thread' },
        {},
    ])('uses the done thread glyph in finished rows with %j', (images) => {
        data.archived[0].corner = { ...data.archived[0].corner, ...images };
        data.room.room.homepageIcon = 'https://example.com/v1/repository-icons/chat';
        const tree = render();
        const row = pressable(tree, `finished-${CORNER}`);
        expect(row.findByType(WorkStateMark).props.state).toBe('done');
        expect(row.findAll((node: any) => node.type === 'RepositoryMark')).toHaveLength(0);
        expect(tree.root.findByType('RepositoryMark').props).toEqual({ homepageIconUrl: data.room.room.homepageIcon, size: 36 });
    });

    it("leaves with today's confirmation and returns to Chats", async () => {
        const tree = render();
        await act(async () => { await pressable(tree, 'leave-chat').props.onPress(); });
        expect(leave).toHaveBeenCalledTimes(1);
        expect(operation).toHaveBeenCalledWith('leaveRoom', { roomId: ROOM });
        expect(router.replace).toHaveBeenCalledWith({ pathname: '/beeline/channels', params: { communityId: WORKSPACE } });
    });

    it('deletes only with manage authority, after confirming', async () => {
        let tree = render();
        await act(async () => { await pressable(tree, 'delete-chat').props.onPress(); });
        expect(modal.confirm).toHaveBeenCalledTimes(1);
        expect(operation).toHaveBeenCalledWith('deleteRoom', { roomId: ROOM });
        data.room = { ...data.room, viewer: { permissions: { manage: false, send: true } } };
        tree = render();
        expect(tree.root.findAll((node: any) => node.type === 'ListItem' && node.props.testID === 'delete-chat')).toHaveLength(0);
    });

    it('has no Workflows section', () => {
        expect(flat(render())).not.toMatch(/Workflows/);
    });
});
