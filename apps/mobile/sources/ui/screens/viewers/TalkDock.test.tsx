import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('@/components/buzz/MonoMarkdown', () => ({
    MonoMarkdown: ({ markdown, textStyle, boldCodespans }: any) => React.createElement('MonoMarkdown', { markdown, textStyle, boldCodespans }, React.createElement('Text', null, markdown)),
}));
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

import { TalkDock, type TalkDockEntry } from './TalkDock';

const texts = (node: any): string[] => node.findAllByType('Text').flatMap((text: any) =>
    [text.props.children].flat().filter((child: unknown) => typeof child === 'string'));

function render(
    open: boolean,
    onToggle = vi.fn(),
    compact = false,
    entries: readonly TalkDockEntry[] = [
        { id: 'a', speaker: 'You', text: 'Make it thinner.', mine: true },
        { id: 'b', speaker: '@alan', text: '**Recommendation:** ship it.', mine: false },
    ],
) {
    let tree: any;
    act(() => {
        tree = create(
            <TalkDock compact={compact} open={open} onToggle={onToggle} bottom={12} maxTranscriptHeight={300}
                heading={compact ? 'Recent conversation · alan' : 'Ruby'}
                scopeLabel={compact ? undefined : 'This artifact'}
                showTranscript error={null}
                entries={entries}
                composer={<React.Fragment><Composer /></React.Fragment>} />,
        );
    });
    return tree;
}
function Composer() { return null; }

describe('Talk to agent', () => {
    it('closed: one pill that opens the conversation', () => {
        const onToggle = vi.fn();
        const tree = render(false, onToggle);
        const toggle = tree.root.findByProps({ testID: 'viewer-conversation-toggle' });
        expect(toggle.props.label).toBe('Talk to agent');
        expect(tree.root.findAllByType(Composer)).toHaveLength(0);
        act(() => toggle.props.onPress());
        expect(onToggle).toHaveBeenCalledOnce();
    });

    it.each([false, true])('closed: a 44 px round glyph with a soft shadow, no word and no outline: %s', (compact) => {
        const tree = render(false, vi.fn(), compact);
        const toggle = tree.root.findByProps({ testID: 'viewer-conversation-toggle' });
        expect(toggle.props.kind).toBe('icon');
        expect([toggle.props.width, toggle.props.height]).toEqual([44, 44]);
        expect(toggle.props.borderRadius).toBe('full');
        expect(texts(toggle)).toEqual([]);
        // Nothing in or around the glyph draws a line; one of them lifts it.
        const around: any[] = [...toggle.findAll((node: any) => typeof node.type === 'string')];
        for (let node = toggle.parent; node && node.props.testID !== 'viewer-conversation-dock'; node = node.parent) {
            if (typeof node.type === 'string') around.push(node);
        }
        const lined = (node: any) => [node.props.borderWidth, node.props.borderRightWidth]
            .some((width: unknown) => typeof width === 'number' && width > 0);
        expect(around.filter(lined)).toHaveLength(0);
        expect(around.filter((node) => node.props.shadowRadius === 10)).toHaveLength(1);
    });

    it.each([false, true])('open: keeps the conversation with a compact glyph and renders Markdown entries: %s', (compact) => {
        const tree = render(true, vi.fn(), compact);
        const toggle = tree.root.findByProps({ testID: 'viewer-conversation-toggle' });
        expect(toggle.props.label).toBe('Collapse conversation');
        expect(toggle.props.kind).toBe(compact ? 'icon' : 'primary');
        if (compact) expect(texts(toggle)).toEqual([]);
        const card = tree.root.findByProps({ testID: 'viewer-conversation-transcript' });
        const expected = compact
            ? ['Recent conversation · alan', 'You', 'Make it thinner.', '@alan', '**Recommendation:** ship it.']
            : ['Ruby', 'This artifact', 'You', 'Make it thinner.', '@alan', '**Recommendation:** ship it.'];
        expect(texts(card)).toEqual(expect.arrayContaining(expected));
        // Both open branches render entries through MonoMarkdown rather than raw inline text,
        // without opting into the main transcript's boldCodespans dialect.
        const markdownNodes = card.findAllByType('MonoMarkdown' as any);
        expect(markdownNodes.map((node: any) => node.props.markdown)).toEqual([
            'Make it thinner.',
            '**Recommendation:** ship it.',
        ]);
        expect(markdownNodes.every((node: any) => !node.props.boldCodespans)).toBe(true);
        // No inline "speaker: " prefix or duplicate Viewing pill in open artifact dock.
        expect(texts(card).some((t) => t.startsWith('You: ') || t.startsWith('@alan: ') || t.startsWith('Viewing '))).toBe(false);
        expect(tree.root.findAllByType(Composer)).toHaveLength(1);
        expect(card.findAllByType(Composer)).toHaveLength(compact ? 0 : 1);
    });

    it('renders a quiet inline context divider only when an entry switches files', () => {
        const tree = render(true, vi.fn(), false, [
            { id: 'a', speaker: 'You', text: 'First file question', mine: true },
            { id: 'b', speaker: 'You', text: 'Second file question', mine: true, contextChange: 'Switched to adapter-audit.md' },
        ]);
        const dividers = tree.root.findAll((node: any) => typeof node.type === 'string' && node.props.testID === 'viewer-conversation-context-divider');
        expect(dividers).toHaveLength(1);
        expect(texts(dividers[0])).toEqual(['Switched to adapter-audit.md']);
    });

    it('compact: preserves original entry spacing and browser context line', () => {
        const tree = render(true, vi.fn(), true, [
            { id: 'a', speaker: 'You', text: 'Click continue', mine: true, context: 'Viewing shared browser' },
            { id: 'b', speaker: '@alan', text: 'Done.', mine: false },
        ]);
        const scroll = tree.root.find((node: any) => typeof node.type === 'string' && node.props.testID === 'viewer-conversation-scroll');
        const entries = scroll.findAll((node: any) => typeof node.type === 'string' && node.props.testID === 'viewer-conversation-entry');
        expect(entries).toHaveLength(2);
        // Each entry is a direct child of the compact ScrollView (no extra wrapper stack with gap).
        expect(scroll.children.map((child: any) => child.props.testID)).toEqual([
            'viewer-conversation-entry',
            'viewer-conversation-entry',
        ]);
        expect(entries[0].props.marginTop).toBe('1');
        expect(entries[0].props.gap).toBeUndefined();
        expect(texts(entries[0])).toEqual(['You', 'Click continue', 'Viewing shared browser']);
    });

    it('compact: the transcript and pill share one bottom-aligned column with no measured offset', () => {
        const tree = render(true, vi.fn(), true);
        const byId = (id: string) => tree.root.find((node: any) => typeof node.type === 'string' && node.props.testID === id);
        const column = byId('viewer-conversation-column');
        expect(column.props).toMatchObject({ position: 'absolute', bottom: 12, justifyContent: 'flex-end' });
        const transcript = byId('viewer-conversation-transcript');
        // In flow above the pill: no absolute offset computed from an earlier pill height.
        expect(transcript.props.position).toBeUndefined();
        expect(transcript.props.bottom).toBeUndefined();
        expect(transcript.props).toMatchObject({ marginBottom: "2", flexShrink: 1, maxHeight: 300 });
        const pill = byId('viewer-conversation-pill');
        expect(pill.props.onLayout).toBeUndefined();
        // The pill frame takes its composer's height: a multiline draft grows it instead of being clipped.
        expect(byId('viewer-conversation-pill-frame').props.flex).toBeUndefined();
        const [above, below] = column.props.children;
        expect(above.props.testID).toBe('viewer-conversation-transcript');
        expect(below.props.children.props.testID).toBe('viewer-conversation-pill');
    });

    it('compact: lays out the composer at its open width from the first open frame, through rotation', () => {
        let tree: any;
        const dock = (open: boolean, composer: React.ReactNode = <Composer />) => (
            <TalkDock compact open={open} onToggle={vi.fn()} bottom={12} maxTranscriptHeight={300} heading="h" showTranscript
                error={null} entries={[{ id: 'a', speaker: 'You', text: 'Make it thinner.', mine: true }]} composer={composer} />
        );
        act(() => { tree = create(dock(false)); });
        const byId = (id: string) => tree.root.find((node: any) => typeof node.type === 'string' && node.props.testID === id);
        act(() => byId('viewer-conversation-dock').props.onLayout({ nativeEvent: { layout: { width: 390, height: 800 } } }));
        act(() => tree.update(dock(true)));
        // 390 less the 12 px margins, the pill's 1 px borders and the 44 px toggle; the pill's
        // animated width only uncovers it, so the text never rewraps mid-animation.
        expect(byId('viewer-conversation-composer').props).toMatchObject({ width: 390 - 24 - 2 - 44, flexShrink: 0 });
        const transcript = byId('viewer-conversation-transcript').props;
        // A multiline draft makes the pill taller; nothing above it is repositioned by hand.
        act(() => tree.update(dock(true, <Composer key="tall" />)));
        expect(byId('viewer-conversation-transcript').props.bottom).toBe(transcript.bottom);
        act(() => byId('viewer-conversation-dock').props.onLayout({ nativeEvent: { layout: { width: 844, height: 390 } } }));
        expect(byId('viewer-conversation-composer').props.width).toBe(844 - 24 - 2 - 44);
        act(() => tree.unmount());
    });
});
