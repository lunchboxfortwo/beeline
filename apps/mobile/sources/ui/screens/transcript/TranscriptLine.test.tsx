import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ OS: 'android' }));
vi.mock('react-native', () => ({ Platform: platform, Pressable: 'Pressable' }));
vi.mock('react-native-gesture-handler', () => ({ GestureHandlerRootView: 'GestureHandlerRootView' }));
vi.mock('@/components/buzz/IndexRow', async () => {
    const { ContentTarget: NativeTarget } = await import('@/components/buzz/ContentTarget');
    const { ContentTarget: WebTarget } = await import('@/components/buzz/ContentTarget.web');
    return {
        ContentTarget: (props: React.ComponentProps<typeof NativeTarget>) =>
            React.createElement(platform.OS === 'web' ? WebTarget : NativeTarget, props),
    };
});
vi.mock('tamagui', async () => (await import('./grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('./grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('@/components/buzz/IdentityMark', () => ({ IdentityMark: (props: any) => React.createElement('IdentityMark', props) }));

import { TranscriptLine } from './TranscriptLine';

function render(node: React.ReactElement) {
    let tree: any;
    act(() => { tree = create(node); });
    return tree;
}

describe('TranscriptLine', () => {
    it('uses a web press responder so a normal click on the self byline only opens its profile', () => {
        platform.OS = 'web';
        const open = vi.fn();
        const actions = vi.fn();
        const tree = render(<TranscriptLine sender={{ name: 'Play Review', stamp: '20:59', isViewer: true, onOpenProfile: open, onLongPress: actions }} />);
        try {
            const target = tree.root.findByType('Pressable');
            expect(target.props.accessibilityLabel).toBe('Open Play Review profile');
            act(() => target.props.onPress());
            expect(open).toHaveBeenCalledOnce();
            expect(actions).not.toHaveBeenCalled();
            act(() => target.props.onLongPress());
            expect(actions).toHaveBeenCalledOnce();
            expect(open).toHaveBeenCalledOnce();
        } finally {
            platform.OS = 'android';
            act(() => tree.unmount());
        }
    });

    it('opens a sender group with a 28 px face in a 44 px tap target, the name and the time', () => {
        const open = vi.fn();
        const tree = render(
            <TranscriptLine sender={{ name: 'Alan', stamp: '10:15', mark: { seed: 'alan', kind: 'agent' }, onOpenProfile: open }}>
                <React.Fragment>body</React.Fragment>
            </TranscriptLine>,
        );
        const target = tree.root.findByProps({ testID: 'chat-byline-profile' });
        expect(target.props.width).toBe(44);
        expect(target.props.minHeight).toBe(44);
        expect(target.props['aria-label']).toBe('Open Alan profile');
        const markProps = tree.root.findByProps({ testID: 'chat-byline-mark' }).props;
        expect(markProps).toEqual(expect.objectContaining({ kind: 'agent', seed: 'alan', size: 28 }));
        expect(markProps.alive).toBeUndefined();
        expect(tree.root.findByProps({ testID: 'chat-byline-name' }).props.children).toBe('Alan');
        const stamp = tree.root.findByProps({ testID: 'chat-byline-stamp' });
        expect(stamp.props.children).toBe('10:15');
        expect(stamp.props.v).toBe('meta');
        act(() => target.props.onPress());
        expect(open).toHaveBeenCalledTimes(1);
    });

    it('exposes the existing self profile action to VoiceOver as a button', () => {
        platform.OS = 'ios';
        const open = vi.fn();
        const tree = render(<TranscriptLine sender={{ name: 'Play Review', stamp: '20:59',
            mark: { seed: 'review', kind: 'human' }, isViewer: true, onOpenProfile: open }} />);
        try {
            const button = tree.root.find((node: any) =>
                node.type === 'YStack' && node.props.testID === 'chat-byline-profile');
            expect(button.props).toMatchObject({
                accessible: true, accessibilityRole: 'button', accessibilityLabel: 'Open Play Review profile',
                width: 44, minHeight: 44,
            });
            act(() => button.props.onPress());
            expect(open).toHaveBeenCalledOnce();
        } finally {
            platform.OS = 'android';
            act(() => tree.unmount());
        }
    });

    it('sets a follow-up in the same column with no face and no name', () => {
        const tree = render(<TranscriptLine><React.Fragment>more</React.Fragment></TranscriptLine>);
        expect(tree.root.findAllByProps({ testID: 'chat-byline-mark' })).toHaveLength(0);
        expect(tree.root.findAllByProps({ testID: 'chat-byline-name' })).toHaveLength(0);
        expect(tree.root.findAll((node: any) => node.type === 'YStack' && node.props.width === 44)).toHaveLength(1);
    });

    it('shows the reported state beside the time', () => {
        const tree = render(<TranscriptLine sender={{ name: 'Dan', stamp: '09:51', feedbackReported: true }} />);
        expect(tree.root.findByProps({ testID: 'chat-reported-marker' }).props.children).toBe('Reported');
        expect(tree.root.findAllByProps({ testID: 'chat-byline-profile' })).toHaveLength(0);
    });
});
