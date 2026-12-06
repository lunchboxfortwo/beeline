/**
 * One artifact kind keyed by mime (plan: artifacts on object storage, T4).
 * The mime type alone selects preview, viewer, and open treatment — the same
 * decision the server lane applies at post time. Pure so the per-format
 * branches are testable without a renderer.
 */
export type ArtifactFormat = 'html' | 'game' | 'svg' | 'image' | 'pdf' | 'markdown' | 'text' | 'document';
export type ArtifactSurface = 'ios' | 'android' | 'desktop';
export type ArtifactTreatment = 'inline' | 'external';
export type ArtifactPreviewTreatment = 'inline' | 'compact' | 'external';

export interface ArtifactCapabilities {
  format: ArtifactFormat;
  preview: ArtifactPreviewTreatment;
  viewer: ArtifactTreatment;
}

export function artifactFormat(mimeType: string): ArtifactFormat {
  const mime = mimeType.split(';')[0]!.trim().toLowerCase();
  if (mime === 'application/vnd.beeline.game+html') return 'game';
  if (mime === 'text/html') return 'html';
  if (mime === 'image/svg+xml') return 'svg';
  if (mime.startsWith('image/')) return 'image';
  if (mime === 'application/pdf') return 'pdf';
  if (mime === 'text/markdown' || mime === 'text/x-markdown') return 'markdown';
  if (mime === 'text/plain' || mime === 'application/json' || mime === 'text/csv') return 'text';
  return 'document';
}

/**
 * The complete preview/viewer support table. A file can always be opened via
 * its signed browser link; `external` means there is no renderer on that
 * surface and the app deliberately hands it off.
 *
 * In the transcript, only pictures, SVGs, plain text, and Markdown render
 * inline preview cards (`preview: 'inline'`). HTML, interactive pages, and
 * PDFs render as compact tappable rows (`preview: 'compact'`) while still
 * opening inside the app's own viewer (`viewer: 'inline'`). `document` — ZIP,
 * video, audio, octet-stream, anything unrecognized — stays compact in the
 * transcript and external in the viewer.
 */
export function artifactCapabilities(
  mimeType: string,
  _surface: ArtifactSurface,
): ArtifactCapabilities {
  const format = artifactFormat(mimeType);
  if (format === 'document') return { format, preview: 'external', viewer: 'external' };
  if (format === 'html' || format === 'game' || format === 'pdf') {
    return { format, preview: 'compact', viewer: 'inline' };
  }
  return { format, preview: 'inline', viewer: 'inline' };
}

/**
 * The card's crop of a text artifact: enough lines to fill the preview box,
 * each clipped so one very long line cannot push the rest off the card. The
 * viewer shows the whole file; this is only what the transcript displays.
 */
export const ARTIFACT_TEXT_PREVIEW_LINES = 12;
export const ARTIFACT_TEXT_PREVIEW_COLUMNS = 120;

export function artifactTextPreview(
  text: string,
  lines: number = ARTIFACT_TEXT_PREVIEW_LINES,
): string {
  return text
    .split('\n')
    .slice(0, lines)
    .map((line) => (line.length > ARTIFACT_TEXT_PREVIEW_COLUMNS
      ? `${line.slice(0, ARTIFACT_TEXT_PREVIEW_COLUMNS)}…`
      : line))
    .join('\n');
}

/** Extract the server media id from the canonical stored URL `/v1/media/<id>`. */
export function mediaIdFromUrl(url: string): string | null {
  const match = /\/v1\/media\/([0-9a-fA-F-]{8,64})/.exec(url);
  return match ? (match[1] ?? null) : null;
}

/** Defence in depth behind the script-off WebView: no network, no frames, inline styles, data images and data fonts only. */
export const ARTIFACT_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'";

export const ARTIFACT_MAX_PREVIEW_HEIGHT = 220;

/**
 * The browser-default canvas: an unstyled page reads black-on-white, never
 * black on the app's ink plate (the sandbox WebView is transparent). The
 * sheet is injected ahead of the document's own styles, so any authored
 * background or color overrides it.
 */
export const ARTIFACT_DEFAULT_CANVAS = '<style>html{background:#ffffff}body{color:#111111}</style>';

/**
 * SVG bytes are wrapped in a minimal HTML document so the same sandbox
 * renders them. The wrapper carries the browser-default canvas exactly like
 * the HTML branch does: an SVG's default paint is black, and on a transparent
 * page that black lands on the app's ink plate — invisible in Obsidian, so
 * the whole viewer reads as a blank page. White canvas, then the centered
 * fit; the sheet comes after the canvas, and an SVG's own painted background
 * covers both.
 */
export function wrapArtifactMarkup(documentText: string, format: 'html' | 'svg'): string {
  if (format === 'html') return injectDefaultCanvas(injectCspMeta(documentText));
  return [
    '<!doctype html><html><head>',
    `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}">`,
    ARTIFACT_DEFAULT_CANVAS,
    '<style>html,body{margin:0;padding:0;height:100%}body{display:flex;align-items:center;justify-content:center;background:#ffffff}svg{max-width:100%;max-height:100%}</style>',
    '</head><body>',
    documentText,
    '</body></html>',
  ].join('');
}

/**
 * A trusted head precedes every authored byte. Searching for an authored head
 * allows malformed/headless documents or early resources to precede policy.
 * The original markup remains in order; the HTML parser reconciles its root,
 * head and body tags after our already-active policy. Later CSPs can only add
 * restrictions, never relax ours.
 */
export function injectCspMeta(html: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}">`;
  return `<!doctype html><html><head>${meta}${html}</head><body></body></html>`;
}

/**
 * A native WebView's JS navigation callback can time out. An empty browser
 * sandbox also stops automatic refresh in the engine, independent of JS.
 * Attribute escaping keeps all authored tags inside the inert child; srcdoc
 * inherits the trusted parent's policy, including denial of remote frames.
 */
export function wrapArtifactSandbox(html: string): string {
  const escaped = html.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}"><style>html,body{margin:0;height:100%}iframe{display:block;width:100%;height:100%;border:0}</style></head><body><iframe sandbox="" srcdoc="${escaped}"></iframe></body></html>`;
}

/**
 * Place the default-canvas sheet right after the CSP meta (which the CSP step
 * guarantees exists as the first head element), so it precedes every authored
 * style. Authored CSS can still override the default canvas.
 */
export function injectDefaultCanvas(html: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_CSP}">`;
  return html.replace(meta, `${meta}${ARTIFACT_DEFAULT_CANVAS}`);
}

/**
 * The viewer's navigation guard: allow exactly the initial string load, deny
 * every later request. Android fires `onShouldStartLoadWithRequest` for the
 * initial `about:blank` too. Only the exact trusted initial source can pass;
 * an authored redirect must not become allowed just by arriving first.
 */
export function createInitialLoadGuard(initialUrl = 'about:blank'): { allow(requestUrl: string): boolean } {
  let consumed = false;
  return {
    allow(requestUrl: string): boolean {
      if (consumed || requestUrl !== initialUrl) return false;
      consumed = true;
      return true;
    },
  };
}

/** “57 KB”: a file size in the unit people read. */
export function formatAttachmentSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.ceil(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(size >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
}
