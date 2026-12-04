import React, { useCallback, useMemo } from 'react';
import { useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ScrollView, XStack, YStack } from 'tamagui';
import { T } from '@/ui/grammar';
import type { SheetBadge } from '@/buzz/tool-output-format';
import { buildCodeArgumentsRows } from '@/buzz/code-viewer-arguments';
import {
  diffActionVerb,
  type SheetCodeBlock,
  type SheetDiffFile,
} from '@/buzz/code-viewer-model';
import { parseInputObject } from '@/buzz/tool-output-parsers';
import { Modal } from '@/modal/ModalManager';
import { useIsDesktop } from '@/utils/responsive';
import { HullActionSheetModal } from './HullActionSheet';
import {
  CodeArgumentsPanel,
  CodeRangeBar,
  CodeSheetFooter,
  CodeSheetHeader,
  ToolCodeWell,
  ToolDiffWell,
} from './ToolCodeViewer';

export type ToolCodeSheetProps = {
  embedded?: boolean;
  codeBlock?: SheetCodeBlock;
  diffFiles?: readonly SheetDiffFile[];
  subtitle?: string;
  statusLine?: string;
  statusTone?: 'danger' | 'muted';
  badges: readonly SheetBadge[];
  rawLabel: string;
  copyPayload?: string;
  copied: boolean;
  canCopy: boolean;
  onCopy: () => void;
  rawExpanded: boolean;
  onToggleRaw: () => void;
  shownCommand?: string;
  shownInput?: string;
  input?: string | null;
  showRawOutputInZone2: boolean;
  rawZone2Output?: string;
  hasZone2Content: boolean;
  contentMaxWidth: number;
  roomId?: string;
  agentHandle?: string;
  onClose: () => void;
  testID: string;
};

/** Edge-to-edge code-read and Option A diff sheet shell with Copy, Expand, and compact footer. */
export function ToolCodeSheet({
  embedded = false,
  codeBlock,
  diffFiles,
  subtitle,
  statusLine,
  statusTone,
  badges,
  rawLabel,
  copyPayload,
  copied,
  canCopy,
  onCopy,
  rawExpanded,
  onToggleRaw,
  shownCommand,
  shownInput,
  input,
  showRawOutputInZone2,
  rawZone2Output,
  hasZone2Content,
  contentMaxWidth,
  roomId,
  agentHandle,
  onClose,
  testID,
}: ToolCodeSheetProps) {
  const { height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const isDesktop = useIsDesktop();
  const inputObj = useMemo(() => parseInputObject(input), [input]);
  const codeArgsRows = useMemo(
    () => (codeBlock ? buildCodeArgumentsRows({ block: codeBlock, inputObj }) : []),
    [codeBlock, inputObj],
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

  const primaryDiff = diffFiles && diffFiles.length === 1 ? diffFiles[0] : undefined;
  const totalAdded = diffFiles
    ? diffFiles.reduce((sum, f) => sum + f.addedCount, 0)
    : undefined;
  const totalRemoved = diffFiles
    ? diffFiles.reduce((sum, f) => sum + f.removedCount, 0)
    : undefined;
  const totalHunks = diffFiles
    ? diffFiles.reduce((sum, f) => sum + f.hunkCount, 0)
    : 0;
  const headerFilename = codeBlock
    ? codeBlock.filename
    : primaryDiff
      ? primaryDiff.filename
      : `${diffFiles?.length ?? 0} files changed`;
  const failureReason = diffFiles && statusTone === 'danger' ? subtitle : undefined;
  const headerSubtitle = codeBlock
    ? subtitle
    : statusTone === 'danger'
      ? undefined
      : primaryDiff
        ? [diffActionVerb(primaryDiff.status), primaryDiff.parentDir].filter(Boolean).join(' · ')
        : `Edited · ${diffFiles?.[0]?.filename ?? ''}`;
  const footerInscription = codeBlock
    ? codeBlock.inscription
    : primaryDiff
      ? `${totalHunks > 0 ? `${totalHunks} ${totalHunks === 1 ? 'hunk' : 'hunks'}` : `${(totalAdded ?? 0) + (totalRemoved ?? 0)} changed`} · ${primaryDiff.extLabel}`
      : `${diffFiles?.length ?? 0} files · ${totalHunks} ${totalHunks === 1 ? 'hunk' : 'hunks'}`;
  const hasDisclosure = codeBlock
    ? Boolean(shownCommand || codeArgsRows.length > 0)
    : hasZone2Content;
  const showStatusOrBadges = Boolean(badges.length > 0 || statusTone === 'danger');

  const wellMaxHeight = Math.max(
    180,
    Math.round(windowHeight * (rawExpanded ? 0.48 : 0.62)) - insets.bottom,
  );

  const footer = (
    <YStack flexShrink={0}>
      {codeBlock ? (
        <CodeRangeBar
          startLine={codeBlock.lines[0]?.line}
          endLine={codeBlock.lines.at(-1)?.line}
          lineCount={codeBlock.lines.length}
          truncated={codeBlock.truncated}
        />
      ) : null}
      {codeBlock && hasDisclosure && rawExpanded ? (
        <CodeArgumentsPanel rows={codeArgsRows} command={shownCommand} />
      ) : null}
      {diffFiles && hasDisclosure && rawExpanded ? (
        <ScrollView
          nestedScrollEnabled
          maxHeight={Math.min(200, Math.round(windowHeight * 0.28))}
          backgroundColor="codeGutter"
          borderBottomWidth={1}
          borderColor="stroke"
          testID="tool-output-raw-panel"
        >
          <YStack gap="2" paddingHorizontal="4" paddingVertical="2">
            {shownCommand ? (
              <YStack gap="0.5" testID="tool-output-command">
                <T v="meta" color="secondary">Command</T>
                <T v="code" color="ink" userSelect="text">{shownCommand}</T>
              </YStack>
            ) : null}
            {shownInput ? (
              <YStack gap="0.5" testID="tool-output-input">
                <T v="meta" color="secondary">Arguments</T>
                <T v="code" color="ink" userSelect="text">{shownInput}</T>
              </YStack>
            ) : null}
            {showRawOutputInZone2 ? (
              <YStack gap="0.5" testID="tool-output-raw-output">
                <T v="meta" color="secondary">Raw patch</T>
                <T v="code" color="ink" userSelect="text">{rawZone2Output}</T>
              </YStack>
            ) : null}
          </YStack>
        </ScrollView>
      ) : null}
      <CodeSheetFooter
        rawLabel={rawLabel}
        hasDisclosure={hasDisclosure}
        expanded={rawExpanded}
        onToggleDisclosure={onToggleRaw}
        inscription={footerInscription}
      />
    </YStack>
  );
  const navigation = (
    <CodeSheetHeader
      filename={headerFilename}
      subtitle={headerSubtitle}
      addedCount={totalAdded}
      removedCount={totalRemoved}
      copied={copied}
      copyLabel={diffFiles ? 'Copy patch' : 'Copy clean code'}
      canCopy={canCopy}
      desktop={isDesktop}
      onCopy={onCopy}
      onExpand={() => void openFullScreen()}
    />
  );
  const body = (
    <ScrollView
      nestedScrollEnabled
      flexGrow={0}
      flexShrink={1}
      maxHeight={wellMaxHeight}
      testID="tool-output-scroll"
    >
      {showStatusOrBadges ? (
        <XStack
          flexWrap="wrap"
          alignItems="center"
          justifyContent="flex-start"
          gap="2"
          paddingHorizontal="4"
          paddingBottom="2"
        >
          {statusTone === 'danger' && statusLine ? (
            <T v="metaStrong" color="ink" testID="tool-output-status">
              {statusLine}
            </T>
          ) : null}
          {badges.map((badge, index) => (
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
      {failureReason ? (
        <T v="meta" color="secondary" paddingHorizontal="4" paddingBottom="2" testID="tool-code-failure-reason">
          {failureReason}
        </T>
      ) : null}
      {codeBlock ? (
        <ToolCodeWell block={codeBlock} wrap={!embedded} />
      ) : diffFiles ? (
        <ToolDiffWell
          files={diffFiles}
          wrap={!embedded}
          showFileHeaders={diffFiles.length > 1}
        />
      ) : null}
    </ScrollView>
  );
  if (embedded) return <YStack minWidth={0} minHeight={0} flexShrink={1} testID={testID}>
    {navigation}{body}{footer}
  </YStack>;
  return <HullActionSheetModal accessibilityLabel={`Close ${headerFilename}`} contentMaxWidth={contentMaxWidth}
    scrollBody={false} footer={footer} navigation={navigation} onClose={onClose} testID={testID} visible>
    {body}
  </HullActionSheetModal>;
}
