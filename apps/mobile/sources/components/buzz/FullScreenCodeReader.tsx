import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollView, YStack } from 'tamagui';
import { ArrowLeft, Check, Copy as CopyIcon } from 'lucide-react-native';
import * as Clipboard from 'expo-clipboard';
import { Btn, SafeBottom, T } from '@/ui/grammar';
import { useIsDesktop } from '@/utils/responsive';
import {
  ViewerAction,
  ViewerBody,
  ViewerHeader,
  ViewerScreen,
} from '@/ui/screens/viewers/ViewerChrome';
import { ViewerConversationDock } from '@/components/buzz/ViewerConversationDock';
import { useCopiedToast } from '@/components/buzz/CopiedToast';
import type { SheetCodeBlock, SheetDiffFile } from '@/buzz/code-viewer-model';
import { ToolCodeWell, ToolDiffWell } from './ToolCodeViewer';

export type FullScreenCodeReaderProps = {
  mode: 'code' | 'diff';
  title: string;
  detail?: string;
  copyText: string;
  codeBlock?: SheetCodeBlock;
  diffFiles?: readonly SheetDiffFile[];
  focusRange?: { start: number; end: number };
  roomId?: string;
  agentHandle?: string;
  onClose: () => void;
  onCloseAll?: () => void;
};

/**
 * Full-screen code & unified diff reader opened from ToolOutputSheet's Expand
 * control. Uses ViewerScreen + ViewerHeader with Back, filename + range/language
 * subtitle, Wrap / Scroll toggle, Copy, Close, and ViewerConversationDock.
 */
export function FullScreenCodeReader({
  mode,
  title,
  detail,
  copyText,
  codeBlock,
  diffFiles,
  focusRange,
  roomId,
  agentHandle,
  onClose,
  onCloseAll,
}: FullScreenCodeReaderProps) {
  const isDesktop = useIsDesktop();
  const [wrap, setWrap] = useState(true);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { showCopied, showCopyFailed, toast } = useCopiedToast('code-reader-copied');

  useEffect(
    () => () => {
      if (copyTimer.current) clearTimeout(copyTimer.current);
    },
    [],
  );

  const handleCopy = useCallback(async () => {
    if (!copyText) return;
    try {
      await Clipboard.setStringAsync(copyText);
      setCopied(true);
      showCopied(mode === 'diff' ? 'Patch copied to clipboard' : 'Code copied to clipboard');
    } catch {
      setCopied(false);
      showCopyFailed(mode === 'diff' ? "Couldn't copy patch" : "Couldn't copy code");
    }
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopied(false), 2000);
  }, [copyText, mode, showCopied, showCopyFailed]);

  const handleCloseAll = useCallback(() => {
    onClose();
    onCloseAll?.();
  }, [onClose, onCloseAll]);

  const dockTitle = detail ? `${title} · ${detail}` : title;

  return (
    <ViewerScreen testID="full-screen-code-reader">
      <ViewerHeader
        safeTop={!isDesktop}
        desktop={isDesktop}
        title={title}
        detail={detail}
        leading={
          <ViewerAction
            label="Back to sheet"
            icon={ArrowLeft}
            onPress={onClose}
            testID="code-reader-back"
          />
        }
        onClose={handleCloseAll}
        closeLabel="Close code reader"
        closeTestID="code-reader-close"
      >
        <Btn
          kind={wrap ? 'secondary' : 'quiet'}
          label={wrap ? 'Wrap lines (tap for horizontal scroll)' : 'Horizontal scroll (tap for line wrap)'}
          onPress={() => setWrap((current) => !current)}
          paddingHorizontal="2"
          testID="code-reader-wrap-toggle"
        >
          <T v="metaStrong" color={wrap ? 'ink' : 'secondary'}>
            {wrap ? 'Wrap' : 'Scroll'}
          </T>
        </Btn>
        <ViewerAction
          label={copied ? 'Copied' : mode === 'diff' ? 'Copy patch' : 'Copy code'}
          icon={copied ? Check : CopyIcon}
          onPress={() => void handleCopy()}
          testID="code-reader-copy"
        />
      </ViewerHeader>
      <ViewerBody>
        <ScrollView
          flex={1}
          minHeight={0}
          backgroundColor="codeWell"
          testID="code-reader-scroll"
        >
          {mode === 'code' && codeBlock ? (
            <ToolCodeWell
              block={codeBlock}
              wrap={wrap}
              topBorder={false}
              focusRange={focusRange}
              testID="code-reader-well"
            />
          ) : mode === 'diff' && diffFiles ? (
            <ToolDiffWell
              files={diffFiles}
              wrap={wrap}
              topBorder={false}
              showFileHeaders={diffFiles.length > 1}
              testID="code-reader-well"
            />
          ) : null}
          <YStack height={88} />
          <SafeBottom />
        </ScrollView>
      </ViewerBody>
      <ViewerConversationDock
        keyboardAvoidedByParent
        kind="artifact"
        title={dockTitle}
        roomId={roomId}
        agentHandle={agentHandle}
      />
      {toast}
    </ViewerScreen>
  );
}
