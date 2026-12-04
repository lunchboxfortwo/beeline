import * as React from 'react';
vi.mock('expo-font', () => ({ useFonts: vi.fn(() => [true, null]) }));
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const toolReader = vi.fn();
vi.mock('@/sync/transport/monolith-operation', () => ({
  monolithPhoneOperation: (...args: unknown[]) => toolReader(...args),
}));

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

import { ActivityTimeline, TurnStepsLine } from './ActivityTimeline';
import { ActivityInspectorScope } from './ToolRunInspector';
import { LedgerDisclosure } from './LedgerDisclosure';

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

it('keeps a single disclosure mounted and updates the open sheet from running to saved', () => {
  const id = 'a'.repeat(64);
  const running = { id, kind: 'build' as const };
  const renderer = render(<ActivityTimeline active items={[]} activeTool={running} />);
  const disclosure = renderer.root.findByType(LedgerDisclosure);
  expect(disclosure.props.accessibilityLabel).toBe('Running build, open output');
  expect(disclosure.props.expanded).toBe(false);
  act(() => disclosure.props.onPress());
  expect(JSON.stringify(renderer.toJSON())).toContain('Running');
  expect(JSON.stringify(renderer.toJSON())).not.toContain('Completed');
  act(() => renderer.update(<ActivityTimeline active items={[]} activeTool={{ ...running, progress: 50 }} />));
  expect(JSON.stringify(renderer.toJSON())).toContain('50% complete');
  expect(JSON.stringify(renderer.toJSON())).not.toContain('Copy raw');
  act(() => renderer.update(<ActivityTimeline active items={[{
    id: id + ':0', kind: 'tool', title: 'Build', toolKind: 'execute', status: 'completed', output: 'Build passed.',
  }]} activeTool={{ ...running, outcome: 'success' }} />));
  expect(renderer.root.findByType(LedgerDisclosure)).toBe(disclosure);
  expect(disclosure.props.expanded).toBe(false);
  expect(JSON.stringify(renderer.toJSON())).toContain('Build passed.');
});

it('holds phone output open while the live cell is replaced by the settled message', () => {
  const id = 'b'.repeat(64);
  const scope = (child: React.ReactNode) => <ActivityInspectorScope openDesktop={() => false}>{child}</ActivityInspectorScope>;
  const renderer = render(scope(<ActivityTimeline active items={[]} activeTool={{ id, kind: 'command', command: 'npm test' }} />));
  act(() => renderer.root.findByType(LedgerDisclosure).props.onPress());
  const scroll = renderer.root.findByProps({ testID: 'tool-output-scroll' });
  act(() => renderer.update(scope(<TurnStepsLine items={[{ kind: 'tool', id: id + ':0', title: 'Bash',
    command: 'npm test', status: 'completed', output: 'Tests passed.' }]} />)));
  expect(renderer.root.findByProps({ testID: 'tool-output-scroll' })).toBe(scroll);
  expect(renderedText(renderer)).toContain('Tests passed.');
});

it('steps within one subagent, falls back through surviving ancestors and pops phone Back before closing', () => {
  const step = (id: string) => ({ kind: 'tool' as const, title: 'Bash', id, command: id, output: id,
    status: 'completed', toolKind: 'execute', origin: { kind: 'subagent' as const, sessionId: 'child', label: 'Researcher' } });
  const first = step('first'), second = step('second');
  const main = { ...step('main'), origin: undefined };
  const renderer = render(<ActivityTimeline items={[main, first, second]} />);
  const pressGroup = (label: string) => act(() => renderer.root.findByProps({ accessibilityLabel: label }).props.onPress());
  const back = () => act(() => renderer.root.findByProps({ testID: 'activity-inspector-modal' }).props.onRequestClose());
  expandRun(renderer, 'main');
  pressGroup('Subagent Researcher');
  expect(renderer.root.findByProps({ testID: 'activity-inspector-title' }).props.children).toBe('Ran command');
  expect(renderedText(renderer)).not.toContain('Researcher');
  act(() => renderer.root.findByProps({ testID: 'tool-ledger-line-first' }).props.onPress());
  expect(renderer.root.findAllByProps({ label: 'Next sibling' })).toHaveLength(0);
  expect(renderer.root.findAllByProps({ label: 'Previous sibling' })).toHaveLength(0);
  expect(renderer.root.findByProps({ testID: 'tool-output-text' }).props.children).toContain('first');
  back();
  expect(renderer.root.findByProps({ testID: 'tool-ledger-line-second' })).toBeTruthy();
  act(() => renderer.root.findByProps({ testID: 'tool-ledger-line-second' }).props.onPress());
  act(() => renderer.update(<ActivityTimeline items={[main, first]} />));
  expect(renderer.root.findAllByProps({ testID: 'tool-output-sheet' })).toHaveLength(0);
  expect(renderer.root.findByProps({ testID: 'tool-ledger-line-first' })).toBeTruthy();
  act(() => renderer.update(<ActivityTimeline items={[main]} />));
  expect(renderer.root.findByProps({ testID: 'tool-ledger-line-main' })).toBeTruthy();
  back();
  expect(renderer.root.findAllByProps({ testID: 'activity-inspector' })).toHaveLength(0);
});

it.each([
  [{ command: 'npm test -- --run' }, 'npm test -- --run'],
  [{}, 'Running · command not captured yet'],
])('a tapped live command row shows its command or says it was not captured (%o)', (extra, expected) => {
  const activeTool = { id: 'c'.repeat(64), kind: 'command' as const, ...extra };
  const renderer = render(<ActivityTimeline active items={[]} activeTool={activeTool} />);
  act(() => renderer.root.findByType(LedgerDisclosure).props.onPress());
  const text = JSON.stringify(renderer.toJSON());
  expect(text).toContain(expected);
  if (!('command' in extra)) {
    expect(text).toContain('Running · command not captured yet');
    expect(text).not.toContain("The agent's runtime did not send the command for this step.");
  }
});

describe('universal ACP twin-item fetch & missing-item handling', () => {
  it('matches same-message twin items by itemIndex, keeps path-only twin non-tappable, carries new fields, and handles missing-item response', async () => {
    toolReader.mockReset();
    const roomId = '22222222-2222-4222-8222-222222222222';
    const anchor = 'e'.repeat(64);
    const author = { pubkey: 'b'.repeat(64), kind: 'agent' as const, name: 'Worker' };
    const listMessage = {
      id: anchor,
      text: '',
      createdAt: 1,
      presentation: 'activity' as const,
      author,
      activity: [
        {
          kind: 'tool' as const,
          title: 'ChatTree.tsx',
          operation: 'read',
          status: 'completed',
          files: [{ path: 'ui/screens/chats/ChatTree.tsx', line: 114, endLine: 145 }],
          hasDetail: false,
        },
        {
          kind: 'tool' as const,
          title: 'ChatTree.tsx',
          operation: 'edit',
          status: 'completed',
          origin: { kind: 'subagent' as const, label: 'researcher' },
          files: [{ path: 'ui/screens/chats/ChatTree.tsx', status: 'M', addedLines: 6, removedLines: 3 }],
          hasDetail: true,
          toolOutput: { roomId, anchor, messageId: anchor, itemIndex: 1, hasDetail: true },
        },
      ],
    };

    toolReader.mockResolvedValueOnce({ roomId, messages: [listMessage] });
    const renderer = render(
      <TurnStepsLine
        items={[{ kind: 'tool', id: 'agg', title: '2 steps', toolGroup: { roomId, anchor, count: 2 } }]}
      />,
    );
    await act(async () => expandRun(renderer, 'agg'));

    // Twin #0 (path-only) has NO chevron / NO onPress
    const twin0 = renderer.root.findByProps({ testID: `tool-ledger-line-${anchor}:0` });
    expect(twin0.findAll((n: any) => typeof n.props?.onPress === 'function')).toHaveLength(0);
    expect(twin0.findAll((n: any) => n.props?.direction === 'right')).toHaveLength(0);

    // Twin #1 (diff) shows subagent origin + exact +6 -3 + chevron
    act(() => renderer.root.findByProps({ accessibilityLabel: 'Subagent researcher' }).props.onPress());
    const twin1 = renderer.root.findByProps({ testID: `tool-ledger-line-${anchor}:1` });
    expect(renderedText(renderer)).not.toContain('subagent · researcher');
    expect(renderedText(renderer)).toContain('+6');
    expect(renderedText(renderer)).toContain('-3');

    // Tap twin #1 -> full message returned -> matches itemIndex 1 and renders its diff
    toolReader.mockResolvedValueOnce({
      roomId,
      messages: [
        {
          ...listMessage,
          activity: [
            listMessage.activity[0]!,
            {
              ...listMessage.activity[1]!,
              files: [
                {
                  path: 'ui/screens/chats/ChatTree.tsx',
                  status: 'M',
                  addedLines: 6,
                  removedLines: 3,
                  diff: '@@ -1,2 +1,2 @@\n-old\n+new',
                },
              ],
            },
          ],
        },
      ],
    });
    const twin1Press = twin1.findAll((n: any) => n.type === 'XStack' && typeof n.props.onPress === 'function')[0];
    await act(async () => twin1Press.props.onPress());
    expect(renderer.root.findByProps({ testID: 'tool-output-diff' })).toBeTruthy();

    // Missing-item response -> shows honest missing error instead of wrong sibling
    toolReader.mockResolvedValueOnce({ roomId, messages: [] });
    act(() => renderer.root.findByProps({ testID: 'activity-inspector-modal' }).props.onRequestClose());
    await act(async () => renderer.root.findByProps({ testID: `tool-ledger-line-${anchor}:1` }).props.onPress());
    expect(renderedText(renderer)).toContain('no longer available');

    await act(async () => renderer.unmount());
  });

  it('opens a clipped-summary row and renders the full restored summary in the sheet when it is the only unseen detail', async () => {
    toolReader.mockReset();
    const roomId = '22222222-2222-4222-8222-222222222222';
    const anchor = 'f'.repeat(64);
    const author = { pubkey: 'b'.repeat(64), kind: 'agent' as const, name: 'Worker' };
    const fullSummary = `Checked repository status and summarized findings ${'s'.repeat(210)} END_RESTORED_SUMMARY`;
    const clippedSummary = fullSummary.slice(0, 200);
    const listMessage = {
      id: anchor,
      text: '',
      createdAt: 1,
      presentation: 'activity' as const,
      author,
      activity: [
        {
          kind: 'tool' as const,
          title: 'Summary clipped',
          status: 'completed',
          summary: clippedSummary,
          hasDetail: true,
          toolOutput: { roomId, anchor, messageId: anchor, itemIndex: 0, hasDetail: true },
        },
      ],
    };

    toolReader.mockResolvedValueOnce({ roomId, messages: [listMessage] });
    const renderer = render(
      <TurnStepsLine
        items={[{ kind: 'tool', id: 'agg-summary', title: '1 step', toolGroup: { roomId, anchor, count: 1 } }]}
      />,
    );
    await act(async () => expandRun(renderer, 'agg-summary'));

    const row = renderer.root.findByProps({ testID: `tool-ledger-line-${anchor}:0` });
    const pressable = row.findAll((n: any) => n.type === 'XStack' && typeof n.props.onPress === 'function')[0];
    expect(pressable).toBeTruthy();

    toolReader.mockResolvedValueOnce({
      roomId,
      messages: [
        {
          ...listMessage,
          activity: [
            {
              kind: 'tool' as const,
              title: 'Summary clipped',
              status: 'completed',
              summary: fullSummary,
            },
          ],
        },
      ],
    });
    await act(async () => pressable.props.onPress());

    const caption = renderer.root.findByProps({ testID: 'tool-output-caption-0' });
    expect(caption.props.children).toBe(fullSummary);
    expect(renderedText(renderer)).toContain('END_RESTORED_SUMMARY');
    expect(renderedText(renderer)).not.toContain('No output captured for this step.');

    await act(async () => renderer.unmount());
  });

  it('preserves a recorded failure in the collapsed summary across partial remote pagination pages and folds loaded consecutive reads', async () => {
    toolReader.mockReset();
    const roomId = '22222222-2222-4222-8222-222222222222';
    const anchor = 'a'.repeat(64);
    const page2Anchor = 'b'.repeat(64);
    const author = { pubkey: 'c'.repeat(64), kind: 'agent' as const, name: 'Worker' };

    const page1 = {
      roomId,
      next: 'cursor-page-2',
      messages: [
        {
          id: anchor,
          text: '',
          createdAt: 1,
          presentation: 'activity' as const,
          author,
          activity: [
            {
              kind: 'tool' as const,
              title: 'Read',
              operation: 'read',
              status: 'completed',
              files: [{ path: 'apps/mobile/sources/components/buzz/ThreadHeader.tsx' }],
            },
            {
              kind: 'tool' as const,
              title: 'Read',
              operation: 'read',
              status: 'completed',
              files: [{ path: 'apps/mobile/sources/components/buzz/ChevronGlyph.tsx' }],
            },
          ],
        },
      ],
    };

    const page2 = {
      roomId,
      messages: [
        {
          id: page2Anchor,
          text: '',
          createdAt: 2,
          presentation: 'activity' as const,
          author,
          activity: [
            {
              kind: 'tool' as const,
              title: 'Bash',
              operation: 'execute',
              command: 'vitest run sources/buzz/alignment',
              status: 'failed',
              exitCode: 1,
              output: "Cannot find package 'vitest'",
            },
          ],
        },
      ],
    };

    toolReader.mockResolvedValueOnce(page1).mockResolvedValueOnce(page2);

    const renderer = render(
      <TurnStepsLine
        items={[
          {
            kind: 'tool',
            id: 'agg-fail',
            title: '3 steps',
            status: 'failed',
            toolGroup: { roomId, anchor, count: 3 },
          },
        ]}
      />,
    );

    // Before fetch: unloaded remote placeholder shows honest Steps + recorded failure.
    expect(renderer.root.findByProps({ testID: 'tool-run-group-agg-fail' }).props.accessibilityLabel).toBe(
      'Steps · 1 failed, open steps',
    );

    // After page 1 loads 2 passing reads with more pages remaining: recorded failure stays visible
    // and consecutive loaded reads fold into one Checked row.
    await act(async () => expandRun(renderer, 'agg-fail'));
    expect(renderer.root.findByProps({ testID: 'tool-run-group-agg-fail' }).props.accessibilityLabel).toBe(
      'Checked files · 1 failed, open steps',
    );
    expect(
      renderer.root.findByProps({ testID: `tool-read-fold-read-fold-${anchor}:0` }),
    ).toBeTruthy();

    // After page 2 loads the actual failed test step (no more remote pages): summary upgrades cleanly.
    await act(async () =>
      renderer.root.findByProps({ testID: 'tool-run-more-agg-fail' }).props.onPress(),
    );
    expect(renderer.root.findByProps({ testID: 'tool-run-group-agg-fail' }).props.accessibilityLabel).toBe(
      'Ran tests · 1 failed, open steps',
    );

    await act(async () => renderer.unmount());
  });
});
