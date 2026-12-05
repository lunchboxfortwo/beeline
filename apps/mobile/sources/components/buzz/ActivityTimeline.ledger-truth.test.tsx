import * as React from 'react';
vi.mock('expo-font', () => ({ useFonts: vi.fn(() => [true, null]) }));
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', async () => {
  const ReactModule = await import('react');
  const host = (name: string) => (props: any) =>
    ReactModule.createElement(name, props, props.children);
  return {
    PixelRatio: { get: () => 1 },
    Platform: { OS: 'android', select: (choices: Record<string, unknown>) => choices.default },
    Pressable: host('Pressable'),
    ScrollView: host('ScrollView'),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Text: host('Text'),
    View: host('View'),
    useWindowDimensions: () => ({ width: 390, height: 844 }),
  };
});

vi.mock('tamagui', async () =>
  (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts(),
);
vi.mock('lucide-react-native', async () =>
  (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts(),
);
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock('./MonoMarkdown', () => ({
  MonoMarkdown: (props: any) => React.createElement('MonoMarkdown', props, props.markdown),
}));
vi.mock('./IdentityMark', () => ({
  IdentityMark: (props: any) => React.createElement('IdentityMark', props),
}));
vi.mock('./Button', () => ({
  Button: (props: any) => React.createElement('Button', props, props.label),
}));
vi.mock('./HullActionSheet', () => ({
  HULL_SHEET_INSET: 22,
  HullActionSheetModal: (props: any) =>
    React.createElement('HullActionSheetModal', props, props.children),
  HullActionSheetRow: (props: any) => React.createElement('HullActionSheetRow', props, props.label),
}));
vi.mock('react-native-reanimated', async () => {
  const ReactModule = await import('react');
  return {
    default: {
      View: (props: any) => ReactModule.createElement('AnimatedView', props, props.children),
    },
    Easing: { linear: (t: number) => t },
    useAnimatedStyle: () => ({}),
    useReducedMotion: () => false,
    useSharedValue: (value: number) => ({ value }),
    withRepeat: (value: number) => value,
    withTiming: (value: number) => value,
  };
});
vi.mock('expo-clipboard', () => ({
  setStringAsync: vi.fn().mockResolvedValue(undefined),
}));

import { TurnStepsLine } from './ActivityTimeline';

const originalConsoleError = console.error;
beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  vi.spyOn(console, 'error').mockImplementation((message?: unknown, ...args: unknown[]) => {
    if (typeof message === 'string' && message.startsWith('react-test-renderer is deprecated'))
      return;
    originalConsoleError(message, ...args);
  });
});
afterAll(() => vi.restoreAllMocks());

function render(element: React.ReactElement): ReactTestRenderer {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(element);
  });
  return renderer;
}

const renderedText = (renderer: ReactTestRenderer) => JSON.stringify(renderer.toJSON());

function expandRun(renderer: ReactTestRenderer, id: string): void {
  act(() => renderer.root.findByProps({ testID: `tool-run-group-${id}` }).props.onPress());
}

describe('Reproduction tool-ledger-32233', () => {
  const ITEMS_32233 = [
    {
      kind: 'tool' as const,
      id: 'boot-warn',
      title: 'codex-acp',
      toolKind: 'other',
      status: 'failed',
      output: '[codex-acp forwarded startup stderr] optional mcp server timed out',
    },
    {
      kind: 'tool' as const,
      id: 'read-skill',
      title: 'Read /home/lunchbox/skills/waiting-and-wakes/SKILL.md',
      toolKind: 'read',
      files: [{ path: '/home/lunchbox/skills/waiting-and-wakes/SKILL.md' }],
      status: 'completed',
      output: '# Waiting and wakes',
    },
    {
      kind: 'tool' as const,
      id: 'rg-1',
      title: 'exec_command',
      toolKind: 'execute',
      command: `bash -lc 'cd /repo && rg -n "schedule" apps/server/src'`,
      status: 'completed',
      output: 'apps/server/src/wake.ts:14:export function listSchedules()',
    },
    {
      kind: 'tool' as const,
      id: 'wake-list',
      title: 'mcp.beeline-agent.wake',
      toolKind: 'other',
      input: JSON.stringify({ action: 'list' }),
      status: 'completed',
      output: '{"schedules":[{"title":"Morning card"}]}',
    },
    {
      kind: 'tool' as const,
      id: 'cat-1',
      title: 'exec_command',
      toolKind: 'execute',
      command: 'cat apps/server/src/index.ts',
      status: 'completed',
      output: 'export {}',
    },
    {
      kind: 'tool' as const,
      id: 'rg-2',
      title: 'exec_command',
      toolKind: 'execute',
      command: 'rg -n "repliesTo" apps/server/src',
      status: 'completed',
      output: 'no matches',
    },
  ];

  it('demotes startup warning, folds consecutive read checks into one expandable Checked row, and keeps arguments behind a toggle', () => {
    const renderer = render(<TurnStepsLine items={ITEMS_32233} />);
    const group = renderer.root.findByProps({ testID: 'tool-run-group-boot-warn' });
    expect(group.props.accessibilityLabel).toBe('Checked schedules, open steps');
    expect(renderedText(renderer)).not.toContain('failed');

    expandRun(renderer, 'boot-warn');
    const foldRow = renderer.root.findByProps({ testID: 'tool-read-fold-read-fold-read-skill' });
    expect(foldRow).toBeTruthy();
    expect(renderedText(renderer)).not.toContain('5 checks');
    expect(renderedText(renderer)).toContain('Checked');
    expect(foldRow.findAllByType('Text').map((node: any) => node.props.fontFamily)).toContain('IBMPlexMono-Regular');
    const startup = renderer.root.findByProps({ testID: 'tool-ledger-line-boot-warn' });
    expect(startup.findAllByType('Text').map((node: any) => node.props.children)).toContain('Startup');
    const foldPress = foldRow.findAll((n: any) => n.type === 'XStack' && typeof n.props.onPress === 'function')[0];
    act(() => foldPress.props.onPress());

    const expandedText = renderedText(renderer);
    expect(expandedText).not.toContain('Action failed');
    expect(expandedText).not.toContain('the code');
    expect(expandedText).not.toContain('a file');
    expect(expandedText).not.toContain('mcp.beeline-agent.wake');
    expect(expandedText).toContain('waiting-and-wakes/SKILL.md');
    expect(
      renderer.root
        .findByProps({ testID: 'tool-ledger-line-rg-1' })
        .findAllByType('Text')
        .map((n: any) => n.props.children),
    ).toContain('rg -n "schedule" apps/server/src');
    expect(expandedText).toContain('Listed');
    expect(expandedText).toContain('schedules');

    const wakePress = renderer.root
      .findByProps({ testID: 'tool-ledger-line-wake-list' })
      .findAll((n: any) => n.type === 'XStack' && typeof n.props.onPress === 'function')[0];
    act(() => wakePress.props.onPress());
    expect(renderer.root.findByProps({ testID: 'tool-output-array-cards' })).toBeTruthy();
    expect(renderer.root.findAllByProps({ testID: 'tool-output-input' })).toHaveLength(0);
    act(() => renderer.root.findByProps({ testID: 'tool-output-raw-toggle' }).props.onPress());
    const inputBlock = renderer.root.findByProps({ testID: 'tool-output-input' });
    expect(inputBlock).toBeTruthy();
    expect(inputBlock.findAllByType('Text').map((n: any) => n.props.children).join('\n')).toContain(
      '"action": "list"',
    );
  });

  it('keeps Failed intact on line one with flexShrink=0 and places the failure reason on line two', () => {
    const renderer = render(
      <TurnStepsLine
        items={[
          {
            kind: 'tool',
            id: 'real-fail',
            title: 'exec_command',
            toolKind: 'execute',
            command: 'npm run typecheck --workspace apps/server',
            status: 'failed',
            output: 'src/index.ts(12,5): error TS2322: Type string is not assignable to number',
          },
        ]}
      />,
    );
    expandRun(renderer, 'real-fail');
    const row = renderer.root.findByProps({ testID: 'tool-ledger-line-real-fail' });
    const failedText = row
      .findAllByType('Text')
      .find((node: any) => node.props.children === 'Failed');
    expect(failedText.props.flexShrink).toBe(0);
    expect(failedText.props.numberOfLines).toBe(1);
    const reason = renderer.root.findByProps({ testID: 'activity-reason-real-fail' });
    expect(reason.props.children).toContain('error TS2322');
    // Line 1 XStack does not contain the reason node; reason sits on its own second line.
    expect(reason.parent.type).toBe('YStack');
  });

  it('keeps multiline mutating commands visible and preserves newlines in the visible command box', () => {
    const renderer = render(
      <TurnStepsLine
        items={[
          {
            kind: 'tool',
            id: 'read-1',
            title: 'Read',
            toolKind: 'read',
            files: [{ path: 'apps/server/src/index.ts' }],
            status: 'completed',
          },
          {
            kind: 'tool',
            id: 'multi-write',
            title: 'exec_command',
            toolKind: 'execute',
            command: 'ls\nmkdir scratch',
            status: 'completed',
            output: 'created scratch',
          },
        ]}
      />,
    );
    expandRun(renderer, 'read-1');
    const row = renderer.root.findByProps({ testID: 'tool-ledger-line-multi-write' });
    expect(row.findAllByType('Text').map((n: any) => n.props.children)).toContain(
      'ls; mkdir scratch',
    );
    const rowPress = row.findAll((n: any) => n.type === 'XStack' && typeof n.props.onPress === 'function')[0];
    act(() => rowPress.props.onPress());
    expect(renderer.root.findAllByProps({ testID: 'tool-output-raw-toggle' })).toHaveLength(0);
    const commandBlock = renderer.root.findByProps({ testID: 'tool-output-command' });
    expect(commandBlock.findAllByType('Text').map((n: any) => n.props.children)).toContain(
      'ls\nmkdir scratch',
    );
  });

  it('uses stored grant argv in the detail while keeping the existing row label', () => {
    const renderer = render(<TurnStepsLine items={[{
      kind: 'tool',
      id: 'grant',
      title: 'mcp__beeline_agent__run_granted_command',
      input: JSON.stringify({ argv: ['npm', 'test', '--', 'smoke'] }),
      status: 'completed',
      output: 'ran under grant 15409889-8b00-4e5a-b226-86e4f5d0ba52: exit 0\nSmoke tests passed.',
    }]} />);
    expandRun(renderer, 'grant');
    const row = renderer.root.findByProps({ testID: 'tool-ledger-line-grant' });
    expect(row.findAllByType('Text').map((node: any) => node.props.children)).toContain('granted command');
    const press = row.findAll((node: any) => node.type === 'XStack' && typeof node.props.onPress === 'function')[0];
    act(() => press.props.onPress());
    expect(renderer.root.findByProps({ testID: 'activity-inspector-title' }).props.children).toBe('npm test -- smoke');
    expect(renderer.root.findByProps({ testID: 'tool-output-text' }).props.children).toBe('exit 0\nSmoke tests passed.');
    expect(renderer.root.findAllByProps({ testID: 'tool-output-raw-toggle' })).toHaveLength(0);
  });

  it('uses the structured receipt as the title and omits the duplicate receipt in the body', () => {
    const receipt = 'Updated "Morning card" · next run Thu (9:00 a.m. ET) · replies to @lunchboxfortwo';
    const renderer = render(
      <TurnStepsLine
        items={[
          {
            kind: 'tool',
            id: 'wake-upd',
            title: 'mcp.beeline-agent.wake',
            toolKind: 'other',
            status: 'completed',
            input: JSON.stringify({ action: 'update', trigger: 'schedule', scheduleId: 's1' }),
            output: JSON.stringify({
              scheduleId: 's1',
              receipt,
              repliesTo: { identityId: 'u1', handle: 'lunchboxfortwo' },
              approvedBy: { identityId: 'u1', handle: 'lunchboxfortwo', sourceMessageId: 'm1' },
            }),
          },
        ]}
      />,
    );
    expandRun(renderer, 'wake-upd');
    const row = renderer.root.findByProps({ testID: 'tool-ledger-line-wake-upd' });
    const rowTexts = row.findAllByType('Text').map((n: any) => n.props.children);
    expect(rowTexts).toContain('Updated');
    expect(rowTexts.join(' ')).toContain('Morning card');
    expect(rowTexts.join(' ')).toContain('replies to @lunchboxfortwo');

    const rowPress = row.findAll((n: any) => n.type === 'XStack' && typeof n.props.onPress === 'function')[0];
    act(() => rowPress.props.onPress());
    expect(renderer.root.findByProps({ testID: 'activity-inspector-title' }).props.accessibilityLabel).toContain(receipt);
    expect(renderer.root.findAllByProps({ testID: 'tool-output-receipt' })).toHaveLength(0);
    const sheetText = renderedText(renderer);
    expect(sheetText).not.toContain('No output saved');
    expect(sheetText).toContain('lunchboxfortwo');
  });

  it.each([
    { receipt: undefined, queued: true },
    { receipt: 'Queued for review', queued: true },
    { receipt: undefined, queued: false },
    { receipt: 'Queued for review', queued: true, blockOnly: true },
    { receipt: 'Queued for review in #helper-index-flake', queued: true, blockOnly: true, redactPlace: true },
  ])('Reproduction R3: shows the saved handoff byline ($receipt, queued: $queued, block only: $blockOnly)', ({ receipt, queued, blockOnly, redactPlace }) => {
    const crayonHex = '784c9656dbf5b4ca97f1ffc471981766a88e86ae2c965df213c6bbe1421146f4';
    const threadUuid = 'b71a2a24-3d77-4b74-abb9-d6584d6fa119';
    const savedReceipt = redactPlace ? receipt?.replace('#helper-index-flake', threadUuid) : receipt;
    const result = JSON.stringify({ queued, receipt: savedReceipt });
    const receiptInOutput = receipt && !blockOnly;
    const renderer = render(
      <TurnStepsLine
        lookup={{
          participants: [{ pubkey: crayonHex, handle: 'crayon', name: 'Crayon' }],
          channelIndex: {
            rooms: [{ channelId: '11111111-1111-4111-8111-111111111111', name: 'beeline' }],
            corners: [
              {
                channelId: threadUuid,
                parentChannelId: '11111111-1111-4111-8111-111111111111',
                name: 'helper-index-flake',
                roomName: 'beeline',
              },
            ],
          },
          speakerName: 'Ruby',
        }}
        items={[
          {
            kind: 'tool',
            id: 'handoff-1',
            title: 'mcp__beeline-agent__message',
            toolKind: 'other',
            status: 'completed',
            input: JSON.stringify({
              type: 'normal',
              address: `${crayonHex}@${threadUuid}`,
              text: 'Write the read-only snapshot to its own file before pushing for Speedy.',
            }),
            ...(blockOnly ? { blocks: [{ kind: 'json', text: result }] } : { output: result }),
          },
        ]}
      />,
    );
    const trigger = renderer.root.findByProps({ testID: 'tool-run-group-handoff-1' });
    expect(trigger.props.accessibilityLabel).toBe(receiptInOutput ? 'Sent message, open steps' : 'Sent to @crayon, open steps');
    expect(renderedText(renderer)).not.toContain('784c96');
    expect(renderedText(renderer)).not.toContain('b71a2a24');

    expandRun(renderer, 'handoff-1');
    const openText = renderedText(renderer);
    expect(openText).toContain(receiptInOutput ? receipt : '@crayon');
    if (!receiptInOutput) expect(openText).toContain('#helper-index-flake');
    expect(openText).not.toContain('784c96');
    // Zero accent color tokens on row verbs or @handles
    const handoffColors = renderer.root
      .findByProps({ testID: 'tool-ledger-line-handoff-1' })
      .findAllByType('Text')
      .map((n: any) => n.props.color);
    expect(handoffColors).not.toContain('needsYou');
    expect(handoffColors).not.toContain('added');
    expect(handoffColors).not.toContain('removed');

    const rowPress = renderer.root
      .findByProps({ testID: 'tool-ledger-line-handoff-1' })
      .findAll((n: any) => n.type === 'XStack' && typeof n.props.onPress === 'function')[0];
    act(() => rowPress.props.onPress());
    const card = renderer.root.findByProps({ testID: 'tool-output-sent-message' });
    expect(card).toBeTruthy();
    if (receiptInOutput) {
      expect(renderer.root.findByProps({ testID: 'activity-inspector-title' }).props.children).toBe('Sent message to @crayon');
    }
    const status = receipt ?? (queued ? 'Queued' : undefined);
    expect(card.findAllByType('Text').map((node: any) => node.props.children))
      .toContain(status ? `Ruby to Crayon · ${status}` : 'Ruby to Crayon');
    expect(renderedText(renderer)).not.toContain(threadUuid);
    expect(renderedText(renderer)).toContain('Write the read-only snapshot to its own file');
  });

  it('renders flush-left monochrome Stone rows with Searched verb, aligned verb column, folded reads, and zero accent colors on stats', () => {
    const webRenderer = render(
      <TurnStepsLine
        items={[
          {
            kind: 'tool',
            id: 'ws-1',
            title: 'search_web',
            toolKind: 'search',
            input: JSON.stringify({ query: '"Claude Code" OpenCode agent activity progress' }),
            output: 'Claude Code and OpenCode interleave prose and tool steps chronologically.\n\nhttps://docs.anthropic.com/en/docs/claude-code',
            status: 'completed',
          },
          {
            kind: 'tool',
            id: 'ws-2',
            title: 'search_web',
            toolKind: 'search',
            input: JSON.stringify({ query: 'AI agent chat UI tool call collapsed summary' }),
            output: 'Modern tools show outcome summaries instead of step counts.',
            status: 'completed',
          },
        ]}
      />,
    );
    expect(webRenderer.root.findByProps({ testID: 'tool-run-group-ws-1' }).props.accessibilityLabel).toBe(
      'Searched web, open steps',
    );
    expandRun(webRenderer, 'ws-1');
    const webText = renderedText(webRenderer);
    expect(webText).toContain('Searched');
    expect(webText).not.toContain('Found');
    expect(webRenderer.root.findByProps({ testID: 'tool-ledger-line-ws-1' })).toBeTruthy();
    expect(webRenderer.root.findByProps({ testID: 'tool-ledger-line-ws-2' })).toBeTruthy();

    const codeRenderer = render(
      <TurnStepsLine
        items={[
          { kind: 'tool', id: 'r1', title: 'Read', toolKind: 'read', files: [{ path: 'src/ThreadHeader.tsx' }], status: 'completed' },
          { kind: 'tool', id: 'r2', title: 'Read', toolKind: 'read', files: [{ path: 'src/ChevronGlyph.tsx' }], status: 'completed' },
          { kind: 'tool', id: 'r3', title: 'Read', toolKind: 'read', files: [{ path: 'src/ActivityTimeline.tsx' }], status: 'completed' },
          {
            kind: 'tool',
            id: 'e1',
            title: 'Edit',
            toolKind: 'edit',
            files: [{ path: 'src/ChevronGlyph.tsx', status: 'M', addedLines: 2, removedLines: 1, diff: '@@ -1 +1 @@\n-a\n+b\n+c' }],
            status: 'completed',
          },
          {
            kind: 'tool',
            id: 't1',
            title: 'Bash',
            toolKind: 'execute',
            command: 'vitest run sources/buzz/alignment',
            status: 'completed',
          },
        ]}
      />,
    );
    expect(codeRenderer.root.findByProps({ testID: 'tool-run-group-r1' }).props.accessibilityLabel).toBe(
      'Edited ChevronGlyph.tsx · ran tests, open steps',
    );
    expandRun(codeRenderer, 'r1');
    const list = codeRenderer.root.findByProps({ testID: 'activity-inspector-list' });
    expect(list.props.borderLeftWidth).toBeUndefined();
    const fold = codeRenderer.root.findByProps({ testID: 'tool-read-fold-read-fold-r1' });
    expect(JSON.stringify(fold.toJSON?.() ?? renderedText(codeRenderer))).toContain(
      'ThreadHeader.tsx, ChevronGlyph.tsx +1',
    );
    const editRow = codeRenderer.root.findByProps({ testID: 'tool-ledger-line-e1' });
    const editColors = editRow.findAllByType('Text').map((n: any) => n.props.color);
    expect(editColors).not.toContain('added');
    expect(editColors).not.toContain('removed');
    expect(editColors).not.toContain('needsYou');
    const editedVerb = editRow.findAllByType('Text').find((n: any) => n.props.children === 'Edited');
    expect(editedVerb.props.minWidth).toBe(68);
  });
});

describe('edit and write rows', () => {
  const flattenText = (node: unknown): string => {
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(flattenText).join('');
    if (node && typeof node === 'object') {
      const obj = node as { children?: unknown; props?: { children?: unknown } };
      if (obj.children !== undefined) return flattenText(obj.children);
      if (obj.props?.children !== undefined) return flattenText(obj.props.children);
    }
    return '';
  };

  it.each([
    ['edit', { status: 'M', diff: '@@ -1,1 +1,1 @@\n-<title>Old</title>\n+<title>New</title>' }, '<title>New</title>', undefined, undefined],
    ['edit', { status: 'M' }, 'Change not captured', undefined, undefined],
    ['write', {}, 'Change not captured', undefined, undefined],
    ['edit', { status: 'M' }, 'Change not captured', 'Successfully replaced text in web/head.html.', 'completed'],
    ['write', {}, 'Change not captured', 'EACCES: permission denied, open web/head.html', 'failed'],
  ])('a tapped %s row opens the change or says it was not captured', (toolKind, file, expected, output, status) => {
    const renderer = render(
      <TurnStepsLine
        items={[
          {
            kind: 'tool',
            id: 'edit',
            title: toolKind,
            toolKind,
            input: 'web/head.html',
            status: status ?? 'completed',
            ...(output ? { output } : {}),
            files: [{ path: 'web/head.html', ...file }],
          },
        ]}
      />,
    );
    expandRun(renderer, 'edit');
    const pressable = renderer.root
      .findByProps({ testID: 'tool-ledger-line-edit' })
      .findAll((node: any) => node.type === 'XStack' && typeof node.props.onPress === 'function')[0];
    expect(pressable?.props.onPress).toBeTypeOf('function');
    act(() => pressable.props.onPress());
    const scroll = renderer.root.findByProps({ testID: 'tool-output-scroll' });
    const sheet = flattenText(scroll);
    expect(sheet).toContain(expected);
    if ('diff' in file) {
      expect(sheet).toContain('+');
      expect(sheet).toContain('<title>Old</title>');
    }
    if (expected === 'Change not captured') {
      expect(sheet).toContain("The agent's runtime did not send the change to web/head.html.");
    }
    if (output) expect(sheet).toContain(output.split(',')[0]);
  });
});

it('keeps MCP machine labels without duplicating or recasing the tool name', () => {
  const renderer = render(<TurnStepsLine items={[{
    kind: 'tool', id: 'mcp-read', title: 'mcp__filesystem__read_file',
    input: 'example.ts', status: 'completed', output: 'contents',
  }]} />);
  expandRun(renderer, 'mcp-read');
  const row = renderer.root.findByProps({ testID: 'tool-ledger-line-mcp-read' });
  const texts = row.findAll((node: any) => node.type === 'Text')
    .map((node: any) => node.props.children).filter((value: unknown) => typeof value === 'string');
  expect(texts).toContain('read_file example.ts');
  expect(texts).not.toContain('Read_file');
  expect(texts.filter((text: string) => text.includes('read_file'))).toHaveLength(1);
});


it('uses the theme accent for Failed with no duplicate cross for a failed named MCP tool', () => {
  const renderer = render(<TurnStepsLine items={[{
    kind: 'tool', id: 'mcp-failure', title: 'mcp__example__read_file',
    command: 'mcp__example__read_file example.ts', input: 'example.ts',
    output: 'permission denied', status: 'failed',
  }]} />);
  expandRun(renderer, 'mcp-failure');
  const row = renderer.root.findByProps({ testID: 'tool-ledger-line-mcp-failure' });
  const texts = row.findAll((node: any) => node.type === 'Text');
  expect(texts.map((node: any) => node.props.children)).toContain('read_file example.ts');
  const failed = texts.find((node: any) => node.props.children === 'Failed');
  expect(failed).toBeDefined();
  expect(failed.props.color).toBe('needsYou');
  expect(renderedText(renderer)).not.toContain('✗');
  expect(texts.map((node: any) => node.props.children)).not.toContain('Read_file');
});
