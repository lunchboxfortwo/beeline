import { useTranscriptRowState } from '@/buzz/transcript-row-identity';
import { appReadErrorCopy } from '@/buzz/app-error-copy';
import { useArtifactRecoveryGeneration } from '@/buzz/use-artifact-recovery';
import { ArtifactByteError, ArtifactPreviewUnavailable } from '@/buzz/artifact-byte-error';
import { IndexRow } from './IndexRow';
import { ArtifactCardFrame, ArtifactFileGroup, ArtifactFileRow } from '@/ui/screens/transcript/cards/ArtifactCardFrame';
import React, { useCallback, useEffect, useRef } from 'react';
import { Platform } from 'react-native';
import { XStack, YStack } from 'tamagui';
import { ChevronLeft, ChevronRight, FileText, Image as ImageIcon } from 'lucide-react-native';
import { Copy, Glyph, HEIGHT, T, TypedView } from '@/ui/grammar';
import type { AttachmentReference } from '@beeline/api-contract/phone';

import {
  ARTIFACT_MAX_PREVIEW_HEIGHT,
  artifactCapabilities,
  artifactFormat,
} from '@/buzz/artifact';
import {
  subscribeArtifactBytesPurge,
  fetchArtifactText,
} from '@/buzz/artifact-link';
import { ArtifactDocumentPreview } from './ArtifactDocumentPreview';
import { ARTIFACT_GROUP_VISIBLE_ROWS, authorKindLine, compactFileKindLine, fileKindLine } from '@/buzz/artifact-group';

export { artifactKindWord } from '@/buzz/artifact-group';
import { openArtifactInDesktopWorkPane } from '@/buzz/desktop-artifact-pane';
import {
  ArtifactImage,
  ArtifactRaster,
  ArtifactText,
  resolveDirectArtifactMedia,
  useDirectImageErrorRecovery,
} from '@/components/buzz/ArtifactMedia';
import { ArtifactViewerScreen } from '@/components/buzz/ArtifactViewer';
import { currentViewerConversation } from '@/buzz/viewer-conversation';
import { MonoMarkdown } from '@/components/buzz/MonoMarkdown';
import { Modal } from '@/modal';

/** Reopen the same artifact surface from a card or transcript reference. */
export function openArtifactViewer(attachment: AttachmentReference, isDesktop = false,
  roomId = currentViewerConversation()?.roomId, authorHandle = attachment.author,
  groupAttachments?: readonly AttachmentReference[]) {
  // The desktop pane owns placement. Phone and desktop contexts without an
  // available pane use the full-screen viewer.
  if (
    isDesktop &&
    openArtifactInDesktopWorkPane({
      attachment,
      authorHandle,
      roomId,
      // The pane pages through the whole message, as the viewer does.
      ...(groupAttachments && groupAttachments.length > 1 ? { groupAttachments } : {}),
    })
  )
    return;
  Modal.show({
    component: ArtifactViewerScreen,
    props: {
      attachment,
      authorHandle,
      roomId,
      ...(groupAttachments && groupAttachments.length > 1 ? { groupAttachments } : {}),
    },
    // The viewer is a full-screen surface: the default centered placement
    // constrains width to 460 and no height, collapsing its flex:1 root to
    // nothing — a dimmed room with an invisible viewer.
    placement: 'fill',
  });
}

function previewSurface(isDesktop: boolean) {
  return isDesktop ? 'desktop' : Platform.OS === 'ios' ? 'ios' : 'android';
}

/**
 * Visible cards use an excerpt, thumbnail, or bounded sandbox render. Hidden
 * transcript rows retain the same frame without starting a byte request.
 * A message with two or more live files passes them all as `groupAttachments`
 * and draws one stacked card.
 */
export const ArtifactCard = React.memo(function ArtifactCard({
  attachment,
  authorHandle,
  isDesktop = false,
  groupAttachments,
  visible = true,
}: {
  visible?: boolean;
  attachment: AttachmentReference;
  authorHandle?: string;
  isDesktop?: boolean;
  /** Every live artifact of the same message. Omitted for one file. */
  groupAttachments?: readonly AttachmentReference[];
}) {
  if (groupAttachments && groupAttachments.length > 1) {
    const surface = previewSurface(isDesktop);
    const firstPreviewable = groupAttachments.findIndex(
      (file) => artifactCapabilities(file.mimeType, surface).preview === 'inline',
    );
    if (firstPreviewable === -1) {
      return (
        <ArtifactCompactGroup
          files={groupAttachments}
          authorHandle={authorHandle}
          isDesktop={isDesktop}
        />
      );
    }
    return (
      <ArtifactStackCard
        files={groupAttachments}
        initialIndex={firstPreviewable}
        authorHandle={authorHandle}
        isDesktop={isDesktop}
        visible={visible}
      />
    );
  }
  return (
    <ArtifactSingleCard
      attachment={attachment}
      authorHandle={authorHandle}
      isDesktop={isDesktop}
      visible={visible}
    />
  );
});

function ArtifactSingleCard({ attachment, authorHandle, isDesktop, visible }: {
  attachment: AttachmentReference; authorHandle?: string; isDesktop: boolean; visible: boolean;
}) {
  const activeAuthorHandle = attachment.author ?? authorHandle;
  const format = artifactFormat(attachment.mimeType);
  const capabilities = artifactCapabilities(attachment.mimeType, previewSurface(isDesktop));
  const title = attachment.title ?? attachment.name;
  const kindLine = authorKindLine(attachment, authorHandle);
  const openFull = useCallback(() => {
    openArtifactViewer(attachment, isDesktop, currentViewerConversation()?.roomId, activeAuthorHandle);
  }, [attachment, activeAuthorHandle, isDesktop]);

  // HTML, interactive pages, PDFs, and generic documents render as one compact
  // row in the transcript; tapping opens the in-app viewer or browser handoff.
  if (capabilities.preview !== 'inline') {
    return (
      <ArtifactFileRow
        title={title}
        kindLine={kindLine}
        onOpen={openFull}
        testID={`artifact-${format}-${attachment.name}`}
      />
    );
  }
  return (
    <ArtifactCardFrame
      title={title}
      kindLine={kindLine}
      onOpen={openFull}
      testID={`artifact-${format}-${attachment.name}`}
      // Every preview state shares one height, so a failed preview keeps the
      // title and Open where the loading frame put them.
      preview={<YStack
        minWidth={0}
        height={ARTIFACT_MAX_PREVIEW_HEIGHT}
        justifyContent="center"
        overflow="hidden"
        accessibilityLabel={isDesktop ? `Open ${title}` : `Open ${title} full screen`}
        accessibilityRole="button"
        onPress={openFull}
        testID={`artifact-preview-${attachment.name}`}
      >
        <ArtifactPreviewBody attachment={attachment} visible={visible} />
      </YStack>}
    />
  );
}

/** The cropped preview of one file, by format. */
function ArtifactPreviewBody({
  attachment,
  visible,
}: {
  attachment: AttachmentReference;
  visible: boolean;
}) {
  const format = artifactFormat(attachment.mimeType);
  if (!visible) return <PreviewLoading />;
  if (format === 'markdown') return <ArtifactMarkdownPreview attachment={attachment} />;
  if (format === 'text') {
    return (
      <YStack height={ARTIFACT_MAX_PREVIEW_HEIGHT}>
        <ArtifactText attachment={attachment} crop testID="artifact-preview-text" />
        <PreviewFade />
      </YStack>
    );
  }
  if (format === 'image') {
    return (
      <YStack height={ARTIFACT_MAX_PREVIEW_HEIGHT}>
        <ArtifactImage attachment={attachment} fit="cover" testID="artifact-preview-image" />
      </YStack>
    );
  }
  return (
    <ArtifactSandboxPreview
      attachment={attachment}
      format={format === 'pdf' ? 'pdf' : format === 'svg' ? 'svg' : 'html'}
    />
  );
}

/**
 * Two or more non-previewable files of one message in one bordered grouped card
 * (Option A): hairline dividers, 3-row fold, and direct tap-to-open with paging.
 */
function ArtifactCompactGroup({ files, authorHandle, isDesktop }: {
  files: readonly AttachmentReference[]; authorHandle?: string; isDesktop: boolean;
}) {
  const [expanded, setExpanded] = useTranscriptRowState(false);
  const shownFiles = expanded ? files : files.slice(0, ARTIFACT_GROUP_VISIBLE_ROWS);
  const hiddenCount = files.length - shownFiles.length;
  return (
    <ArtifactFileGroup
      testID="artifact-file-group"
      items={shownFiles.map((file, rowIndex) => {
        const fileTitle = file.title ?? file.name;
        const activeAuthorHandle = file.author ?? authorHandle;
        return {
          key: `${file.url}-${rowIndex}`,
          title: fileTitle,
          kindLine: compactFileKindLine(file),
          onOpen: () => {
            openArtifactViewer(file, isDesktop, currentViewerConversation()?.roomId, activeAuthorHandle, files);
          },
        };
      })}
      hiddenCount={hiddenCount}
      onShowMore={() => setExpanded(true)}
    />
  );
}

/**
 * Two or more live files of one message in one card (approved stacked mock):
 * the selected file's preview with arrows and “1 of N”, its title and kind
 * line, one row per file, and one Open. The preview box and every row have a
 * fixed height, so stepping through the files never moves the transcript.
 */
function ArtifactStackCard({ files, initialIndex = 0, authorHandle, isDesktop, visible }: {
  files: readonly AttachmentReference[]; initialIndex?: number; authorHandle?: string; isDesktop: boolean; visible: boolean;
}) {
  const [index, setIndex] = useTranscriptRowState(initialIndex);
  const [expanded, setExpanded] = useTranscriptRowState(false);
  useEffect(() => {
    setIndex((current) => Math.min(current, files.length - 1));
  }, [files.length]);
  const active = files[Math.min(index, files.length - 1)]!;
  const activeAuthorHandle = active.author ?? authorHandle;
  const title = active.title ?? active.name;
  const nonPreviewable = artifactCapabilities(active.mimeType, previewSurface(isDesktop)).preview !== 'inline';
  const openFull = useCallback(() => {
    openArtifactViewer(active, isDesktop, currentViewerConversation()?.roomId, activeAuthorHandle, files);
  }, [active, activeAuthorHandle, files, isDesktop]);
  const step = (direction: -1 | 1) => setIndex((current) => (current + direction + files.length) % files.length);
  const shownFiles = expanded ? files : files.slice(0, ARTIFACT_GROUP_VISIBLE_ROWS);
  const hiddenCount = files.length - shownFiles.length;
  const selectionFolded = index >= shownFiles.length;
  return (
    <ArtifactCardFrame
      title={title}
      kindLine={`${authorKindLine(active, authorHandle)} · ${files.length} files`}
      onOpen={openFull}
      testID="artifact-stack"
      preview={
        <YStack
          minWidth={0}
          height={ARTIFACT_MAX_PREVIEW_HEIGHT}
          // Web views are not positioned by default; the arrows anchor here.
          position="relative"
          overflow="hidden"
          accessibilityLabel={isDesktop ? `Open ${title}` : `Open ${title} full screen`}
          accessibilityRole="button"
          onPress={openFull}
          testID={`artifact-preview-${active.name}`}
        >
          {nonPreviewable ? (
            <YStack flex={1} alignItems="center" justifyContent="center" gap="1" padding="4" testID="artifact-preview-unavailable">
              <Copy>Preview unavailable</Copy>
              <Copy small quiet>Open the file to view it.</Copy>
            </YStack>
          ) : (
            <ArtifactPreviewBody key={active.url} attachment={active} visible={visible} />
          )}
          <XStack pointerEvents="box-none" position="absolute" left={8} right={8} bottom={8} alignItems="center" justifyContent="space-between">
            <PreviewStep
              accessibilityLabel="Previous file"
              accessibilityRole="button"
              onPress={(event) => { event?.stopPropagation(); step(-1); }}
              testID="artifact-stack-previous"
            >
              <Glyph icon={ChevronLeft} size={14} color="ink" />
            </PreviewStep>
            <T
              v="code"
              accessibilityLabel={`File ${index + 1} of ${files.length}`}
              accessibilityLiveRegion="polite"
              backgroundColor="canvas"
              borderRadius="sm"
              paddingHorizontal="2"
              paddingVertical="1"
              testID="artifact-stack-position"
            >
              {`${index + 1} of ${files.length}`}
            </T>
            <PreviewStep
              accessibilityLabel="Next file"
              accessibilityRole="button"
              onPress={(event) => { event?.stopPropagation(); step(1); }}
              testID="artifact-stack-next"
            >
              <Glyph icon={ChevronRight} size={14} color="ink" />
            </PreviewStep>
          </XStack>
        </YStack>
      }
      rows={
        <YStack testID="artifact-stack-rows">
          {shownFiles.map((file, rowIndex) => {
            const selected = rowIndex === index;
            const fileTitle = file.title ?? file.name;
            return (
              <XStack
                key={file.url}
                minHeight={HEIGHT.control}
                alignItems="center"
                gap="3"
                borderTopWidth={1}
                borderColor="stroke"
                accessibilityRole="button"
                accessibilityLabel={`Show ${fileTitle}`}
                accessibilityState={{ selected }}
                onPress={() => setIndex(rowIndex)}
                testID={`artifact-stack-row-${rowIndex}`}
              >
                <Glyph icon={fileGlyph(file.mimeType)} size={16} accent={selected} />
                <YStack flex={1} minWidth={0}>
                  <Copy strong={selected} numberOfLines={1}>{fileTitle}</Copy>
                  <Copy small quiet numberOfLines={1}>{fileKindLine(file)}</Copy>
                </YStack>
                <Glyph icon={ChevronRight} size={14} />
              </XStack>
            );
          })}
          {hiddenCount > 0 ? (
            <XStack
              minHeight={HEIGHT.control}
              alignItems="center"
              gap="3"
              borderTopWidth={1}
              borderColor="stroke"
              accessibilityRole="button"
              accessibilityState={{ selected: selectionFolded }}
              onPress={() => setExpanded(true)}
              testID="artifact-stack-more"
            >
              {/* Lines up with the file titles, past the row glyph. */}
              <YStack width={16} />
              {/* A selected file under the fold marks the fold, so the list
                  always shows where the selection is. */}
              <Copy small quiet={!selectionFolded} strong={selectionFolded}>{`Show ${hiddenCount} more`}</Copy>
            </XStack>
          ) : null}
        </YStack>
      }
    />
  );
}

/** Pictures use the image mark; other files use the approved document mark. */
function fileGlyph(mimeType: string) {
  const format = artifactFormat(mimeType);
  if (format === 'image') return ImageIcon;
  return FileText;
}

type SandboxPreviewFormat = 'html' | 'svg' | 'pdf';

/** Only a failed preview read hands one reread to confirmed connection recovery. */
function useArtifactPreviewRecovery() {
  const recovery = useArtifactRecoveryGeneration();
  const reread = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    const read = reread.current;
    reread.current = undefined;
    read?.();
  }, [recovery]);
  return reread;
}

/**
 * Prefer a server-generated snapshot thumbnail rendered directly via `/v1/media/<id>`.
 * Documents without a thumbnail render in the same sandbox as Open immediately on Frame 1.
 */
export function ArtifactSandboxPreview({
  attachment,
  format,
}: {
  attachment: AttachmentReference;
  format: SandboxPreviewFormat;
}) {
  const resolved = resolveDirectArtifactMedia(attachment, { preview: true, thumbnailOnly: true });
  const targetKey = resolved.kind === 'ready'
    ? resolved.uri
    : `${resolved.kind}\0${attachment.url}\0${attachment.expired ? '1' : '0'}`;
  const { failed, attempt, onError } = useDirectImageErrorRecovery(targetKey);

  if (resolved.kind === 'invalid' || failed) return <PreviewFailed />;
  if (resolved.kind === 'no-thumbnail') {
    return <ArtifactDocumentPreview attachment={attachment} format={format} />;
  }
  return (
    <YStack height={ARTIFACT_MAX_PREVIEW_HEIGHT} testID="artifact-preview-snapshot">
      <ArtifactRaster
        key={`${resolved.targetId}:${attempt}`}
        uri={resolved.uri}
        targetId={resolved.targetId}
        thumbhash={attachment.thumbhash}
        label={attachment.title ?? attachment.name}
        fit="cover"
        onError={onError}
      />
    </YStack>
  );
}

/** Markdown renders through the app's own message renderer, cropped to the card. */
export function ArtifactMarkdownPreview({ attachment }: { attachment: AttachmentReference }) {
  const reread = useArtifactPreviewRecovery();
  const attachmentRef = useRef(attachment);
  attachmentRef.current = attachment;
  const [markdown, setMarkdown] = useTranscriptRowState<string | null>(null);
  const [failed, setFailed] = useTranscriptRowState(false);
  useEffect(() => {
    let live = true;
    const controller = new AbortController();
    const currentAttachment = attachmentRef.current;
    reread.current = undefined;
    const stopPurge = subscribeArtifactBytesPurge(currentAttachment, () => {
      reread.current = undefined;
      controller.abort();
      setMarkdown(null);
      setFailed(true);
    });
    const read = (afterRecovery = false) => {
      setFailed(false);
      setMarkdown(null);
      void fetchArtifactText(currentAttachment, { signal: controller.signal, preview: true })
        .then((text) => {
          if (live && !controller.signal.aborted) setMarkdown(text);
        })
        .catch((cause) => {
          if (!live || controller.signal.aborted) return;
          const unavailable = cause instanceof ArtifactPreviewUnavailable;
          setFailed(unavailable || cause instanceof ArtifactByteError || Boolean(appReadErrorCopy(cause)));
          if (!unavailable && !afterRecovery) reread.current = () => read(true);
        });
    };
    read();
    return () => {
      reread.current = undefined;
      live = false;
      controller.abort();
      stopPurge();
    };
  }, [attachment.url, attachment.sha256, attachment.mimeType, attachment.size, attachment.expired, reread]);
  if (failed) return (
    <PreviewFailed />
  );
  if (markdown == null) return <PreviewLoading />;
  return (
    <YStack
      pointerEvents="none"
      height={ARTIFACT_MAX_PREVIEW_HEIGHT}
      overflow="hidden"
      padding="2"
      testID="artifact-preview-markdown"
    >
      <TypedView view={MonoMarkdown} v="body" markdown={markdown} />
      <PreviewFade />
    </YStack>
  );
}

function PreviewLoading() {
  return (
    <YStack height={ARTIFACT_MAX_PREVIEW_HEIGHT} alignItems="center" justifyContent="center" testID="artifact-preview-loading">
      <T color="secondary">▧</T>
    </YStack>
  );
}

function PreviewFailed() {
  return (
    <YStack paddingHorizontal="5" testID="artifact-preview-failed">
      <IndexRow inset="flush" title="Preview unavailable" />
    </YStack>
  );
}

/** Canvas over the crop's foot, so a cut-off preview reads as continuing. */
function PreviewFade() {
  return <YStack pointerEvents="none" position="absolute" left={0} right={0} bottom={0} height={44} backgroundColor="canvas" opacity={0.8} />;
}

/** One square step over the preview: 44, stroked, on canvas. */
function PreviewStep({ children, ...rest }: {
  children: React.ReactNode; accessibilityLabel: string; accessibilityRole: 'button'; testID: string;
  onPress: (event?: { stopPropagation: () => void }) => void;
}) {
  return (
    <YStack {...rest} width={44} height={44} alignItems="center" justifyContent="center" borderWidth={1} borderColor="stroke" borderRadius="sm" backgroundColor="canvas">
      {children}
    </YStack>
  );
}

// Referenced by tests and the cache module's key derivation.
export { mediaIdFromUrl } from '@/buzz/artifact';
