import React, { useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { YStack } from 'tamagui';
import { FillView, T } from '@/ui/grammar';
import type { AttachmentReference } from '@beeline/api-contract/phone';
import { useArtifactRecoveryGeneration } from '@/buzz/use-artifact-recovery';
import { ARTIFACT_MAX_PREVIEW_HEIGHT, createInitialLoadGuard, wrapArtifactMarkup } from '@/buzz/artifact';
import { artifactPdfLocalUri, fetchArtifactText, subscribeArtifactBytesPurge } from '@/buzz/artifact-link';
import { artifactWebViewProps } from './artifact-webview';
import { useSandboxWebView, useSandboxWebViewStatus } from './sandbox-webview';
import { ArtifactPdfView } from './ArtifactPdfView';
import { IndexRow } from './IndexRow';

type SandboxPreviewFormat = 'html' | 'svg' | 'pdf';

/** Only a failed document preview hands one reread to confirmed connection recovery. */
function useDocumentPreviewRecovery() {
  const recovery = useArtifactRecoveryGeneration();
  const reread = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    const read = reread.current;
    reread.current = undefined;
    read?.();
  }, [recovery]);
  return reread;
}

/** The existing 25 MB byte owner bounds downloads; the card bounds painting. */
export function ArtifactDocumentPreview({ attachment, format }: {
  attachment: AttachmentReference;
  format: SandboxPreviewFormat;
}) {
  const reread = useDocumentPreviewRecovery();
  const attachmentRef = useRef(attachment);
  attachmentRef.current = attachment;
  const [source, setSource] = useState<{ html: string } | { uri: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const guardRef = useRef(createInitialLoadGuard());
  const WebView = useSandboxWebView();
  const status = useSandboxWebViewStatus();
  const pdfRenderer = format === 'pdf' && Platform.OS !== 'ios';
  useEffect(() => {
    if (pdfRenderer) return;
    let live = true;
    const controller = new AbortController();
    const currentAttachment = attachmentRef.current;
    reread.current = undefined;
    const stopPurge = subscribeArtifactBytesPurge(currentAttachment, () => {
      reread.current = undefined;
      controller.abort(); setSource(null); setFailed(true);
    });
    const read = (afterRecovery = false) => {
      setSource(null); setFailed(false);
      void (async () => {
        try {
          // Read the original, not a text excerpt or raster thumbnail: markup
          // and PDFs must remain complete to render. Open reuses these bytes.
          const next = format === 'pdf'
            ? { uri: await artifactPdfLocalUri(currentAttachment, { signal: controller.signal }) }
            : { html: wrapArtifactMarkup(await fetchArtifactText(currentAttachment, { signal: controller.signal }), format) };
          if (!live || controller.signal.aborted) return;
          guardRef.current = createInitialLoadGuard('uri' in next ? next.uri : undefined);
          setSource(next);
        } catch {
          if (!live || controller.signal.aborted) return;
          setFailed(true);
          if (!afterRecovery) reread.current = () => read(true);
        }
      })();
    };
    read();
    return () => { reread.current = undefined; live = false; controller.abort(); stopPurge(); };
  }, [attachment.url, attachment.sha256, attachment.mimeType, attachment.size, attachment.expired, format, pdfRenderer, reread]);
  if (failed || source && Platform.OS !== 'web' && status === 'unavailable') {
    return (
      <YStack paddingHorizontal="5" testID="artifact-preview-failed">
        <IndexRow inset="flush" title="Preview unavailable" description="Open the file to view it." />
      </YStack>
    );
  }
  return (
    <YStack pointerEvents="none" height={ARTIFACT_MAX_PREVIEW_HEIGHT} backgroundColor="highlight" overflow="hidden" testID="artifact-preview-render">
      {pdfRenderer ? <ArtifactPdfView attachment={attachment} mode="preview" /> :
        source && Platform.OS === 'web' && 'html' in source ? React.createElement('iframe', {
          srcDoc: source.html,
          sandbox: '',
          title: attachment.name,
          tabIndex: -1,
          'data-testid': 'artifact-preview-frame',
          style: { border: 'none', width: '100%', height: '100%', pointerEvents: 'none' },
        }) : source && WebView ? (
          <FillView
            view={WebView}
            {...artifactWebViewProps({ source, guard: guardRef.current })}
            pointerEvents="none"
            testID="artifact-preview-webview"
          />
        ) : (
          <YStack height={ARTIFACT_MAX_PREVIEW_HEIGHT} alignItems="center" justifyContent="center" backgroundColor="highlight" testID="artifact-preview-loading">
            <T color="secondary">▧</T>
          </YStack>
        )}
    </YStack>
  );
}
