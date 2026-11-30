import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
const insets = vi.hoisted(() => ({ top: 0, bottom: 0, left: 0, right: 0 }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => insets }));

import { Download, ExternalLink } from 'lucide-react-native';
import { Btn } from '@/ui/grammar';
import { ViewerAction, ViewerHeader, ViewerPager } from './ViewerChrome';

const texts = (node: any): string[] => node.findAllByType('Text').flatMap((text: any) =>
    [text.props.children].flat().filter((child: unknown) => typeof child === 'string'));

/** Host nodes that draw a frame or a fill. */
const framed = (node: any) => node.findAll((child: any) => typeof child.type === 'string' && (
    (typeof child.props.borderWidth === 'number' && child.props.borderWidth > 0) ||
    (child.props.backgroundColor !== undefined && child.props.backgroundColor !== 'transparent')));

function render(element: React.ReactElement) {
    let tree: any;
    act(() => { tree = create(element); });
    return tree;
}

describe('viewer header actions', () => {
    it('are a glyph only: no visible word, no frame, no fill, and keep their accessible name', () => {
        const onPress = vi.fn();
        const tree = render(<ViewerAction label="Open in browser" icon={ExternalLink} onPress={onPress} testID="action" />);
        const action = tree.root.findByProps({ testID: 'action' });
        expect(action.props.label).toBe('Open in browser');
        expect(action.findByType(Btn).props.kind).toBe('icon');
        expect(texts(tree.root)).toEqual([]);
        expect(framed(tree.root)).toEqual([]);
        act(() => action.props.onPress());
        expect(onPress).toHaveBeenCalledOnce();
    });

    it('the header holds its actions and the close X with no frame around any of them', () => {
        const tree = render(
            <ViewerHeader title="Race" onClose={vi.fn()} closeLabel="Close artifact viewer" closeTestID="close" testID="header">
                <ViewerAction label="Download" icon={Download} onPress={vi.fn()} testID="download" />
                <ViewerAction label="Open in browser" icon={ExternalLink} onPress={vi.fn()} testID="open" />
            </ViewerHeader>,
        );
        const buttons = tree.root.findAllByType(Btn);
        expect(buttons.map((button: any) => [button.props.label, button.props.kind]))
            .toEqual([['Download', 'icon'], ['Open in browser', 'icon'], ['Close artifact viewer', 'icon']]);
        // The only visible word in the header is the title.
        expect(texts(tree.root.findByProps({ testID: 'header' }))).toEqual(['Race']);
        for (const button of buttons) expect(framed(button)).toEqual([]);
    });
});

describe('viewer header actions on desktop web', () => {
    it('name themselves on hover, since the glyph has no word', () => {
        const tree = render(<ViewerAction label="Download" icon={Download} onPress={vi.fn()} testID="download" />);
        const button = tree.root.findByType(Btn);
        expect(tree.root.findAllByProps({ testID: 'download-name' })).toHaveLength(0);
        act(() => button.props.onHoverIn());
        expect(texts(tree.root.findByProps({ testID: 'download-name' }))).toEqual(['Download']);
        act(() => button.props.onHoverOut());
        expect(tree.root.findAllByProps({ testID: 'download-name' })).toHaveLength(0);
    });
});

describe('viewer pager on a phone', () => {
    const pager = (safeBottom: boolean) => render(
        <ViewerPager index={0} count={2} noun="file" onPrevious={vi.fn()} onNext={vi.fn()} safeBottom={safeBottom} />);
    const spacers = (tree: any) => tree.root.findAll((node: any) => typeof node.type === 'string' && node.props.height === 48);

    it('clears the system navigation bar when asked', () => {
        insets.bottom = 48;
        try {
            expect(spacers(pager(true))).toHaveLength(1);
            expect(spacers(pager(false))).toHaveLength(0);
        } finally {
            insets.bottom = 0;
        }
    });
});
