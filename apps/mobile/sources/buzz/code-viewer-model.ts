import { stripRecognizedDisplayPrefix } from './tool-display-paths';
import { humanizeFieldKey } from './tool-output-parsers';

/** Match CodeHighlighter's upper bound so large files/diffs stay fast on mobile. */
export const MAX_HIGHLIGHTED_CODE_CHARS = 20_000;
const MAX_INTRALINE_RUN = 8;

export type CodeViewerLine = {
  line: number;
  /** Leading spaces after normalizing common excess indentation (tabs = 2 spaces). */
  indent: number;
  /** Line content without leading whitespace (rendered inside CodeLineSlot). */
  content: string;
  /** Original un-numbered source line preserved for clean clipboard copy. */
  raw: string;
};

export type SheetCodeBlock = {
  kind: 'code';
  filename: string;
  path?: string;
  parentDir?: string;
  language: string | null;
  extLabel: string;
  lines: CodeViewerLine[];
  rangeStart?: number;
  rangeEnd?: number;
  totalLines?: number;
  copyText: string;
  inscription: string;
  byteSize: number;
  truncated?: boolean;
};

export type IntralineSegment = {
  text: string;
  changed: boolean;
};

export type SheetDiffLine = {
  kind: 'hunk' | 'add' | 'del' | 'context';
  /** Original raw unified diff line text. */
  text: string;
  oldLine?: number;
  newLine?: number;
  code?: string;
  indent?: number;
  content?: string;
  hunkRange?: string;
  hunkContext?: string;
  intraline?: IntralineSegment[];
};

export type SheetDiffFile = {
  path: string;
  filename: string;
  parentDir?: string;
  language: string | null;
  extLabel: string;
  status?: string;
  truncated?: boolean;
  addedCount: number;
  removedCount: number;
  hunkCount: number;
  lines: SheetDiffLine[];
};

export type CodeArgumentRow = {
  key: string;
  value: string;
  stacked?: boolean;
  mono?: boolean;
};

const EXTENSION_LANGUAGE_MAP: Readonly<Record<string, { language: string | null; extLabel: string }>> = {
  ts: { language: 'typescript', extLabel: 'ts' },
  mts: { language: 'typescript', extLabel: 'ts' },
  cts: { language: 'typescript', extLabel: 'ts' },
  tsx: { language: 'tsx', extLabel: 'tsx' },
  js: { language: 'javascript', extLabel: 'js' },
  mjs: { language: 'javascript', extLabel: 'js' },
  cjs: { language: 'javascript', extLabel: 'js' },
  jsx: { language: 'jsx', extLabel: 'jsx' },
  json: { language: 'json', extLabel: 'json' },
  jsonc: { language: 'json', extLabel: 'json' },
  py: { language: 'python', extLabel: 'py' },
  rs: { language: 'rust', extLabel: 'rs' },
  go: { language: 'go', extLabel: 'go' },
  css: { language: 'css', extLabel: 'css' },
  scss: { language: 'scss', extLabel: 'scss' },
  html: { language: 'html', extLabel: 'html' },
  htm: { language: 'html', extLabel: 'html' },
  xml: { language: 'xml', extLabel: 'xml' },
  svg: { language: 'xml', extLabel: 'svg' },
  md: { language: 'markdown', extLabel: 'md' },
  mdx: { language: 'markdown', extLabel: 'mdx' },
  yml: { language: 'yaml', extLabel: 'yml' },
  yaml: { language: 'yaml', extLabel: 'yaml' },
  toml: { language: 'toml', extLabel: 'toml' },
  sh: { language: 'sh', extLabel: 'sh' },
  bash: { language: 'bash', extLabel: 'bash' },
  zsh: { language: 'zsh', extLabel: 'zsh' },
  sql: { language: 'sql', extLabel: 'sql' },
  swift: { language: 'swift', extLabel: 'swift' },
  kt: { language: 'kotlin', extLabel: 'kt' },
  java: { language: 'java', extLabel: 'java' },
  c: { language: 'c', extLabel: 'c' },
  h: { language: 'c', extLabel: 'h' },
  cc: { language: 'cpp', extLabel: 'cc' },
  cpp: { language: 'cpp', extLabel: 'cpp' },
  hpp: { language: 'cpp', extLabel: 'hpp' },
  rb: { language: 'ruby', extLabel: 'rb' },
  php: { language: 'php', extLabel: 'php' },
  graphql: { language: 'graphql', extLabel: 'graphql' },
  gql: { language: 'graphql', extLabel: 'gql' },
  txt: { language: null, extLabel: 'txt' },
};

const READ_HEADER_LINE =
  /^(?:Showing lines (\d+)[-–](\d+) of (\d+)|Partial read \(lines (\d+)[-–](\d+) of (\d+)\).*)$/i;
const NUMBERED_LINE = /^ *([1-9]\d{0,6})(?:→|\t|: ?)(.*)$/;
const TIMESTAMP_PREFIX = /^\s*\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:\s|$)/;
const READ_TITLE_PATTERN =
  /^(?:Read|Viewed|View|Opened|Open|Inspect(?:ed)?)\s+([^\s]+?)(?::(\d+)(?:[-–](\d+))?)?$/i;
const HUNK_HEADER = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/;

export function inferCodeLanguage(pathOrFilename: string | undefined): {
  language: string | null;
  extLabel: string;
} {
  if (!pathOrFilename) return { language: null, extLabel: 'text' };
  const clean = pathOrFilename.split(/[\\/]/).at(-1)?.toLowerCase() ?? '';
  if (clean === 'dockerfile') return { language: 'dockerfile', extLabel: 'dockerfile' };
  if (clean === 'makefile') return { language: 'makefile', extLabel: 'makefile' };
  const dot = clean.lastIndexOf('.');
  if (dot <= 0 || dot === clean.length - 1) return { language: null, extLabel: 'text' };
  const ext = clean.slice(dot + 1);
  return EXTENSION_LANGUAGE_MAP[ext] ?? { language: ext, extLabel: ext };
}

export function extractPathMeta(rawPath: string | undefined): {
  path?: string;
  filename: string;
  parentDir?: string;
} {
  if (!rawPath?.trim()) return { filename: 'File' };
  const stripped = stripRecognizedDisplayPrefix(rawPath.trim())
    .replace(/^file:\/\//i, '')
    .replace(/[\\/]+$/, '');
  const parts = stripped.split(/[\\/]/).filter(Boolean);
  const filename = parts.at(-1) ?? stripped;
  const parentParts = parts.slice(0, -1);
  const parentDir =
    parentParts.length >= 2
      ? parentParts.slice(-2).join('/')
      : parentParts.length === 1
        ? parentParts[0]
        : undefined;
  return {
    path: stripped,
    filename,
    ...(parentDir ? { parentDir } : {}),
  };
}

export function formatCodeByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

function measureLeadingSpaces(text: string): number {
  let spaces = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === ' ') spaces += 1;
    else if (ch === '\t') spaces += 2;
    else break;
  }
  return spaces;
}

function normalizeIndentedLines<T extends { raw: string }>(
  items: readonly T[],
): Array<T & { indent: number; content: string }> {
  let minIndent = Number.POSITIVE_INFINITY;
  for (const item of items) {
    if (item.raw.trim().length === 0) continue;
    const lead = measureLeadingSpaces(item.raw);
    if (lead < minIndent) minIndent = lead;
  }
  const common = Number.isFinite(minIndent) ? minIndent : 0;
  return items.map((item) => {
    if (item.raw.trim().length === 0) {
      return { ...item, indent: 0, content: '' };
    }
    const lead = measureLeadingSpaces(item.raw);
    return {
      ...item,
      indent: Math.max(0, lead - common),
      content: item.raw.trimStart(),
    };
  });
}

function parseNumberedLines(raw: string): {
  lines: Array<{ line: number; raw: string }>;
  headerRange?: { start: number; end: number; total?: number };
  truncated: boolean;
} | undefined {
  const normalized = raw.replace(/\r\n?/g, '\n');
  const rawLines = normalized.split('\n');
  let startIndex = 0;
  let headerRange: { start: number; end: number; total?: number } | undefined;

  while (startIndex < rawLines.length && rawLines[startIndex]!.trim() === '') {
    startIndex += 1;
  }
  if (startIndex < rawLines.length) {
    const headerMatch = rawLines[startIndex]!.trim().match(READ_HEADER_LINE);
    if (headerMatch) {
      const start = Number(headerMatch[1] ?? headerMatch[4]);
      const end = Number(headerMatch[2] ?? headerMatch[5]);
      const total = Number(headerMatch[3] ?? headerMatch[6]);
      if (Number.isFinite(start) && Number.isFinite(end)) {
        headerRange = {
          start,
          end,
          ...(Number.isFinite(total) ? { total } : {}),
        };
      }
      startIndex += 1;
    }
  }

  let endIndex = rawLines.length;
  while (endIndex > startIndex && rawLines[endIndex - 1]!.trim() === '') {
    endIndex -= 1;
  }
  const slice = rawLines.slice(startIndex, endIndex);
  if (slice.length === 0) return undefined;

  const parsed: Array<{ line: number; raw: string }> = [];
  let prevLine = 0;
  let truncated = false;

  for (const line of slice) {
    const trimmed = line.trim();
    if (trimmed === '[… omitted …]') {
      truncated = true;
      continue;
    }
    if (TIMESTAMP_PREFIX.test(line)) return undefined;
    const match = line.match(NUMBERED_LINE);
    if (!match?.[1]) return undefined;
    const lineNum = Number(match[1]);
    if (!Number.isSafeInteger(lineNum) || lineNum <= 0) return undefined;
    if (prevLine > 0 && lineNum < prevLine) return undefined;
    prevLine = lineNum;
    parsed.push({ line: lineNum, raw: match[2] ?? '' });
  }

  if (parsed.length === 0) return undefined;
  return { lines: parsed, headerRange, truncated };
}

function extractInputPath(inputObj: Record<string, unknown> | undefined): string | undefined {
  if (!inputObj) return undefined;
  for (const key of ['Path', 'path', 'file_path', 'filePath', 'file', 'target_file', 'TargetFile']) {
    const val = inputObj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

function extractInputRange(
  inputObj: Record<string, unknown> | undefined,
): { start?: number; end?: number } {
  if (!inputObj) return {};
  const startRaw = inputObj.StartLine ?? inputObj.startLine ?? inputObj.start_line ?? inputObj.offset;
  const endRaw = inputObj.EndLine ?? inputObj.endLine ?? inputObj.end_line;
  const limitRaw = inputObj.limit;
  const start = typeof startRaw === 'number' && startRaw > 0 ? startRaw : undefined;
  let end = typeof endRaw === 'number' && endRaw > 0 ? endRaw : undefined;
  if (!end && start && typeof limitRaw === 'number' && limitRaw > 0) {
    end = start + limitRaw - 1;
  }
  return { start, end };
}

function parseTitleFileHint(title: string): {
  isReadTitle: boolean;
  path?: string;
  start?: number;
  end?: number;
} {
  const match = title.trim().match(READ_TITLE_PATTERN);
  if (!match?.[1]) return { isReadTitle: false };
  const candidate = match[1].replace(/^['"`]|['"`]$/g, '');
  if (!candidate || candidate.includes('://')) return { isReadTitle: false };
  const hasPathOrExt = candidate.includes('/') || candidate.includes('\\') || /\.[A-Za-z0-9]{1,10}$/.test(candidate);
  if (!hasPathOrExt) return { isReadTitle: false };
  const start = match[2] ? Number(match[2]) : undefined;
  const end = match[3] ? Number(match[3]) : undefined;
  return {
    isReadTitle: true,
    path: candidate,
    ...(start && Number.isFinite(start) ? { start } : {}),
    ...(end && Number.isFinite(end) ? { end } : {}),
  };
}

export function parseCodeReadBlock(params: {
  title: string;
  command?: string | null;
  fileChange?: boolean;
  inputObj?: Record<string, unknown>;
  files?: readonly {
    path: string;
    status?: string;
    diff?: string;
    line?: number;
    endLine?: number;
  }[];
  cleanedSource: string;
  truncated?: boolean;
}): SheetCodeBlock | undefined {
  if (params.command?.trim()) return undefined;
  if (params.fileChange) return undefined;
  if (!params.cleanedSource.trim()) return undefined;

  const titleHint = parseTitleFileHint(params.title);
  const inputPath = extractInputPath(params.inputObj);
  const readFile =
    params.files && params.files.length === 1 && !params.files[0]!.diff?.trim()
      ? params.files[0]!
      : undefined;

  const numbered = parseNumberedLines(params.cleanedSource);
  const hasExplicitFileContext = Boolean(readFile || titleHint.isReadTitle || inputPath);

  if (!numbered && !hasExplicitFileContext) return undefined;
  if (numbered && numbered.lines.length < 2 && !hasExplicitFileContext) return undefined;

  const rawPath = readFile?.path ?? inputPath ?? titleHint.path;
  const meta = extractPathMeta(rawPath);
  const { language, extLabel } = inferCodeLanguage(meta.path ?? meta.filename);
  const inputRange = extractInputRange(params.inputObj);

  let rawLineEntries: Array<{ line: number; raw: string }>;
  let truncated = Boolean(params.truncated);
  let totalLines: number | undefined;
  let rangeStart: number | undefined;
  let rangeEnd: number | undefined;

  if (numbered) {
    rawLineEntries = numbered.lines;
    if (numbered.truncated) truncated = true;
    totalLines = numbered.headerRange?.total;
    rangeStart =
      readFile?.line ??
      inputRange.start ??
      titleHint.start ??
      numbered.headerRange?.start ??
      rawLineEntries[0]?.line;
    rangeEnd =
      readFile?.endLine ??
      inputRange.end ??
      titleHint.end ??
      numbered.headerRange?.end ??
      rawLineEntries.at(-1)?.line;
  } else {
    const start = readFile?.line ?? inputRange.start ?? titleHint.start ?? 1;
    const normalized = params.cleanedSource.replace(/\r\n?/g, '\n');
    const split = normalized.split('\n');
    while (split.length > 1 && split.at(-1) === '') split.pop();
    rawLineEntries = split.map((lineText, index) => ({
      line: start + index,
      raw: lineText,
    }));
    rangeStart = readFile?.line ?? inputRange.start ?? titleHint.start ?? start;
    rangeEnd =
      readFile?.endLine ??
      inputRange.end ??
      titleHint.end ??
      rawLineEntries.at(-1)?.line;
  }

  const lines: CodeViewerLine[] = normalizeIndentedLines(rawLineEntries);
  const copyText = lines.map((l) => l.raw).join('\n');
  const byteSize = utf8ByteLength(copyText);
  const reportedCount =
    rangeStart && rangeEnd && rangeEnd >= rangeStart && rangeEnd - rangeStart + 1 >= lines.length
      ? rangeEnd - rangeStart + 1
      : lines.length;
  const inscription = `${extLabel} · ${reportedCount} ${reportedCount === 1 ? 'line' : 'lines'} · ${formatCodeByteSize(byteSize)}`;

  return {
    kind: 'code',
    filename: meta.filename,
    ...(meta.path ? { path: meta.path } : {}),
    ...(meta.parentDir ? { parentDir: meta.parentDir } : {}),
    language,
    extLabel,
    lines,
    ...(rangeStart ? { rangeStart } : {}),
    ...(rangeEnd ? { rangeEnd } : {}),
    ...(totalLines ? { totalLines } : {}),
    copyText,
    inscription,
    byteSize,
    ...(truncated ? { truncated: true } : {}),
  };
}

function tokenizeIntraline(text: string): string[] {
  return text.match(/[A-Za-z0-9_$]+|\s+|[^\w\s]/g) ?? [];
}

function buildIntralineSegments(tokens: string[], start: number, end: number): IntralineSegment[] | undefined {
  if (start >= end) return undefined;
  let trimStart = start;
  let trimEnd = end;
  while (trimStart < trimEnd && /^\s+$/.test(tokens[trimStart]!)) trimStart += 1;
  while (trimEnd > trimStart && /^\s+$/.test(tokens[trimEnd - 1]!)) trimEnd -= 1;
  if (trimStart >= trimEnd) return undefined;

  const prefix = tokens.slice(0, trimStart).join('');
  const changed = tokens.slice(trimStart, trimEnd).join('');
  const suffix = tokens.slice(trimEnd).join('');
  if (!prefix && !suffix) return undefined;

  const segments: IntralineSegment[] = [];
  if (prefix) segments.push({ text: prefix, changed: false });
  segments.push({ text: changed, changed: true });
  if (suffix) segments.push({ text: suffix, changed: false });
  return segments;
}

/**
 * Compute bounded prefix/suffix token-level intraline highlights for a paired
 * deleted/added diff line. Returns undefined segments when there is no shared
 * surrounding context (e.g., completely unrelated lines).
 */
export function computeIntralineDiff(
  oldContent: string,
  newContent: string,
): { delSegments?: IntralineSegment[]; addSegments?: IntralineSegment[] } {
  if (!oldContent || !newContent || oldContent === newContent) return {};
  const oldTokens = tokenizeIntraline(oldContent);
  const newTokens = tokenizeIntraline(newContent);
  if (oldTokens.length === 0 || newTokens.length === 0) return {};

  let prefix = 0;
  const maxPrefix = Math.min(oldTokens.length, newTokens.length);
  while (prefix < maxPrefix && oldTokens[prefix] === newTokens[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  const maxSuffix = Math.min(oldTokens.length - prefix, newTokens.length - prefix);
  while (
    suffix < maxSuffix &&
    oldTokens[oldTokens.length - 1 - suffix] === newTokens[newTokens.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  // If the entire old line matched as prefix+suffix (e.g. `loadedFailed;` inside
  // `hasRemote ? ... : loadedFailed;`), prefer highlighting the replaced expression
  // cleanly by backing suffix off the identifier when a ternary/assignment precedes it.
  if (prefix + suffix === oldTokens.length && suffix > 1) {
    const trailingPunct = /^[^\w\s]+$/.test(oldTokens[oldTokens.length - 1]!) ? 1 : 0;
    const prevOldNonSpace = oldTokens
      .slice(0, prefix)
      .reverse()
      .find((t) => !/^\s+$/.test(t));
    if (prevOldNonSpace === '=' || prevOldNonSpace === ':' || prevOldNonSpace === 'return') {
      suffix = trailingPunct;
    }
  }

  // Keep paired brackets balanced inside changed spans (e.g. `setFailed(true)`
  // vs `recordPageFailure()` inside `.catch(() => ...)` should not pull the inner
  // closing `)` into the shared suffix).
  const unmatchedOpenCount = (slice: string[]): number => {
    let depth = 0;
    for (const tok of slice) {
      if (tok === '(' || tok === '[' || tok === '{') depth += 1;
      else if (tok === ')' || tok === ']' || tok === '}') depth = Math.max(0, depth - 1);
    }
    return depth;
  };
  while (suffix > 0) {
    const nextClose = oldTokens[oldTokens.length - suffix];
    if (nextClose !== ')' && nextClose !== ']' && nextClose !== '}') break;
    const oldOpen = unmatchedOpenCount(oldTokens.slice(prefix, oldTokens.length - suffix));
    const newOpen = unmatchedOpenCount(newTokens.slice(prefix, newTokens.length - suffix));
    if (oldOpen === 0 && newOpen === 0) break;
    suffix -= 1;
  }

  if (prefix === 0 && suffix === 0) return {};

  return {
    delSegments: buildIntralineSegments(oldTokens, prefix, oldTokens.length - suffix),
    addSegments: buildIntralineSegments(newTokens, prefix, newTokens.length - suffix),
  };
}

export function parseUnifiedDiffFile(params: {
  path: string;
  diff: string;
  status?: string;
  truncated?: boolean;
}): SheetDiffFile {
  const meta = extractPathMeta(params.path);
  const { language, extLabel } = inferCodeLanguage(meta.path ?? meta.filename);
  const rawLines = params.diff.replace(/\r\n?/g, '\n').split('\n');
  while (rawLines.length > 1 && rawLines.at(-1) === '') rawLines.pop();

  let oldCursor = 1;
  let newCursor = 1;
  let addedCount = 0;
  let removedCount = 0;
  let hunkCount = 0;
  let truncated = Boolean(params.truncated || params.diff.includes('[… omitted …]'));

  const entries: SheetDiffLine[] = [];

  for (const line of rawLines) {
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line === '\\ No newline at end of file'
    ) {
      continue;
    }

    const hunkMatch = line.match(HUNK_HEADER);
    if (hunkMatch) {
      hunkCount += 1;
      oldCursor = Number(hunkMatch[1]);
      newCursor = Number(hunkMatch[3]);
      const oldPart = hunkMatch[2] !== undefined ? `${hunkMatch[1]},${hunkMatch[2]}` : hunkMatch[1]!;
      const newPart = hunkMatch[4] !== undefined ? `${hunkMatch[3]},${hunkMatch[4]}` : hunkMatch[3]!;
      const hunkContext = hunkMatch[5]?.trim() || undefined;
      entries.push({
        kind: 'hunk',
        text: line,
        hunkRange: `@@ −${oldPart} +${newPart} @@`,
        ...(hunkContext ? { hunkContext } : {}),
      });
      continue;
    }

    if (line.trim() === '[… omitted …]') {
      truncated = true;
      entries.push({ kind: 'hunk', text: line, hunkRange: '[… omitted …]' });
      continue;
    }

    if (line.startsWith('+')) {
      addedCount += 1;
      entries.push({
        kind: 'add',
        text: line,
        newLine: newCursor,
        code: line.slice(1),
      });
      newCursor += 1;
      continue;
    }

    if (line.startsWith('-')) {
      removedCount += 1;
      entries.push({
        kind: 'del',
        text: line,
        oldLine: oldCursor,
        code: line.slice(1),
      });
      oldCursor += 1;
      continue;
    }

    const code = line.startsWith(' ') ? line.slice(1) : line;
    entries.push({
      kind: 'context',
      text: line,
      oldLine: oldCursor,
      newLine: newCursor,
      code,
    });
    oldCursor += 1;
    newCursor += 1;
  }

  // Normalize common excess indentation across code lines in this file.
  let minIndent = Number.POSITIVE_INFINITY;
  for (const entry of entries) {
    if (entry.kind === 'hunk') continue;
    const code = entry.code ?? '';
    if (code.trim().length === 0) continue;
    const lead = measureLeadingSpaces(code);
    if (lead < minIndent) minIndent = lead;
  }
  const commonIndent = Number.isFinite(minIndent) ? minIndent : 0;

  for (const entry of entries) {
    if (entry.kind === 'hunk') continue;
    const code = entry.code ?? '';
    if (code.trim().length === 0) {
      entry.indent = 0;
      entry.content = '';
    } else {
      entry.indent = Math.max(0, measureLeadingSpaces(code) - commonIndent);
      entry.content = code.trimStart();
    }
  }

  // Pair contiguous del/add runs for bounded intraline highlights.
  if (params.diff.length <= MAX_HIGHLIGHTED_CODE_CHARS) {
    let i = 0;
    while (i < entries.length) {
      if (entries[i]!.kind !== 'del') {
        i += 1;
        continue;
      }
      const delStart = i;
      while (i < entries.length && entries[i]!.kind === 'del') i += 1;
      const delEnd = i;
      const addStart = i;
      while (i < entries.length && entries[i]!.kind === 'add') i += 1;
      const addEnd = i;

      const delCount = delEnd - delStart;
      const addCount = addEnd - addStart;
      if (delCount > 0 && addCount > 0 && delCount <= MAX_INTRALINE_RUN && addCount <= MAX_INTRALINE_RUN) {
        const pairCount = Math.min(delCount, addCount);
        for (let p = 0; p < pairCount; p += 1) {
          const delLine = entries[delStart + p]!;
          const addLine = entries[addStart + p]!;
          const { delSegments, addSegments } = computeIntralineDiff(
            delLine.content ?? '',
            addLine.content ?? '',
          );
          if (delSegments) delLine.intraline = delSegments;
          if (addSegments) addLine.intraline = addSegments;
        }
      }
    }
  }

  return {
    path: meta.path ?? params.path,
    filename: meta.filename,
    ...(meta.parentDir ? { parentDir: meta.parentDir } : {}),
    language,
    extLabel,
    ...(params.status ? { status: params.status } : {}),
    ...(truncated ? { truncated: true } : {}),
    addedCount,
    removedCount,
    hunkCount,
    lines: entries,
  };
}

export function diffActionVerb(status: string | undefined): string {
  const s = status?.trim().toLowerCase();
  if (s === 'a' || s === 'added' || s === 'created' || s === 'new') return 'Created';
  if (s === 'd' || s === 'deleted' || s === 'removed') return 'Deleted';
  if (s === 'r' || s === 'renamed') return 'Renamed';
  return 'Edited';
}

export function buildCodeArgumentsRows(params: {
  block: SheetCodeBlock;
  inputObj?: Record<string, unknown>;
}): CodeArgumentRow[] {
  const rows: CodeArgumentRow[] = [];
  if (params.block.path) {
    rows.push({
      key: 'File',
      value: params.block.path,
      stacked: params.block.path.length > 28,
      mono: true,
    });
  }
  if (params.block.rangeStart && params.block.rangeEnd) {
    const count =
      params.block.rangeEnd >= params.block.rangeStart
        ? params.block.rangeEnd - params.block.rangeStart + 1
        : params.block.lines.length;
    const rangeStr =
      params.block.rangeStart === params.block.rangeEnd
        ? `${params.block.rangeStart} (1 line)`
        : `${params.block.rangeStart}–${params.block.rangeEnd} (${count} lines)`;
    rows.push({
      key: 'Range',
      value: rangeStr,
      mono: true,
    });
  } else if (params.block.lines.length > 0) {
    rows.push({
      key: 'Lines',
      value: `${params.block.lines.length}`,
      mono: true,
    });
  }

  const skipKeys = new Set([
    'Path', 'path', 'file_path', 'filePath', 'file', 'target_file', 'TargetFile',
    'StartLine', 'startLine', 'start_line', 'EndLine', 'endLine', 'end_line',
    'offset', 'limit',
  ]);
  if (params.inputObj) {
    for (const [key, val] of Object.entries(params.inputObj)) {
      if (skipKeys.has(key) || val === undefined || val === null || val === '') continue;
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        const text = stripRecognizedDisplayPrefix(String(val));
        rows.push({
          key: humanizeFieldKey(key),
          value: text,
          stacked: text.length > 28,
          mono: true,
        });
      }
    }
  }
  return rows;
}

export type StyledCodeSpan<TMeta> = {
  text: string;
  meta: TMeta;
};

let cachedSegmenterCtor: unknown = null;
let cachedSegmenter: Intl.Segmenter | null = null;

function getGraphemeSegmenter(): Intl.Segmenter | null {
  const ctor =
    typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function' ? Intl.Segmenter : null;
  if (!ctor) return null;
  if (ctor !== cachedSegmenterCtor) {
    cachedSegmenterCtor = ctor;
    cachedSegmenter = new ctor(undefined, { granularity: 'grapheme' });
  }
  return cachedSegmenter;
}

function isRegionalIndicator(cp: number): boolean {
  return cp >= 0x1f1e6 && cp <= 0x1f1ff;
}

function isCombiningOrExtend(cp: number): boolean {
  return (
    cp === 0x200d ||
    cp === 0x20e3 ||
    cp === 0xfe0e ||
    cp === 0xfe0f ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    (cp >= 0x1f3fb && cp <= 0x1f3ff) ||
    (cp >= 0xe0020 && cp <= 0xe007f)
  );
}

function splitGraphemes(text: string): string[] {
  if (!text) return [];
  const segmenter = getGraphemeSegmenter();
  if (segmenter) {
    return Array.from(segmenter.segment(text), (entry) => entry.segment);
  }
  const clusters: string[] = [];
  let joinNext = false;
  let riRun = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (clusters.length > 0 && ch === '\n' && clusters[clusters.length - 1] === '\r') {
      clusters[clusters.length - 1] += ch;
      joinNext = false;
      riRun = 0;
    } else if (clusters.length > 0 && (joinNext || isCombiningOrExtend(cp))) {
      clusters[clusters.length - 1] += ch;
      joinNext = cp === 0x200d;
      if (cp !== 0x200d) riRun = 0;
    } else if (isRegionalIndicator(cp)) {
      if (clusters.length > 0 && riRun % 2 === 1) {
        clusters[clusters.length - 1] += ch;
        riRun += 1;
      } else {
        clusters.push(ch);
        riRun = 1;
      }
      joinNext = false;
    } else {
      clusters.push(ch);
      joinNext = false;
      riRun = 0;
    }
  }
  return clusters;
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x231a && cp <= 0x23ff) ||
    (cp >= 0x2600 && cp <= 0x27bf) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f1e6 && cp <= 0x1f1ff) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function graphemeCols(cluster: string): number {
  const cp = cluster.codePointAt(0) ?? 0;
  if (isWideCodePoint(cp) || cluster.includes('\u200d') || cluster.includes('\ufe0f')) return 2;
  return 1;
}

/**
 * Splits one styled monospace source line into visual wrapped rows so native
 * renderers (which lack CSS `text-indent: -2ch`) can apply a +2 ch hanging
 * continuation indent on rows 1..N while preserving grapheme boundaries
 * across style spans, source whitespace, and syntax/diff styles.
 */
export function wrapMonospaceSpans<TMeta>(
  spans: readonly StyledCodeSpan<TMeta>[],
  firstCols: number,
  continuationIndentCols = 2,
): Array<Array<StyledCodeSpan<TMeta>>> {
  const firstLimit = Math.max(8, Math.floor(firstCols));
  const contLimit = Math.max(8, firstLimit - Math.max(0, Math.floor(continuationIndentCols)));

  const nonEmptySpans = spans.filter((span) => span.text.length > 0);
  if (nonEmptySpans.length === 0) return [[]];

  let fullText = '';
  for (const span of nonEmptySpans) fullText += span.text;

  type Cluster = { cols: number; isSpace: boolean; slices: Array<StyledCodeSpan<TMeta>> };
  const clusters: Cluster[] = [];
  let totalCols = 0;
  let spanIdx = 0;
  let spanOffset = 0;

  for (const seg of splitGraphemes(fullText)) {
    let remaining = seg.length;
    const slices: Array<StyledCodeSpan<TMeta>> = [];
    while (remaining > 0 && spanIdx < nonEmptySpans.length) {
      const span = nonEmptySpans[spanIdx]!;
      const take = Math.min(remaining, span.text.length - spanOffset);
      slices.push({ text: span.text.slice(spanOffset, spanOffset + take), meta: span.meta });
      spanOffset += take;
      remaining -= take;
      if (spanOffset >= span.text.length) {
        spanIdx += 1;
        spanOffset = 0;
      }
    }
    const cols = graphemeCols(seg);
    totalCols += cols;
    clusters.push({ cols, isSpace: /^\s+$/.test(seg), slices });
  }

  if (totalCols === 0) return [[]];
  if (totalCols <= firstLimit) {
    return [nonEmptySpans.map((span) => ({ text: span.text, meta: span.meta }))];
  }

  type Group = { kind: 'space' | 'word'; cols: number; clusters: Cluster[] };
  const groups: Group[] = [];
  for (const cluster of clusters) {
    const kind: 'space' | 'word' = cluster.isSpace ? 'space' : 'word';
    const last = groups.at(-1);
    if (last && last.kind === kind) {
      last.clusters.push(cluster);
      last.cols += cluster.cols;
    } else {
      groups.push({ kind, cols: cluster.cols, clusters: [cluster] });
    }
  }

  const rows: Array<Array<StyledCodeSpan<TMeta>>> = [];
  let cur: Array<StyledCodeSpan<TMeta>> = [];
  let curCols = 0;
  let pendingSpaces: Cluster[] = [];
  let pendingSpaceCols = 0;

  const rowLimit = () => (rows.length === 0 ? firstLimit : contLimit);

  const pushCluster = (cluster: Cluster) => {
    for (const slice of cluster.slices) {
      const prev = cur.at(-1);
      if (prev && prev.meta === slice.meta) {
        prev.text += slice.text;
      } else {
        cur.push({ text: slice.text, meta: slice.meta });
      }
    }
    curCols += cluster.cols;
  };

  const flushRow = () => {
    rows.push(cur);
    cur = [];
    curCols = 0;
  };

  const emitPendingSpaces = () => {
    if (pendingSpaces.length === 0) return;
    for (const sp of pendingSpaces) pushCluster(sp);
    pendingSpaces = [];
    pendingSpaceCols = 0;
  };

  const pushClustersHard = (items: readonly Cluster[]) => {
    for (const cluster of items) {
      if (curCols > 0 && curCols + cluster.cols > rowLimit()) {
        flushRow();
      }
      pushCluster(cluster);
    }
  };

  for (const group of groups) {
    if (group.kind === 'space') {
      if (curCols === 0 && rows.length === 0) {
        pushClustersHard(group.clusters);
        continue;
      }
      if (curCols + pendingSpaceCols + group.cols <= rowLimit()) {
        pendingSpaces.push(...group.clusters);
        pendingSpaceCols += group.cols;
      } else {
        emitPendingSpaces();
        pushClustersHard(group.clusters);
      }
      continue;
    }

    if (curCols + pendingSpaceCols + group.cols <= rowLimit()) {
      emitPendingSpaces();
      for (const cluster of group.clusters) pushCluster(cluster);
      continue;
    }

    emitPendingSpaces();
    if (curCols > 0) {
      flushRow();
    }

    if (group.cols <= rowLimit()) {
      for (const cluster of group.clusters) pushCluster(cluster);
      continue;
    }

    pushClustersHard(group.clusters);
  }

  emitPendingSpaces();
  if (cur.length > 0 || rows.length === 0) {
    rows.push(cur);
  }
  return rows;
}
