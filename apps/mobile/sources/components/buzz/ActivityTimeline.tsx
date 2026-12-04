import { TranscriptRowIdentity, useTranscriptRowState } from '@/buzz/transcript-row-identity';
import { appReadErrorCopy } from '@/buzz/app-error-copy';
import { toolPageLines } from '@/buzz/tool-page-lines';
import type { ActiveToolStep } from '@beeline/api-contract/helper-overlay';
import { monolithPhoneOperation } from '@/sync/transport/monolith-operation';
import React, { useEffect, useMemo } from 'react';
import { XStack, YStack } from 'tamagui';
import { T, TypedView } from '@/ui/grammar';
import type { AgentActivityItem } from '@/sync/transport';
import { buildTurnActivity } from '@/buzz/activity-timeline';
import type { ToolIdentityLookup } from '@/buzz/tool-identity-lookup';
import {
  foldConsecutiveReadLines,
  groupToolLedgerRuns,
  liveToolLedgerLine,
  toolLedgerLines,
  toolRunSummaryParts,
  type ToolLedgerLine,
  type ToolLedgerRun,
} from '@/buzz/tool-ledger';
import { CloseActivityInspector, useRunInspector, type InspectorItem } from './ToolRunInspector';
import { ToolOutputBody } from './ToolOutputSheet';
import { TranscriptLine } from '@/ui/screens/transcript/TranscriptLine';
import { type LedgerBylineMark } from './Ledger';
import { MonoMarkdown } from './MonoMarkdown';
import { StreamingProse } from './StreamingProse';
import { LedgerDisclosure, LedgerLogGroup } from './LedgerDisclosure';
import { TranscriptNavigationRow } from './IndexRow';

type ActivityTimelineProps = {
  active?: boolean;
  activeTool?: ActiveToolStep;
  items: readonly AgentActivityItem[];
  handle?: string;
  stamp?: string;
  /** Desktop transcripts flow chronologically; phone transcripts are inverted. */
  chronological?: boolean;
  testID?: string;
  messageDraft?: string;
  messageDraftKey?: string;
  /** Loaded room roster and channel/thread index for resolving raw IDs to human names. */
  lookup?: ToolIdentityLookup;
  /** The streaming speaker's identity mark — the SAME mark the settled row's
   *  sender line renders (`TranscriptLine`), so the draft lane carries the
   *  agent tile and the byline never moves when the draft settles. */
  mark?: LedgerBylineMark;
};

const OUTCOME_WORDS = {
  running: 'running',
  success: 'succeeded',
  failure: 'failed',
} as const;

function originCopy(origin: ToolLedgerLine['origin']): string | undefined {
  if (!origin || origin.kind !== 'subagent') return undefined;
  return origin.label ? `subagent · ${origin.label}` : 'subagent';
}

function lineAccessibilityLabel(line: ToolLedgerLine): string {
  if (line.kind === 'note') {
    return line.startupWarning ? `Startup note: ${line.label}` : `Note: ${line.label}`;
  }
  const parts: string[] = [];
  const origin = originCopy(line.origin);
  if (origin) parts.push(origin);
  parts.push(line.label);
  if (line.kind !== 'thought') parts.push(OUTCOME_WORDS[line.outcome]);
  if (line.signal) parts.push(`signalled ${line.signal}`);
  if (line.stat?.kind === 'diff') parts.push(`+${line.stat.added} -${line.stat.removed}`);
  else if (line.stat?.kind === 'exit') parts.push(line.stat.text);
  else if (line.stat?.kind === 'text') parts.push(line.stat.text);
  if (line.reason) parts.push(line.reason);
  return parts.join(', ');
}

/** Fixed leading verb column width so Space Grotesk row verbs align cleanly. */
const VERB_COLUMN_MIN_WIDTH = 68;

/**
 * Shared 3-part transcript step row: fixed-width verb column, 2-line wrapped
 * subject (tail ellipsis), quiet right stat column, optional subagent origin
 * line, and `>` chevron ONLY when opening reveals an additional stored fact.
 */
function ToolLedgerLineRow({
  line,
  divider = false,
  onPress,
  testID,
}: {
  line: ToolLedgerLine;
  divider?: boolean;
  onPress?: () => void;
  testID?: string;
}) {
  const accessibilityLabel = lineAccessibilityLabel(line);
  if (line.kind === 'note' && line.startupWarning) {
    return (
      <TranscriptNavigationRow
        divider={divider}
        dividerWidth={1}
        quietChevron
        testID={testID}
        singleDestination={Boolean(onPress)}
        trailing={
          onPress
            ? {
                onPress,
                accessibilityLabel,
                accessibilityRole: 'button',
                accessibilityHint: 'Opens this startup note',
              }
            : undefined
        }
      >
        <XStack alignItems="flex-start" gap="2" minWidth={0}>
          <T v="meta" color="secondary" minWidth={VERB_COLUMN_MIN_WIDTH} flexShrink={0} numberOfLines={1}>
            Startup note
          </T>
          <T v="meta" color="secondary" flex={1} minWidth={0} numberOfLines={2}>
            {line.label}
          </T>
        </XStack>
      </TranscriptNavigationRow>
    );
  }
  if (line.kind === 'note') {
    // Interim agent prose sits inline in the flat list without a trailing chevron.
    return (
      <TranscriptNavigationRow divider={divider} dividerWidth={1} quietChevron testID={testID}>
        <YStack width="100%" minWidth={0}>
          <TypedView view={MonoMarkdown} v="meta" markdown={line.label} />
        </YStack>
      </TranscriptNavigationRow>
    );
  }
  const action = line.verb ?? (line.glyph === '>_' ? 'ran' : line.glyph === '≡' ? 'read' : 'used');
  const hasNamedAction = line.label.startsWith(`${action} `);
  const verb =
    line.outcome === 'failure'
      ? 'Failed'
      : line.outcome === 'running'
        ? 'Running'
        : action.charAt(0).toUpperCase() + action.slice(1);
  const redundantFailureLabel = line.outcome === 'failure' && /^action\s+failed$/i.test(line.label);
  const isHumanTargetRow =
    (action === 'sent' || action === 'replied') && /(?:^|\s)[@#][A-Za-z0-9._-]+/.test(line.label);
  const labelSegments = isHumanTargetRow ? line.label.split(/((?:^|\s)[@#][A-Za-z0-9._-]+)/g) : null;
  const originText = originCopy(line.origin);
  const quietReceipt = !onPress && line.outcome === 'success';
  const showVerbColumn = !hasNamedAction || line.outcome === 'failure';

  return (
    <TranscriptNavigationRow
      testID={testID}
      singleDestination={Boolean(onPress)}
      divider={divider}
      dividerWidth={1}
      quietChevron
      trailing={
        onPress
          ? {
              onPress,
              accessibilityLabel,
              accessibilityRole: 'button',
              accessibilityState: { busy: line.outcome === 'running' },
              accessibilityHint: 'Opens this call’s output',
            }
          : undefined
      }
    >
      <YStack gap="0.5" width="100%" minWidth={0}>
        {originText ? (
          <T
            v="code"
            color="secondary"
            numberOfLines={1}
            testID={`activity-origin-${line.id}`}
          >
            {originText}
          </T>
        ) : null}
        <XStack alignItems="flex-start" gap="2" width="100%" minWidth={0}>
          {showVerbColumn ? (
            <T
              v={line.outcome === 'failure' ? 'metaStrong' : 'meta'}
              color={line.outcome === 'failure' ? 'ink' : 'secondary'}
              minWidth={VERB_COLUMN_MIN_WIDTH}
              flexShrink={0}
              numberOfLines={1}
            >
              {verb}
            </T>
          ) : null}
          <YStack flex={1} minWidth={48} gap="0.5">
            {!redundantFailureLabel ? (
              labelSegments && labelSegments.length > 1 ? (
                <T
                  v="meta"
                  color={quietReceipt ? 'secondary' : 'ink'}
                  ellipsizeMode="tail"
                  numberOfLines={2}
                >
                  {labelSegments.map((part, index) => {
                    const match = part.match(/^(\s*)([@#][A-Za-z0-9._-]+)$/);
                    if (!match) return <React.Fragment key={index}>{part}</React.Fragment>;
                    return (
                      <React.Fragment key={index}>
                        {match[1]}
                        <T v="metaStrong" color="ink">
                          {match[2]}
                        </T>
                      </React.Fragment>
                    );
                  })}
                </T>
              ) : (
                <T
                  v={line.subjectMono ? 'code' : 'meta'}
                  color={quietReceipt ? 'secondary' : 'ink'}
                  ellipsizeMode="tail"
                  numberOfLines={2}
                >
                  {line.label}
                </T>
              )
            ) : null}
            {line.outcome === 'failure' && line.reason ? (
              <T v="meta" color="secondary" width="100%" minWidth={0} testID={`activity-reason-${line.id}`}>
                {line.reason}
              </T>
            ) : null}
          </YStack>
          {line.stat ? (
            line.stat.kind === 'signal' || line.stat.kind === 'exit' ? (
              <T v="code" color="ink" flexShrink={0} fontVariant={['tabular-nums']} numberOfLines={1}>
                {line.stat.text}
              </T>
            ) : line.stat.kind === 'diff' ? (
              <XStack alignItems="center" gap="1" flexShrink={0}>
                {line.stat.added > 0 ? (
                  <T v="code" color="ink" fontVariant={['tabular-nums']} numberOfLines={1}>
                    {`+${line.stat.added}`}
                  </T>
                ) : null}
                {line.stat.removed > 0 ? (
                  <T v="code" color="secondary" fontVariant={['tabular-nums']} numberOfLines={1}>
                    {`-${line.stat.removed}`}
                  </T>
                ) : null}
              </XStack>
            ) : (
              <T v="code" color="secondary" flexShrink={0} fontVariant={['tabular-nums']} numberOfLines={1}>
                {line.stat.text}
              </T>
            )
          ) : null}
        </XStack>
      </YStack>
    </TranscriptNavigationRow>
  );
}

function StepOutput({ step, lookup }: { step: ToolLedgerLine; lookup?: ToolIdentityLookup }) {
  const onClose = React.useContext(CloseActivityInspector);
  const [saved, setSaved] = React.useState<ToolLedgerLine | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const latest = React.useRef({ step, lookup });
  latest.current = { step, lookup };
  const ref = step.toolOutput;
  useEffect(() => {
    const next = latest.current.step;
    if (!next.toolOutput) return;
    let active = true;
    setSaved({ ...next, detail: 'Loading…', rawOutput: 'Loading…' });
    setError(null);
    const targetRef = {
      roomId: next.toolOutput.roomId,
      anchor: next.toolOutput.anchor,
      messageId: next.toolOutput.messageId,
    };
    const request = monolithPhoneOperation('readRoomTools', targetRef);
    void request
      .then((page) => {
        if (!active) return;
        const fetched = toolPageLines(page, latest.current.lookup);
        const itemIndex = next.toolOutput?.itemIndex;
        const full =
          (itemIndex !== undefined
            ? fetched.find((item) => item.id === `${next.toolOutput!.messageId}:${itemIndex}`) ??
              fetched[itemIndex]
            : undefined) ?? fetched.find((item) => item.id === next.id);
        if (!full) {
          const missing = 'This step’s saved detail is no longer available.';
          setSaved({ ...next, detail: undefined, rawOutput: undefined, blocks: undefined });
          setError(missing);
          return;
        }
        setSaved({
          ...next,
          label: full.label ?? next.label,
          sheetTitle: full.sheetTitle ?? next.sheetTitle,
          fileOperation: full.fileOperation ?? next.fileOperation,
          verb: full.verb ?? next.verb,
          subjectMono: full.subjectMono ?? next.subjectMono,
          outcome: full.outcome,
          stat: full.stat ?? next.stat,
          searchScope: full.searchScope ?? next.searchScope,
          summary: full.summary ?? next.summary,
          exitCode: full.exitCode ?? next.exitCode,
          signal: full.signal ?? next.signal,
          outputTruncated: full.outputTruncated ?? next.outputTruncated,
          omittedCount: full.omittedCount ?? next.omittedCount,
          sanitized: full.sanitized ?? next.sanitized,
          hasDetail: full.hasDetail ?? next.hasDetail,
          origin: full.origin ?? next.origin,
          receipt: full.receipt ?? next.receipt,
          detail: full.detail,
          rawOutput: full.rawOutput,
          blocks: full.blocks,
          files: full.files ?? next.files,
          plan: full.plan ?? next.plan,
          terminalOnly: full.terminalOnly ?? next.terminalOnly,
          requester: full.requester,
          reason: full.reason,
          outputHidden: full.outputHidden,
          command: full.command ?? next.command,
          input: full.input ?? next.input,
        });
      })
      .catch((cause) => {
        if (!active) return;
        const message = appReadErrorCopy(cause);
        setSaved({ ...next, detail: message || undefined, rawOutput: undefined, blocks: undefined });
        setError(message || null);
      });
    return () => { active = false; };
  }, [step.id, ref?.roomId, ref?.anchor, ref?.messageId, ref?.itemIndex]);
  const line = ref ? saved ?? step : step;
  return <ToolOutputBody embedded {...line} detail={line.detail} lookup={lookup}
    subtitle={line.outcome === 'failure' ? line.reason : line.requester}
    title={line.sheetTitle ?? line.label} error={ref ? error : null} onClose={onClose} />;
}

function ToolRunGroupRow({ run, lookup, activeLine }: {
  run: ToolLedgerRun; lookup?: ToolIdentityLookup; activeLine?: ToolLedgerLine;
}) {
  const [loaded, setLoaded] = useTranscriptRowState<ToolLedgerLine[]>([]);
  const [remoteIndex, setRemoteIndex] = useTranscriptRowState(0);
  const [cursor, setCursor] = useTranscriptRowState<string | undefined>(undefined);
  const [loading, setLoading] = useTranscriptRowState(false);
  const [loadError, setLoadError] = useTranscriptRowState<string | undefined>(undefined);
  const pending = useMemo(() => ({ current: false }), [run.id]);
  const remote = useMemo(() => run.lines.flatMap(line => line.toolGroup ? [line.toolGroup] : []), [run.lines]);
  const hasRemote = remoteIndex < remote.length;
  const lines = useMemo(
    () => (remote.length ? [...run.lines.filter((line) => !line.toolGroup), ...loaded] : run.lines),
    [loaded, remote.length, run.lines],
  );
  const remoteUnloaded = hasRemote && loaded.length === 0;
  const remaining = Math.max(0,
    remote.reduce((count, group) => count + group.count, 0) -
    loaded.filter((line) => line.kind === 'tool' || line.startupWarning).length,
  );
  const load = React.useCallback(() => {
    const group = remote[remoteIndex];
    if (!group || pending.current) return;
    pending.current = true;
    setLoading(true);
    const request = monolithPhoneOperation('readRoomTools', {
      roomId: group.roomId,
      anchor: group.anchor,
      ...(cursor ? { before: cursor } : {}),
    });
    void request
      .then((page) => {
        const fetched = toolPageLines(page, lookup);
        setLoaded((previous) => [...previous, ...fetched]);
        setLoadError(undefined);
        setCursor(page.next);
        if (!page.next) setRemoteIndex((index) => index + 1);
      })
      .catch((cause) => setLoadError(appReadErrorCopy(cause)))
      .finally(() => {
        pending.current = false;
        setLoading(false);
      });
  }, [remote, remoteIndex, pending, cursor, lookup, setLoading, setLoadError, setLoaded, setCursor, setRemoteIndex]);
  const summaryParts = useMemo(() => {
    const loadedFailed = lines.filter(
      (line) => line.outcome === 'failure' && !line.startupWarning,
    ).length;
    const failedCount = hasRemote ? Math.max(run.failed, loadedFailed) : loadedFailed;
    return toolRunSummaryParts(remoteUnloaded ? run.lines : lines, {
      remoteUnloaded,
      failed: failedCount,
    });
  }, [hasRemote, lines, remoteUnloaded, run.failed, run.lines]);
  const summary = summaryParts.map((part) => part.text).join(' · ');
  const rowId = React.useContext(TranscriptRowIdentity);
  // Server tool IDs survive the live-to-settled cell handoff. Older rows have only positional IDs.
  const owner = /^[a-f0-9]{64}:/i.test(run.id) ? run.id : rowId ?? run.id;
  const buildInspector = React.useCallback(() => {
    const leaf = (line: ToolLedgerLine): InspectorItem => ({
      id: line.id, label: line.label,
      row: open => <ToolLedgerLineRow line={line} divider onPress={line.inspectable ? open : undefined}
        testID={`tool-ledger-line-${line.id}`} />,
      body: <StepOutput step={line} lookup={lookup} />,
    });
    const items: InspectorItem[] = [];
    // Keep a delegated session together even when its calls interleave with the main agent.
    const agents = new Map<string, InspectorItem>();
    for (let i = 0; i < lines.length;) {
      const line = lines[i]!;
      if (line.origin) {
        const id = `subagent-${line.origin.sessionId ?? line.origin.label ?? line.id}`;
        let agent = agents.get(id);
        if (!agent) {
          agent = { id, label: originCopy(line.origin)!, children: [] };
          agents.set(id, agent);
          items.push(agent);
        }
        agent.children!.push(leaf(line));
        i++;
        continue;
      }
      let end = i + 1;
      while (end < lines.length && !lines[end]!.origin) end++;
      for (const item of foldConsecutiveReadLines(lines.slice(i, end))) {
        if (item.kind === 'line') items.push(leaf(item.line));
        else {
          const label = `Checked ${[item.lead, item.detail].filter(Boolean).join(' · ')}`;
          items.push({ id: item.id, label, children: item.lines.map(leaf),
            row: open => <TranscriptNavigationRow singleDestination quietChevron testID={`tool-read-fold-${item.id}`}
              trailing={{ accessibilityLabel: label, onPress: open }}><T v="meta">{label}</T></TranscriptNavigationRow> });
        }
      }
      i = end;
    }
    const footer = hasRemote ? <LedgerDisclosure expanded={false} accessibilityState={{ expanded: false }}
      accessibilityLabel={loadError === undefined ? 'Load more steps' : `${loading ? 'Loading' : 'Retry'}. ${loadError || `${remaining} more`}`}
      onPress={load} rowTestID={`tool-run-more-${run.id}`}>
      {loadError !== undefined
        ? `${loading ? 'Loading…' : 'Retry'} · ${loadError || `${remaining} more`}`
        : loading ? 'Loading…' : `${remaining} more`}
    </LedgerDisclosure> : null;
    return { title: `Turn · ${run.count} ${run.count === 1 ? 'step' : 'steps'}`, items, footer };
  }, [lines, lookup, hasRemote, loading, loadError, run.id, run.count, remaining, load]);
  const inspectorRevision = React.useCallback((path: readonly string[]) => {
    const step = lines.find(line => line.id === path.at(-1));
    // A detail view shows its step, breadcrumbs and sibling count. Returning
    // to the list reads the latest builder, including changes to other steps.
    const visible = step ? lines.map(line => [
      line.id, line.label, line.origin, line.outcome, line.weight, line.verb, line.kind,
      line.searchScope, line.subjectMono, line.files?.[0]?.path, line.toolGroup,
    ]) : lines;
    return { visible, step, lookup, count: run.count, hasRemote, loading, loadError, cursor, remoteIndex, remote };
  }, [lines, lookup, run.count, hasRemote, loading, loadError, cursor, remoteIndex, remote]);
  const inspector = useRunInspector(buildInspector, `turn:${owner}`, inspectorRevision);
  return <>
    <LedgerLogGroup testID={`tool-run-container-${run.id}`}>
      <LedgerDisclosure expanded={false} accessibilityState={{ expanded: false }} singleLine chevronDirection="right"
        accessibilityLabel={activeLine ? `${activeLine.label}, open output` : `${summary}, open steps`}
        rowTestID={`tool-run-group-${run.id}`} onPress={() => {
          if (remoteUnloaded) load();
          inspector.open(activeLine ? [activeLine.id] : []);
        }}>
        {activeLine?.label ?? summaryParts.map((part, index) => <React.Fragment key={index}>
          {index > 0 ? ' · ' : null}{part.emphasis === 'strong' ? <T v="metaStrong" color="ink">{part.text}</T> : part.text}
        </React.Fragment>)}
      </LedgerDisclosure>
    </LedgerLogGroup>
    {inspector.sheet}
  </>;
}

/**
 * A settled reply's steps line: the turn's tool calls and interim notes folded
 * under one quiet step-count trigger. Renders nothing when the reply has no steps.
 */
export const TurnStepsLine = React.memo(function TurnStepsLine({
  items,
  lookup,
  testID,
}: {
  items: readonly AgentActivityItem[];
  lookup?: ToolIdentityLookup;
  testID?: string;
}) {
  const runs = useMemo(
    () =>
      groupToolLedgerRuns(
        toolLedgerLines(buildTurnActivity(items, { settled: true, lookup }).steps, false, lookup),
      ),
    [items, lookup],
  );
  if (!runs.length) return null;
  return (
    <YStack testID={testID}>
      {runs.map((run) => (
        <ToolRunGroupRow key={run.kind} lookup={lookup} run={run} />
      ))}
    </YStack>
  );
});

/**
 * The live turn keeps one tool summary beneath its prose as output arrives.
 */
export const ActivityTimeline = React.memo(function ActivityTimeline({
  active = false,
  activeTool,
  handle,
  items,
  stamp,
  testID,
  messageDraft,
  messageDraftKey,
  lookup,
  mark,
}: ActivityTimelineProps) {
  const turn = useMemo(
    () => buildTurnActivity(items, { settled: !active, lookup }),
    [items, active, lookup],
  );
  const inferRunning = active && !activeTool;
  const savedLines = useMemo(
    () => toolLedgerLines(turn.steps, inferRunning, lookup),
    [turn, inferRunning, lookup],
  );
  const liveLine = useMemo(() => activeTool ? liveToolLedgerLine(activeTool) : undefined, [activeTool]);
  const pendingLine = savedLines.some((line) => line.id === liveLine?.id) ? undefined : liveLine;
  const runs = useMemo(
    () => groupToolLedgerRuns(pendingLine ? [...savedLines, pendingLine] : savedLines),
    [pendingLine, savedLines],
  );
  if (!turn.narration.length && !runs.length && !messageDraft && !messageDraftKey) return null;

  return (
    <YStack width="100%" minWidth={0} paddingTop={handle ? '4' : '1'} paddingBottom="2" testID={testID}>
      <TranscriptLine sender={handle ? { name: handle, stamp: stamp ?? '', mark } : undefined}>
        {turn.narration.map((narration, index) => (
          <TypedView
            view={MonoMarkdown}
            v="body"
            key={`${index}:${narration}`}
            markdown={narration}
            testID={`activity-narration-${index}`}
          />
        ))}
        {runs.map((run) => (
          <ToolRunGroupRow
            key={run.kind}
            lookup={lookup}
            run={run}
            activeLine={pendingLine?.outcome === 'running' ? pendingLine : undefined}
          />
        ))}
        {messageDraft || messageDraftKey ? (
          <YStack marginTop="1">
            <TypedView
              view={StreamingProse}
              v="body"
              color="secondary"
              {...(messageDraftKey ? { streamKey: messageDraftKey } : { markdown: messageDraft! })}
              testID="activity-message-draft"
            />
          </YStack>
        ) : null}
      </TranscriptLine>
    </YStack>
  );
});
