import * as React from 'react';
vi.mock('expo-font', () => ({ useFonts: vi.fn(() => [true, null]) }));
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const openProseUrl = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock('react-native', async () => {
  const ReactModule = await import('react');
  const host = (name: string) => (props: any) =>
    ReactModule.createElement(name, props, props.children);
  return {
    Linking: { openURL: openProseUrl },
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
vi.mock('./Button', () => ({
  Button: (props: any) => React.createElement('Button', props, props.label),
}));
vi.mock('./HullActionSheet', () => ({
  HULL_SHEET_INSET: 22,
  HullActionSheetModal: ({ navigation, footer, children, ...rest }: any) =>
    React.createElement('HullActionSheetModal', rest, navigation, children, footer),
}));
vi.mock('@/modal/ModalManager', () => ({
  Modal: { show: vi.fn(), hide: vi.fn() },
}));
vi.mock('@/components/buzz/ViewerConversationDock', () => ({
  ViewerConversationDock: (props: any) =>
    React.createElement('ViewerConversationDock', props, null),
}));
vi.mock('@/components/buzz/CopiedToast', () => ({
  useCopiedToast: () => ({ showCopied: vi.fn(), showCopyFailed: vi.fn(), toast: null }),
}));
vi.mock('@/utils/responsive', () => ({
  useIsDesktop: () => false,
}));
vi.mock('expo-clipboard', () => ({
  setStringAsync: vi.fn().mockResolvedValue(undefined),
}));

import * as Clipboard from 'expo-clipboard';
import { Modal } from '@/modal/ModalManager';
import { FullScreenCodeReader } from './FullScreenCodeReader';
import { ToolOutputBody, ToolOutputSheet } from './ToolOutputSheet';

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

const treeText = (renderer: ReactTestRenderer) => JSON.stringify(renderer.toJSON());

describe('ToolOutputSheet (v3 result-first)', () => {
  it('renders 32261.jpg fenced flat JSON as a kv-card and folds Raw command & JSON in footer', () => {
    const fencedJson = [
      '```console',
      JSON.stringify(
        {
          date: '2026-11-25',
          last7: { start: '2026-11-18', end: '2026-11-24' },
          status: 'ok',
          account: { id: '18ce55ws4zb', name: 'Beeline (@usebeelineapp)' },
          sourceUrl: 'https://ads.x.com/manager/18ce55ws4zb/campaigns?tab=campaigns',
          yesterdayRows: [],
          yesterdayTotals: { spend: 0, impressions: 0 },
        },
        null,
        2,
      ),
      '```',
    ].join('\n');
    const renderer = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Inspected X Ads summary"
        command={`cd ~/x-ads; head -c 3500 2026-11-25.json`}
        detail={fencedJson}
        rawOutput={fencedJson}
      />,
    );
    expect(renderer.root.findByProps({ testID: 'tool-output-kv-card' })).toBeTruthy();
    const initial = treeText(renderer);
    expect(initial).toContain('2026-11-25');
    expect(initial).toContain('Last 7');
    expect(initial).toContain('Beeline (@usebeelineapp)');
    expect(initial).toContain('?tab=campaigns');
    expect(initial).not.toContain('```console');
    expect(renderer.root.findAllByProps({ testID: 'tool-output-raw-panel' })).toHaveLength(0);

    act(() => renderer.root.findByProps({ testID: 'tool-output-raw-toggle' }).props.onPress());
    expect(renderer.root.findByProps({ testID: 'tool-output-raw-panel' })).toBeTruthy();
    expect(renderer.root.findByProps({ testID: 'tool-output-command' })).toBeTruthy();
  });

  it.each([
    { well: 'code', props: { title: 'Read steps.ts:1-2', detail: '1: const steps = [];\n2: export { steps };' } },
    { well: 'diff', props: { title: 'Edited steps.ts', detail: '', files: [
      { path: 'steps.ts', status: 'M', diff: '@@ -1 +1 @@\n-return;\n+return steps;' },
    ] } },
  ])('gives the embedded $well well its own horizontal scroll and copy control', ({ well, props }) => {
    const renderer = render(<ToolOutputBody embedded onClose={vi.fn()} {...props} />);
    expect(renderer.root.findByProps({ testID: `${well}-well-scroll-x` }).props.horizontal).toBe(true);
    expect(renderer.root.findByProps({ testID: 'tool-output-copy' })).toBeTruthy();
  });

  it('keeps the raw disclosure and scroll host while more output arrives', () => {
    const output = (detail: string) => <ToolOutputSheet visible onClose={vi.fn()} title="Running tests"
      command="npm test" detail={detail} rawOutput={detail} />;
    const renderer = render(output('Starting'));
    act(() => renderer.root.findByProps({ testID: 'tool-output-raw-toggle' }).props.onPress());
    const scroll = renderer.root.findByProps({ testID: 'tool-output-scroll' });
    act(() => renderer.update(output('Starting\nPassed')));
    expect(renderer.root.findByProps({ testID: 'tool-output-scroll' })).toBe(scroll);
    expect(renderer.root.findByProps({ testID: 'tool-output-command' })).toBeTruthy();
    expect(treeText(renderer)).toContain('Passed');
  });

  it('renders 32263.jpg empty tools JSON as an empty-banner with query chips and humanized Squire title', () => {
    const renderer = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Searched Trusty Squire tools"
        input={JSON.stringify({
          app: 'registry-mcp:squire',
          query: 'operate_drive operate_finish use_credential',
        })}
        detail='{"tools": []}'
        rawOutput='{"tools": []}'
      />,
    );
    expect(renderer.root.findByProps({ testID: 'tool-output-empty' })).toBeTruthy();
    const text = treeText(renderer);
    expect(text).toContain('No matching tools returned');
    expect(text).toContain('operate_drive');
    expect(text).toContain('operate_finish');
    expect(text).toContain('use_credential');
    expect(renderer.root.findByType('HullActionSheetModal').props.title).toBe(
      'Searched Trusty Squire tools',
    );
  });

  it('renders JSON arrays as stacked item cards with Bounded badge and _omittedCount note', () => {
    const payload = JSON.stringify({
      schedules: [
        {
          scheduleId: 's1',
          title: 'Morning card',
          paused: false,
          roomName: '#beeline',
          repliesTo: { handle: 'lunchboxfortwo' },
        },
        {
          scheduleId: 's2',
          title: 'Nightly production release',
          paused: false,
          roomName: '#release-corner',
        },
      ],
      _omittedCount: 6,
    });
    const renderer = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Listed schedules"
        detail={payload}
        rawOutput={payload}
      />,
    );
    expect(renderer.root.findByProps({ testID: 'tool-output-badge' }).findByType('Text').props.children).toBe(
      'Bounded',
    );
    expect(renderer.root.findByProps({ testID: 'tool-output-array-cards' })).toBeTruthy();
    expect(renderer.root.findByProps({ testID: 'tool-output-card-0' })).toBeTruthy();
    expect(renderer.root.findByProps({ testID: 'tool-output-card-1' })).toBeTruthy();
    expect(renderer.root.findByProps({ testID: 'tool-output-omitted-note' }).props.children).toBe(
      '+ 6 more schedules omitted at the 4 KiB step cap',
    );
    expect(treeText(renderer)).not.toContain('schedule id');
  });

  it('recovers partial top-level fields from truncated >4 KiB JSON and displays Truncated badge', () => {
    const truncated =
      '{"date": "2026-11-25", "status": "ok", "yesterdayRows": [], "yesterdayTotals": {"spend": 0';
    const renderer = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Inspected JSON"
        detail={truncated}
        rawOutput={truncated}
      />,
    );
    expect(renderer.root.findByProps({ testID: 'tool-output-badge' }).findByType('Text').props.children).toBe(
      'Truncated',
    );
    expect(renderer.root.findByProps({ testID: 'tool-output-kv-card' })).toBeTruthy();
    expect(treeText(renderer)).toContain('2026-11-25');
  });

  it('renders file edit unified diffs with Option A red/green tokens, dual line gutters, and Raw patch footer', () => {
    const renderer = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Edited room-turn-steps.ts"
        files={[
          {
            path: 'apps/body/src/room-turn-steps.ts',
            status: 'M',
            diff: "@@ -28,2 +28,3 @@\n   'toolSummary',\n-  'state',\n+  'state',\n+  'app',",
          },
        ]}
        detail=""
      />,
    );
    expect(renderer.root.findByProps({ testID: 'tool-code-filename' }).props.children).toBe(
      'room-turn-steps.ts',
    );
    expect(renderer.root.findByProps({ testID: 'tool-code-subtitle' }).props.children).toBe(
      'Edited · body/src',
    );
    const stat = renderer.root.findByProps({ testID: 'tool-diff-stat' });
    const statTexts = stat.findAllByType('Text');
    expect(statTexts.some((n: any) => n.props.color === 'added' && n.props.children === '+2')).toBe(true);
    expect(statTexts.some((n: any) => n.props.color === 'removed' && n.props.children === '−1')).toBe(true);

    const diff = renderer.root.findByProps({ testID: 'tool-output-diff' });
    const texts = diff.findAllByType('Text');
    expect(texts.some((n: any) => n.props.color === 'diffAddedInk' && String(n.props.children).includes("'app'"))).toBe(true);
    expect(texts.some((n: any) => n.props.color === 'diffRemovedInk' && n.props.children === '−')).toBe(true);
    expect(texts.some((n: any) => n.props.color === 'diffAddedInk' && n.props.children === '+')).toBe(true);
    expect(renderer.root.findByProps({ testID: 'tool-output-inscription' }).props.children).toBe(
      '1 hunk · ts',
    );
    expect(treeText(renderer)).toContain('Raw patch');
  });

  it('renders TodoWrite / ACP plan checklists and supports Copy raw', async () => {
    const renderer = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Updated plan"
        plan={{
          objective: 'Ship v3 ledger',
          items: [
            { step: 'Fix wire guard', status: 'completed' },
            { step: 'Build result-first sheet', status: 'in_progress' },
            { step: 'Capture proofs', status: 'pending' },
          ],
        }}
        detail='{"todos":[]}'
        rawOutput='{"todos":[]}'
      />,
    );
    expect(renderer.root.findByProps({ testID: 'tool-output-checklist' })).toBeTruthy();
    expect(treeText(renderer)).toContain('Fix wire guard');
    expect(treeText(renderer)).toContain('Build result-first sheet');
    await act(async () => {
      await renderer.root.findByProps({ testID: 'tool-output-copy' }).props.onPress();
    });
    expect(Clipboard.setStringAsync).toHaveBeenCalled();
  });

  it('shows Failed with no output on empty failures and hides Raw/Copy on secret outputs', () => {
    const failedEmpty = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Run script"
        outcome="failure"
        detail=""
      />,
    );
    expect(failedEmpty.root.findByProps({ testID: 'tool-output-text' }).props.children).toBe(
      'Failed with no output',
    );

    const secret = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Read .env"
        outputHidden
        detail="Output hidden: contains a secret."
      />,
    );
    expect(secret.root.findByProps({ testID: 'tool-output-secret' })).toBeTruthy();
    expect(secret.root.findAllByProps({ testID: 'tool-output-copy' })).toHaveLength(0);
    expect(secret.root.findAllByProps({ testID: 'tool-output-raw-toggle' })).toHaveLength(0);
  });

  it('renders ordered mixed ACP blocks (caption + unavailable media receipt + structured JSON) with wrapping title', () => {
    const renderer = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Squire · Capture checkout state for long wrapping subject verification"
        detail={undefined}
        blocks={[
          { kind: 'text', text: 'Captured billing confirmation after Stripe Link redirect.' },
          { kind: 'media', mediaKind: 'image', mimeType: 'image/png', sizeBytes: 145_408, available: false },
          { kind: 'json', text: JSON.stringify({ status: 'confirmed', domain: 'whitejade.xyz', total: '$29.00' }) },
        ]}
      />,
    );
    expect(renderer.root.findByType('HullActionSheetModal').props.wrapTitle).toBe(true);
    expect(renderer.root.findByProps({ testID: 'tool-output-caption-0' })).toBeTruthy();
    expect(renderer.root.findByProps({ testID: 'tool-output-media-1' })).toBeTruthy();
    expect(renderer.root.findByProps({ testID: 'tool-output-kv-card' })).toBeTruthy();
    const text = treeText(renderer);
    expect(text).toContain('Image · image/png · 142 KB');
    expect(text).toContain('Media bytes not stored in activity log');
    expect(text).toContain('whitejade.xyz');
  });

  it('renders signalled bounded terminal excerpt without duplicating raw mono in Zone 2 and labels Copy excerpt', () => {
    const renderer = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Run body test suite"
        outcome="failure"
        signal="SIGKILL"
        outputTruncated
        command='NODE_OPTIONS="--max-old-space-size=4096" npm test --workspace=@beeline/body'
        detail={'PASS src/a.test.ts\n[… omitted …]\nKilled (signal SIGKILL)'}
        rawOutput={'PASS src/a.test.ts\n[… omitted …]\nKilled (signal SIGKILL)'}
      />,
    );
    const text = treeText(renderer);
    expect(text).toContain('Signalled · SIGKILL');
    expect(text).toContain('Bounded');
    expect(renderer.root.findByProps({ testID: 'tool-output-copy' }).props.label).toBe('Copy excerpt');

    // Expand Zone 2 -> shows Command, does NOT duplicate mono Output!
    act(() => renderer.root.findByProps({ testID: 'tool-output-raw-toggle' }).props.onPress());
    expect(renderer.root.findByProps({ testID: 'tool-output-command' })).toBeTruthy();
    expect(renderer.root.findAllByProps({ testID: 'tool-output-raw-output' })).toHaveLength(0);
  });

  it('distinguishes observed exit 0 (auto-expanding Command) vs unobserved terminal-handle-only completion', () => {
    const exitZero = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Stage modified files"
        outcome="success"
        exitCode={0}
        command="git add ChatTree.tsx"
        detail={undefined}
      />,
    );
    expect(treeText(exitZero)).toContain('Exited (0) · no output');
    expect(exitZero.root.findByProps({ testID: 'tool-output-command' })).toBeTruthy();
    expect(exitZero.root.findByProps({ testID: 'tool-output-copy' }).props.label).toBe('Copy command');

    const terminalOnly = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Sync workspace index"
        outcome="success"
        terminalOnly
        detail={undefined}
      />,
    );
    expect(treeText(terminalOnly)).toContain('Completed');
    expect(treeText(terminalOnly)).not.toContain('Exited (0)');
    expect(treeText(terminalOnly)).toContain('Adapter reported completion without an exit code or captured text.');
  });

  it('groups strict file:line:text matches while keeping colon-bearing logs, host:port, and Windows paths as mono', () => {
    const grouped = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Found projection"
        detail={
          'apps/server/src/room-tool-projection.ts:25:SELECT jsonb_agg(...)\napps/server/src/room-tool-projection.ts:40:toolOutput'
        }
        rawOutput={
          'apps/server/src/room-tool-projection.ts:25:SELECT jsonb_agg(...)\napps/server/src/room-tool-projection.ts:40:toolOutput'
        }
      />,
    );
    expect(grouped.root.findByProps({ testID: 'tool-output-matches' })).toBeTruthy();

    const colonLogs = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Server log"
        detail={'12:04:11 WARN api.usebeeline.app:443 retry 1\nC:\\Users\\dev\\beeline\\app.ts: loaded config'}
        rawOutput={'12:04:11 WARN api.usebeeline.app:443 retry 1\nC:\\Users\\dev\\beeline\\app.ts: loaded config'}
      />,
    );
    expect(colonLogs.root.findAllByProps({ testID: 'tool-output-matches' })).toHaveLength(0);
    expect(colonLogs.root.findByProps({ testID: 'tool-output-text' })).toBeTruthy();
  });

  it('renders resource link/text/blob modes and unknown block fallback honestly without auto-fetching', () => {
    const renderer = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Inspect resources"
        sanitized
        detail={undefined}
        blocks={[
          { kind: 'resource', mode: 'link', uri: 'mcp://linear/issues?token=[REDACTED]', mimeType: 'application/json' },
          { kind: 'resource', mode: 'blob', uri: 'file:///tmp/out.bin', mimeType: 'application/octet-stream', sizeBytes: 4096 },
          { kind: 'unknown', rawType: 'custom_card', text: 'Unsupported payload' },
        ]}
      />,
    );
    const text = treeText(renderer);
    expect(text).toContain('Link · application/json (not fetched)');
    expect(text).toContain('mcp://linear/issues?token=[REDACTED]');
    expect(text).toContain('Binary resource bytes not stored in activity log');
    expect(text).toContain('Unrecognized result block · custom_card');
    expect(text).toContain('Sanitized');
  });

  it('uses monochrome Stone tokens for badges, status lines, checklists, and headers while keeping colors exclusively on diff lines', () => {
    const diffSheet = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Edited ChevronGlyph.tsx"
        outcome="failure"
        signal="SIGKILL"
        outputTruncated
        files={[
          {
            path: 'apps/mobile/sources/components/buzz/ChevronGlyph.tsx',
            status: 'M',
            diff: '@@ -1,2 +1,2 @@\n-old line\n+new line',
          },
        ]}
        detail=""
      />,
    );
    // Badges use monochrome Stone borders/text, not red/amber.
    const badge0 = diffSheet.root.findByProps({ testID: 'tool-output-badge' });
    expect(badge0.props.borderColor).toBe('ink');
    expect(badge0.findByType('Text').props.color).toBe('ink');
    const badge1 = diffSheet.root.findByProps({ testID: 'tool-output-badge-1' });
    expect(badge1.props.borderColor).toBe('strongStroke');
    expect(badge1.findByType('Text').props.color).toBe('secondary');

    // Diff lines use Option A diffAddedInk/diffRemovedInk + intraline highlights while badges stay monochrome.
    const diff = diffSheet.root.findByProps({ testID: 'tool-output-diff' });
    const diffTexts = diff.findAllByType('Text');
    expect(diffTexts.some((n: any) => n.props.color === 'diffAddedInk' && n.props.children === '+')).toBe(true);
    expect(diffTexts.some((n: any) => n.props.color === 'diffRemovedInk' && n.props.children === '−')).toBe(true);
    expect(diffTexts.some((n: any) => n.props.backgroundColor === 'diffAddedIntra' && n.props.children === 'new')).toBe(true);
    expect(diffTexts.some((n: any) => n.props.backgroundColor === 'diffRemovedIntra' && n.props.children === 'old')).toBe(true);
    expect(diffSheet.root.findByProps({ testID: 'tool-output-copy' })).toBeTruthy();

    // Checklist uses monochrome Stone (zero added/needsYou/removed).
    const checklistSheet = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Updated plan"
        plan={{
          items: [
            { step: 'Done item', status: 'completed' },
            { step: 'Active item', status: 'in_progress' },
            { step: 'Queued item', status: 'pending' },
          ],
        }}
        detail=""
      />,
    );
    const checklistColors = checklistSheet.root
      .findByProps({ testID: 'tool-output-checklist' })
      .findAllByType('Text')
      .map((n: any) => n.props.color);
    expect(checklistColors).not.toContain('added');
    expect(checklistColors).not.toContain('needsYou');
    expect(checklistColors).not.toContain('removed');
  });

  it('renders web search prose cleanly with separated links above collapsible Zone 2', () => {
    const renderer = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Searched “Claude Code” OpenCode agent activity progress"
        searchScope="web"
        input={JSON.stringify({ query: '"Claude Code" OpenCode agent activity progress' })}
        detail={[
          'Claude Code and OpenCode interleave prose and tool steps chronologically in one terminal stream, folding consecutive file reads into a single line.',
          '',
          'https://docs.anthropic.com/en/docs/claude-code',
          'https://opencode.ai/docs/tui',
        ].join('\n')}
      />,
    );
    expect(renderer.root.findByType('HullActionSheetModal').props.subtitle).toBe('web search');
    expect(renderer.root.findByProps({ testID: 'tool-output-prose' })).toBeTruthy();
    expect(renderer.root.findByProps({ testID: 'tool-output-prose-links' })).toBeTruthy();
    const text = treeText(renderer);
    expect(text).toContain('docs.anthropic.com/en/docs/claude-code');
    expect(text).toContain('opencode.ai/docs/tui');
    expect(renderer.root.findByProps({ testID: 'tool-output-prose-links' }).findAllByType('Button')
      .map((link: any) => link.props.destination)).toEqual(['external', 'external']);
    expect(renderer.root.findByProps({ testID: 'tool-output-raw-toggle' })).toBeTruthy();
    expect(renderer.root.findAllByProps({ testID: 'tool-output-raw-panel' })).toHaveLength(0);
    act(() => renderer.root.findByProps({ testID: 'tool-output-raw-toggle' }).props.onPress());
    expect(renderer.root.findByProps({ testID: 'tool-output-raw-panel' })).toBeTruthy();
  });

  it('Reproduction code-viewer-prose-slab: renders file-read excerpts with Two Inks, tabular gutter, clean Copy, stacked Arguments, and full-screen Expand', async () => {
    vi.mocked(Clipboard.setStringAsync).mockClear();
    vi.mocked(Modal.show).mockClear();
    const excerpt = [
      '424:   const fetched = toolPageLines(page, lookup);',
      '425:   setLoaded((previous) => [...previous, ...fetched]);',
      '426:   setCursor(page.next);',
      '427:   if (!page.next) setRemoteIndex((index) => index + 1);',
      '428: })',
      '429: .catch(() => setFailed(true))',
    ].join('\n');

    const renderer = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Read ActivityTimeline.tsx:420-500"
        input={JSON.stringify({
          Path: 'apps/mobile/sources/components/buzz/ActivityTimeline.tsx',
          StartLine: 420,
          EndLine: 500,
        })}
        detail={excerpt}
        rawOutput={excerpt}
        agentHandle="carbon"
      />,
    );

    // Must NEVER misclassify as prose; renders edge-to-edge code well instead.
    expect(renderer.root.findAllByProps({ testID: 'tool-output-prose' })).toHaveLength(0);
    expect(renderer.root.findByProps({ testID: 'tool-output-code' })).toBeTruthy();
    expect(renderer.root.findByProps({ testID: 'tool-code-filename' }).props.children).toBe(
      'ActivityTimeline.tsx',
    );
    expect(renderer.root.findByProps({ testID: 'tool-code-subtitle' }).props.children).toBe(
      'components/buzz · lines 420–500',
    );

    // Two Inks tokens + non-selectable tabular gutter numbers.
    const codeWell = renderer.root.findByProps({ testID: 'tool-output-code' });
    const texts = codeWell.findAllByType('Text');
    expect(texts.some((n: any) => n.props.color === 'syntaxName' && n.props.children === 'const')).toBe(true);
    expect(texts.some((n: any) => n.props.color === 'syntaxValue' && n.props.children === 'true')).toBe(true);
    expect(texts.some((n: any) => n.props.color === 'syntaxStructure' && n.props.children === '=')).toBe(true);
    expect(
      texts.some(
        (n: any) =>
          n.props.color === 'codeGutterInk' &&
          n.props.userSelect === 'none' &&
          n.props.children === '424',
      ),
    ).toBe(true);

    // Copy copies clean source without `424:` line-number prefixes.
    await act(async () => {
      await renderer.root.findByProps({ testID: 'tool-output-copy' }).props.onPress();
    });
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1);
    const copiedText = vi.mocked(Clipboard.setStringAsync).mock.calls[0]![0];
    expect(copiedText).not.toMatch(/^\d+:/m);
    expect(copiedText).toContain('  const fetched = toolPageLines(page, lookup);');

    // Unfolding Arguments reveals stacked File path and Range.
    expect(renderer.root.findAllByProps({ testID: 'tool-output-raw-panel' })).toHaveLength(0);
    act(() => renderer.root.findByProps({ testID: 'tool-output-raw-toggle' }).props.onPress());
    const argsText = renderer.root
      .findByProps({ testID: 'tool-output-raw-panel' })
      .findAllByType('Text')
      .map((n: any) => String(n.props.children))
      .join(' ');
    expect(argsText).toContain('apps/mobile/sources/components/buzz/ActivityTimeline.tsx');
    expect(argsText).toContain('424–429 (6 lines)');

    // Tapping Expand opens FullScreenCodeReader in a fill modal.
    await act(async () => {
      await renderer.root.findByProps({ testID: 'tool-output-expand' }).props.onPress();
    });
    expect(Modal.show).toHaveBeenCalledWith(
      expect.objectContaining({
        placement: 'fill',
        props: expect.objectContaining({
          mode: 'code',
          title: 'ActivityTimeline.tsx',
          agentHandle: 'carbon',
        }),
      }),
    );
  });

  it('renders FullScreenCodeReader with Wrap/Scroll toggle, pinned gutter in Scroll mode, focus range, Copy, and ViewerConversationDock', async () => {
    vi.mocked(Clipboard.setStringAsync).mockClear();
    const onClose = vi.fn();
    const onCloseAll = vi.fn();
    const reader = render(
      <FullScreenCodeReader
        mode="code"
        title="ActivityTimeline.tsx"
        detail="420–500 of 800 · tsx"
        copyText={'const a = 1;\nconst b = 2;'}
        codeBlock={{
          kind: 'code',
          filename: 'ActivityTimeline.tsx',
          language: 'tsx',
          extLabel: 'tsx',
          lines: [
            { line: 424, indent: 2, content: 'const a = 1;', raw: '  const a = 1;' },
            { line: 425, indent: 2, content: 'const b = 2;', raw: '  const b = 2;' },
          ],
          rangeStart: 420,
          rangeEnd: 500,
          totalLines: 800,
          copyText: '  const a = 1;\n  const b = 2;',
          inscription: 'tsx · 81 lines · 28 B',
          byteSize: 28,
        }}
        focusRange={{ start: 420, end: 500 }}
        agentHandle="carbon"
        onClose={onClose}
        onCloseAll={onCloseAll}
      />,
    );

    expect(reader.root.findByProps({ testID: 'full-screen-code-reader' })).toBeTruthy();
    expect(reader.root.findByType('ViewerConversationDock')).toBeTruthy();
    expect(reader.root.findAllByProps({ testID: 'code-well-scroll-x' })).toHaveLength(0);

    // Toggle Wrap -> Scroll: switches to pinned gutter + horizontal scroll well.
    act(() => reader.root.findByProps({ testID: 'code-reader-wrap-toggle' }).props.onPress());
    expect(reader.root.findByProps({ testID: 'code-well-gutter' })).toBeTruthy();
    expect(reader.root.findByProps({ testID: 'code-well-scroll-x' })).toBeTruthy();

    // Copy clean source.
    await act(async () => {
      reader.root.findAllByProps({ testID: 'code-reader-copy' }).at(-1)!.props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith('const a = 1;\nconst b = 2;');

    // Back returns to sheet; Close dismisses reader and sheet.
    act(() => {
      reader.root.findAllByProps({ testID: 'code-reader-back' }).at(-1)!.props.onPress();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onCloseAll).not.toHaveBeenCalled();

    act(() => {
      reader.root.findAllByProps({ testID: 'code-reader-close' }).at(-1)!.props.onPress();
    });
    expect(onCloseAll).toHaveBeenCalledTimes(1);
  });

  it('wraps a long native read line onto continuation rows with +2 ch hanging indent while keeping Copy unwrapped', async () => {
    vi.mocked(Clipboard.setStringAsync).mockClear();
    const longLine =
      '  const fetched = toolPageLines(page, lookup, { includeRemote: true, preserveOrder: true, fallbackTitle: "ActivityTimeline" });';
    const renderer = render(
      <ToolOutputSheet
        visible
        onClose={() => undefined}
        title="Read ActivityTimeline.tsx:424-425"
        detail={`424: ${longLine}\n425:   return fetched;`}
        rawOutput={`424: ${longLine}\n425:   return fetched;`}
      />,
    );

    const wrappedSlots = renderer.root.findAllByProps({ testID: 'code-line-wrapped' });
    expect(wrappedSlots.length).toBeGreaterThanOrEqual(2);
    const longSlot = wrappedSlots[0]!;
    const firstRow = longSlot.findByProps({ testID: 'code-line-row-first' });
    const contRow = longSlot.findByProps({ testID: 'code-line-row-cont-1' });
    expect(contRow.props.paddingLeft).toBeGreaterThan(firstRow.props.paddingLeft);
    // Medium code size (13 pt * 0.6 = 7.8 ch): +2 ch offset is 15-16 pt.
    expect(contRow.props.paddingLeft - firstRow.props.paddingLeft).toBeGreaterThanOrEqual(15);

    await act(async () => {
      await renderer.root.findByProps({ testID: 'tool-output-copy' }).props.onPress();
    });
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(`${longLine}\n  return fetched;`);
  });
});

it('shows why an edit with a captured patch failed', () => {
  const renderer = render(<ToolOutputSheet visible onClose={vi.fn()} title="Edited example.ts"
    outcome="failure" detail="" subtitle="The target lines did not match."
    files={[{ path: 'example.ts', status: 'M', diff: '@@ -1 +1 @@\n-old\n+new' }]} />);
  const reason = renderer.root.findByProps({ testID: 'tool-code-failure-reason' });
  expect(reason.props.children).toBe('The target lines did not match.');
  expect(reason.props.numberOfLines).toBeUndefined();
  expect(treeText(renderer)).toContain('Failed');
  expect(treeText(renderer)).not.toContain('Edited');
});

it.each([
  ['Copy raw', 'command output'],
  ['Copy JSON', '{"value":"command output"}'],
])('%s copies only the command output', async (label, detail) => {
  const renderer = render(<ToolOutputSheet visible onClose={vi.fn()} title="Command"
    command="npm test" input='{"cwd":"src"}' detail={detail} />);
  const copy = renderer.root.findByProps({ testID: 'tool-output-copy' });
  expect(copy.props.label).toBe(label);
  await act(async () => copy.props.onPress());
  expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith(detail);
});

it('shows granted command prose once when Raw output is expanded', () => {
  const renderer = render(<ToolOutputSheet visible onClose={vi.fn()} title="granted command"
    input='{"argv":["fly","status"]}'
    detail={'ran under grant fixture: exit 0\nThe application is running and the latest deployment finished successfully.'} />);
  expect(renderer.root.findByProps({ testID: 'tool-output-prose' })).toBeTruthy();
  act(() => renderer.root.findByProps({ testID: 'tool-output-raw-toggle' }).props.onPress());
  expect(renderer.root.findByProps({ testID: 'tool-output-input' })).toBeTruthy();
  expect(renderer.root.findAllByProps({ testID: 'tool-output-raw-output' })).toHaveLength(0);
});

it('renders the receipt above prose and opens its citation externally', () => {
  const url = 'https://example.com/source';
  const renderer = render(<ToolOutputSheet visible onClose={vi.fn()} title="Searched web" searchScope="web"
    receipt="Search receipt"
    detail={JSON.stringify({ summary: 'This search result has a complete summary with a source readers can open.', citations: [{ title: 'Source article', url }] })} />);
  const prose = renderer.root.findByProps({ testID: 'tool-output-prose' });
  const receipt = prose.findByProps({ testID: 'tool-output-receipt' });
  expect(receipt.props.children).toBe('Search receipt');
  expect(receipt.props.borderWidth).toBeUndefined();
  const link = prose.findByType('Button');
  expect(link.props).toMatchObject({ destination: 'external', label: 'Source article' });
  act(() => link.props.onPress());
  expect(openProseUrl).toHaveBeenCalledWith(url);
});
