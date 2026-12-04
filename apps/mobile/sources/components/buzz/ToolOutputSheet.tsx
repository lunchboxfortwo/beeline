import type { ActivityResultBlock } from '@beeline/api-contract/phone';
import { ErrorBanner } from './ErrorBanner';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ScrollView, XStack, YStack } from 'tamagui';
import { T } from '@/ui/grammar';
import { typeRoles } from '@beeline/design-tokens';
import type { ToolIdentityLookup } from '@/buzz/tool-identity-lookup';
import type { ToolFileOperation } from '@/buzz/code-viewer-model';
import {
  buildToolSheetPresentation,
  type SheetCodeBlock,
  type SheetDiffFile,
} from '@/buzz/tool-output-format';
import { HULL_SHEET_INSET, HullActionSheetModal } from './HullActionSheet';
import { Button } from './Button';
import { CodeHighlighter } from './CodeHighlighter';
import { LedgerDisclosure } from './LedgerDisclosure';
import { ToolCodeSheet } from './ToolCodeSheet';
import { ToolResultBlock } from './ToolResultBlock';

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
  command?: string | null;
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
  fileOperation?: ToolFileOperation;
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

function formatToolInput(input: string | null | undefined): string | undefined {
  if (!input?.trim()) return undefined;
  const trimmed = input.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}


/**
 * Universal 2-zone ACP tool output sheet:
 * - Full wrapping title + honest status/signal/bounded/sanitized badges
 * - Zone 1: ordered universal ACP result blocks (diff, structured JSON, strict matches,
 *   media receipt, resource card, checklist, sent message, caption, mono, or honest completion)
 * - Zone 2: collapsible invocation/raw data, NEVER duplicating plain mono text already shown
 *   in Zone 1, with honest Copy labeling (`Copy excerpt` / `Copy command` / `Copy JSON`).
 */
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
  fileOperation,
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
        fileOperation,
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
      fileOperation,
      commandMissing,
      lookup,
    ],
  );

  const [rawExpanded, setRawExpanded] = useState(Boolean(presentation.autoExpandZone2));

  useEffect(
    () => () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    },
    [],
  );

  const copyPayload = presentation.rawText;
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
  const shownCommand = !outputHidden && command?.trim() ? command.trim() : undefined;
  const formattedInput = !outputHidden ? formatToolInput(input) : undefined;
  const shownInput =
    formattedInput && (!shownCommand || formattedInput !== shownCommand) ? formattedInput : undefined;
  // Never duplicate raw mono output or command/arguments in Zone 2 Output.
  const rawZone2Output =
    rawOutput?.trim() ||
    detail?.trim() ||
    (presentation.rawText &&
    presentation.rawText !== shownCommand &&
    presentation.rawText !== shownInput
      ? presentation.rawText
      : undefined);
  const showRawOutputInZone2 = Boolean(!presentation.zone1ShowsMonoVerbatim && rawZone2Output);
  const hasZone2Content = Boolean(
    !outputHidden &&
      !isLoading &&
      !error &&
      (shownCommand || shownInput || showRawOutputInZone2),
  );

  const singleCodeBlock: SheetCodeBlock | undefined =
    !error &&
    !isLoading &&
    !highlight &&
    presentation.blocks.length === 1 &&
    presentation.blocks[0]?.kind === 'code'
      ? presentation.blocks[0]
      : undefined;
  const singleDiffFiles: readonly SheetDiffFile[] | undefined =
    !error &&
    !isLoading &&
    !highlight &&
    presentation.blocks.length === 1 &&
    presentation.blocks[0]?.kind === 'diff'
      ? presentation.blocks[0].files
      : undefined;

  if (singleCodeBlock || singleDiffFiles) {
    return (
      <ToolCodeSheet
        embedded={embedded}
        codeBlock={singleCodeBlock}
        diffFiles={singleDiffFiles}
        subtitle={presentation.subtitle}
        statusLine={presentation.statusLine}
        statusTone={presentation.statusTone}
        badges={presentation.badges}
        rawLabel={presentation.rawLabel}
        copyPayload={copyPayload}
        copied={copied}
        canCopy={canCopy}
        onCopy={copy}
        rawExpanded={rawExpanded}
        onToggleRaw={() => setRawExpanded((value) => !value)}
        shownCommand={shownCommand}
        shownInput={shownInput}
        input={input}
        showRawOutputInZone2={showRawOutputInZone2}
        rawZone2Output={rawZone2Output}
        hasZone2Content={hasZone2Content}
        contentMaxWidth={TOOL_OUTPUT_SHEET_MAX_WIDTH}
        roomId={roomId}
        agentHandle={agentHandle}
        onClose={onClose}
        testID={testID}
      />
    );
  }

  const body = (
    <>
      <ScrollView
        nestedScrollEnabled
        flexGrow={0}
        flexShrink={1}
        maxHeight={Math.max(0, Math.round(windowHeight * 0.82) - 130 - insets.bottom)}
        testID="tool-output-scroll"
      >
        <YStack paddingHorizontal="6" gap="3">
          {presentation.statusLine || presentation.badges.length > 0 ? (
            <XStack flexWrap="wrap" alignItems="center" justifyContent="flex-start" gap="2">
              {presentation.statusLine ? (
                <T
                  v={presentation.statusTone === 'danger' ? 'metaStrong' : 'code'}
                  color={presentation.statusTone === 'danger' ? 'ink' : 'secondary'}
                  testID="tool-output-status"
                >
                  {presentation.statusLine}
                </T>
              ) : null}
              {presentation.badges.map((badge, index) => (
                <YStack
                  key={`${badge.label}-${index}`}
                  paddingHorizontal="2"
                  paddingVertical="0.5"
                  borderRadius="sm"
                  borderWidth={1}
                  borderColor={badge.tone === 'danger' ? 'ink' : 'strongStroke'}
                  backgroundColor="raised"
                  testID={index === 0 ? 'tool-output-badge' : `tool-output-badge-${index}`}
                >
                  <T
                    v={badge.tone === 'danger' ? 'metaStrong' : 'code'}
                    color={badge.tone === 'danger' ? 'ink' : 'secondary'}
                  >
                    {badge.label}
                  </T>
                </YStack>
              ))}
            </XStack>
          ) : null}
          {error ? (
            <ErrorBanner inline title={error} />
          ) : highlight ? (
            <CodeHighlighter code={detail ?? ''} language={language} />
          ) : isLoading ? (
            <T v="meta" color="secondary" testID="tool-output-text">
              Loading…
            </T>
          ) : (
            <YStack gap="3">
              {presentation.blocks.map((block, blockIndex) => (
                <ToolResultBlock key={`${block.kind}-${blockIndex}`} block={block} blockIndex={blockIndex}
                  embedded={embedded} showAllCards={showAllCards} showRemainingCards={() => setShowAllCards(true)} />
              ))}
            </YStack>
          )}
          {hasZone2Content && rawExpanded ? (
            <YStack
              gap="3"
              padding="3"
              backgroundColor="canvas"
              borderWidth={1}
              borderColor="stroke"
              borderRadius="sm"
              testID="tool-output-raw-panel"
            >
              {shownCommand ? (
                <YStack gap="1" testID="tool-output-command">
                  <T v="meta" color="secondary">
                    Command
                  </T>
                  <T v="code" color="ink" userSelect="text" width="100%" minWidth={0} flexShrink={1}>
                    {shownCommand}
                  </T>
                </YStack>
              ) : null}
              {shownInput ? (
                <YStack gap="1" testID="tool-output-input">
                  <T v="meta" color="secondary">
                    Arguments
                  </T>
                  <T v="code" color="ink" userSelect="text" width="100%" minWidth={0} flexShrink={1}>
                    {shownInput}
                  </T>
                </YStack>
              ) : null}
              {showRawOutputInZone2 ? (
                <YStack gap="1" testID="tool-output-raw-output">
                  <T v="meta" color="secondary">
                    Output
                  </T>
                  <T v="code" color="ink" userSelect="text" width="100%" minWidth={0} flexShrink={1}>
                    {rawZone2Output}
                  </T>
                </YStack>
              ) : null}
            </YStack>
          ) : null}
        </YStack>
      </ScrollView>
      {hasZone2Content || canCopy ? (
        <XStack
          justifyContent="space-between"
          alignItems="center"
          marginHorizontal="6"
          marginTop="2"
          paddingTop="2"
          borderTopWidth={0.5}
          borderTopColor="stroke"
          testID="tool-output-footer"
        >
          {hasZone2Content ? (
            <LedgerDisclosure
              expanded={rawExpanded}
              onPress={() => setRawExpanded((value) => !value)}
              accessibilityLabel={`${presentation.rawLabel}, expandable`}
              accessibilityState={{ expanded: rawExpanded }}
              rowTestID="tool-output-raw-toggle"
            >
              {presentation.rawLabel}
            </LedgerDisclosure>
          ) : (
            <YStack />
          )}
          {canCopy ? (
            <Button
              size="inline"
              variant="quiet"
              alignSelf="center"
              label={copied ? 'Copied' : presentation.copyLabel}
              onPress={copy}
              testID="tool-output-copy"
            />
          ) : null}
        </XStack>
      ) : null}
    </>
  );
  if (embedded) return <YStack minHeight={0} flexShrink={1} testID={testID}>
    {presentation.subtitle ? <T v="meta" color="secondary">{presentation.subtitle}</T> : null}
    {body}
  </YStack>;
  return <HullActionSheetModal contentMaxWidth={TOOL_OUTPUT_SHEET_MAX_WIDTH} onClose={onClose}
    subtitle={presentation.subtitle} testID={testID} title={presentation.title} wrapTitle visible>
    {body}
  </HullActionSheetModal>;
}
