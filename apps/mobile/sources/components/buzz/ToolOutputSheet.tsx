import type { ActivityResultBlock } from '@beeline/api-contract/phone';
import { ErrorBanner } from './ErrorBanner';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ScrollView, XStack, YStack } from 'tamagui';
import { T } from '@/ui/grammar';
import { typeRoles } from '@beeline/design-tokens';
import type { ToolIdentityLookup } from '@/buzz/tool-identity-lookup';
import { buildToolSheetPresentation, type ToolSheetCommand } from '@/buzz/tool-output-format';
import { HULL_SHEET_INSET, HullActionSheetModal } from './HullActionSheet';
import { Button } from './Button';
import { CodeHighlighter } from './CodeHighlighter';
import { LedgerDisclosure } from './LedgerDisclosure';
import { ToolCodeSheet } from './ToolCodeSheet';
import { ToolOutputCodeBox, ToolResultBlock } from './ToolResultBlock';

/** The source line every machine body is written to. */
const OUTPUT_COLUMNS = 80;
/** IBM Plex Mono advances 600/1000 of its em, so a column is 0.6 of the size. */
const MACHINE_ADVANCE = 0.6;

export const TOOL_OUTPUT_SHEET_MAX_WIDTH = Math.round(
  OUTPUT_COLUMNS * MACHINE_ADVANCE * typeRoles.machine.fontSize + HULL_SHEET_INSET * 2,
);

export type ToolOutputSheetProps = {
  title: string;
  subtitle?: string;
  searchScope?: 'web' | 'code' | 'history' | 'memory' | 'tools';
  command?: ToolSheetCommand | null;
  input?: string | null;
  summary?: string | null;
  receipt?: string | null;
  detail: string | null | undefined;
  rawOutput?: string | null;
  blocks?: readonly ActivityResultBlock[];
  files?: readonly {
    path: string;
    status?: string;
    diff?: string;
    diffTruncated?: boolean;
    line?: number;
    endLine?: number;
  }[];
  plan?: {
    objective?: string;
    items: readonly { step: string; status: 'pending' | 'in_progress' | 'completed' }[];
  };
  outcome?: 'running' | 'success' | 'failure';
  exitCode?: number;
  signal?: string;
  outputTruncated?: boolean;
  omittedCount?: number;
  sanitized?: boolean;
  terminalOnly?: boolean;
  requester?: string;
  fileChange?: boolean;
  commandMissing?: boolean;
  lookup?: ToolIdentityLookup;
  error?: string | null;
  outputHidden?: boolean;
  /**
   * When set, render Two Inks and wrap. Omitted for ordinary tool output,
   * which renders result-first structured blocks or wrapped machine text.
   */
  language?: string | null;
  roomId?: string;
  agentHandle?: string;
  visible: boolean;
  onClose: () => void;
  testID?: string;
};

function formatToolInput(input: string | null | undefined, command?: string): string | undefined {
  if (!input?.trim()) return undefined;
  const trimmed = input.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (command && parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length === 1) {
        const args = parsed as Record<string, unknown>;
        const storedCommand = args.command ?? args.cmd;
        if (typeof storedCommand === 'string' && storedCommand.trim() === command) return undefined;
        if (Array.isArray(args.argv) && args.argv.every(arg => typeof arg === 'string') &&
          args.argv.join(' ').trim() === command) return undefined;
      }
      return JSON.stringify(parsed, null, 2);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}


export function ToolOutputSheet({ visible, ...props }: ToolOutputSheetProps) {
  return visible ? <ToolOutputBody {...props} /> : null;
}

export function ToolOutputBody({
  title,
  subtitle,
  searchScope,
  command,
  input,
  summary,
  receipt,
  detail,
  rawOutput,
  blocks,
  files,
  plan,
  outcome,
  exitCode,
  signal,
  outputTruncated,
  omittedCount,
  sanitized,
  terminalOnly,
  requester,
  fileChange,
  commandMissing,
  lookup,
  outputHidden,
  error,
  language,
  roomId,
  agentHandle,
  onClose,
  embedded = false,
  testID = 'tool-output-sheet',
}: Omit<ToolOutputSheetProps, 'visible'> & { embedded?: boolean }) {
  const { height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [copied, setCopied] = useState(false);

  const [showAllCards, setShowAllCards] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const presentation = useMemo(
    () =>
      buildToolSheetPresentation({
        title,
        subtitle,
        searchScope,
        command,
        input,
        summary,
        receipt,
        detail,
        rawOutput,
        blocks,
        files,
        plan,
        outcome,
        exitCode,
        signal,
        outputTruncated,
        omittedCount,
        sanitized,
        terminalOnly,
        outputHidden,
        requester,
        fileChange,
        commandMissing,
        lookup,
      }),
    [
      title,
      subtitle,
      searchScope,
      command,
      input,
      summary,
      receipt,
      detail,
      rawOutput,
      blocks,
      files,
      plan,
      outcome,
      exitCode,
      signal,
      outputTruncated,
      omittedCount,
      sanitized,
      terminalOnly,
      outputHidden,
      requester,
      fileChange,
      commandMissing,
      lookup,
    ],
  );

  const [rawExpanded, setRawExpanded] = useState(false);

  useEffect(
    () => () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    },
    [],
  );

  const copyPayload = presentation.rawText ?? detail ?? undefined;
  const copy = useCallback(async () => {
    if (!copyPayload || outputHidden) return;
    try {
      await (await import('expo-clipboard')).setStringAsync(copyPayload);
      setCopied(true);
    } catch {
      setCopied(false);
    }
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopied(false), 2000);
  }, [copyPayload, outputHidden]);

  const isLoading = detail === 'Loading…';
  const canCopy = Boolean(presentation.canCopy && copyPayload && !outputHidden && !isLoading && !error);
  const highlight = language !== undefined;
  const commandText = typeof command === 'string' ? command : command?.grantedCommand;
  const shownCommand = !outputHidden ? commandText?.trim() || undefined : undefined;
  const formattedInput = !outputHidden ? formatToolInput(input, shownCommand) : undefined;
  const shownInput =
    formattedInput && (!shownCommand || formattedInput !== shownCommand) ? formattedInput : undefined;
  const rawZone2Output = (rawOutput ?? detail)?.trim();
  const showRawOutputInZone2 = Boolean(
    !presentation.zone1ShowsMonoVerbatim && rawZone2Output && rawZone2Output !== shownCommand &&
    rawZone2Output !== input?.trim(),
  );
  const rawPanel = !outputHidden && !isLoading && !error && (shownInput || showRawOutputInZone2) ? (
    <YStack gap="2" testID="tool-output-raw-panel">
      {shownInput ? <YStack gap="1" testID="tool-output-input">
        <T v="meta" color="secondary">Arguments</T>
        <ToolOutputCodeBox text={shownInput} />
      </YStack> : null}
      {showRawOutputInZone2 && rawZone2Output ? <YStack gap="1" testID="tool-output-raw-output">
        <T v="meta" color="secondary">Output</T>
        <ToolOutputCodeBox text={rawZone2Output} />
      </YStack> : null}
    </YStack>
  ) : undefined;
  const commandBlock = shownCommand ? <YStack testID="tool-output-command">
    <ToolOutputCodeBox text={shownCommand} />
  </YStack> : undefined;
  const toggleRaw = () => setRawExpanded(value => !value);

  const singleBlock = !error && !isLoading && !highlight && presentation.blocks.length === 1
    ? presentation.blocks[0]
    : undefined;
  if (singleBlock?.kind === 'code' || singleBlock?.kind === 'diff') {
    return (
      <ToolCodeSheet
        embedded={embedded}
        title={presentation.title}
        codeBlock={singleBlock.kind === 'code' ? singleBlock : undefined}
        diffFiles={singleBlock.kind === 'diff' ? singleBlock.files : undefined}
        filelessPatch={singleBlock.kind === 'diff' && Boolean(singleBlock.filelessPatch)}
        subtitle={presentation.subtitle}
        statusLine={presentation.statusLine}
        statusTone={presentation.statusTone}
        outputNote={presentation.outputNote}
        rawLabel={presentation.rawLabel}
        copyLabel={singleBlock.kind === 'code' ? 'Copy' : presentation.copyLabel}
        copyPayload={copyPayload}
        copied={copied}
        canCopy={canCopy}
        onCopy={copy}
        rawExpanded={rawExpanded}
        onToggleRaw={toggleRaw}
        commandBlock={commandBlock}
        rawPanel={rawPanel}
        input={input}
        contentMaxWidth={TOOL_OUTPUT_SHEET_MAX_WIDTH}
        roomId={roomId}
        agentHandle={agentHandle}
        onClose={onClose}
        testID={testID}
      />
    );
  }

  const failure = presentation.statusTone === 'danger';
  const outputNote = presentation.outputNote ? <T v="meta" color="secondary" testID="tool-output-note">
    {presentation.outputNote}
  </T> : null;
  const noteAfterOutput = presentation.blocks.at(-1)?.kind === 'kv-card';
  const body = (
    <>
      <ScrollView nestedScrollEnabled flexGrow={0} flexShrink={1}
        maxHeight={Math.max(0, Math.round(windowHeight * 0.82) - 130 - insets.bottom)}
        testID="tool-output-scroll">
        <YStack gap="2">
          {presentation.subtitle ? <T v="meta" color={failure ? 'needsYou' : 'secondary'}>
            {presentation.subtitle}
          </T> : null}
          {!isLoading && !error && presentation.statusLine ? (
            <T v="meta" color={failure ? 'needsYou' : 'secondary'} testID="tool-output-status">
              {presentation.statusLine}
            </T>
          ) : null}
          {commandBlock}
          {!isLoading && !error && !noteAfterOutput ? outputNote : null}
          {error ? <ErrorBanner inline title={error} /> :
            highlight ? <CodeHighlighter code={detail ?? ''} language={language} /> :
            isLoading ? <T v="meta" color="secondary" testID="tool-output-text">Loading…</T> :
            presentation.blocks.map((block, blockIndex) => (
              <ToolResultBlock key={`${block.kind}-${blockIndex}`} block={block} blockIndex={blockIndex}
                showAllCards={showAllCards} showRemainingCards={() => setShowAllCards(true)} />
            ))}
          {!isLoading && !error && noteAfterOutput ? outputNote : null}
          {rawExpanded ? rawPanel : null}
        </YStack>
      </ScrollView>
      {rawPanel || canCopy ? (
        <XStack justifyContent="space-between" alignItems="center" testID="tool-output-footer">
          {rawPanel ? (
            <LedgerDisclosure expanded={rawExpanded} onPress={toggleRaw}
              accessibilityLabel={`${presentation.rawLabel}, expandable`}
              accessibilityState={{ expanded: rawExpanded }} rowTestID="tool-output-raw-toggle">
              {presentation.rawLabel}
            </LedgerDisclosure>
          ) : <YStack />}
          {canCopy ? (
            <Button size="inline" variant="quiet" alignSelf="center"
              label={copied ? 'Copied' : presentation.copyLabel} onPress={copy} testID="tool-output-copy" />
          ) : null}
        </XStack>
      ) : null}
    </>
  );
  if (embedded) return <YStack gap="2" minHeight={0} minWidth={0} flexShrink={1} testID={testID}>{body}</YStack>;
  return <HullActionSheetModal contentMaxWidth={TOOL_OUTPUT_SHEET_MAX_WIDTH} onClose={onClose}
    scrollBody={false} testID={testID} title={presentation.title} visible>
    <YStack paddingHorizontal="4" gap="2" minHeight={0} minWidth={0} flexShrink={1}>{body}</YStack>
  </HullActionSheetModal>;
}
