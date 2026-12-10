import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
const platform = vi.hoisted(() => ({ OS: 'ios' }));
vi.mock('react-native', () => ({ Platform: platform }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('@/components/buzz/CodeHighlighter', () => ({ CodeHighlighter: 'CodeHighlighter' }));
const copy = vi.hoisted(() => vi.fn(async (_code: string) => true));
vi.mock('expo-clipboard', () => ({ setStringAsync: copy }));
vi.mock('@/buzz/message-link', () => ({ messageLinkId: () => undefined, openMessageLink: vi.fn() }));
const routerNavigate = vi.hoisted(() => vi.fn());
vi.mock('expo-router', () => ({ router: { navigate: routerNavigate } }));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: vi.fn().mockResolvedValue(undefined) }));
import { Lexer } from 'marked';
import { STEP } from '@/ui/grammar';
import { MonoMarkdown } from './MonoMarkdown';
import { TalkDock } from '@/ui/screens/viewers/TalkDock';
import * as markdownTokens from '@/components/markdown/markdown-tokens';
import { markdownFences } from '@/components/markdown/markdown-tokens';
import { CodeBlock } from './CodeBlock';
import { formatForwardedMessage, forwardedMessageParts } from '@/buzz/message-forward';

beforeEach(() => { (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; });

const collectText = (node: any): string => typeof node === 'string' ? node
    : Array.isArray(node) ? node.map(collectText).join('') : collectText(node?.children ?? []);

it.each([false, true])('draws transcript quotes and task items with document=%s', document => {
    let tree: any;
    act(() => { tree = create(<MonoMarkdown textStyle={{}} document={document} markdown={'> Quoted **words**\n> second line\n\n- [x] Finished\n- [ ] Pending\n  - [X] Nested\n- ordinary'} />); });
    const quote = tree.root.find((node: any) => node.type === 'YStack' && node.props.borderLeftColor === 'stroke');
    expect(collectText(quote.findByType('Text').children.map((child: any) => typeof child === 'string' ? child : child.props?.children ?? ''))).toBe('Quoted words\nsecond line');
    expect(tree.root.findAll((node: any) => node.props.testID === 'task-done' && node.type === 'YStack')).toHaveLength(2);
    expect(tree.root.findAll((node: any) => node.props.testID === 'task-open' && node.type === 'YStack')).toHaveLength(1);
    const indents = tree.root.findAll((node: any) => node.type === 'YStack' && node.props.paddingLeft !== undefined && node.props.paddingLeft !== '4')
        .map((node: any) => node.props.paddingLeft);
    expect(indents).toEqual([0, 0, STEP['4'], 0]);
    expect(collectText(tree.toJSON())).toContain('· ordinary');
    act(() => tree.unmount());
});

it('reads an unclosed empty code fence as its typed text, not an empty code frame', () => {
    let tree: any;
    act(() => { tree = create(<MonoMarkdown textStyle={{}} markdown="```ts" />); });
    expect(tree.root.findAllByType(CodeBlock)).toHaveLength(0);
    expect(collectText(tree.toJSON())).toBe('```ts');
    act(() => tree.unmount());
    expect(markdownFences('```ts\nconst a = 1;\n```')).toEqual([{ language: 'ts', content: 'const a = 1;' }]);
});

it.each([[false, 'web'], [true, 'ios']] as const)('exposes Copy on a short TypeScript fence (forwarded=%s, platform=%s)', async (forwarded, os) => {
    const code = 'function greet() {\n  return "review workspace only";  \n}';
    const source = ['Source message', '', '```ts', code, '```', '', 'More context'].join('\n');
    const draft = formatForwardedMessage(source, 'review', { name: 'Play Review', handle: 'play-review' });
    const body = forwarded ? forwardedMessageParts(draft).body : source;
    let tree: any;
    platform.OS = os;
    try {
        act(() => { tree = create(<MonoMarkdown textStyle={{}} markdown={body} codeSource={{ roomId: 'thread', messageId: 'forward' }} />); });
        expect(tree.root.findByType(CodeBlock).props).toMatchObject({ code, language: 'ts', blockIndex: 0, roomId: 'thread', messageId: 'forward' });
        const fence = tree.root.findByType(CodeBlock);
        expect(fence.findByProps({ className: 'transcript-code-fence' })).toBeDefined();
        // Copy sits beside the body in its own column, never drawn over the first line.
        const row = fence.find((node: any) => node.type === 'XStack' && node.props.testID === 'code-short-row');
        const bodyColumn = row.find((node: any) => node.type === 'YStack' && node.props.testID === 'code-short-body');
        expect(bodyColumn.props).toMatchObject({ flex: 1, minWidth: 0 });
        const frame = row.find((node: any) => node.type === 'YStack' && node.props.testID === 'code-short-copy');
        expect(frame.props.position).toBeUndefined();
        expect(frame.props.flexShrink).toBe(0);
        expect(fence.findAll((node: any) => node.props?.position === 'absolute')).toHaveLength(0);
        const action = frame.find((node: any) =>
            node.type === 'YStack' && node.props.accessibilityLabel === 'Copy all code');
        expect(action.props).toMatchObject({ accessible: true, accessibilityRole: 'button' });
        expect(action.props.tabIndex).toBe(os === 'web' ? 0 : undefined);
        await act(async () => action.props.onPress());
        expect(copy).toHaveBeenLastCalledWith(code);
    } finally {
        act(() => tree?.unmount());
        platform.OS = 'ios';
    }
});

it('preserves closed empty and whitespace fences', () => {
    for (const language of ['', 'ts', 'mermaid']) {
        for (const content of ['', '  \n\t']) {
            expect(markdownFences(`\`\`\`${language}\n${content}\n\`\`\``)).toEqual([{ language: language || null, content }]);
        }
        expect(markdownFences(`\`\`\`${language}\n  \n`)).toEqual([]);
    }
});

it('keeps slash commands joined in rendered prose without changing paths or inline code', () => {
    let tree: any;
    act(() => { tree = create(<MonoMarkdown textStyle={{}} markdown={'Try /draw-avatar now. **/draw-avatar** remains joined. /tmp/file and `echo /draw-avatar` stay literal.'} />); });
    const strings = (node: any): string => typeof node === 'string' ? node
        : Array.isArray(node) ? node.map(strings).join('') : strings(node?.children ?? []);
    const leaves = strings(tree.toJSON());
    expect(leaves.split('/\u2060draw\u2060-\u2060avatar')).toHaveLength(3);
    expect(leaves).toContain('/tmp/file');
    expect(leaves).toContain('echo /draw-avatar');
    act(() => tree.unmount());
});

it('keeps every nested list level 16 deeper than the one above, past depth two', () => {
    let tree: any;
    act(() => { tree = create(<MonoMarkdown textStyle={{}} markdown={'- one\n  - two\n    - three\n      - four'} />); });
    const indents = tree.root.findAll((node: any) => node.type === 'YStack' && node.props.paddingLeft !== undefined)
        .map((node: any) => node.props.paddingLeft);
    expect(indents).toEqual([0, 1, 2, 3].map((depth) => depth * STEP['4']));
});

it('renders plain prose in its paragraph without a redundant styled text span', () => {
    let tree: any;
    act(() => { tree = create(<MonoMarkdown textStyle={{}} markdown="Plain transcript words" />); });
    const texts = tree.root.findAll((node: any) => node.type === 'Text');
    expect(texts).toHaveLength(1);
    expect(texts[0].props.children).toBeDefined();
    act(() => tree.unmount());
});

it('shows LaTeX as the text that was written', () => {
    const markdown = 'Runs in \\(O(n \\log n)\\) at $5.\n\n$$\n\\frac{a}{b}\n$$';
    let tree: any;
    act(() => { tree = create(<MonoMarkdown textStyle={{}} markdown={markdown} />); });
    const rendered = collectText(tree.toJSON());
    expect(rendered).toContain('O(n \\log n)');
    expect(rendered).toContain('$5.');
    expect(rendered).toContain('\\frac{a}{b}');
    expect(tree.root.findAll((node: any) => node.props.testID === 'math-block')).toHaveLength(0);
    act(() => tree.unmount());
});

it('routes web.usebeeline.app links in-app via expo-router instead of openExternalUrl', async () => {
    const { openExternalUrl } = await import('@/utils/open-external-url');
    vi.mocked(openExternalUrl).mockClear();
    routerNavigate.mockClear();
    const markdown = 'See [Thread](https://web.usebeeline.app/beeline/chat/room-9?communityId=ws-1) and [Docs](https://example.org/docs) and [Privacy](https://usebeeline.app/privacy).';
    let tree: any;
    act(() => { tree = create(<MonoMarkdown textStyle={{}} markdown={markdown} />); });
    try {
        const links = tree.root.findAll((node: any) => node.type === 'Text' && node.props.accessibilityRole === 'link' && typeof node.props.onPress === 'function');
        const byText = (label: string) => links.find((node: any) => node.props.children === label)!;
        await act(async () => { byText('Thread').props.onPress(); });
        await vi.waitFor(() => {
            expect(routerNavigate).toHaveBeenCalledWith({
                pathname: '/beeline/chat/[channelId]',
                params: { channelId: 'room-9', communityId: 'ws-1' },
            });
        });
        expect(openExternalUrl).not.toHaveBeenCalled();

        await act(async () => { byText('Docs').props.onPress(); });
        expect(openExternalUrl).toHaveBeenCalledWith('https://example.org/docs');

        await act(async () => { byText('Privacy').props.onPress(); });
        expect(openExternalUrl).toHaveBeenCalledWith('https://usebeeline.app/privacy');
    } finally { act(() => tree.unmount()); }
});

it('R1: opens clean URLs without trailing backticks for inline code and bold-code links while keeping plain code unlinked', async () => {
    const { openExternalUrl } = await import('@/utils/open-external-url');
    vi.mocked(openExternalUrl).mockClear();
    const markdown = [
        '**`https://cuneiform.goodser.ai`** and **`https://example.com/a**b`**',
        'Go poke at `https://cuneiform.goodser.ai` and `https://a.com/x?y=1#z` or `const x = 1` and **`const y = 2`**.',
        'Also [label](https://a.com) and https://b.com.',
    ].join('\n');
    let tree: any;
    act(() => { tree = create(<MonoMarkdown textStyle={{}} markdown={markdown} />); });
    try {
        const links = tree.root.findAll((node: any) => node.type === 'Text' && node.props.accessibilityRole === 'link' && typeof node.props.onPress === 'function');
        const linkTexts = links.map((node: any) => node.props.children);
        expect(linkTexts).toEqual([
            'https://cuneiform.goodser.ai',
            'https://example.com/a**b',
            'https://cuneiform.goodser.ai',
            'https://a.com/x?y=1#z',
            'label',
            'https://b.com',
        ]);
        expect(collectText(tree.toJSON())).toContain('`const y = 2`');
        for (const link of links) {
            await act(async () => { link.props.onPress(); });
        }
        expect(vi.mocked(openExternalUrl).mock.calls.map(([url]) => url)).toEqual([
            'https://cuneiform.goodser.ai',
            'https://example.com/a**b',
            'https://cuneiform.goodser.ai',
            'https://a.com/x?y=1#z',
            'https://a.com',
            'https://b.com',
        ]);
    } finally { act(() => tree.unmount()); }
});

it('highlights four lines of a routed fence without encoding the full source', () => {
    const peek = 'one\ntwo\nthree\nfour';
    const code = peek + '\n' + '🚀'.repeat(5000);
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    const originalSplit = String.prototype.split;
    let fullSplits = 0;
    const split = vi.spyOn(String.prototype, 'split').mockImplementation(function (this: string, separator, limit) {
        if (String(this) === code) fullSplits++;
        return Reflect.apply(originalSplit, this, [separator, limit]);
    });
    const parse = vi.spyOn(markdownTokens, 'markdownTokens');
    const content = <MonoMarkdown textStyle={{}} markdown={['```ts', code, '```'].join('\n')}
        codeSource={{ roomId: 'thread', messageId: 'long' }} />;
    let tree: any;
    try {
        act(() => { tree = create(content); });
        act(() => tree.unmount());
        act(() => { tree = create(content); });
        expect(tree.root.findByType('CodeHighlighter').props.code).toBe(peek);
        expect(parse).toHaveBeenCalledTimes(1);
        expect(encode.mock.calls.some(([text]) => text === code)).toBe(false);
        expect(fullSplits).toBe(0);
    } finally {
        parse.mockRestore();
        split.mockRestore();
        encode.mockRestore();
        act(() => tree?.unmount());
    }
});

it('draws each table cell as its own run, as the grid did before the parser change', () => {
    let tree: any;
    act(() => { tree = create(<MonoMarkdown textStyle={{}} markdown={'| Name | Value |\n| --- | --- |\n| alpha | 1 |'} />); });
    const cell = tree.root.findAll((node: any) => node.type === 'Text' && node.props.children === 'alpha');
    expect(cell).toHaveLength(1);
    // The cell's run sits inside the grid's own Text, so it takes the run's tone.
    let ancestor = cell[0].parent;
    while (ancestor && ancestor.type !== 'Text') ancestor = ancestor.parent;
    expect(ancestor?.type).toBe('Text');
    act(() => tree.unmount());
});

/** What a reader sees: the words, and each link's label with the address it opens. */
async function read(markdown: string, boldCodespans = false) {
    const { openExternalUrl } = await import('@/utils/open-external-url');
    let tree: any;
    act(() => { tree = create(<MonoMarkdown textStyle={{}} markdown={markdown} boldCodespans={boldCodespans} />); });
    const links: [string, string][] = [];
    for (const node of tree.root.findAll((n: any) => n.type === 'Text' && n.props.accessibilityRole === 'link' && n.props.onPress)) {
        vi.mocked(openExternalUrl).mockClear();
        await act(async () => { node.props.onPress(); });
        links.push([collectText(node.children.map((child: any) => typeof child === 'string' ? child : child.toJSON?.() ?? child)),
            String(vi.mocked(openExternalUrl).mock.calls[0]?.[0])]);
    }
    const text = collectText(tree.toJSON());
    act(() => tree.unmount());
    return { text, links };
}

it.each([
    ['**`https://cuneiform.goodser.ai`**', 'https://cuneiform.goodser.ai', [['https://cuneiform.goodser.ai', 'https://cuneiform.goodser.ai']]],
    ['Go poke at `https://cuneiform.goodser.ai`', 'Go poke at https://cuneiform.goodser.ai', [['https://cuneiform.goodser.ai', 'https://cuneiform.goodser.ai']]],
    ['*`https://cuneiform.goodser.ai`*', 'https://cuneiform.goodser.ai', [['https://cuneiform.goodser.ai', 'https://cuneiform.goodser.ai']]],
    ['**`https://example.com/a**b`**', 'https://example.com/a**b', [['https://example.com/a**b', 'https://example.com/a**b']]],
    ['*`https://example.com/a*b`*', 'https://example.com/a*b', [['https://example.com/a*b', 'https://example.com/a*b']]],
    ['**`https://example.com/a**b`', '**https://example.com/a**b', [['https://example.com/a**b', 'https://example.com/a**b']]],
    ['`https://a.com/x?y=1#z`', 'https://a.com/x?y=1#z', [['https://a.com/x?y=1#z', 'https://a.com/x?y=1#z']]],
    ['**`https://a.com/x?y=1#z`**', 'https://a.com/x?y=1#z', [['https://a.com/x?y=1#z', 'https://a.com/x?y=1#z']]],
    ['https://cuneiform.goodser.ai`', 'https://cuneiform.goodser.ai`', [['https://cuneiform.goodser.ai', 'https://cuneiform.goodser.ai']]],
    ['**https://cuneiform.goodser.ai`**', 'https://cuneiform.goodser.ai`', [['https://cuneiform.goodser.ai', 'https://cuneiform.goodser.ai']]],
    ['`const x = 1`', 'const x = 1', []],
    ['**`const x = 1`**', '`const x = 1`', []],
    ['*`const x = 1`*', '`const x = 1`', []],
    ['`curl https://example.com` and `https://`', 'curl https://example.com and https://', []],
    ['[label](https://a.com)', 'label', [['label', 'https://a.com']]],
    ['**See `https://cuneiform.goodser.ai` now**', 'See https://cuneiform.goodser.ai now', [['https://cuneiform.goodser.ai', 'https://cuneiform.goodser.ai']]],
    ['Visit (https://a.com), https://b.com.', 'Visit (https://a.com), https://b.com.', [['https://a.com', 'https://a.com'], ['https://b.com', 'https://b.com']]],
    ['`a &amp; b` and a &amp; b', 'a &amp; b and a &amp; b', []],
    ['[ref]: https://a.com', '[ref]: https://a.com', [['https://a.com', 'https://a.com']]],
    ['Mail a@b.com or www.example.com', 'Mail a@b.com or www.example.com', []],
    ['Math \\(a_b\\) and \\[x\\]', 'Math \\(a_b\\) and \\[x\\]', []],
    ['~~kept~~ and _kept_ and __kept__', '~~kept~~ and _kept_ and __kept__', []],
    ['https://a.com**bold**', 'https://a.combold', [['https://a.com', 'https://a.com']]],
    ['https://a.com*it*', 'https://a.comit', [['https://a.com', 'https://a.com']]],
    ['https://a.com[x](https://b.com)', 'https://a.comx', [['https://a.com', 'https://a.com'], ['x', 'https://b.com']]],
    ['**`curl https://a.com`**', '`curl https://a.com`', [['https://a.com', 'https://a.com']]],
    ['*`open https://a.com/x).`*', '`open https://a.com/x).`', [['https://a.com/x', 'https://a.com/x']]],
    ['[**`see https://a.com`**](https://b.com)', '`see https://a.com`', [['`see https://a.com`', 'https://b.com']]],
    ['[*`https://a.com`*](https://b.com)', 'https://a.com', [['https://a.com', 'https://b.com']]],
] as const)('keeps the text and link targets of %j as the old reader drew them', async (markdown, text, links) => {
    const shown = await read(markdown);
    expect(shown.text).toBe(text);
    expect(shown.links).toEqual(links);
});

it('ends a quote at the first line that is not quoted, and keeps its blank quoted line', () => {
    let tree: any;
    act(() => { tree = create(<MonoMarkdown textStyle={{}} markdown={'> first\n>\n> second\nordinary words'} />); });
    const quote = tree.root.find((node: any) => node.type === 'YStack' && node.props.borderLeftColor === 'stroke');
    expect(collectText(quote.findByType('Text').children.map((child: any) => typeof child === 'string' ? child : child.props?.children ?? ''))).toBe('first\n\nsecond');
    expect(collectText(tree.toJSON())).toContain('ordinary words');
    expect(collectText(quote.findByType('Text').children.map((child: any) => typeof child === 'string' ? child : ''))).not.toContain('ordinary');
    act(() => tree.unmount());
});

it('ends a list at the first line that is not an item', () => {
    let tree: any;
    act(() => { tree = create(<MonoMarkdown textStyle={{}} markdown={'- one\nplain line\n2. two'} />); });
    const lists = tree.root.findAll((node: any) => node.type === 'YStack' && node.props.gap === '1');
    expect(lists).toHaveLength(2);
    expect(collectText(lists[0].findAllByType('Text').map((t: any) => t.children).flat().filter((c: any) => typeof c === 'string'))).not.toContain('plain line');
    expect(collectText(tree.toJSON())).toContain('2. two');
    act(() => tree.unmount());
});

it('renders bold wrapping inline code and trailing punctuation even when marked blockSkip was rewritten by Babel', async () => {
    const markdown = [
        '- **Graphs (`lightweight-charts` + `vega-lite`):** Real 2D interactive charts.',
        '- **Maps / Geo Scenes (`maplibre-gl` + `milsymbol` + `@turf`):** Real 2.5D tilted vector maps (`pitch: 45–60°`).',
        '- **Relationships (`elkjs`, optionally `@xyflow/react`):** Auto-laid-out node/edge graphs.',
        'See `foo_bar_baz` and **bold text** after it, plus **`https://cuneiform.goodser.ai`**.',
    ].join('\n');
    // Simulate @babel/plugin-transform-named-capturing-groups-regex rewriting
    // marked's `link` and `code` literals independently to backreference `\1`.
    const originalBlockSkip = Lexer.rules.inline.gfm.blockSkip;
    Lexer.rules.inline.gfm.blockSkip = new RegExp(
        /\[(?:[^\[\]`]|(`+)[^`]+\1(?!`))*?\]\((?:\\[\s\S]|[^\\\(\)]|\((?:\\[\s\S]|[^\\\(\)])*\))*\)/.source +
        '|(?<!`)()' + /(`+)[^`]+\1(?!`)/.source +
        '|<(?! )[^<>]*?>',
        'g',
    );
    let tree: any;
    try {
        act(() => { tree = create(<MonoMarkdown textStyle={{}} markdown={markdown} boldCodespans />); });
        const rendered = collectText(tree.toJSON());
        expect(rendered).not.toContain('**');
        expect(rendered).not.toContain('`');
        expect(rendered).toContain('Graphs (lightweight-charts + vega-lite): Real 2D interactive charts.');
        expect(rendered).toContain('Maps / Geo Scenes (maplibre-gl + milsymbol + @turf): Real 2.5D tilted vector maps (pitch: 45–60°).');
        expect(rendered).toContain('Relationships (elkjs, optionally @xyflow/react): Auto-laid-out node/edge graphs.');
        expect(rendered).toContain('See foo_bar_baz and bold text after it, plus https://cuneiform.goodser.ai.');

        const texts = tree.root.findAll((node: any) => node.type === 'Text');
        const hasStyledText = (label: string, fontFamily: string) =>
            texts.some((node: any) => node.props.children === label &&
                [node.props.style].flat(Infinity).some((s: any) => s?.fontFamily === fontFamily));
        expect(hasStyledText('Graphs (', 'SpaceGrotesk-SemiBold')).toBe(true);
        expect(hasStyledText('lightweight-charts', 'IBMPlexMono-Regular')).toBe(true);
        expect(hasStyledText('):', 'SpaceGrotesk-SemiBold')).toBe(true);
        expect(hasStyledText('bold text', 'SpaceGrotesk-SemiBold')).toBe(true);

        // Unclosed ** stays literal without swallowing trailing prose or inline code.
        const unclosed = markdownTokens.markdownTokens('**Graphs (`lightweight-charts`): trailing', { boldCodespans: true });
        expect((unclosed[0] as any).tokens.some((t: any) => t.type === 'strong')).toBe(false);
        expect((unclosed[0] as any).tokens.some((t: any) => t.type === 'codespan' && t.text === 'lightweight-charts')).toBe(true);

        // Default MonoMarkdown and TalkDock do not activate the lexer override or boldCodespans
        // normalization, so rendered dock output matches the base branch under the Babel blockSkip rewrite.
        const sameText = '**Graphs (`lightweight-charts`):** ok';
        expect((await read(sameText, false)).text).toBe('**Graphs (lightweight-charts):** ok');
        expect((await read(sameText, true)).text).toBe('Graphs (lightweight-charts): ok');

        let dockTree: any;
        try {
            act(() => {
                dockTree = create(
                    <TalkDock open onToggle={() => {}} bottom={12} maxTranscriptHeight={300} heading="Doc"
                        showTranscript error={null} composer={null}
                        entries={[{ id: '1', speaker: '@agent', text: sameText, mine: false }]} />,
                );
            });
            const dockRendered = collectText(dockTree.toJSON());
            expect(dockRendered).toContain('**Graphs (lightweight-charts):** ok');
            expect(dockRendered).not.toContain('`lightweight-charts`');
        } finally {
            act(() => dockTree?.unmount());
        }
    } finally {
        Lexer.rules.inline.gfm.blockSkip = originalBlockSkip;
        act(() => tree?.unmount());
    }
    // Outside the Babel rewrite (web), rendered TalkDock output also stays on the base branch behavior,
    // while cache stays isolated from main transcript (boldCodespans).
    const webDockText = '**Graphs (`lightweight-charts`):** web';
    expect((await read(webDockText, false)).text).toBe('Graphs (`lightweight-charts`): web');
    expect((await read(webDockText, true)).text).toBe('Graphs (lightweight-charts): web');
    let dockTree: any;
    try {
        act(() => {
            dockTree = create(
                <TalkDock open onToggle={() => {}} bottom={12} maxTranscriptHeight={300} heading="Doc"
                    showTranscript error={null} composer={null}
                    entries={[{ id: '1', speaker: '@agent', text: webDockText, mine: false }]} />,
            );
        });
        const dockRendered = collectText(dockTree.toJSON());
        expect(dockRendered).toContain('Graphs (`lightweight-charts`): web');
    } finally {
        act(() => dockTree?.unmount());
    }
});

it.each([
    ['**`const x = 1`**', 'const x = 1', []],
    ['***Graphs (`lightweight-charts`):***', 'Graphs (lightweight-charts):', []],
    ['*`const x = 1`*', '`const x = 1`', []],
    ['**`curl https://a.com`**', 'curl https://a.com', [['https://a.com', 'https://a.com']]],
    ['**`open https://a.com/x).`**', 'open https://a.com/x).', [['https://a.com/x', 'https://a.com/x']]],
    ['***`curl https://a.com`***', 'curl https://a.com', [['https://a.com', 'https://a.com']]],
    ['*`open https://a.com/x).`*', '`open https://a.com/x).`', [['https://a.com/x', 'https://a.com/x']]],
    ['[**`see https://a.com`**](https://b.com)', 'see https://a.com', [['see https://a.com', 'https://b.com']]],
    ['[*`https://a.com`*](https://b.com)', 'https://a.com', [['https://a.com', 'https://b.com']]],
] as const)('in main transcript (boldCodespans), preserves italic rendering and tappable links for %j', async (markdown, text, links) => {
    const shown = await read(markdown, true);
    expect(shown.text).toBe(text);
    expect(shown.links).toEqual(links);
});

it('keeps inline code styling across bold+italic overlap and embedded URLs inside bold code spans', async () => {
    const { openExternalUrl } = await import('@/utils/open-external-url');
    const hasMono = (node: any) => [node.props.style].flat(Infinity).some((s: any) => s?.fontFamily === 'IBMPlexMono-Regular');
    let tree: any;
    act(() => {
        tree = create(
            <MonoMarkdown
                textStyle={{}}
                boldCodespans
                markdown={'***Graphs (`lightweight-charts`):*** and **`curl https://a.com`**'}
            />,
        );
    });
    const rendered = collectText(tree.toJSON());
    expect(rendered).toBe('Graphs (lightweight-charts): and curl https://a.com');
    expect(rendered).not.toContain('`');

    const texts = tree.root.findAll((node: any) => node.type === 'Text');
    const codeSpanOverlap = texts.find((node: any) => node.props.children === 'lightweight-charts');
    expect(codeSpanOverlap).toBeDefined();
    expect(hasMono(codeSpanOverlap)).toBe(true);

    const embeddedCodeRun = texts.find((node: any) => Array.isArray(node.props.children) && node.props.children.includes('curl '));
    expect(embeddedCodeRun).toBeDefined();
    expect(hasMono(embeddedCodeRun)).toBe(true);

    const embeddedUrlLink = texts.find((node: any) => node.props.accessibilityRole === 'link' && node.props.children === 'https://a.com');
    expect(embeddedUrlLink).toBeDefined();
    expect(hasMono(embeddedUrlLink)).toBe(true);
    vi.mocked(openExternalUrl).mockClear();
    act(() => embeddedUrlLink.props.onPress());
    expect(openExternalUrl).toHaveBeenCalledWith('https://a.com');
    act(() => tree.unmount());
});

const R1_WISHLIST_MARKDOWN = [
    '### Saved Wishlist (read-back)',
    '> **Trusty Squire wishlist:**',
    '> 1. JS REPL engine',
    '> 2. Lighter raw-CDP Patchright keeping anti-bot stealth',
    '> 3. 3rd-party vaults (e.g. 1Password)',
    '> 4. Explore building on Browser Use',
    '',
    '---',
    '',
    '### Other notable Aside features worth considering',
].join('\n');

function layoutNodesUnderText(json: any, insideText = false): any[] {
    if (!json || typeof json === 'string') return [];
    if (Array.isArray(json)) return json.flatMap((child) => layoutNodesUnderText(child, insideText));
    const isLayout = json.type === 'YStack' || json.type === 'XStack';
    const found = insideText && isLayout ? [json] : [];
    const nextInsideText = insideText || json.type === 'Text';
    return [...found, ...layoutNodesUnderText(json.children ?? [], nextInsideText)];
}

function findJsonNode(json: any, predicate: (node: any) => boolean): any {
    if (!json || typeof json === 'string') return undefined;
    if (Array.isArray(json)) {
        for (const item of json) {
            const match = findJsonNode(item, predicate);
            if (match) return match;
        }
        return undefined;
    }
    if (predicate(json)) return json;
    return findJsonNode(json.children ?? [], predicate);
}

it.each([false, true])('R1: renders quoted heading + ordered list as stacked block siblings without nesting layout under Text (document=%s)', (document) => {
    let tree: any;
    act(() => {
        tree = create(<MonoMarkdown textStyle={{}} document={document} boldCodespans markdown={R1_WISHLIST_MARKDOWN} />);
    });
    try {
        const json = tree.toJSON();
        expect(layoutNodesUnderText(json)).toEqual([]);

        const quoteJson = findJsonNode(json, (node) => node.type === 'YStack' && node.props?.borderLeftColor === 'stroke');
        expect(quoteJson).toBeDefined();
        expect(quoteJson.props).toMatchObject({ width: '100%', minWidth: 0 });
        expect(quoteJson.children).toHaveLength(2);
        expect(quoteJson.children[0].type).toBe('Text');
        expect(collectText(quoteJson.children[0])).toBe('Trusty Squire wishlist:');
        expect(quoteJson.children[0].props.marginBottom).toBe(document ? '4' : '2');
        expect(quoteJson.children[1].type).toBe('YStack');
        expect(quoteJson.children[1].props.marginBottom).toBe(0);
        expect(collectText(quoteJson.children[1])).toContain('1. JS REPL engine');
        expect(collectText(quoteJson.children[1])).toContain('4. Explore building on Browser Use');
        expect(collectText(json)).toContain('Other notable Aside features worth considering');
    } finally {
        act(() => tree.unmount());
    }
});

it('preserves trailing blank lines and single Text runs in paragraph-only quotes', () => {
    let trailingTree: any;
    let blankTree: any;
    act(() => {
        trailingTree = create(<MonoMarkdown textStyle={{}} markdown={'> first\n>\n>'} />);
        blankTree = create(<MonoMarkdown textStyle={{}} markdown={'> \n>'} />);
    });
    try {
        const trailingQuote = findJsonNode(
            trailingTree.toJSON(),
            (node) => node.type === 'YStack' && node.props?.borderLeftColor === 'stroke',
        );
        expect(trailingQuote.children).toHaveLength(1);
        expect(trailingQuote.children[0].type).toBe('Text');
        expect(collectText(trailingQuote.children[0])).toBe('first\n');

        const blankQuote = findJsonNode(
            blankTree.toJSON(),
            (node) => node.type === 'YStack' && node.props?.borderLeftColor === 'stroke',
        );
        expect(blankQuote.children).toHaveLength(1);
        expect(blankQuote.children[0].type).toBe('Text');
    } finally {
        act(() => {
            trailingTree.unmount();
            blankTree.unmount();
        });
    }
});

it('renders a list-only blockquote without an empty leading Text node', () => {
    let tree: any;
    act(() => {
        tree = create(<MonoMarkdown textStyle={{}} markdown={'> 1. one\n> 2. two'} />);
    });
    try {
        const json = tree.toJSON();
        expect(layoutNodesUnderText(json)).toEqual([]);
        const quoteJson = findJsonNode(json, (node) => node.type === 'YStack' && node.props?.borderLeftColor === 'stroke');
        expect(quoteJson).toBeDefined();
        expect(quoteJson.children).toHaveLength(1);
        expect(quoteJson.children[0].type).toBe('YStack');
        expect(quoteJson.children[0].props.marginBottom).toBe(0);
        expect(collectText(quoteJson)).toBe('1. one2. two');
    } finally {
        act(() => tree.unmount());
    }
});

it('renders [Paragraph, List, Paragraph] inside a blockquote with quiet styling and trailing paragraph newline joining', () => {
    const markdown = [
        '> Intro line',
        '> 1. one',
        '> 2. two',
        '>',
        '> Trailing line',
        '> second trailing line',
    ].join('\n');
    let tree: any;
    act(() => {
        tree = create(<MonoMarkdown textStyle={{}} markdown={markdown} />);
    });
    try {
        const json = tree.toJSON();
        expect(layoutNodesUnderText(json)).toEqual([]);
        const quoteJson = findJsonNode(json, (node) => node.type === 'YStack' && node.props?.borderLeftColor === 'stroke');
        expect(quoteJson).toBeDefined();
        expect(quoteJson.children).toHaveLength(3);
        expect(quoteJson.children[0].type).toBe('Text');
        expect(collectText(quoteJson.children[0])).toBe('Intro line');
        expect(quoteJson.children[0].props.marginBottom).toBe('2');
        expect(quoteJson.children[1].type).toBe('YStack');
        expect(quoteJson.children[1].props.marginBottom).toBe('2');
        expect(quoteJson.children[2].type).toBe('Text');
        expect(collectText(quoteJson.children[2])).toBe('Trailing line\nsecond trailing line');
        expect(quoteJson.children[2].props.marginBottom).toBe(0);
        const trailingStyles = [quoteJson.children[2].props.style].flat(Infinity);
        expect(trailingStyles.some((s: any) => s?.color === 'secondary')).toBe(true);
    } finally {
        act(() => tree.unmount());
    }
});

it('renders nested blockquotes, code fences, headings, rules, and tables inside a blockquote as block siblings', () => {
    const markdown = [
        '> ### Quoted heading',
        '> > Inner quote',
        '> ```ts',
        '> const x = 1;',
        '> ```',
        '> ---',
        '> | Col | Val |',
        '> | --- | --- |',
        '> | a | 1 |',
    ].join('\n');
    let tree: any;
    act(() => {
        tree = create(<MonoMarkdown textStyle={{}} markdown={markdown} />);
    });
    try {
        expect(layoutNodesUnderText(tree.toJSON())).toEqual([]);
        const quotes = tree.root.findAll((node: any) => node.type === 'YStack' && node.props.borderLeftColor === 'stroke');
        expect(quotes).toHaveLength(2);
        expect(tree.root.findAllByType(CodeBlock)).toHaveLength(1);
        const rendered = collectText(tree.toJSON());
        expect(rendered).toContain('Quoted heading');
        expect(rendered).toContain('Inner quote');
        expect(rendered).toContain('Col');
        expect(rendered).toContain('a');
    } finally {
        act(() => tree.unmount());
    }
});

it.each([
    '- > quoted in bullet',
    '1. > quoted in ordered item',
    '- ### heading in bullet',
])('renders non-List block children inside list item %j in a YStack column without nesting under Text', (markdown) => {
    let tree: any;
    act(() => {
        tree = create(<MonoMarkdown textStyle={{}} markdown={markdown} />);
    });
    try {
        const json = tree.toJSON();
        expect(layoutNodesUnderText(json)).toEqual([]);
        const column = findJsonNode(json, (node) => node.type === 'YStack' && node.props?.flex === 1 && node.props?.minWidth === 0);
        expect(column).toBeDefined();
        const rendered = collectText(column);
        expect(rendered).toContain(markdown.includes('heading') ? 'heading in bullet' : 'quoted in');
    } finally {
        act(() => tree.unmount());
    }
});
