/**
 * The PDF render document: one page of generated HTML that draws a PDF with
 * the vendored pdf.js build, used by both hosts that can paint one —
 * `react-native-webview` on Android and a blob-URL iframe in the desktop work
 * pane. iOS keeps the platform's own PDF view; it already renders one.
 *
 * Why this document is not the script-off sandbox the HTML/SVG artifacts get:
 * a PDF is not markup, so nothing the artifact's author wrote ever becomes
 * script here. The page is entirely ours — the pinned pdf.js build plus the
 * file's bytes as a base64 STRING that pdf.js decodes as data — and pdf.js is
 * asked never to eval (`isEvalSupported: false`). The document keeps the rest
 * of the posture: no network (the policy below denies every source but the
 * blob module, and the one-shot navigation guard refuses every request after
 * the initial load), no message bridge back to the app, and no file access.
 *
 * A blob URL on web and a baseUrl on Android give the module renderer a
 * real origin. Its worker stays inside a local blob under the document CSP.
 */
export const ARTIFACT_PDF_CSP =
  "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; connect-src blob:; worker-src blob:; base-uri 'none'; form-action 'none'; frame-src 'none'";

/**
 * The origin the Android WebView document is given. It is never fetched: the
 * document arrives as a string and the initial-load guard denies every request
 * after it. It exists only so the page is not an opaque origin.
 */
export const ARTIFACT_PDF_BASE_URL = 'https://artifact.usebeeline.app/';

/** The card crop renders page one only; the viewer renders pages as needed. */
export type ArtifactPdfMode = 'preview' | 'viewer';

export const ARTIFACT_PDF_FAILURE_TEXT = 'This PDF could not be rendered here — use Open in browser.';

/**
 * How long the download may go without receiving bytes. Before the first
 * chunk (and on hosts whose fetch reports no progress) the bound also allows
 * the whole file at a slow 64 KB/s, so a large PDF on a slow link still loads.
 */
export const ARTIFACT_PDF_STALL_MS = 30_000;
const SLOW_LINK_BYTES_PER_SECOND = 64 * 1024;
export function pdfDownloadAllowance(size: number | undefined): number {
  const bytes = Number.isFinite(size) && size! > 0 ? size! : 0;
  return Math.max(ARTIFACT_PDF_STALL_MS, Math.ceil((bytes / SLOW_LINK_BYTES_PER_SECOND) * 1000));
}

export interface PdfViewerDocumentOptions {
  /** The file's bytes, base64 encoded. */
  pdfBase64: string;
  /** `pdf.min.mjs` source text. */
  mainSource: string;
  /** `pdf.worker.min.mjs` source text. */
  workerSource: string;
  mode: ArtifactPdfMode;
}

/**
 * Inline a JavaScript string into a `<script>` body. `JSON.stringify` covers
 * quoting; `</` has to be broken up separately because an HTML parser ends the
 * script element at `</script>` even inside a string literal.
 */
function inlineScriptString(source: string): string {
  return JSON.stringify(source).replace(/<\//g, '<\\/');
}

export function pdfViewerDocument({
  pdfBase64,
  mainSource,
  workerSource,
  mode,
}: PdfViewerDocumentOptions): string {
  return buildPdfViewerDocument(pdfBase64, mode, inlineRenderer(mainSource, workerSource));
}

function inlineRenderer(mainSource: string, workerSource: string): string {
  return `var PDFJS_MAIN=${inlineScriptString(mainSource)};var PDFJS_WORKER=${inlineScriptString(workerSource)};`;
}

function buildPdfViewerDocument(pdfBase64: string, mode: ArtifactPdfMode, renderer: string): string {
  const preview = mode === 'preview';
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_PDF_CSP}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<style>',
    // Fit each page to the host. The viewer reserves the same space before and
    // after drawing it, including for documents with mixed page sizes.
    `html,body{margin:0;padding:0;background:#ffffff;${preview ? 'overflow:hidden;' : ''}}`,
    'canvas{display:block;width:100%;height:auto;margin:0 auto 8px}',
    '.pdf-page{margin:0 auto 8px}.pdf-page canvas{height:100%;margin:0}',
    '#fallback{display:none;margin:0;padding:16px;font:14px -apple-system,system-ui,sans-serif;color:#555555;text-align:center}',
    '</style></head><body>',
    '<div id="pages"></div><p id="fallback"></p>',
    // Leave the large payload out of the JavaScript parser. Breaking up '<'
    // keeps even an invalid payload inside this inert raw-text element.
    `<script type="application/octet-stream" id="pdf-data">${pdfBase64.replace(/</g, '&lt;')}</script>`,
    '<script>',
    renderer,
    `var PAGE_LIMIT=${preview ? 1 : 0};`,
    `var FAILURE_TEXT=${inlineScriptString(ARTIFACT_PDF_FAILURE_TEXT)};`,
    PDF_RENDER_SCRIPT,
    '</script></body></html>',
  ].join('');
}

/**
 * The render half, kept as its own source constant so the document builder
 * above stays readable. It runs inside the generated page, never in the app.
 */
const PDF_RENDER_SCRIPT = `
(function () {
  var pages = document.getElementById('pages');
  var firstPageReady = false;
  function fail() {
    if (firstPageReady) return;
    pages.innerHTML = '';
    var note = document.getElementById('fallback');
    note.textContent = FAILURE_TEXT;
    note.style.display = 'block';
  }
  function bytesFromBase64(encoded) {
    var raw = atob(encoded);
    var bytes = new Uint8Array(raw.length);
    for (var index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
    return bytes;
  }
  function pageBox(viewport) {
    var box = document.createElement('div');
    box.className = 'pdf-page';
    box.style.aspectRatio = viewport.width + ' / ' + viewport.height;
    return box;
  }

  function drawPage(page, unscaled) {
    var width = document.documentElement.clientWidth || unscaled.width;
    var density = window.devicePixelRatio || 1;
    var viewport = page.getViewport({ scale: (width / unscaled.width) * density });
    var canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    var task = page.render({
      canvas: canvas,
      canvasContext: canvas.getContext('2d'),
      viewport: viewport,
    });
    return { canvas: canvas, task: task };
  }

  async function addPages(pdf, firstViewport) {
    var slots = new Map();
    var queued = new Set();
    var active;
    var observer = new IntersectionObserver(function (entries) {
      for (var entry of entries) {
        var slot = slots.get(entry.target);
        if (!slot) continue;
        if (entry.isIntersecting) {
          if (active?.slot !== slot || active.cancelled) queued.add(slot);
        } else {
          queued.delete(slot);
          if (active?.slot === slot && !active.cancelled) {
            active.cancelled = true;
            active.task.cancel();
          }
        }
      }
      void renderQueued();
    }, { rootMargin: window.innerHeight + 'px 0px' });

    async function renderQueued() {
      if (active) return;
      for (var slot of queued) {
        queued.delete(slot);
        try {
          var drawing = drawPage(slot.page, slot.viewport);
          active = { slot: slot, task: drawing.task, cancelled: false };
          await drawing.task.promise;
          if (!active.cancelled) slot.box.appendChild(drawing.canvas);
        } catch (error) {
          // A failed or superseded page keeps its white placeholder.
        }
        if (!active?.cancelled) {
          observer.unobserve(slot.box);
          slots.delete(slot.box);
        }
        active = undefined;
      }
    }

    // Fetch only geometry here, in batches to avoid flooding the worker.
    // Append in document order so earlier pages never change scroll position.
    var batchSize = 8;
    for (var start = 2; start <= pdf.numPages; start += batchSize) {
      var batch = [];
      for (var number = start; number < start + batchSize && number <= pdf.numPages; number += 1) {
        batch.push(pdf.getPage(number).then(function (page) {
          return { page: page, viewport: page.getViewport({ scale: 1 }) };
        }).catch(function () {
          return { viewport: firstViewport };
        }));
      }
      var fragment = document.createDocumentFragment();
      for (var slot of await Promise.all(batch)) {
        slot.box = pageBox(slot.viewport);
        fragment.appendChild(slot.box);
        if (slot.page) {
          slots.set(slot.box, slot);
          observer.observe(slot.box);
        }
      }
      pages.appendChild(fragment);
    }
  }

  async function open() {
    var mainUrl = URL.createObjectURL(new Blob([PDFJS_MAIN], { type: 'text/javascript' }));
    var workerUrl = URL.createObjectURL(new Blob([PDFJS_WORKER], { type: 'text/javascript' }));
    var pdfjs = await import(mainUrl);
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    var payload = document.getElementById('pdf-data');
    var bytes = bytesFromBase64(payload.textContent);
    payload.remove();
    var pdf = await pdfjs.getDocument({ data: bytes, isEvalSupported: false }).promise;
    var page = await pdf.getPage(1);
    var viewport = page.getViewport({ scale: 1 });
    var drawing = drawPage(page, viewport);
    if (PAGE_LIMIT) {
      pages.appendChild(drawing.canvas);
      await drawing.task.promise;
      return;
    }
    var first = pageBox(viewport);
    pages.appendChild(first);
    await drawing.task.promise;
    first.appendChild(drawing.canvas);
    firstPageReady = true;
    if (pdf.numPages > 1) await addPages(pdf, viewport);
  }
  void open().catch(fail);
})();
`;

let vendoredRenderer: string | undefined;

/**
 * The same document with the vendored renderer supplied. The import is lazy on
 * purpose: the pdf.js build is a megabyte of source text and no transcript
 * that lacks a PDF should pay to evaluate it.
 */
export async function loadPdfViewerDocument(options: {
  pdfBase64: string;
  mode: ArtifactPdfMode;
}): Promise<string> {
  if (vendoredRenderer === undefined) {
    const { PDFJS_MAIN_SOURCE, PDFJS_WORKER_SOURCE } = await import('@/vendor/pdfjs/pdfjs.gen');
    vendoredRenderer ??= inlineRenderer(PDFJS_MAIN_SOURCE, PDFJS_WORKER_SOURCE);
  }
  return buildPdfViewerDocument(options.pdfBase64, options.mode, vendoredRenderer);
}
