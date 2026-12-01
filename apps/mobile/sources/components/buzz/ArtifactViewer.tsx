import { appReadErrorCopy } from '@/buzz/app-error-copy';
import { useArtifactRecoveryGeneration } from '@/buzz/use-artifact-recovery';
import React, { useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { FillView } from '@/ui/grammar';
import { Copy as CopyIcon, Download, ExternalLink } from 'lucide-react-native';
import type { AttachmentReference } from '@beeline/buzz-client';

import { artifactFormat, createInitialLoadGuard, wrapArtifactMarkup } from '@/buzz/artifact';
import { authorKindLine } from '@/buzz/artifact-group';
import { artifactPdfLocalUri, fetchArtifactBytes, fetchArtifactText, openArtifactInBrowserOrExplain, subscribeArtifactBytesPurge } from '@/buzz/artifact-link';
import { artifactWebViewProps } from '@/components/buzz/artifact-webview';
import { useSandboxWebView, useSandboxWebViewStatus } from '@/components/buzz/sandbox-webview';
import { ArtifactText } from '@/components/buzz/ArtifactMedia';
import { ZoomableArtifactImage } from '@/components/buzz/ZoomableArtifactImage';
import { ArtifactPdfView } from '@/components/buzz/ArtifactPdfView';
import { ARTIFACT_PDF_STALL_MS, pdfDownloadAllowance } from '@/buzz/artifact-pdf';
import { ArtifactMarkdown, ArtifactMarkdownBody } from './ArtifactMarkdown';
import { CodeHighlighter } from '@/components/buzz/CodeHighlighter';
import type { CodeDocument } from '@/buzz/code-document';
import * as Clipboard from 'expo-clipboard';
import { copyPicture, downloadArtifact } from '@/buzz/picture-actions';
import { downloadFileName } from '@/buzz/artifact-download';
import { useCopiedToast } from '@/components/buzz/CopiedToast';
import { ViewerConversationDock } from '@/components/buzz/ViewerConversationDock';
import { RunnableArtifact } from './RunnableArtifact';
import {
  useFilePaging, ViewerAction, ViewerBody, ViewerHeader, ViewerInscription, ViewerNotice, ViewerPager,
  ViewerPlaceholder, ViewerPosition, ViewerScreen, ViewerScroll,
} from '@/ui/screens/viewers/ViewerChrome';

/**
 * The full-screen artifact viewer (mock 1c): the whole page, still guarded —
 * exactly one navigation passes the gate, everything after it is refused, and
 * nothing here ever receives an onMessage bridge. Markdown renders through the
 * app's own renderer and plain text through the mono reader; an image fits the
 * screen; a PDF rides a local cache file on iOS and the fitted pdf.js document
 * on Android. Script stays off for everything except that document, which is
 * the renderer itself rather than anything an artifact's author wrote. A
 * document the app composes itself (the corner brief) arrives as `markdown`
 * text and reads through the same Markdown renderer as a Markdown artifact.
 */
export function ArtifactViewerScreen({
  attachment: initialAttachment,
  groupAttachments,
  document,
  markdown,
  notice,
  authorHandle,
  roomId,
  onClose,
}: (
  | { attachment: AttachmentReference; document?: never; markdown?: never; notice?: never }
  | { attachment?: never; document: CodeDocument; markdown?: never; notice?: never }
  | { attachment?: never; document?: never; markdown: { title: string; text: string }; notice?: never }
  | { attachment?: never; document?: never; markdown?: never; notice: { title: string; message: string } }
) & {
  authorHandle?: string;
  roomId?: string;
  /** Every live file of the message; the viewer pages through them. */
  groupAttachments?: readonly AttachmentReference[];
  onClose: () => void;
}) {
  const paging = useFilePaging(initialAttachment, groupAttachments);
  const [pagerHeight, setPagerHeight] = React.useState(0);
  const attachment = paging.file;
  // A message of photos pages as photos; a mixed message pages as files.
  const noun = groupAttachments?.every((file) => artifactFormat(file.mimeType) === 'image') ? 'photo' : 'file';
  const changeFile = paging.paged ? paging.step : undefined;
  const format = attachment
    ? artifactFormat(attachment.mimeType)
    : document
      ? 'code'
      : markdown
        ? 'markdown'
        : 'notice';
  const title = initialAttachment
    ? (attachment!.title ?? attachment!.name)
    : document
      ? document.title
      : markdown
        ? markdown.title
        : notice.title;
  // The viewer fills the whole screen (HullModal placement 'fill', which is
  // translucent under both system bars on Android's mandatory edge-to-edge),
  // so the header clears the status tray the way every full-screen surface does.
  const { showCopied, showCopyFailed, toast } = useCopiedToast('artifact-viewer-copied');
  const copied = (copiedText: string, failedText: string) => (done: boolean) =>
    done ? showCopied(copiedText) : showCopyFailed(failedText);
  const download = useArtifactDownload(showCopied);
  // One action set in one order (approved viewer mock v4): Copy for code,
  // text and images; Download and Open in browser for every file; then Close.
  // An interactive file has no Reopen: closing and opening it restarts it.
  const copy = format === 'code' && document ? {
    label: 'Copy code',
    run: () => Clipboard.setStringAsync(document.code).then(copied('Code copied to clipboard', "Couldn't copy code")),
  } : attachment && format === 'text' ? {
    label: 'Copy text',
    run: () => fetchArtifactText(attachment).then(Clipboard.setStringAsync).then(copied('Text copied to clipboard', "Couldn't copy text")),
  } : attachment && format === 'image' ? {
    label: 'Copy image',
    run: () => copyPicture(attachment).then(copied('Image copied to clipboard', "Couldn't copy image")),
  } : null;
  return (
    <ViewerScreen testID="artifact-viewer">
      <ViewerHeader
        safeTop
        title={format === 'game' ? `Interactive · ${title}` : title}
        // A paged viewer names each file's author, kind and size (stacked mock).
        {...(paging.paged ? { detail: authorKindLine(attachment!, authorHandle) } : {})}
        onClose={onClose}
        closeLabel="Close artifact viewer"
        closeTestID="artifact-viewer-close"
      >
        {paging.paged ? <ViewerPosition index={paging.index} count={paging.count} noun={noun} /> : null}
        {copy ? (
          <ViewerAction label={copy.label} icon={CopyIcon}
            onPress={() => void copy.run().catch(() => showCopyFailed(`Couldn't ${copy.label.toLowerCase()}`))}
            testID="artifact-viewer-copy" />
        ) : null}
        {attachment ? (
          <>
            <ViewerAction label="Download" icon={Download} busy={download.busy}
              onPress={() => download.start(attachment)} testID="artifact-viewer-download" />
            <ViewerAction label="Open in browser" icon={ExternalLink}
              onPress={() => void openArtifactInBrowserOrExplain(attachment)} testID="artifact-viewer-open-browser" />
          </>
        ) : null}
      </ViewerHeader>
      <ViewerBody key={attachment?.url}>
        {format === 'code' && document ? (
          <ViewerScroll testID="artifact-viewer-code">
            <ViewerInscription>{document.inscription}</ViewerInscription>
            <CodeHighlighter code={document.code} language={document.language} />
          </ViewerScroll>
        ) : format === 'notice' ? (
          <ViewerPlaceholder text={notice!.message} testID="artifact-viewer-notice" />
        ) : markdown ? (
          <ArtifactMarkdownBody markdown={markdown.text} testID="artifact-viewer-markdown" />
        ) : format === 'markdown' ? (
          <ArtifactMarkdown attachment={attachment!} testIDPrefix="artifact-viewer" />
        ) : format === 'image' ? (
          <ZoomableArtifactImage
            key={attachment!.url}
            attachment={attachment!}
            title={title}
            onSwipePhoto={changeFile}
          />
        ) : format === 'text' ? (
          <ArtifactText attachment={attachment!} crop={false} testID="artifact-viewer-text" />
        ) : format === 'game' ? (
          <RunnableArtifact attachment={attachment!} />
        ) : format === 'pdf' && Platform.OS !== 'ios' ? (
          <ArtifactPdfView attachment={attachment!} mode="viewer" testID="artifact-viewer-pdf" />
        ) : (
          <ArtifactViewerSandbox
            attachment={attachment!}
            format={format as 'html' | 'svg' | 'pdf' | 'document'}
          />
        )}
      </ViewerBody>
      {paging.paged ? (
        <ViewerPager index={paging.index} count={paging.count} noun={noun} safeBottom onHeight={setPagerHeight}
          onPrevious={() => paging.step(-1)} onNext={() => paging.step(1)} />
      ) : null}
      <ViewerConversationDock keyboardAvoidedByParent kind="artifact" bottomInset={paging.paged ? pagerHeight : 0} title={attachment?.name ?? title} roomId={roomId} agentHandle={authorHandle}
        {...(attachment ? { artifact: attachment } : {})} />
      {toast}
    </ViewerScreen>
  );
}

/**
 * One download at a time: the header action shows a percent while bytes
 * arrive (or a spinner when the size is unknown) and is disabled until the
 * save ends. A save is announced once; a failure speaks through its alert.
 */
function useArtifactDownload(announce: (message: string) => void) {
  const [busy, setBusy] = useState<number | boolean>(false);
  const running = useRef(false);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  const start = (file: AttachmentReference) => {
    if (running.current) return;
    running.current = true;
    const total = file.size && file.size > 0 ? file.size : undefined;
    setBusy(total ? 0 : true);
    let shown = -1;
    const onProgress = total ? (received: number) => {
      const percent = Math.min(99, Math.floor((received / total) * 100));
      if (percent !== shown && mounted.current) { shown = percent; setBusy(percent); }
    } : undefined;
    void downloadArtifact(file, onProgress ? { onProgress } : {}).then((outcome) => {
      if (outcome === 'saved' && mounted.current) announce(`Saved ${downloadFileName(file)}`);
    }).finally(() => {
      running.current = false;
      if (mounted.current) setBusy(false);
    });
  };
  return { busy, start };
}

/** HTML/SVG/PDF-iOS: the sandboxed render of the full page. */
export function ArtifactViewerSandbox({
  attachment,
  format,
}: {
  attachment: AttachmentReference;
  format: 'html' | 'svg' | 'pdf' | 'document';
}) {
  const recovery = useArtifactRecoveryGeneration();
  const [source, setSource] = useState<{ html: string } | { uri: string } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [unpreviewable, setUnpreviewable] = useState(false);
  const guardRef = useRef(createInitialLoadGuard());
  useEffect(() => {
    let live = true;
    const controller = new AbortController();
    const stopPurge = subscribeArtifactBytesPurge(attachment, () => { controller.abort(); setSource(null); setFailed('This file is no longer available.'); });
    setSource(null); setFailed(null); setUnpreviewable(false);
    void (async () => {
      try {
        if (format === 'pdf') {
          const uri = await artifactPdfLocalUri(attachment, { signal: controller.signal });
          if (live && !controller.signal.aborted) { guardRef.current = createInitialLoadGuard(uri); setSource({ uri }); }
          return;
        }
        if (format === 'html' || format === 'svg') {
          const bytes = await fetchArtifactBytes(attachment, { signal: controller.signal });
          if (live && !controller.signal.aborted) {
            guardRef.current = createInitialLoadGuard();
            setSource({ html: wrapArtifactMarkup(new TextDecoder().decode(bytes), format) });
          }
          return;
        }
        if (live) setUnpreviewable(true);
      } catch (cause) {
        if (live && !controller.signal.aborted) setFailed(appReadErrorCopy(cause) || null);
      }
    })();
    return () => {
      live = false; controller.abort(); stopPurge();
    };
  }, [attachment, format, recovery]);
  const WebView = useSandboxWebView();
  const webviewStatus = useSandboxWebViewStatus();
  const shown = Boolean(source && WebView);
  useEffect(() => {
    // A read or a renderer that never arrives still ends: the iOS PDF and the
    // markup pages get the same bound as the pdf.js document.
    if (shown || failed || unpreviewable) return;
    const timer = setTimeout(() => setFailed('This file did not finish loading.'),
      source ? ARTIFACT_PDF_STALL_MS : pdfDownloadAllowance(attachment.size));
    return () => clearTimeout(timer);
  }, [attachment, shown, source, failed, unpreviewable, recovery]);
  useEffect(() => {
    // The renderer never became available (the dynamic import failed): the
    // honest state is spoken, not an eternal "Loading…".
    if (source && !WebView && webviewStatus === 'unavailable') {
      setFailed('The in-app page renderer is unavailable — open it in a browser instead.');
    }
  }, [source, WebView, webviewStatus]);
  if (unpreviewable) {
    return (
      <ViewerNotice title="Preview unavailable" message="Open the file to view it."
        onOpenInBrowser={() => void openArtifactInBrowserOrExplain(attachment)} testID="artifact-viewer-failed" />
    );
  }
  if (failed) {
    return format === 'pdf' ? (
      <ViewerNotice title="PDF unavailable" message={failed}
        onOpenInBrowser={() => void openArtifactInBrowserOrExplain(attachment)} testID="artifact-viewer-failed" />
    ) : <ViewerNotice title="Page unavailable" message={failed} testID="artifact-viewer-failed" />;
  }
  if (source && WebView) {
    return (
      <FillView
        view={WebView}
        {...artifactWebViewProps({ source, guard: guardRef.current, scrollEnabled: true })}
        testID="artifact-viewer-webview"
      />
    );
  }
  return <ViewerPlaceholder text="Loading…" testID="artifact-viewer-loading" />;
}
