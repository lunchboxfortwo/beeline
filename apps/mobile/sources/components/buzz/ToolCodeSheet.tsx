import React, { useCallback, useMemo } from 'react';
import { useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ScrollView, XStack, YStack } from 'tamagui';
import { Btn, T } from '@/ui/grammar';
import { buildCodeArgumentsRows } from '@/buzz/code-viewer-arguments';
import { diffActionVerb, type SheetCodeBlock, type SheetDiffFile } from '@/buzz/code-viewer-model';
import { parseInputObject } from '@/buzz/tool-output-parsers';
import { Modal } from '@/modal/ModalManager';
import { HullActionSheetModal } from './HullActionSheet';
import { LedgerDisclosure } from './LedgerDisclosure';
import { ToolCodeWell, ToolDiffWell } from './ToolCodeViewer';

type ToolCodeSheetProps = {
  embedded: boolean;
  title: string;
  codeBlock?: SheetCodeBlock;
  diffFiles?: readonly SheetDiffFile[];
  filelessPatch: boolean;
  subtitle?: string;
  statusLine?: string;
  statusTone?: 'danger' | 'muted';
  outputNote?: string;
  rawLabel: string;
  copyLabel: string;
  copyPayload?: string;
  copied: boolean;
  canCopy: boolean;
  onCopy: () => void;
  rawExpanded: boolean;
  onToggleRaw: () => void;
  commandBlock?: React.ReactNode;
  rawPanel?: React.ReactNode;
  input?: string | null;
  contentMaxWidth: number;
  roomId?: string;
  agentHandle?: string;
  onClose: () => void;
  testID: string;
};

export function ToolCodeSheet({
  embedded,
  title,
  codeBlock,
  diffFiles,
  filelessPatch,
  subtitle,
  statusLine,
  statusTone,
  outputNote,
  rawLabel,
  copyLabel,
  copyPayload,
  copied,
  canCopy,
  onCopy,
  rawExpanded,
  onToggleRaw,
  commandBlock,
  rawPanel,
  input,
  contentMaxWidth,
  roomId,
  agentHandle,
  onClose,
  testID,
}: ToolCodeSheetProps) {
  const { height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const codeArgsRows = useMemo(
    () => codeBlock ? buildCodeArgumentsRows(parseInputObject(input)) : [],
    [codeBlock, input],
  );

  const openFullScreen = useCallback(async () => {
    const { FullScreenCodeReader } = await import('./FullScreenCodeReader');
    if (codeBlock) {
      const rangeDetail =
        codeBlock.rangeStart && codeBlock.rangeEnd
          ? codeBlock.totalLines
            ? `${codeBlock.rangeStart}–${codeBlock.rangeEnd} of ${codeBlock.totalLines} · ${codeBlock.extLabel}`
            : `${codeBlock.rangeStart}–${codeBlock.rangeEnd} · ${codeBlock.extLabel}`
          : `${codeBlock.lines.length} lines · ${codeBlock.extLabel}`;
      const focusRange =
        codeBlock.rangeStart && codeBlock.rangeEnd
          ? { start: codeBlock.rangeStart, end: codeBlock.rangeEnd }
          : undefined;
      Modal.show({
        component: FullScreenCodeReader,
        placement: 'fill',
        props: {
          mode: 'code',
          title: codeBlock.filename,
          detail: rangeDetail,
          copyText: codeBlock.copyText,
          codeBlock,
          focusRange,
          roomId,
          agentHandle,
          onCloseAll: onClose,
        },
      });
      return;
    }
    if (diffFiles) {
      const primary = diffFiles.length === 1 ? diffFiles[0] : undefined;
      const totalAdded = diffFiles.reduce((sum, f) => sum + f.addedCount, 0);
      const totalRemoved = diffFiles.reduce((sum, f) => sum + f.removedCount, 0);
      const titleText = primary ? primary.filename : `${diffFiles.length} files changed`;
      const subText = primary
        ? [diffActionVerb(primary.status), primary.parentDir].filter(Boolean).join(' · ')
        : `Edited · ${diffFiles[0]?.filename ?? ''}`;
      Modal.show({
        component: FullScreenCodeReader,
        placement: 'fill',
        props: {
          mode: 'diff',
          title: titleText,
          detail: `+${totalAdded} −${totalRemoved} · ${subText}`,
          copyText: copyPayload ?? '',
          diffFiles,
          roomId,
          agentHandle,
          onCloseAll: onClose,
        },
      });
    }
  }, [codeBlock, diffFiles, copyPayload, roomId, agentHandle, onClose]);

  const primaryDiff = !filelessPatch && diffFiles?.length === 1 ? diffFiles[0] : undefined;
  const totalAdded = diffFiles?.reduce((sum, file) => sum + file.addedCount, 0);
  const totalRemoved = diffFiles?.reduce((sum, file) => sum + file.removedCount, 0);
  const hasDiffStat = Boolean((totalAdded ?? 0) + (totalRemoved ?? 0));
  const isFailure = statusTone === 'danger';
  const headerSubtitle = codeBlock || isFailure ? subtitle : primaryDiff?.parentDir;
  const readDir = !isFailure && codeBlock?.parentDir && headerSubtitle?.startsWith(codeBlock.parentDir)
    ? codeBlock.parentDir : undefined;
  const diffVerb = primaryDiff && !isFailure ? diffActionVerb(primaryDiff.status) : undefined;
  const copyText = copied ? 'Copied' : copyLabel;
  const hasDisclosure = codeArgsRows.length > 0 || Boolean(rawPanel);
  const label = codeBlock && !rawPanel ? 'Arguments' : rawLabel;

  const header = (
    <XStack alignItems="center" justifyContent="space-between" gap="2" testID="tool-code-header">
      <XStack flex={1} minWidth={0} alignItems="baseline" flexWrap="wrap" gap="2">
        {headerSubtitle || diffVerb || primaryDiff?.truncated ? (
          <T v="meta" color={isFailure ? 'needsYou' : 'secondary'} testID="tool-code-subtitle">
            {diffVerb}
            {readDir ? <T v="code">{readDir}</T> : null}
            {headerSubtitle ? (
              primaryDiff && !isFailure
                ? <T v="code">{diffVerb ? ` · ${headerSubtitle}` : headerSubtitle}</T>
                : readDir ? headerSubtitle.slice(readDir.length) : headerSubtitle
            ) : null}
            {primaryDiff?.truncated ? `${diffVerb || headerSubtitle ? ' · ' : ''}partial` : null}
          </T>
        ) : null}
        {primaryDiff?.parentDir && isFailure ? (
          <T v="code" color="secondary" flexShrink={1}>{primaryDiff.parentDir}</T>
        ) : null}
        {hasDiffStat ? (
          <XStack gap="1" testID="tool-diff-stat">
            <T v="code" color="added">{`+${totalAdded}`}</T>
            <T v="code" color="removed">{`−${totalRemoved}`}</T>
          </XStack>
        ) : null}
      </XStack>
      <XStack alignItems="center" flexShrink={0}>
        {canCopy ? <Btn kind="quiet" label={copyText} onPress={onCopy} testID="tool-output-copy">
          <T v="meta" color="needsYou">{copyText}</T>
        </Btn> : null}
        <Btn kind="quiet" label="Open full-screen reader" onPress={() => void openFullScreen()} testID="tool-output-expand">
          <T v="meta" color="needsYou">Open</T>
        </Btn>
      </XStack>
    </XStack>
  );

  const footer = hasDisclosure || codeBlock ? (
    <XStack alignItems="center" justifyContent="space-between" gap="2" testID="tool-output-footer">
      {hasDisclosure ? (
        <LedgerDisclosure expanded={rawExpanded} onPress={onToggleRaw}
          accessibilityLabel={`${label}, expandable`} accessibilityState={{ expanded: rawExpanded }}
          rowTestID="tool-output-raw-toggle">
          {label}
        </LedgerDisclosure>
      ) : null}
      {codeBlock ? (
        <T v="meta" color="secondary" testID="tool-output-inscription">
          {codeBlock.inscription}{codeBlock.truncated ? ' · bounded' : null}
        </T>
      ) : null}
    </XStack>
  ) : null;

  const body = (
    <ScrollView nestedScrollEnabled flexGrow={0} flexShrink={1}
      maxHeight={Math.max(180, Math.round(windowHeight * 0.62) - insets.bottom)} testID="tool-output-scroll">
      <YStack gap="2">
        {statusLine ? <T v="meta" color={isFailure ? 'needsYou' : 'secondary'} testID="tool-output-status">{statusLine}</T> : null}
        {commandBlock}
        {outputNote ? <T v="meta" color="secondary" testID="tool-output-note">{outputNote}</T> : null}
        {codeBlock ? <ToolCodeWell block={codeBlock} inSheet /> :
          diffFiles ? <ToolDiffWell files={diffFiles} inSheet /> : null}
        {hasDisclosure && rawExpanded && codeBlock && codeArgsRows.length ? (
          <YStack gap="2" testID={rawPanel ? undefined : 'tool-output-raw-panel'}>
            {codeArgsRows.map(row => row.stacked ? (
              <YStack key={row.key} gap="1">
                <T v="meta" color="secondary">{row.key}</T>
                <T v="code" userSelect="text">{row.value}</T>
              </YStack>
            ) : (
              <XStack key={row.key} justifyContent="space-between" gap="2">
                <T v="meta" color="secondary">{row.key}</T>
                <T v="code" userSelect="text" flexShrink={1}>{row.value}</T>
              </XStack>
            ))}
          </YStack>
        ) : null}
        {rawExpanded ? rawPanel : null}
      </YStack>
    </ScrollView>
  );
  if (embedded) return <YStack minWidth={0} minHeight={0} flexShrink={1} testID={testID}>
    {header}{body}{footer}
  </YStack>;
  return <HullActionSheetModal title={title} contentMaxWidth={contentMaxWidth} scrollBody={false}
    onClose={onClose} testID={testID} visible>
    <YStack paddingHorizontal="4" minHeight={0} flexShrink={1}>{header}{body}{footer}</YStack>
  </HullActionSheetModal>;
}
