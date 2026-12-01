import { IndexRow } from '@/components/buzz/IndexRow';
import { useArtifactRecoveryGeneration } from '@/buzz/use-artifact-recovery';
import React, { useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { XStack, YStack } from 'tamagui';
import { ExternalLink } from 'lucide-react-native';
import { Btn, Copy, DocumentFrame, FillView, Glyph, T } from '@/ui/grammar';
import type { AttachmentReference } from '@beeline/api-contract/phone';

import { createInitialLoadGuard } from '@/buzz/artifact';
import {
  ARTIFACT_PDF_BASE_URL,
  ARTIFACT_PDF_FAILURE_TEXT,
  ARTIFACT_PDF_STALL_MS,
  loadPdfViewerDocument,
  pdfDownloadAllowance,
  type ArtifactPdfMode,
} from '@/buzz/artifact-pdf';
import { artifactBase64, openArtifactInBrowserOrExplain, subscribeArtifactBytesPurge } from '@/buzz/artifact-link';
import { artifactWebViewProps } from '@/components/buzz/artifact-webview';
import { useSandboxWebView, useSandboxWebViewStatus } from '@/components/buzz/sandbox-webview';

/**
 * A PDF painted in the app, on the two surfaces whose host can paint one: the
 * Android WebView and the desktop work pane's frame. Both take the same
 * generated document (`buzz/artifact-pdf.ts`) — the vendored pdf.js build and
 * the file's bytes as base64 — and both give it a real origin, which is what
 * pdf.js needs to finish loading at all.
 *
 * iOS never reaches here: its WebView renders a PDF from the cache file
 * directly, which is both cheaper and already shipped.
 *
 * Every wait has an end. A download that stops receiving bytes, a renderer
 * that never loads, or a WebView that never arrives ends in the failure
 * state, so the reader never sits on "Loading…" for good.
 */
function usePdfRecoveryRead() {
  const recovery = useArtifactRecoveryGeneration();
  const reread = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    const read = reread.current;
    reread.current = undefined;
    read?.();
  }, [recovery]);
  return reread;
}

export function ArtifactPdfView({
  attachment,
  mode,
  onLoadEnd,
  testID = 'artifact-pdf-view',
}: {
  attachment: AttachmentReference;
  mode: ArtifactPdfMode;
  onLoadEnd?: () => void;
  testID?: string;
}) {
  const reread = usePdfRecoveryRead();
  const attachmentRef = useRef(attachment);
  attachmentRef.current = attachment;
  const [documentHtml, setDocumentHtml] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const guardRef = useRef(createInitialLoadGuard(ARTIFACT_PDF_BASE_URL));
  const stallRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const WebView = useSandboxWebView();
  const webViewStatus = useSandboxWebViewStatus();
  // The page is on screen once a host holds the document; nothing is left to wait for.
  const hosted = documentHtml != null && (Platform.OS === 'web' || WebView != null);
  useEffect(() => {
    let live = true;
    const controller = new AbortController();
    const currentAttachment = attachmentRef.current;
    reread.current = undefined;
    const stall = (ms: number) => {
      clearTimeout(stallRef.current);
      stallRef.current = setTimeout(() => {
        if (!live) return;
        controller.abort();
        setFailed(true);
      }, ms);
    };
    const stopPurge = subscribeArtifactBytesPurge(currentAttachment, () => {
      reread.current = undefined;
      controller.abort(); setDocumentHtml(null); setFailed(true);
    });
    const read = (afterRecovery = false) => {
      setDocumentHtml(null);
      setFailed(false);
      stall(pdfDownloadAllowance(currentAttachment.size));
      void (async () => {
        try {
          // Page-one rendering still needs the complete PDF, bounded by the
          // shared byte owner's file limit and reused by Open/Save. Each
          // received chunk restarts the stall bound, so a slow link is not a stall.
          const pdfBase64 = await artifactBase64(currentAttachment, {
            signal: controller.signal, onProgress: () => stall(ARTIFACT_PDF_STALL_MS),
          });
          if (!live) return;
          stall(ARTIFACT_PDF_STALL_MS);
          const html = await loadPdfViewerDocument({ pdfBase64, mode });
          if (live && !controller.signal.aborted) {
            stall(ARTIFACT_PDF_STALL_MS);
            guardRef.current = createInitialLoadGuard(ARTIFACT_PDF_BASE_URL);
            setDocumentHtml(html);
          }
        } catch {
          if (!live || controller.signal.aborted) return;
          setFailed(true);
          if (!afterRecovery) reread.current = () => read(true);
        }
      })();
    };
    read();
    return () => {
      reread.current = undefined;
      live = false; controller.abort(); stopPurge(); clearTimeout(stallRef.current);
    };
  }, [attachment.url, attachment.sha256, attachment.mimeType, attachment.size, attachment.expired, mode, reread]);
  useEffect(() => {
    if (hosted || failed) clearTimeout(stallRef.current);
  }, [hosted, failed]);
  // The renderer never became available (its import failed): say so now.
  const unavailable = Platform.OS !== 'web' && documentHtml != null && !WebView && webViewStatus === 'unavailable';
  if (failed || unavailable) {
    if (mode === 'viewer') return <ArtifactPdfFailed onOpenInBrowser={() => void openArtifactInBrowserOrExplain(attachment)} />;
    return (
      <YStack paddingHorizontal="5" testID="artifact-pdf-failed">
        <IndexRow inset="flush" title="PDF unavailable" description={(ARTIFACT_PDF_FAILURE_TEXT)} />
      </YStack>
    );
  }
  if (Platform.OS === 'web') {
    return <ArtifactPdfFrame documentHtml={documentHtml} name={attachment.name} testID={testID} />;
  }
  return (
    <ArtifactPdfWebView
      WebView={WebView}
      documentHtml={documentHtml}
      guard={guardRef.current}
      onLoadEnd={onLoadEnd}
      scrollEnabled={mode === 'viewer'}
      testID={testID}
    />
  );
}

/**
 * Desktop: the document rides a blob URL rather than `srcdoc`, because a
 * `srcdoc` frame's origin leaves pdf.js' module load hanging on a blank page.
 * The HTML/SVG pane keeps its fully sandboxed `srcdoc` frame — that one is
 * rendering markup an artifact author wrote, and this one never is.
 */
function ArtifactPdfFrame({
  documentHtml,
  name,
  testID,
}: {
  documentHtml: string | null;
  name: string;
  testID: string;
}) {
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  useEffect(() => {
    if (documentHtml == null) {
      setFrameUrl(null);
      return;
    }
    const url = URL.createObjectURL(new Blob([documentHtml], { type: 'text/html' }));
    setFrameUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [documentHtml]);
  if (!frameUrl) return <ArtifactPdfLoading />;
  return <DocumentFrame src={frameUrl} title={name} testID={testID} paper />;
}

/** Android: the same document, with the origin supplied by the base URL. */
function ArtifactPdfWebView({
  WebView,
  documentHtml,
  guard,
  onLoadEnd,
  scrollEnabled,
  testID,
}: {
  WebView: React.ComponentType<Record<string, unknown>> | null;
  documentHtml: string | null;
  guard: { allow(requestUrl: string): boolean };
  onLoadEnd?: () => void;
  scrollEnabled: boolean;
  testID: string;
}) {
  if (documentHtml == null || !WebView) return <ArtifactPdfLoading />;
  return (
    <FillView
      view={WebView}
      {...artifactWebViewProps({
        source: { html: documentHtml, baseUrl: ARTIFACT_PDF_BASE_URL },
        guard,
        scrollEnabled,
        // The renderer itself is script — the artifact is not. See the note on
        // the generated document for what that trades and what it keeps.
        javaScript: true,
      })}
      onLoadEnd={onLoadEnd}
      testID={testID}
    />
  );
}

/** The viewer's failure state: what happened, and the browser as the way out. */
function ArtifactPdfFailed({ onOpenInBrowser }: { onOpenInBrowser: () => void }) {
  return (
    <YStack flex={1} alignItems="center" justifyContent="center" gap="2" padding="5" testID="artifact-pdf-failed">
      <Copy strong textAlign="center">PDF unavailable</Copy>
      <Copy small quiet textAlign="center">This PDF could not be rendered here.</Copy>
      <Btn kind="quiet" label="Open in browser" accessibilityRole="link" role="link" onPress={onOpenInBrowser} testID="artifact-pdf-open-browser">
        <XStack gap="2" alignItems="center">
          <Glyph icon={ExternalLink} size={16} accent />
          <T v="metaStrong" color="needsYou">Open in browser</T>
        </XStack>
      </Btn>
    </YStack>
  );
}

function ArtifactPdfLoading() {
  return (
    <YStack flex={1} alignItems="center" justifyContent="center" padding="4" testID="artifact-pdf-loading">
      <T v="meta" color="secondary" textAlign="center">Loading…</T>
    </YStack>
  );
}
