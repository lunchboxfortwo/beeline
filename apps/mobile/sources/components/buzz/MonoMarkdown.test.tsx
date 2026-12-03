import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('@/components/buzz/CodeHighlighter', () => ({ CodeHighlighter: 'CodeHighlighter' }));
const copy = vi.hoisted(() => vi.fn(async (_code: string) => true));
vi.mock('expo-clipboard', () => ({ setStringAsync: copy }));
vi.mock('@/buzz/message-link', () => ({ messageLinkId: () => undefined, openMessageLink: vi.fn() }));
const routerNavigate = vi.hoisted(() => vi.fn());
vi.mock('expo-router', () => ({ router: { navigate: routerNavigate } }));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: vi.fn().mockResolvedValue(undefined) }));
import { STEP } from '@/ui/grammar';
import { MonoMarkdown } from './MonoMarkdown';
import * as markdownParser from '@/components/markdown/parseMarkdown';
import { parseMarkdown } from '@/components/markdown/parseMarkdown';
import { CodeBlock } from './CodeBlock';
import { formatForwardedMessage, forwardedMessageParts } from '@/buzz/message-forward';

beforeEach(() => { (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true; });

it.each([false, true])('parses transcript quotes and task items with document=%s', document => {
    const blocks = parseMarkdown('> Quoted **words**\n> second line\n\n- [x] Finished\n- [ ] Pending\n  - [X] Nested\n- ordinary', document);
    expect(blocks[0]).toMatchObject({ type: 'quote', content: [{ text: 'Quoted ' }, { text: 'words' }, { text: '\nsecond line' }] });
    expect(blocks[1]).toMatchObject({ type: 'list', items: [
        { depth: 0, checked: true, spans: [{ text: 'Finished' }] },
        { depth: 0, checked: false, spans: [{ text: 'Pending' }] },
        { depth: 1, checked: true, spans: [{ text: 'Nested' }] },
        { depth: 0, spans: [{ text: 'ordinary' }] },
    ] });
});

it('reads an empty code fence as its typed text, not an empty code frame', () => {
    expect(parseMarkdown('```ts', false)).toMatchObject([{ type: 'text', content: [{ text: '```ts' }] }]);
    expect(parseMarkdown('```ts\nconst a = 1;\n```', false)).toMatchObject([{ type: 'code-block', language: 'ts', content: 'const a = 1;' }]);
});

it.each([false, true])('exposes Copy on a short TypeScript fence (forwarded=%s)', async forwarded => {
    const code = 'function greet() {\n  return "review workspace only";  \n}';
    const source = ['Source message', '', '```ts', code, '```', '', 'More context'].join('\n');
    const draft = formatForwardedMessage(source, 'review', { name: 'Play Review', handle: 'play-review' });
    const body = forwarded ? forwardedMessageParts(draft).body : source;
    let tree: any;
    act(() => { tree = create(<MonoMarkdown textStyle={{}} markdown={body} codeSource={{ roomId: 'thread', messageId: 'forward' }} />); });
    try {
        expect(tree.root.findByType(CodeBlock).props).toMatchObject({ code, language: 'ts', blockIndex: 0, roomId: 'thread', messageId: 'forward' });
        const fence = tree.root.findByType(CodeBlock);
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
        await act(async () => action.props.onPress());
        expect(copy).toHaveBeenLastCalledWith(code);
    } finally {
        act(() => tree.unmount());
    }
});

it.each([false, true])('preserves closed empty and whitespace fences with document=%s', document => {
    for (const language of ['', 'ts', 'mermaid']) {
        for (const content of ['', '  \n\t']) {
            const markdown = `\`\`\`${language}\n${content}\n\`\`\``;
            expect(parseMarkdown(markdown, document)).toEqual([
                language === 'mermaid'
                    ? { type: 'mermaid', content }
                    : { type: 'code-block', language: language || null, content },
            ]);
        }
        expect(parseMarkdown(`\`\`\`${language}\n  \n`, document)).toEqual([
            { type: 'text', content: [{ styles: [], text: `\`\`\`${language}`, url: null }] },
        ]);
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

const collectText = (node: any): string => typeof node === 'string' ? node
    : Array.isArray(node) ? node.map(collectText).join('') : collectText(node?.children ?? []);

it('MATH-32188: renders the #general LaTeX equation as a single stacked-fraction math block', () => {
    const markdown = [
        'China wins on electricity cost only when:',
        '\\[',
        '\\text{Chinese energy penalty}',
        '<',
        '\\frac{\\text{U.S. electricity price}}{\\text{Chinese electricity price}}',
        '\\]',
    ].join('\n');
    let tree: any;
    act(() => { tree = create(<MonoMarkdown textStyle={{}} markdown={markdown} />); });
    const mathBlocks = tree.root.findAll((node: any) => node.type === 'YStack' && node.props.testID === 'math-block');
    expect(mathBlocks).toHaveLength(1);
    expect(mathBlocks[0].props.borderLeftWidth).toBe(2);
    expect(mathBlocks[0].props.borderLeftColor).toBe('strongStroke');
    expect(tree.root.findAll((node: any) => node.type === 'YStack' && node.props.testID === 'math-fraction')).toHaveLength(1);
    expect(tree.root.findAll((node: any) => node.type === 'YStack' && node.props.testID === 'math-fraction-bar')).toHaveLength(1);

    const rendered = collectText(tree.toJSON());
    expect(rendered).toContain('Chinese energy penalty');
    expect(rendered).toContain('<');
    expect(rendered).toContain('U.S. electricity price');
    expect(rendered).toContain('Chinese electricity price');
    expect(rendered).not.toContain('\\[');
    expect(rendered).not.toContain('\\text');
    expect(rendered).not.toContain('\\frac');
    expect(rendered).not.toContain('\\]');
    act(() => tree.unmount());
});

it('renders inline math cleanly in prose while keeping dollar prices and mentions safe', () => {
    const markdown = 'Runs in \\(O(n \\log n)\\) with \\(\\varepsilon \\le 10^{-4}\\), costing $5 to $10 at $0.15/1M and \\(\\frac{\\text{a}}{\\text{b}}\\).';
    let tree: any;
    act(() => {
        tree = create(
            <MonoMarkdown
                textStyle={{}}
                markdown={markdown}
                mentionHandles={['crayon']}
            />,
        );
    });
    const rendered = collectText(tree.toJSON());
    expect(rendered).toContain('O(n log n)');
    expect(rendered).toContain('ε ≤ 10⁻⁴');
    expect(rendered).toContain('$5 to $10 at $0.15/1M');
    expect(rendered).toContain('(a / b)');
    expect(rendered).not.toContain('\\(');
    expect(rendered).not.toContain('\\)');
    act(() => tree.unmount());
});

it('renders exotic LaTeX in a monospace fallback block inside the same math frame', () => {
    const markdown = '\\[\n\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}\n\\]';
    let tree: any;
    act(() => { tree = create(<MonoMarkdown textStyle={{}} markdown={markdown} />); });
    expect(tree.root.findAll((node: any) => node.type === 'YStack' && node.props.testID === 'math-block')).toHaveLength(1);
    const fallbacks = tree.root.findAll((node: any) => node.type === 'Text' && node.props.testID === 'math-fallback');
    expect(fallbacks).toHaveLength(1);
    expect(collectText(tree.toJSON())).toContain('∫₀^∞ e^(−x²) dx = √π / 2');
    act(() => tree.unmount());
});

it('keeps streaming unclosed math delimiters as plain text until closed', () => {
    let tree: any;
    act(() => { tree = create(<MonoMarkdown textStyle={{}} markdown={'\\[\n\\text{Chinese energy penalty}\n<'} />); });
    expect(tree.root.findAll((node: any) => node.props.testID === 'math-block')).toHaveLength(0);
    expect(collectText(tree.toJSON())).toContain('\\[');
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
    const parse = vi.spyOn(markdownParser, 'parseMarkdown');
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
