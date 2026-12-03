export const PEEK_LINE_COUNT = 4;
const PLAIN_TEXT_LANGUAGES = new Set(['text', 'txt', 'plaintext', 'markdown', 'md']);

export function isPlainTextFence(language: string | null) {
  const normalized = language?.trim().toLowerCase();
  return !normalized || PLAIN_TEXT_LANGUAGES.has(normalized);
}

export function fenceByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

export function formatFenceBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 10) return `${Math.round(kb * 10) / 10} KB`;
  return `${Math.round(kb)} KB`;
}

export function fencePreview(code: string) {
  let lines = 1;
  let end = code.length;
  for (let at = code.indexOf('\n'); at !== -1; at = code.indexOf('\n', at + 1)) {
    if (lines === PEEK_LINE_COUNT) end = at;
    lines++;
  }
  return { lines, peek: code.slice(0, end), bytes: fenceByteLength(code) };
}

export function fenceInscription(language: string | null, code: string, metrics = fencePreview(code)): string {
  const lang = (language?.trim() || 'text').toLowerCase();
  const lineLabel = metrics.lines === 1 ? '1 line' : `${metrics.lines} lines`;
  return `${lang} · ${lineLabel} · ${formatFenceBytes(metrics.bytes)}`;
}

export function isLongFence(code: string): boolean {
  let at = -1;
  for (let line = 0; line < PEEK_LINE_COUNT; line++) {
    at = code.indexOf('\n', at + 1);
    if (at === -1) return false;
  }
  return true;
}

export function hiddenLineLabel(lineCount: number): string {
  const hidden = Math.max(0, lineCount - PEEK_LINE_COUNT);
  return hidden === 1 ? '1 more line' : `${hidden} more lines`;
}
