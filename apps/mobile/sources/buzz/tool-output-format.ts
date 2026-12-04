import type { ActivityResultBlock } from '@beeline/api-contract/phone';
import {
  formatMessageTarget,
  humanizeAppName,
  parseAgentAddress,
  sanitizeIdsInText,
  type ToolIdentityLookup,
} from './tool-identity-lookup';
import { stripRecognizedDisplayPrefix } from './tool-display-paths';
import { emptyCaptureOptions, withCaptureGap } from './tool-capture-gaps';
import {
  parseCodeReadBlock,
  parseUnifiedDiffFile,
  type CodeViewerLine,
  type IntralineSegment,
  type SheetCodeBlock,
  type SheetDiffFile,
  type SheetDiffLine,
} from './code-viewer-model';
import {
  cleanToolOutputText,
  formatBytesCompact,
  formatProseLinkLabel,
  formatScalarValue,
  humanizeFieldKey,
  parseInputObject,
  parseReadableProse,
  parseStrictSearchMatches,
  parseTolerantJson,
  summarizeCardItem,
  type ParsedJsonResult,
  type SheetItemCard,
  type SheetMatchGroup,
  type SheetProseLink,
} from './tool-output-parsers';

export {
  cleanToolOutputText,
  formatBytesCompact,
  humanizeFieldKey,
  parseReadableProse,
  parseStrictSearchMatches,
  parseTolerantJson,
  type CodeViewerLine,
  type IntralineSegment,
  type ParsedJsonResult,
  type SheetCodeBlock,
  type SheetDiffFile,
  type SheetDiffLine,
  type SheetItemCard,
  type SheetMatchGroup,
  type SheetProseLink,
};

export type SheetKvRow = {
  key: string;
  value: string;
  mono?: boolean;
  muted?: boolean;
  stacked?: boolean;
};

export type SheetChecklistItem = {
  step: string;
  status: 'pending' | 'in_progress' | 'completed';
};

export type ToolSheetBody =
  | { kind: 'secret'; notice: string }
  | {
      kind: 'sent-message';
      fromTo?: string;
      tag?: string;
      status?: string;
      text: string;
    }
  | SheetCodeBlock
  | {
      kind: 'diff';
      files: SheetDiffFile[];
      truncated?: boolean;
      filelessPatch?: boolean;
    }
  | {
      kind: 'checklist';
      objective?: string;
      items: SheetChecklistItem[];
    }
  | {
      kind: 'matches';
      groups: SheetMatchGroup[];
      truncated?: boolean;
    }
  | {
      kind: 'media';
      mediaKind: 'image' | 'audio';
      mimeType?: string;
      label?: string;
      sizeBytes?: number;
      available: boolean;
    }
  | {
      kind: 'resource';
      mode: 'link' | 'text' | 'blob';
      uri?: string;
      name?: string;
      mimeType?: string;
      text?: string;
      sizeBytes?: number;
      truncated?: boolean;
    }
  | {
      kind: 'unknown';
      rawType?: string;
      text?: string;
    }
  | {
      kind: 'caption';
      text: string;
      truncated?: boolean;
    }
  | {
      kind: 'empty';
      heading: string;
      detail?: string;
      query?: string;
    }
  | {
      kind: 'array-cards';
      receipt?: string;
      itemNoun: string;
      cards: SheetItemCard[];
      omittedCount?: number;
      truncated?: boolean;
    }
  | {
      kind: 'kv-card';
      receipt?: string;
      rows: SheetKvRow[];
    }
  | {
      kind: 'prose';
      receipt?: string;
      paragraphs: string[];
      links?: SheetProseLink[];
      truncated?: boolean;
    }
  | {
      kind: 'mono';
      receipt?: string;
      text: string;
      truncated?: boolean;
    };

export type ToolSheetPresentation = {
  title: string;
  subtitle?: string;
  statusLine?: string;
  statusTone?: 'danger' | 'muted';
  outputNote?: string;
  /** Primary Zone 1 block (alias of `blocks[0]`) for single-block consumers/tests. */
  body: ToolSheetBody;
  /** Ordered Zone 1 universal ACP result blocks. */
  blocks: ToolSheetBody[];
  /** True when Zone 1 already shows raw mono text verbatim, so Zone 2 must not duplicate it. */
  zone1ShowsMonoVerbatim?: boolean;
  rawLabel: string;
  copyLabel: string;
  rawText?: string;
  canCopy: boolean;
};

function formatCodeRangeSubtitle(block: SheetCodeBlock): string | undefined {
  const range =
    block.rangeStart && block.rangeEnd
      ? block.rangeStart === block.rangeEnd
        ? `line ${block.rangeStart}`
        : `lines ${block.rangeStart}–${block.rangeEnd}`
      : undefined;
  const parts = [block.parentDir, range].filter(Boolean);
  return parts.length ? parts.join(' · ') : undefined;
}

function jsonToSheetBlock(
  json: ParsedJsonResult,
  opts: {
    shownReceipt?: string;
    title?: string;
    inputObj?: Record<string, unknown>;
    lookup?: ToolIdentityLookup;
    explicitTruncated?: boolean;
    explicitOmitted?: number;
  },
): ToolSheetBody {
  const omittedCount = opts.explicitOmitted ?? json.omittedCount;
  const truncated = Boolean(opts.explicitTruncated || json.truncated || json.bounded || omittedCount);

  if (Array.isArray(json.value)) {
    const items = json.value.filter(
      (entry) =>
        !(
          entry &&
          typeof entry === 'object' &&
          !Array.isArray(entry) &&
          Object.keys(entry as Record<string, unknown>).length === 1 &&
          '_omittedCount' in (entry as Record<string, unknown>)
        ),
    );
    if (items.length === 0) {
      return { kind: 'empty', heading: 'No items returned' };
    }
    return {
      kind: 'array-cards',
      receipt: opts.shownReceipt,
      itemNoun: 'items',
      cards: items.map((item) => summarizeCardItem(item, opts.lookup)),
      ...(omittedCount ? { omittedCount } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
  }

  if (json.value && typeof json.value === 'object') {
    const obj = json.value as Record<string, unknown>;
    const visibleEntries = Object.entries(obj).filter(
      ([k]) => k !== '_omittedCount' && k !== 'receipt',
    );
    if (visibleEntries.length === 0) {
      return {
        kind: 'empty',
        heading: opts.shownReceipt ?? 'No data returned',
      };
    }
    if (
      visibleEntries.length === 1 &&
      Array.isArray(visibleEntries[0]![1]) &&
      (visibleEntries[0]![1] as unknown[]).length === 0
    ) {
      const key = visibleEntries[0]![0];
      const noun = humanizeFieldKey(key).toLowerCase();
      const query = key === 'tools' && typeof opts.inputObj?.app === 'string' &&
        typeof opts.inputObj.query === 'string' ? opts.inputObj.query.trim() : undefined;
      return {
        kind: 'empty',
        heading: key === 'tools' ? 'No matching tools returned' : `No ${noun} returned`,
        ...(query ? { query } : {}),
      };
    }
    const arrayEntries = visibleEntries.filter(
      ([, v]) => Array.isArray(v) && v.length > 0 && v.some((item) => item && typeof item === 'object'),
    );
    if (arrayEntries.length === 1 && visibleEntries.length <= 4) {
      const [arrKey, arrVal] = arrayEntries[0]!;
      const list = arrVal as unknown[];
      return {
        kind: 'array-cards',
        receipt: opts.shownReceipt,
        itemNoun: humanizeFieldKey(arrKey).toLowerCase(),
        cards: list.map((item) => summarizeCardItem(item, opts.lookup)),
        ...(omittedCount ? { omittedCount } : {}),
        ...(truncated ? { truncated: true } : {}),
      };
    }
    const receiptInTitle = Boolean(opts.shownReceipt && opts.title?.toLowerCase().includes(opts.shownReceipt.toLowerCase()));
    const rows: SheetKvRow[] = visibleEntries.flatMap(([key, value]) => {
      if (receiptInTitle && /(?:^id$|Id$|_id$)/.test(key)) return [];
      const formatted = formatScalarValue(value, opts.lookup);
      if (receiptInTitle && typeof value === 'string' && formatted.text &&
        opts.title?.toLowerCase().includes(formatted.text.toLowerCase())) return [];
      return [{
        key: humanizeFieldKey(key),
        value: formatted.text,
        ...(formatted.mono ? { mono: true } : {}),
        ...(formatted.muted ? { muted: true } : {}),
        ...(formatted.text.length > 42 ? { stacked: true } : {}),
      }];
    });
    return {
      kind: 'kv-card',
      receipt: receiptInTitle ? undefined : opts.shownReceipt,
      rows,
    };
  }

  return { kind: 'mono', text: String(json.value) };
}

function buildCopyLabel(opts: {
  boundedOrTruncated: boolean;
  sanitized?: boolean;
  silentCommandOnly?: boolean;
  isJson?: boolean;
}): string {
  if (opts.silentCommandOnly) return 'Copy command';
  if (opts.boundedOrTruncated) return 'Copy excerpt';
  if (opts.sanitized) return 'Copy sanitized';
  if (opts.isJson) return 'Copy JSON';
  return 'Copy';
}

function extractJsonProseBlock(
  obj: Record<string, unknown>,
  opts: { shownReceipt?: string; isWebSearch?: boolean; truncated?: boolean },
): Extract<ToolSheetBody, { kind: 'prose' }> | undefined {
  const keys = Object.keys(obj).filter((k) => k !== '_omittedCount' && k !== 'receipt');
  if (keys.length === 0 || keys.length > 4) return undefined;
  const textKey = ['summary', 'answer', 'response'].find(
    (k) => typeof obj[k] === 'string' && (obj[k] as string).trim().length >= 40,
  );
  if (!textKey) return undefined;
  const parsedProse = parseReadableProse(String(obj[textKey]), { isWebSearch: opts.isWebSearch || true });
  if (!parsedProse) return undefined;
  const links: SheetProseLink[] = [...(parsedProse.links ?? [])];
  const seen = new Set(links.map((l) => l.url.toLowerCase()));
  const linkArrayKey = ['citations', 'sources', 'urls', 'links', 'results'].find((k) =>
    Array.isArray(obj[k]),
  );
  if (linkArrayKey) {
    for (const entry of obj[linkArrayKey] as unknown[]) {
      if (typeof entry === 'string' && /^https?:\/\//i.test(entry.trim())) {
        const url = entry.trim();
        if (!seen.has(url.toLowerCase())) {
          seen.add(url.toLowerCase());
          links.push({ label: formatProseLinkLabel(url), url });
        }
      } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        const url = typeof rec.url === 'string' ? rec.url.trim() : typeof rec.href === 'string' ? rec.href.trim() : '';
        if (url && /^https?:\/\//i.test(url) && !seen.has(url.toLowerCase())) {
          seen.add(url.toLowerCase());
          const label = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : undefined;
          links.push({ label: formatProseLinkLabel(url, label), url });
        }
      }
    }
  }
  return {
    kind: 'prose',
    ...(opts.shownReceipt ? { receipt: opts.shownReceipt } : {}),
    paragraphs: parsedProse.paragraphs,
    ...(links.length ? { links } : {}),
    ...(opts.truncated ? { truncated: true } : {}),
  };
}

export function buildToolSheetPresentation(params: {
  title: string;
  subtitle?: string;
  searchScope?: 'web' | 'code' | 'history' | 'memory' | 'tools';
  command?: string | null;
  grantedCommand?: boolean;
  input?: string | null;
  summary?: string | null;
  receipt?: string | null;
  detail?: string | null;
  rawOutput?: string | null;
  blocks?: readonly ActivityResultBlock[];
  files?: readonly {
    path: string;
    status?: string;
    diff?: string;
    diffTruncated?: boolean;
    line?: number;
    endLine?: number;
  }[];
  plan?: { objective?: string; items: readonly { step: string; status: 'pending' | 'in_progress' | 'completed' }[] };
  outcome?: 'running' | 'success' | 'failure';
  exitCode?: number;
  signal?: string;
  outputTruncated?: boolean;
  omittedCount?: number;
  sanitized?: boolean;
  terminalOnly?: boolean;
  outputHidden?: boolean;
  requester?: string;
  fileChange?: boolean;
  commandMissing?: boolean;
  lookup?: ToolIdentityLookup;
}): ToolSheetPresentation {
  const inputObj = parseInputObject(params.input);
  const rawSource = params.rawOutput ?? params.detail ?? '';
  const cleanedRaw = rawSource ? cleanToolOutputText(rawSource) : '';
  const cleanedSource = params.grantedCommand
    ? cleanedRaw.replace(/^ran under grant [0-9a-f-]+:\s*/i, '')
    : cleanedRaw;
  const shownReceipt =
    !params.outputHidden && params.receipt?.trim()
      ? sanitizeIdsInText(params.receipt.trim(), params.lookup)
      : undefined;

  let title = params.title;
  let subtitle = params.subtitle;
  const appName = humanizeAppName(typeof inputObj?.app === 'string' ? inputObj.app : undefined);
  const subTool = typeof inputObj?.tool === 'string' ? inputObj.tool : undefined;
  if (appName && !subTool && /tools$/i.test(title)) {
    title = typeof inputObj?.query === 'string' ? `Searched ${appName} tools` : `Listed ${appName} tools`;
  }
  const description = typeof inputObj?.description === 'string' ? inputObj.description.trim() : undefined;
  const isWebSearch = Boolean(
    params.searchScope === 'web' ||
      /\b(?:web[_ -]?search|search[_ -]?web)\b/i.test(title) ||
      (/^searched\b/i.test(title) &&
        typeof inputObj?.query === 'string' &&
        !('path' in inputObj) &&
        !('pattern' in inputObj) &&
        !('scope' in inputObj) &&
        !('app' in inputObj)),
  );
  if (description && !subtitle && description !== title) {
    subtitle = description;
  } else if (isWebSearch && !subtitle && !/\bweb\b/i.test(title)) {
    subtitle = 'web search';
  }
  const allowProseFormatting =
    !params.command?.trim() &&
    params.outcome !== 'failure' &&
    !params.signal &&
    !(typeof params.exitCode === 'number' && params.exitCode !== 0);

  let statusLine: string | undefined;
  let statusTone: 'danger' | 'muted' = 'muted';

  if (params.signal) {
    statusTone = 'danger';
    if (!subtitle?.includes(params.signal)) statusLine = `Signalled · ${params.signal}`;
  } else if (typeof params.exitCode === 'number' && params.exitCode !== 0) {
    statusTone = 'danger';
    if (!subtitle?.toLowerCase().includes(`exit ${params.exitCode}`) &&
      !subtitle?.includes(`Exit (${params.exitCode})`)) statusLine = `Exit ${params.exitCode}`;
  } else if (params.outcome === 'failure') {
    statusLine = 'Failed';
    statusTone = 'danger';
  } else if (params.outcome === 'running') {
    statusLine = 'Running';
  }

  if (params.outputHidden) {
    const secretBlock: ToolSheetBody = {
      kind: 'secret',
      notice: params.detail || 'Output hidden: contains a secret.',
    };
    return {
      title,
      subtitle,
      body: secretBlock,
      blocks: [secretBlock],
      rawLabel: 'Raw output',
      copyLabel: 'Copy',
      canCopy: false,
    };
  }

  const rawSections: string[] = [];
  if (params.command?.trim()) rawSections.push(params.command.trim());
  if (params.input?.trim()) {
    try {
      rawSections.push(JSON.stringify(JSON.parse(params.input.trim()), null, 2));
    } catch {
      rawSections.push(params.input.trim());
    }
  }
  if (cleanedRaw.trim()) rawSections.push(cleanedRaw.trim());
  else for (const block of params.blocks ?? []) {
    if ((block.kind === 'text' || block.kind === 'json') && block.text.trim()) rawSections.push(block.text.trim());
  }
  const rawText = rawSections.join('\n\n') || undefined;

  const finalize = (opts: {
    blocks: ToolSheetBody[];
    badge?: 'Bounded' | 'Truncated';
    rawLabel: string;
    rawTextOverride?: string;
    zone1ShowsMonoVerbatim?: boolean;
    silentCommandOnly?: boolean;
    isJson?: boolean;
    isDiffBounded?: boolean;
    titleOverride?: string;
    subtitleOverride?: string;
  }): ToolSheetPresentation => {
    const isBoundedOrTruncated = Boolean(
      opts.badge || params.outputTruncated || opts.isDiffBounded || params.omittedCount,
    );
    const finalTitle = opts.titleOverride ?? title;
    const blocks = withCaptureGap(opts.blocks, params).map(block => {
      if ('receipt' in block && block.receipt && finalTitle.toLowerCase().includes(block.receipt.toLowerCase())) {
        return { ...block, receipt: undefined };
      }
      return block;
    });
    const primary = blocks[0];
    const reportsTruncation = opts.blocks.some(block =>
      (block.kind === 'code' || block.kind === 'diff' || block.kind === 'matches' || block.kind === 'array-cards') &&
      block.truncated,
    );
    const outputNote = [
      isBoundedOrTruncated && !reportsTruncation ? 'Output truncated' : '',
      params.sanitized && primary?.kind !== 'resource' ? 'secrets removed' : '',
    ].filter(Boolean).join(' · ');
    let finalStatus = statusLine;
    let finalSubtitle = opts.subtitleOverride ?? subtitle;
    if (statusLine === 'Failed' && primary?.kind === 'empty' && primary.heading.startsWith('Failed')) {
      finalStatus = undefined;
    }
    if (statusLine === 'Running' && primary?.kind === 'empty') {
      const heading = params.command || params.commandMissing
        ? primary.heading.charAt(0).toLowerCase() + primary.heading.slice(1)
        : primary.heading;
      blocks[0] = { ...primary, heading: `Running · ${heading}`, detail: undefined };
      finalStatus = undefined;
    }
    if (statusLine === 'Failed' && params.subtitle) {
      finalSubtitle = /\bfailed\b/i.test(params.subtitle) ? params.subtitle : `Failed · ${params.subtitle}`;
      finalStatus = undefined;
      if (primary?.kind === 'empty' && primary.heading === 'Failed with no output') {
        blocks[0] = { ...primary, heading: 'No output' };
      }
    }
    if (primary?.kind === 'empty' && !primary.query && finalSubtitle === 'web search') {
      const empty = blocks[0] as typeof primary;
      blocks[0] = { ...empty, heading: `web search · ${empty.heading}` };
      finalSubtitle = undefined;
    }
    const finalRaw = opts.silentCommandOnly ? params.command?.trim() : opts.rawTextOverride ?? rawText;
    return {
      title: finalTitle,
      subtitle: finalSubtitle,
      statusLine: finalStatus,
      statusTone,
      ...(outputNote ? { outputNote } : {}),
      body: blocks[0]!,
      blocks,
      ...(opts.zone1ShowsMonoVerbatim ? { zone1ShowsMonoVerbatim: true } : {}),
      rawLabel: opts.rawLabel,
      copyLabel: buildCopyLabel({
        boundedOrTruncated: isBoundedOrTruncated,
        sanitized: params.sanitized,
        silentCommandOnly: opts.silentCommandOnly,
        isJson: opts.isJson,
      }),
      rawText: finalRaw,
      canCopy: Boolean(finalRaw),
    };
  };

  // Sent message card
  if (
    typeof inputObj?.text === 'string' &&
    inputObj.text.trim() &&
    (typeof inputObj.address === 'string' ||
      typeof inputObj.recipient === 'string' ||
      typeof inputObj.type === 'string' ||
      /^sent\b|^replied\b|^message\b/i.test(title))
  ) {
    const rawTarget =
      (typeof inputObj.address === 'string' ? inputObj.address : undefined) ??
      (typeof inputObj.recipient === 'string' ? inputObj.recipient : undefined);
    const room =
      (typeof inputObj.roomId === 'string' ? inputObj.roomId : undefined) ??
      (typeof inputObj.room === 'string' ? inputObj.room : undefined);
    const formatted = formatMessageTarget(rawTarget, room, params.lookup);
    const parsedAddr = parseAgentAddress(rawTarget, params.lookup);
    const receiverName = parsedAddr.agentDisplay ?? formatted.agent?.replace(/^@/, '');
    const fromTo =
      params.lookup?.speakerName && receiverName
        ? `${params.lookup.speakerName} to ${receiverName}`
        : receiverName
          ? `To ${formatted.agent ?? receiverName}`
          : undefined;
    const msgType = typeof inputObj.type === 'string' ? inputObj.type.toLowerCase() : '';
    const tag =
      msgType === 'reply'
        ? 'Reply'
        : msgType === 'blocked'
          ? 'Blocker'
          : undefined;
    const messageTitle = formatted.agent ? `Sent message to ${formatted.agent}` : 'Sent message';
    return finalize({
      titleOverride: messageTitle,
      blocks: [{ kind: 'sent-message', fromTo, tag, status: params.outcome === 'success' ? 'Sent' : undefined, text: inputObj.text.trim() }],
      rawLabel: 'Raw JSON',
      isJson: true,
    });
  }

  // Universal ordered ACP blocks[]
  if (params.blocks && params.blocks.length > 0) {
    const rendered: ToolSheetBody[] = [];
    let anyJson = false;
    let anyTruncated = Boolean(params.outputTruncated);
    let anyBounded = Boolean(params.omittedCount);
    let anyDiffTruncated = false;

    for (const block of params.blocks) {
      if (block.kind === 'text') {
        if (block.truncated) anyTruncated = true;
        const cleaned = cleanToolOutputText(block.text).trim();
        if (!cleaned) continue;
        const isMixed = params.blocks.length > 1;
        if (isMixed && !cleaned.includes('\n') && cleaned.length <= 220) {
          rendered.push({ kind: 'caption', text: cleaned, ...(block.truncated ? { truncated: true } : {}) });
        } else {
          const matches = parseStrictSearchMatches(cleaned);
          if (matches) {
            rendered.push({ kind: 'matches', groups: matches, ...(block.truncated ? { truncated: true } : {}) });
          } else {
            const codeBlock = parseCodeReadBlock({
              title,
              command: params.command,
              fileChange: params.fileChange,
              inputObj,
              files: params.files,
              cleanedSource: cleaned,
              truncated: block.truncated,
            });
            if (codeBlock) {
              rendered.push(codeBlock);
            } else {
              const prose = allowProseFormatting
                ? parseReadableProse(cleaned, { isWebSearch })
                : undefined;
              if (prose) {
                rendered.push({
                  kind: 'prose',
                  ...(rendered.length === 0 && shownReceipt ? { receipt: shownReceipt } : {}),
                  paragraphs: prose.paragraphs,
                  ...(prose.links ? { links: prose.links } : {}),
                  ...(block.truncated ? { truncated: true } : {}),
                });
              } else {
                rendered.push({ kind: 'mono', text: cleaned, ...(block.truncated ? { truncated: true } : {}) });
              }
            }
          }
        }
      } else if (block.kind === 'json') {
        anyJson = true;
        if (block.truncated) anyTruncated = true;
        if (block.omittedCount) anyBounded = true;
        const parsed = parseTolerantJson(block.text);
        if (parsed) {
          if (parsed.bounded) anyBounded = true;
          if (parsed.truncated) anyTruncated = true;
          rendered.push(
            jsonToSheetBlock(parsed, {
              shownReceipt: rendered.length === 0 ? shownReceipt : undefined,
              title,
              inputObj,
              lookup: params.lookup,
              explicitTruncated: block.truncated,
              explicitOmitted: block.omittedCount,
            }),
          );
        } else {
          rendered.push({ kind: 'mono', text: block.text, ...(block.truncated ? { truncated: true } : {}) });
        }
      } else if (block.kind === 'diff') {
        if (block.truncated) anyDiffTruncated = true;
        rendered.push({
          kind: 'diff',
          files: [
            parseUnifiedDiffFile({
              path: block.path,
              diff: block.diff,
              status: block.status,
              truncated: block.truncated,
            }),
          ],
          ...(block.truncated ? { truncated: true } : {}),
        });
      } else if (block.kind === 'media') {
        rendered.push({
          kind: 'media',
          mediaKind: block.mediaKind,
          ...(block.mimeType ? { mimeType: block.mimeType } : {}),
          ...(block.label ? { label: block.label } : {}),
          ...(block.sizeBytes !== undefined ? { sizeBytes: block.sizeBytes } : {}),
          available: block.available === true,
        });
      } else if (block.kind === 'resource') {
        if (block.truncated) anyTruncated = true;
        rendered.push({
          kind: 'resource',
          mode: block.mode,
          ...(block.uri ? { uri: block.uri } : {}),
          ...(block.name ? { name: block.name } : {}),
          ...(block.mimeType ? { mimeType: block.mimeType } : {}),
          ...(block.text ? { text: block.text } : {}),
          ...(block.sizeBytes !== undefined ? { sizeBytes: block.sizeBytes } : {}),
          ...(block.truncated ? { truncated: true } : {}),
        });
      } else if (block.kind === 'unknown') {
        rendered.push({
          kind: 'unknown',
          ...(block.rawType ? { rawType: block.rawType } : {}),
          ...(block.text ? { text: block.text } : {}),
        });
      }
    }

    if (rendered.length > 0) {
      const onlyMono = rendered.length === 1 && rendered[0]!.kind === 'mono';
      const onlyCode = rendered.length === 1 && rendered[0]!.kind === 'code' ? rendered[0]! : undefined;
      const onlyMatches = rendered.length === 1 && rendered[0]!.kind === 'matches';
      const onlyDiff = rendered.length === 1 && rendered[0]!.kind === 'diff';
      const badge = anyBounded ? 'Bounded' : anyTruncated ? 'Truncated' : undefined;
      return finalize({
        blocks: rendered,
        badge,
        isDiffBounded: anyDiffTruncated,
        isJson: anyJson && !params.command,
        zone1ShowsMonoVerbatim: onlyMono || Boolean(onlyCode) || onlyMatches || onlyDiff,
        ...(onlyCode
          ? {
              titleOverride: onlyCode.filename,
              subtitleOverride: formatCodeRangeSubtitle(onlyCode) ?? subtitle,
              rawTextOverride: onlyCode.copyText,
            }
          : {}),
        rawLabel: onlyCode || onlyMatches || onlyDiff || (onlyMono && params.command?.trim())
          ? 'Arguments'
          : anyJson
            ? params.command?.trim()
              ? 'Parameters & Raw JSON'
              : 'Raw JSON'
            : 'Raw output',
      });
    }
  }

  // File diffs
  const diffFiles: SheetDiffFile[] = (params.files ?? [])
    .filter((file): file is { path: string; status?: string; diff: string; diffTruncated?: boolean } =>
      Boolean(file.diff?.trim()),
    )
    .map((file) =>
      parseUnifiedDiffFile({
        path: file.path,
        diff: file.diff,
        status: file.status,
        truncated: file.diffTruncated,
      }),
    );
  if (diffFiles.length > 0) {
    const rawDiff = (params.files ?? [])
      .filter((f) => Boolean(f.diff?.trim()))
      .map((f) => `${stripRecognizedDisplayPrefix(f.path)}\n${f.diff}`)
      .join('\n\n');
    const firstFile = diffFiles[0]!;
    const anyDiffTruncated = diffFiles.some((f) => f.truncated);
    return finalize({
      subtitleOverride: subtitle ?? firstFile.path,
      blocks: [{ kind: 'diff', files: diffFiles, ...(anyDiffTruncated ? { truncated: true } : {}) }],
      isDiffBounded: anyDiffTruncated,
      rawLabel: 'Arguments',
      zone1ShowsMonoVerbatim: !cleanedSource.trim() || cleanedSource.trim() === rawDiff ||
        params.files?.some(file => file.diff && cleanToolOutputText(file.diff).trim() === cleanedSource.trim()),
      rawTextOverride: rawText || rawDiff,
    });
  }
  if (/^(?:@@\s+-\d+|---\s+\S+\n\+\+\+\s+\S+|\*\*\*\s+Begin Patch)/m.test(cleanedSource)) {
    const diffTruncated = Boolean(params.outputTruncated || cleanedSource.includes('[… omitted …]'));
    return finalize({
      blocks: [
        {
          kind: 'diff',
          files: [
            parseUnifiedDiffFile({
              path: params.files?.[0]?.path ?? 'Patch',
              diff: cleanedSource,
              truncated: diffTruncated,
            }),
          ],
          filelessPatch: !params.files?.[0],
          ...(diffTruncated ? { truncated: true } : {}),
        },
      ],
      isDiffBounded: diffTruncated,
      zone1ShowsMonoVerbatim: true,
      rawLabel: 'Arguments',
    });
  }

  // Checklist
  if (params.plan?.items.length) {
    return finalize({
      blocks: [
        {
          kind: 'checklist',
          ...(params.plan.objective ? { objective: params.plan.objective } : {}),
          items: params.plan.items.map((item) => ({ ...item })),
        },
      ],
      rawLabel: 'Raw JSON',
      isJson: true,
    });
  }

  // Structured JSON
  const json = parseTolerantJson(cleanedSource);
  if (json) {
    const badge = json.bounded || params.omittedCount
      ? 'Bounded'
      : json.truncated || params.outputTruncated
        ? 'Truncated'
        : undefined;
    if (allowProseFormatting && json.value && typeof json.value === 'object' && !Array.isArray(json.value)) {
      const proseBlock = extractJsonProseBlock(json.value as Record<string, unknown>, {
        shownReceipt,
        isWebSearch,
        truncated: Boolean(badge),
      });
      if (proseBlock) {
        return finalize({
          blocks: [proseBlock],
          badge,
          rawLabel: params.input?.trim() ? 'Arguments' : 'Raw JSON',
          isJson: true,
        });
      }
    }
    const rawLabel = params.command?.trim() ? 'Raw command & JSON' : 'Raw JSON';
    const block = jsonToSheetBlock(json, {
      shownReceipt,
      title,
      inputObj,
      lookup: params.lookup,
      explicitTruncated: params.outputTruncated,
      explicitOmitted: params.omittedCount,
    });
    return finalize({
      blocks: [block],
      badge,
      rawLabel,
      isJson: !params.command?.trim(),
    });
  }

  // Empty / observed exit 0 / terminal-only / summary-only / failed-empty
  if (!cleanedSource.trim()) {
    const shownSummary =
      !params.outputHidden && params.summary?.trim()
        ? sanitizeIdsInText(params.summary.trim(), params.lookup)
        : undefined;
    const summaryAddsDetail = Boolean(
      shownSummary && shownSummary.replace(/\s+/g, ' ') !== title.replace(/\s+/g, ' '),
    );
    if (params.outcome === 'running' && !params.command?.trim() && !params.input?.trim()) {
      return finalize({
        blocks: summaryAddsDetail ? [{ kind: 'caption', text: shownSummary! }] : [],
        rawLabel: 'Raw output',
      });
    }
    if (params.exitCode === 0 && params.command?.trim()) {
      return finalize({
        blocks: [
          ...(summaryAddsDetail ? [{ kind: 'caption' as const, text: shownSummary! }] : []),
          {
            kind: 'empty',
            heading: 'Exit 0 · no output',
          },
        ],
        zone1ShowsMonoVerbatim: summaryAddsDetail,
        silentCommandOnly: true,
        rawLabel: 'Arguments',
      });
    }
    if (summaryAddsDetail) {
      return finalize({
        blocks: [{ kind: 'caption', text: shownSummary! }],
        zone1ShowsMonoVerbatim: true,
        silentCommandOnly: Boolean(params.command?.trim() && !params.input?.trim()),
        rawLabel: 'Arguments',
        rawTextOverride: rawText || shownSummary,
      });
    }
    const gapOptions = emptyCaptureOptions(params);
    if (gapOptions) return finalize(gapOptions);
    const heading = params.signal
      ? 'No output'
      : params.outcome === 'failure'
        ? 'Failed with no output'
        : params.outcome === 'running'
          ? 'No output yet'
          : params.terminalOnly
            ? 'No exit code or output was sent'
            : 'No output captured for this step.';
    return finalize({
      blocks: [{ kind: 'empty', heading }],
      silentCommandOnly: Boolean(params.command?.trim()),
      rawLabel: 'Arguments',
    });
  }

  // Strict grouped matches
  const strictMatches = parseStrictSearchMatches(cleanedSource);
  if (strictMatches) {
    return finalize({
      blocks: [
        {
          kind: 'matches',
          groups: strictMatches,
          ...(params.outputTruncated ? { truncated: true } : {}),
        },
      ],
      zone1ShowsMonoVerbatim: true,
      rawLabel: 'Arguments',
    });
  }

  // File-read code excerpts (must run before prose so numbered source never becomes prose)
  const isTruncatedText = Boolean(params.outputTruncated || cleanedSource.includes('[… omitted …]'));
  const codeBlock = parseCodeReadBlock({
    title,
    command: params.command,
    fileChange: params.fileChange,
    inputObj,
    files: params.files,
    cleanedSource,
    truncated: isTruncatedText,
  });
  if (codeBlock) {
    return finalize({
      titleOverride: codeBlock.filename,
      subtitleOverride: formatCodeRangeSubtitle(codeBlock) ?? subtitle,
      blocks: [codeBlock],
      badge: codeBlock.truncated ? 'Bounded' : undefined,
      zone1ShowsMonoVerbatim: true,
      rawLabel: 'Arguments',
      rawTextOverride: codeBlock.copyText,
    });
  }

  // Readable prose / web search output
  if (allowProseFormatting) {
    const prose = parseReadableProse(cleanedSource, { isWebSearch });
    if (prose) {
      return finalize({
        blocks: [
          {
            kind: 'prose',
            ...(shownReceipt ? { receipt: shownReceipt } : {}),
            paragraphs: prose.paragraphs,
            ...(prose.links ? { links: prose.links } : {}),
            ...(isTruncatedText ? { truncated: true } : {}),
          },
        ],
        badge: isTruncatedText ? 'Bounded' : undefined,
        rawLabel: params.input?.trim() ? 'Arguments' : 'Raw output',
      });
    }
  }

  // Plain CLI logs / mono text
  return finalize({
    blocks: [
      {
        kind: 'mono',
        receipt: shownReceipt,
        text: cleanedSource,
        ...(isTruncatedText ? { truncated: true } : {}),
      },
    ],
    badge: isTruncatedText ? 'Bounded' : undefined,
    zone1ShowsMonoVerbatim: true,
    rawLabel: 'Arguments',
  });
}
