vi.mock('@/sync/transport/monolith-operation',()=>({monolithPhoneOperation:(name:string,args:unknown)=>{if(name!=='readRoomTools')throw Error('Unexpected operation');return toolReader(args);}}));
const toolReader=vi.hoisted(()=>vi.fn());
import * as React from 'react';
import { useFonts } from 'expo-font';
vi.mock('expo-font', () => ({ useFonts: vi.fn(() => [true, null]) }));
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Spinner } from '@/ui/grammar';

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

vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock('./MonoMarkdown', () => ({
  MonoMarkdown: (props: any) => React.createElement('MonoMarkdown', props, props.markdown),
}));
vi.mock('./IdentityMark', () => ({
  IdentityMark: (props: any) => React.createElement('IdentityMark', props),
}));
vi.mock('./Button', () => ({ Button: (props: any) => React.createElement('Button', props, props.label) }));
vi.mock('./HullActionSheet', () => ({
  HULL_SHEET_INSET: 22,
  HullActionSheetModal: (props: any) =>
    React.createElement('HullActionSheetModal', props, props.children),
  HullActionSheetRow: (props: any) => React.createElement('HullActionSheetRow', props, props.label),
}));
vi.mock('react-native-reanimated', async () => {
  const ReactModule = await import('react');
  return {
    default: { View: (props: any) => ReactModule.createElement('AnimatedView', props, props.children) },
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

import * as Clipboard from 'expo-clipboard';
import { brass } from '@beeline/design-tokens';
import { ActivityTimeline, TurnStepsLine } from './ActivityTimeline';
import { ToolOutputBody } from './ToolOutputSheet';
import * as ledger from '@/buzz/tool-ledger';
import { foldSettledActivityRuns } from '@/buzz/room-view-presentation';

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

function hostNodes(renderer: ReactTestRenderer, pattern: RegExp) {
  return renderer.root.findAll(
    (node: { type: unknown; props: { testID?: string } }) =>
      typeof node.type === 'string' && pattern.test(node.props.testID ?? ''),
  );
}

const renderedText = (renderer: ReactTestRenderer) => JSON.stringify(renderer.toJSON());

function expandRun(renderer: ReactTestRenderer, id: string): void {
  act(() => renderer.root.findByProps({ testID: `tool-run-group-${id}` }).props.onPress());
}

const TOOLS = [
  {
    kind: 'tool' as const,
    id: 'read',
    title: 'read',
    toolKind: 'read',
    input: 'sources/gateway.ts',
    files: [{ path: 'sources/gateway.ts' }],
    status: 'completed',
  },
  {
    kind: 'tool' as const,
    id: 'failure',
    title: 'certification gate',
    toolKind: 'execute',
    command: 'pnpm fast-gate',
    output: 'sh: 1: pnpm: not found',
    status: 'failed',
  },
];

describe('one-line tool ledger', () => {
  it('renders one collapsed disclosure for the machine run — no cards', () => {
    const renderer = render(<ActivityTimeline active={false} items={TOOLS} />);
    expect(renderer.root.findByProps({ testID: 'tool-run-group-read' })).toBeTruthy();
    expect(hostNodes(renderer, /^tool-ledger-line-/)).toHaveLength(0);
    expandRun(renderer, 'read');
    expect(renderer.root.findByProps({ testID: 'tool-ledger-line-read' })).toBeTruthy();
    expect(renderer.root.findByProps({ testID: 'tool-ledger-line-failure' })).toBeTruthy();
    expect(hostNodes(renderer, /^corner-tool-summary$/)).toHaveLength(0);
    expect(renderedText(renderer)).not.toContain('TOOL CALLS');
    expect(renderedText(renderer)).not.toContain('FAILED');
  });

  it('keeps the one-line trigger mounted while the sheet lists the steps', () => {
    const renderer = render(<TurnStepsLine items={TOOLS} />);
    const [row] = hostNodes(renderer, /^tool-run-group-read$/);
    expect(row.props.minHeight).toBeGreaterThanOrEqual(44);
    expandRun(renderer, 'read');
    expect(hostNodes(renderer, /^tool-run-group-read$/)[0]).toBe(row);
    expect(row.findAllByProps({ numberOfLines: 1 }).length).toBeGreaterThan(0);
    const container = renderer.root.findByProps({ testID: 'tool-run-container-read' });
    expect(container.findAllByProps({ testID: 'tool-ledger-line-failure' })).toHaveLength(0);
    expect(renderer.root.findByProps({ testID: 'activity-inspector-list' }).findByProps({ testID: 'tool-ledger-line-failure' })).toBeTruthy();
  });

  it('a failed step carries its distilled reason inline, a success stays quiet', () => {
    const renderer = render(<ActivityTimeline active={false} items={TOOLS} />);
    expandRun(renderer, 'read');
    const text = renderedText(renderer);
    // The distilled reason rides the line; the raw envelope waits in the sheet.
    expect(text).toContain('command not found: pnpm');
    expect(text).not.toContain('pnpm: not found');
  });

  it('a transport envelope with a command opens the terminal-empty state', () => {
    const renderer = render(
      <ActivityTimeline
        items={[
          {
            kind: 'tool',
            id: 'shell',
            title: 'Bash',
            toolKind: 'execute',
            command: 'ls -la node_modules/.bin',
            status: 'exit 0',
            output: '[{"type":"terminal","terminalId":"exec-994c47ee"}]',
          },
        ]}
      />,
    );
    expandRun(renderer, 'shell');
    const text = renderedText(renderer);
    expect(text).toContain('ls -la node_modules/.bin');
    expect(text).not.toContain('terminalId');
    // Row wraps up to 2 lines with tail ellipsis instead of 1-line middle truncation.
    expect(
      renderer.root
        .findByProps({ testID: 'tool-ledger-line-shell' })
        .findAll(
          (node: { type: unknown; props: { ellipsizeMode?: string; numberOfLines?: number } }) =>
            node.type === 'Text' &&
            node.props.ellipsizeMode === 'tail' &&
            node.props.numberOfLines === 2,
        ),
    ).toHaveLength(1);
    const pressable = renderer.root
      .findByProps({ testID: 'tool-ledger-line-shell' })
      .findAll((node: any) => node.type === 'XStack' && typeof node.props.onPress === 'function')[0];
    expect(pressable.props.onPress).toBeTypeOf('function');
    act(() => pressable.props.onPress());
    expect(renderer.root.findByProps({ testID: 'tool-output-text' }).props.children).toBe(
      'No exit code or output was sent',
    );
  });

  it('names failed steps in the theme accent and omits settled verdict glyphs', () => {
    const renderer = render(<ActivityTimeline active={false} items={TOOLS} />);
    expandRun(renderer, 'read');
    expect(renderedText(renderer)).toContain('Failed');
    expect(renderedText(renderer)).not.toContain('✗');
    expect(renderedText(renderer)).not.toContain('✓');
    const failed = renderer.root.findAllByType('Text').find((node: any) => node.props.children === 'Failed');
    expect(failed.props.color).toBe('needsYou');
    expect(failed.props.fontFamily).toBe('SpaceGrotesk-Regular');
  });

  it('the live turn’s running step shows the Running verb and no row spinner (single-turn-progress-1)', () => {
    const renderer = render(
      <ActivityTimeline
        active
        items={[
          {
            kind: 'tool',
            id: 'live',
            title: 'Bash',
            toolKind: 'execute',
            command: 'npm run build',
            status: 'exit 0',
          },
        ]}
      />,
    );
    expandRun(renderer, 'live');
    expect(
      renderer.root.findAll((node: any) => typeof node.props.testID === 'string' && node.props.testID.startsWith('activity-verdict-')),
    ).toHaveLength(0);
    expect(renderer.root.findAllByType(Spinner)).toHaveLength(0);
    expect(renderer.root.findAll((node: any) => node.props.children === 'Running').length).toBeGreaterThan(0);

    // A live activeTool row renders its live label and opens output on tap without a duplicate Spinner.
    const activeToolId = 'a'.repeat(64);
    const liveRow = render(
      <ActivityTimeline
        active
        items={[]}
        activeTool={{ id: activeToolId, kind: 'command' }}
      />,
    );
    expect(liveRow.root.findAllByType(Spinner)).toHaveLength(0);
    const trigger = hostNodes(liveRow, /^tool-run-group-/)[0]!;
    expect(trigger.props.accessibilityLabel).toBe('Running command, open output');
    expect(renderedText(liveRow)).toContain('Running command');
    act(() => trigger.props.onPress());
    expect(liveRow.root.findByProps({ testID: 'activity-inspector-modal' }).props.visible).toBe(true);
    const builds = vi.spyOn(ledger, 'foldConsecutiveReadLines');
    try {
      act(() => liveRow.update(<ActivityTimeline active items={[]}
        activeTool={{ id: activeToolId, kind: 'command' }} messageDraft="Next live tick" />));
      expect(liveRow.root.findByType(ToolOutputBody)).toBeTruthy();
      expect(builds).not.toHaveBeenCalled();
    } finally {
      builds.mockRestore();
      act(() => liveRow.unmount());
    }
  });

  it('omits chevron and onPress on zero-detail & path-only rows while inspectable rows remain 44pt buttons', () => {
    const renderer = render(
      <ActivityTimeline
        active={false}
        items={[
          TOOLS[0]!,
          TOOLS[1]!,
          { kind: 'tool', id: 'bare', title: 'Ran project task', toolKind: 'execute' },
          { kind: 'note', id: 'note1', title: 'Note', text: 'Interim note prose.' },
          { kind: 'summary', title: 'Summary', rollup: { read: 4 } },
          {
            kind: 'tool',
            id: 'term-empty',
            title: 'exec_command',
            toolKind: 'execute',
            output: '[{"type":"terminal","terminalId":"exec-1"}]',
          },
        ]}
      />,
    );
    expandRun(renderer, 'read');
    const inspectablePress = renderer.root
      .findByProps({ testID: 'tool-ledger-line-failure' })
      .findAll((node: any) => node.type === 'XStack' && typeof node.props.onPress === 'function');
    expect(inspectablePress).toHaveLength(1);
    expect(inspectablePress[0].props.accessibilityRole).toBe('button');

    for (const id of ['read', 'bare', 'note1', 'summary-0', 'term-empty']) {
      const row = renderer.root.findByProps({ testID: `tool-ledger-line-${id}` });
      expect(row.props.onPress).toBeUndefined();
      expect(
        row.findAll((node: any) => typeof node.props?.onPress === 'function'),
      ).toHaveLength(0);
      expect(
        row.findAll((node: any) => node.props?.direction === 'right'),
      ).toHaveLength(0);
    }
  });

  it('does not synthesize ledger rows from thought receipts', () => {
    const renderer = render(
      <ActivityTimeline
        active={false}
        items={[
          { kind: 'thinking', title: 'Thinking', text: 'private reasoning' },
          { kind: 'summary', title: 'thinking 51', thoughtMs: 51_000 },
        ]}
      />,
    );
    expect(renderer.toJSON()).toBeNull();
  });
});

describe('grouping consecutive steps', () => {
  const call = (id: string, status: 'completed' | 'failed' = 'completed') => ({
    kind: 'tool' as const,
    id,
    title: 'Bash',
    toolKind: 'execute',
    command: id,
    status,
  });

  it.each([1, 2, 3])('a %i-step run renders as one collapsed disclosure', (count) => {
    const renderer = render(
      <ActivityTimeline
        active={false}
        items={Array.from({ length: count }, (_, index) => call(String.fromCharCode(97 + index)))}
      />,
    );
    expect(hostNodes(renderer, /^tool-ledger-line-/)).toHaveLength(0);
    expect(hostNodes(renderer, /^tool-run-group-/)).toHaveLength(1);
    expect(renderer.root.findByProps({ testID: 'tool-run-group-a' }).props.accessibilityLabel).toBe(
      'Ran command, open steps',
    );
  });

  it('an unbroken longer run folds into one outcome-only summary line with bold ink failures', () => {
    const renderer = render(
      <ActivityTimeline
        active={false}
        items={[
          call('a'),
          call('b'),
          call('c', 'failed'),
          call('d', 'failed'),
          call('e', 'failed'),
          call('f', 'failed'),
        ]}
      />,
    );
    expect(hostNodes(renderer, /^tool-ledger-line-/)).toHaveLength(0);
    const group = renderer.root.findByProps({ testID: 'tool-run-group-a' });
    expect(group.props.accessibilityLabel).toBe('Ran command · 4 failed, open steps');
    expect(group.props.accessibilityState).toEqual({ expanded: false });
    expect(renderedText(renderer)).toContain('4 failed');
    const failNode = renderer.root.findAllByType('Text').find((node: any) => node.props.children === '4 failed');
    expect(failNode.props.color).toBe('ink');
    expect(failNode.props.fontFamily).toBe('SpaceGrotesk-SemiBold');
    expect(
      renderer.root.findAll(
        (node: { type: unknown; props: { style?: unknown } }) =>
          node.type === 'Text' &&
          Array.isArray(node.props.style) &&
          node.props.style.includes(brass.obsidian.accent) === false,
      ),
    ).toBeTruthy();
  });

  it('the inspector scrolls long lists and closes back to the disclosure', () => {
    const renderer = render(
      <ActivityTimeline active={false} items={[call('a'), call('b'), call('c'), call('d')]} />,
    );
    act(() => renderer.root.findByProps({ testID: 'tool-run-group-a' }).props.onPress());
    expect(hostNodes(renderer, /^tool-ledger-line-/)).toHaveLength(4);
    expect(renderer.root.findAllByProps({ testID: 'tool-run-scroll-a' })).toHaveLength(0);
    expect(
      renderer.root.findByProps({ testID: 'tool-run-group-a' }).props.accessibilityState,
    ).toEqual({ expanded: false });
    act(() => renderer.root.findByProps({ testID: 'activity-inspector-modal' }).props.onRequestClose());
    expect(hostNodes(renderer, /^tool-ledger-line-/)).toHaveLength(0);

    const steps = Array.from({ length: 53 }, (_, index) => ({
      ...call(`step-${index}`), output: 'Test output',
    }));
    const longRenderer = render(<ActivityTimeline active={false} items={steps} />);
    const trigger = longRenderer.root.findByProps({ testID: 'tool-run-group-step-0' });
    act(() => trigger.props.onPress());
    const title = longRenderer.root.findByProps({ testID: 'activity-inspector-title' });
    expect(title.props.children).toBe(trigger.props.accessibilityLabel.replace(', open steps', ''));
    expect(longRenderer.root.findByProps({ testID: 'activity-inspector-list' }).props.nestedScrollEnabled).toBe(true);
    const rows = hostNodes(longRenderer, /^tool-ledger-line-/);
    expect(rows).toHaveLength(53);
    expect(rows[0].findByProps({ accessibilityRole: 'button' }).props.borderTopWidth).toBe(0);
    expect(rows[1].findByProps({ accessibilityRole: 'button' }).props.borderTopWidth).toBe(1);
    act(() => rows[0].findByProps({ accessibilityRole: 'button' }).props.onPress());
    expect(longRenderer.root.findByProps({ testID: 'activity-inspector-title' }).props).toMatchObject({
      children: 'step-0', numberOfLines: 1, ellipsizeMode: 'middle',
    });
    expect(renderedText(longRenderer)).not.toMatch(/Turn ·|Previous sibling|Next sibling|‹ Prev|Next ›/);
  });

  it('thought timing does not change tool grouping', () => {
    const renderer = render(
      <ActivityTimeline
        active={false}
        items={[
          { kind: 'summary', title: 'thinking 48', thoughtMs: 48_000 },
          call('a'),
          call('b'),
          call('c'),
          call('d'),
        ]}
      />,
    );
    expect(renderer.root.findByProps({ testID: 'tool-run-group-a' }).props.accessibilityLabel).toBe(
      'Ran command, open steps',
    );
  });
});

describe('a reply’s steps line', () => {
  const note = (id: string, text: string) => ({ kind: 'note' as const, id, title: 'Note', text });
  const tool = (id: string, title: string) => ({
    kind: 'tool' as const,
    id,
    title,
    toolKind: 'other',
    status: 'completed',
  });
  const STEPS = [
    note('n1', 'Now close the Play declaration corner.'),
    tool('t1', 'ToolSearch'),
    tool('t2', 'close_corner'),
    note('n2', 'I’ll check the corner’s blocker.\n\nThen decide whether it stays parked.'),
    tool('t3', 'corner_status'),
    tool('t4', 'order'),
  ];

  it('summarizes mixed tools and notes without step or note counts', () => {
    const renderer = render(<TurnStepsLine items={STEPS} />);
    const group = renderer.root.findByProps({ testID: 'tool-run-group-n1' });
    expect(group.props.accessibilityLabel).toBe('Ran command, open steps');
    expect(group.props.accessibilityLabel).not.toMatch(/\d+\s+steps/);
    expect(hostNodes(renderer, /^tool-ledger-line-/)).toHaveLength(0);
  });

  it('expands to every note in full, in order, between the tool lines', () => {
    const renderer = render(<TurnStepsLine items={STEPS} />);
    expandRun(renderer, 'n1');
    expect(hostNodes(renderer, /^tool-ledger-line-/).map((node: { props: { testID?: string } }) => node.props.testID)).toEqual([
      'tool-ledger-line-n1',
      'tool-ledger-line-t1',
      'tool-ledger-line-t2',
      'tool-ledger-line-n2',
      'tool-ledger-line-t3',
      'tool-ledger-line-t4',
    ]);
    const second = renderer.root.findByProps({ testID: 'tool-ledger-line-n2' });
    // The whole note, never cut to one line, and no verdict mark.
    expect(second.findByType('MonoMarkdown' as never).props.markdown).toBe(
      'I’ll check the corner’s blocker.\n\nThen decide whether it stays parked.',
    );
    expect(hostNodes(renderer, /^activity-verdict-n/)).toHaveLength(0);
    expect(hostNodes(renderer, /^activity-verdict-t/)).toHaveLength(0);
  });

  it('joins a long run split across continuing notes back into one note', () => {
    const renderer = render(
      <TurnStepsLine
        items={[
          note('n1', 'First half, '),
          { ...note('n1b', 'second half.'), continues: true },
          tool('t1', 'ToolSearch'),
        ]}
      />,
    );
    expect(
      renderer.root.findByProps({ testID: 'tool-run-group-n1' }).props.accessibilityLabel,
    ).toBe('Checked tools, open steps');
    expandRun(renderer, 'n1');
    expect(
      renderer.root
        .findByProps({ testID: 'tool-ledger-line-n1' })
        .findByType('MonoMarkdown' as never).props.markdown,
    ).toBe('First half, second half.');
  });

  it('a reply with notes only reads as notes', () => {
    const renderer = render(<TurnStepsLine items={[note('n1', 'Checked.')]} />);
    expect(
      renderer.root.findByProps({ testID: 'tool-run-group-n1' }).props.accessibilityLabel,
    ).toBe('Note, open steps');
  });

  it('a reply with no steps renders nothing', () => {
    expect(render(<TurnStepsLine items={[]} />).toJSON()).toBeNull();
  });
});

describe('the output sheet', () => {
  it.each([
    ...[ActivityTimeline, TurnStepsLine].flatMap(Component => [
      [Component, undefined, 'completed'],
      [Component, 'Output hidden: contains a secret.', 'completed'],
      [Component, 'Output hidden: contains a secret.', 'failed'],
    ] as const),
  ] as const)(
    'shows an empty or hidden output without a copy control (%s, %s, %s)', (Component, output, status) => {
      const renderer = render(<Component items={[{
        kind: 'tool', id: 'empty', title: 'Read', toolKind: 'read', status, output,
        requestedBy: { pubkey: 'owner', name: 'lunchbox' },
      }]} />);
      expandRun(renderer, 'empty');
      act(() => renderer.root.findByProps({ testID: 'tool-ledger-line-empty' }).props.onPress());
      expect(renderer.root.findByType(ToolOutputBody).props.subtitle).toBe(status === 'failed' ? output : "at lunchbox's request");
      expect(renderer.root.findAllByProps({ testID: 'tool-output-copy' })).toHaveLength(0);
      expect(renderer.root.findByProps({ testID: 'tool-output-text' }).props.children).toBe(output ?? 'No output captured for this step.');
    },
  );

  it('a tap opens the full raw output — flat, mono, no inline expansion in the transcript', () => {
    const renderer = render(
      <ActivityTimeline
        items={[
          {
            kind: 'tool',
            id: 'long',
            title: 'Bash',
            toolKind: 'execute',
            command: 'npm test',
            status: 'exit 0',
            output: Array.from({ length: 9 }, (_, index) => `line ${index + 1}`).join('\n'),
          },
        ]}
      />,
    );
    expandRun(renderer, 'long');
    act(() => renderer.root.findByProps({ testID: 'tool-ledger-line-long' }).props.onPress());
    const sheet = renderer.root.findByType(ToolOutputBody);
    expect(renderer.root.findByProps({ testID: 'activity-inspector-modal' }).props.visible).toBe(true);
    expect(sheet.props.title).toBe('npm test');
    const scroll = renderer.root.findByProps({ testID: 'tool-output-scroll' });
    expect(scroll.props.maxHeight).toBeLessThan(844);
    expect(scroll.props.nestedScrollEnabled).toBe(true);
    // The WHOLE output, not a six-line slice with a more-tap.
    const text = renderedText(renderer);
    for (const line of ['line 1', 'line 7', 'line 9']) expect(text).toContain(line);
    expect(hostNodes(renderer, /^corner-tool-row-more-/)).toHaveLength(0);
    act(() => renderer.root.findByProps({ testID: 'activity-inspector-modal' }).props.onRequestClose());
    expect(renderer.root.findAllByProps({ testID: 'tool-output-sheet' })).toHaveLength(0);
  });

  it('the sheet body is selectable, and copy hands the raw detail to the clipboard', async () => {
    const renderer = render(
      <ActivityTimeline
        items={[
          {
            kind: 'tool',
            id: 'out',
            title: 'Bash',
            toolKind: 'execute',
            command: 'npm test',
            status: 'exit 0',
            output: 'tests passed',
          },
        ]}
      />,
    );
    expandRun(renderer, 'out');
    act(() => renderer.root.findByProps({ testID: 'tool-ledger-line-out' }).props.onPress());
    const body = renderer.root.findByProps({ testID: 'tool-output-text' });
    expect(body.props.userSelect).toBe('text');
    expect(body.props.children).toContain('tests passed');
    expect(Clipboard.setStringAsync).not.toHaveBeenCalled();
    await act(async () => {
      await renderer.root.findByProps({ testID: 'tool-output-copy' }).props.onPress();
    });
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(expect.stringContaining('tests passed'));
    expect(renderer.root.findByProps({ testID: 'tool-output-copy' }).props.label).toBe('Copied');
  });

  it('a failed call’s sheet leads with the distilled reason as the subtitle', () => {
    const renderer = render(<ActivityTimeline items={TOOLS} />);
    expandRun(renderer, 'read');
    act(() => renderer.root.findByProps({ testID: 'tool-ledger-line-failure' }).props.onPress());
    const sheet = renderer.root.findByType(ToolOutputBody);
    expect(sheet.props.subtitle).toBe('command not found: pnpm');
    expect(renderedText(renderer)).toContain('sh: 1: pnpm: not found');
  });

  it('keeps tool activity and quiet live ACP prose while omitting thought rows', () => {
    const renderer = render(
      <ActivityTimeline
        active
        items={[
          { kind: 'thinking', title: 'Thinking', text: 'weighing the two layouts' },
          { kind: 'summary', title: 'thinking 12', thoughtMs: 12_000 },
          { kind: 'tool', id: 'read', title: 'Read file', toolKind: 'read', input: 'src/app.ts' },
        ]}
        messageDraft="The reply is taking shape."
      />,
    );
    expect(hostNodes(renderer, /^tool-ledger-line-/)).toHaveLength(0);
    expect(renderer.root.findByProps({ testID: 'tool-run-group-read' })).toBeTruthy();
    expect(hostNodes(renderer, /thought/)).toHaveLength(0);
    const draft = hostNodes(renderer, /^activity-message-draft$/)[0]!;
    expect(draft.props.children).toBe('The reply is taking shape.');
    // The one plain Text carries the quiet tone the settle cross-fade fades
    // out of: the grammar's body style in secondary.
    const draftStyle = renderer.root.find((node: any) =>
      node.props.testID === 'activity-message-draft' && node.props.textStyle).props.textStyle;
    expect(draftStyle.fontFamily).toBe('SpaceGrotesk-Regular');
    expect(draftStyle.color).toBe('secondary');
  });

  it('prints who asked, in the sheet, not the transcript', () => {
    const renderer = render(
      <ActivityTimeline
        items={[
          {
            kind: 'tool',
            id: 'deploy',
            title: 'ran fly deploy -a preview under grant g-1 · asked by Alex',
            toolKind: 'execute',
            command: 'fly deploy -a preview',
            output: 'deployed',
            status: 'exit 0',
            requestedBy: { pubkey: 'b'.repeat(64), name: 'Alex' },
          },
        ]}
      />,
    );
    expect(renderedText(renderer)).not.toContain("at Alex's request");
    expandRun(renderer, 'deploy');
    act(() => renderer.root.findByProps({ testID: 'tool-ledger-line-deploy' }).props.onPress());
    expect(renderedText(renderer)).toContain("at Alex's request");
  });
});

describe('agent prose and drafts', () => {
  it('uses the Ledger paragraph rhythm without a second activity margin', () => {
    const continuation = render(
      <ActivityTimeline items={[]} messageDraft="The answer keeps arriving." testID="activity" />,
    );
    const continuing = hostNodes(continuation, /^activity$/)[0].props;
    // 4 above, 8 below: a 12 gap between one speaker's rows.
    expect(continuing).toMatchObject({ paddingTop: '1', paddingBottom: '2' });
    expect(continuing).not.toHaveProperty('marginBottom');

    const speaker = render(
      <ActivityTimeline
        handle="Clara"
        items={[]}
        messageDraft="A new speaker starts here."
        testID="activity"
      />,
    );
    const speakerProps = hostNodes(speaker, /^activity$/)[0].props;
    // The speaker-change air sits on the incoming visual top edge on BOTH
    // lists: a phone activity row is upright inside its cell, so the extra
    // air belongs on `paddingTop` here too, never on the tail edge.
    expect(speakerProps.paddingTop).toBe('4');
    expect(speakerProps.paddingBottom).toBe('2');
    expect(speakerProps).not.toHaveProperty('marginTop');
  });

  it('puts chronological speaker space on the incoming top edge', () => {
    const renderer = render(
      <ActivityTimeline
        chronological
        handle="Clara"
        items={[]}
        messageDraft="Desktop follows the same rhythm."
        testID="activity"
      />,
    );
    const props = hostNodes(renderer, /^activity$/)[0].props;
    expect(props.paddingTop).toBe('4');
    expect(props.paddingBottom).toBe('2');
  });

  it('renders durable corner narration after the live draft is gone', () => {
    const renderer = render(
      <ActivityTimeline
        active={false}
        items={[{ kind: 'output', title: 'Update', text: 'Found the boundary.' }]}
      />,
    );
    expect(renderer.root.findByProps({ testID: 'activity-narration-0' }).props.markdown).toBe(
      'Found the boundary.',
    );
  });

  it('renders the accumulating conversational draft beside the ledger lines', () => {
    const renderer = render(
      <ActivityTimeline
        active
        handle="Clara"
        items={TOOLS}
        messageDraft="The answer is arriving."
        stamp="now"
      />,
    );
    expect(hostNodes(renderer, /^activity-message-draft$/)[0]!.props.children).toBe(
      'The answer is arriving.',
    );
    // The draft lane is untouched by the ledger: prose stays prose, and the
    // tool lines do not borrow the draft's own tap budget.
    expect(hostNodes(renderer, /^tool-run-group-/)).toHaveLength(1);
    expect(hostNodes(renderer, /^tool-ledger-line-/)).toHaveLength(0);
  });

  it('keeps prose tight to the tool line it follows', () => {
    const renderer = render(
      <ActivityTimeline active items={[TOOLS[0]!]} messageDraft="The result follows the call." />,
    );

    // One step (4) above the draft.
    expect(
      renderer.root.findByProps({ testID: 'activity-message-draft' }).parent.props.marginTop,
    ).toBe('1');
  });

  it('prints streamed prose literally, never through the Markdown renderer or the thought lane', () => {
    const renderer = render(
      <ActivityTimeline
        active
        items={[
          {
            kind: 'thinking',
            title: 'Thinking',
            text: '**PRIVATE REASONING MUST NOT RENDER AS PROSE**',
          },
        ]}
        messageDraft="**The reply is ready**"
      />,
    );

    // Option A: the live lane is one plain Text. The finished reply, and the
    // durable corner narration above it, are the Markdown surfaces.
    expect(renderer.root.findAllByType('MonoMarkdown')).toEqual([]);
    const draft = hostNodes(renderer, /^activity-message-draft$/)[0]!;
    expect(draft.props.children).toBe('**The reply is ready**');
    expect(renderedText(renderer)).toContain('**The reply is ready**');
  });

  it("renders the settled row's sender line — face, name and time — on the live draft", () => {
    // Captain report C42: the streamed draft lane's sender line is exactly
    // the settled message's (`TranscriptLine`), so nothing changes visually
    // when the draft settles in place.
    const renderer = render(
      <ActivityTimeline
        active
        handle="Codex"
        stamp="14:02"
        items={[{ kind: 'tool', id: 'edit', title: 'Edit files', toolKind: 'edit' }]}
        messageDraft="Working on it now."
        mark={{ seed: 'agent-pubkey', kind: 'agent' }}
      />,
    );
    const mark = renderer.root.findByProps({ testID: 'chat-byline-mark' });
    expect(mark.props).toEqual(
      expect.objectContaining({ seed: 'agent-pubkey', kind: 'agent', size: 28 }),
    );
    expect(mark.props.alive).toBeUndefined();
    expect(renderer.root.findByProps({ testID: 'chat-byline-name' }).props.children).toBe('Codex');
    expect(renderer.root.findByProps({ testID: 'chat-byline-stamp' }).props.children).toBe('14:02');
  });

  it('renders no identity mark when no byline handle is present', () => {
    const renderer = render(
      <ActivityTimeline active items={TOOLS} mark={{ seed: 'agent-pubkey', kind: 'agent' }} />,
    );
    expect(renderer.root.findAllByProps({ testID: 'chat-byline-mark' })).toHaveLength(0);
  });
});

describe('folded historical transcripts', () => {
  const agent = 'b'.repeat(64);
  const row = (
    id: string,
    activity: Array<NonNullable<Parameters<typeof ActivityTimeline>[0]['items']>[number]>,
  ) => ({
    id,
    text: '',
    isUser: false,
    timestamp: Number(id.replace(/\D/g, '')),
    pubkey: agent,
    isAgentAuthor: true,
    isAgentActivity: true,
    requestId: 'turn-1',
    activity,
  });

  it('collapses every tool call in one turn despite narration between machine runs', () => {
    const call = (id: string) =>
      row(id, [
        {
          kind: 'tool',
          id,
          title: 'Read file',
          toolKind: 'read',
          input: `${id}.ts`,
          output: `contents of ${id}.ts`,
          status: 'completed',
        },
      ]);
    const narration = (id: string, text: string) =>
      row(id, [{ kind: 'output', title: 'Update', text }]);
    const folded = foldSettledActivityRuns([
      call('tool-1'),
      narration('prose-2', 'First boundary.'),
      call('tool-3'),
      call('tool-4'),
      narration('prose-5', 'Second boundary.'),
      call('tool-6'),
      call('tool-7'),
      call('tool-8'),
    ]);

    expect(folded.map((message) => message.id)).toEqual(['tool-1', 'prose-2', 'prose-5']);
    const renderer = render(
      <>
        {folded.map((message) => (
          <ActivityTimeline key={message.id} items={message.activity ?? []} />
        ))}
      </>,
    );
    expect(hostNodes(renderer, /^tool-run-group-/)).toHaveLength(1);
    expect(hostNodes(renderer, /^tool-ledger-line-/)).toHaveLength(0);
    expect(
      renderer.root.findByProps({ testID: 'tool-run-group-tool-1' }).props.accessibilityLabel,
    ).toBe('Checked files, open steps');

    expandRun(renderer, 'tool-1');
    const readFold = renderer.root.findByProps({ testID: 'tool-read-fold-read-fold-tool-1' });
    expect(readFold).toBeTruthy();
    expect(hostNodes(renderer, /^tool-ledger-line-/)).toHaveLength(0);
    const foldPress = readFold.findAll((node: any) => node.type === 'XStack' && typeof node.props.onPress === 'function')[0];
    act(() => foldPress.props.onPress());
    expect(hostNodes(renderer, /^tool-ledger-line-/)).toHaveLength(6);
    expect(
      renderer.root.findByProps({ testID: 'tool-ledger-line-tool-8' }).findAll((node: any) => node.type === 'XStack' && typeof node.props.onPress === 'function')[0]?.props.onPress,
    ).toBeTypeOf('function');
  });

  it('shows one group when only hidden rows separate two request ids', () => {
    const call = (id: string, requestId: string) => ({
      ...row(id, [
        {
          kind: 'tool',
          id,
          title: 'Read file',
          toolKind: 'read',
          input: `${id}.ts`,
          status: 'completed',
        },
      ]),
      requestId,
    });
    const folded = foldSettledActivityRuns([
      call('tool-1', 'turn-1'),
      {
        ...row('thought-2', [{ kind: 'thinking', title: 'Thinking', text: 'Checking.' }]),
        requestId: 'turn-2',
      },
      ...[3, 4, 5, 6, 7, 8].map((index) => call(`tool-${index}`, 'turn-2')),
    ]);

    const renderer = render(
      <>
        {folded.map((message) => (
          <ActivityTimeline key={message.id} items={message.activity ?? []} />
        ))}
      </>,
    );
    expect(
      hostNodes(renderer, /^tool-run-group-/).map(
        (node: { props: { accessibilityLabel?: string } }) => node.props.accessibilityLabel,
      ),
    ).toEqual(['Checked files, open steps']);
  });

  it('drops thinking-only rows while retaining summary tool lines', () => {
    const [group, ...rest] = foldSettledActivityRuns([
      row('note-1', [{ kind: 'summary', title: 'Summary', rollup: { read: 1 } }]),
      row('thought-2', [{ kind: 'thinking', title: 'Thinking', text: 'Checking.' }]),
      row('note-3', [{ kind: 'summary', title: 'Summary', rollup: { searched: 2 } }]),
    ]);
    expect(rest).toHaveLength(0);
    const renderer = render(<ActivityTimeline items={group.activity!} />);
    expect(hostNodes(renderer, /^tool-run-group-/)).toHaveLength(1);
    expect(hostNodes(renderer, /^tool-ledger-line-/)).toHaveLength(0);
    expect(hostNodes(renderer, /^corner-tool-summary$/)).toHaveLength(0);
  });

  it('renders a folded run of per-call rows as one group over all six calls (C55)', () => {
    const call = (id: string, status: 'completed' | 'failed') => ({
      id,
      text: '',
      isUser: false,
      timestamp: Number(id.slice(1)),
      pubkey: agent,
      isAgentAuthor: true,
      isAgentActivity: true,
      activity: [
        { kind: 'tool' as const, title: 'Bash', toolKind: 'execute', command: id, status },
      ],
    });
    const [group, ...rest] = foldSettledActivityRuns([
      call('t1', 'completed'),
      call('t2', 'completed'),
      call('t3', 'failed'),
      call('t4', 'failed'),
      call('t5', 'failed'),
      call('t6', 'failed'),
    ]);
    expect(rest).toHaveLength(0);
    const renderer = render(<ActivityTimeline active={false} items={group.activity!} />);
    expect(hostNodes(renderer, /^corner-tool-summary$/)).toHaveLength(0);
    expect(hostNodes(renderer, /^tool-run-group-/)).toHaveLength(1);
    expect(
      renderer.root.findByProps({ testID: 'tool-run-group-anonymous-0' }).props.accessibilityLabel,
    ).toBe('Ran command · 4 failed, open steps');
  });
});


it('keeps MCP machine labels without duplicating or recasing the tool name', () => {
  const renderer = render(<TurnStepsLine items={[{
    kind: 'tool', id: 'mcp-read', title: 'mcp__filesystem__read_file',
    input: 'example.ts', status: 'completed', output: 'contents',
  }]} />);
  expandRun(renderer, 'mcp-read');
  const row = hostNodes(renderer, /^tool-ledger-line-mcp-read$/)[0];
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
  const row = hostNodes(renderer, /^tool-ledger-line-mcp-failure$/)[0];
  const texts = row.findAll((node: any) => node.type === 'Text');
  expect(texts.map((node: any) => node.props.children)).toContain('read_file example.ts');
  const failed = texts.find((node: any) => node.props.children === 'Failed');
  expect(failed).toBeDefined();
  expect(failed.props.color).toBe('needsYou');
  expect(renderedText(renderer)).not.toContain('✗');
  expect(texts.map((node: any) => node.props.children)).not.toContain('Read_file');
});


it.each([ActivityTimeline, TurnStepsLine].flatMap(Component => [
  [Component, 'completed', 'x'.repeat(32768)],
  [Component, 'failed', 'permission denied'],
  [Component, 'failed', 'Output hidden: contains a secret.'],
] as const))('F07: collapsed summary reads zero; lazy disclosure and tap preserve the fetched failure reason (%s, %s)',async(Component, status, output)=>{
  toolReader.mockReset();
  const roomId='22222222-2222-4222-8222-222222222222',anchor='d'.repeat(64);
  const message={id:anchor,text:'',createdAt:1,presentation:'activity',author:{pubkey:'b'.repeat(64),kind:'agent',name:'Worker'},
    activity:[{kind:'tool',title:'Synthetic tool',status,toolOutput:{roomId,anchor,messageId:anchor}}]};
  toolReader.mockResolvedValueOnce({roomId,messages:[message],next:'tool-anchor'});
  const renderer=render(<Component items={[{kind:'tool',id:'aggregate',title:'200 steps',toolGroup:{roomId,anchor,count:200}}]}/>);
  expect(toolReader).not.toHaveBeenCalled();
  expect(renderer.root.findByProps({testID:'tool-run-group-aggregate'}).props.accessibilityLabel).toBe('Steps, open steps');
  await act(async()=>expandRun(renderer,'aggregate'));
  expect(toolReader).toHaveBeenCalledTimes(1);expect(toolReader.mock.calls[0][0]).toMatchObject({roomId,anchor});
  toolReader.mockResolvedValueOnce({roomId,messages:[{...message,activity:[{kind:'tool',title:'Synthetic tool',status,output}]}]});
  await act(async()=>renderer.root.findByProps({testID:`tool-ledger-line-${anchor}:0`}).props.onPress());
  expect(toolReader).toHaveBeenCalledTimes(2);expect(toolReader.mock.calls[1][0]).toEqual({roomId,anchor,messageId:anchor});
  expect(renderer.root.findByType(ToolOutputBody).props.subtitle).toBe(status === 'failed' ? output : undefined);
  expect(renderer.root.findByProps({testID:'tool-output-text'}).props.children).toContain(output);
  if (output === 'Output hidden: contains a secret.') {
    expect(renderer.root.findAllByProps({testID:'tool-output-copy'})).toHaveLength(0);
    expect(renderer.root.findByProps({testID:'tool-output-text'}).props.children).toBe(output);
  }
  await act(async()=>renderer.unmount());
});


it.each([ActivityTimeline, TurnStepsLine])('shows a requested failed tool reason and visible command in the sheet (%s)', (Component) => {
  const renderer = render(<Component items={[{
    kind: 'tool', id: 'requested-failure', title: 'Bash', toolKind: 'execute',
    command: 'pnpm fast-gate', status: 'failed', output: 'sh: 1: pnpm: not found',
    requestedBy: { pubkey: 'abc123', name: 'lunchbox' },
  }]} />);
  expandRun(renderer, 'requested-failure');
  const rowPress = renderer.root
    .findByProps({ testID: 'tool-ledger-line-requested-failure' })
    .findAll((node: any) => node.type === 'XStack' && typeof node.props.onPress === 'function')[0];
  act(() => rowPress.props.onPress());
  expect(renderer.root.findByType(ToolOutputBody).props.subtitle).toBe('command not found: pnpm');
  expect(renderer.root.findByProps({ testID: 'tool-output-text' }).props.children).toContain('pnpm: not found');
  expect(renderer.root.findByProps({ testID: 'tool-output-command' })).toBeTruthy();
  expect(renderer.root.findAllByProps({ testID: 'tool-output-raw-toggle' })).toHaveLength(0);
});
