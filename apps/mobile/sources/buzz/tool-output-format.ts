import { unwrapMcpOutputObject } from './tool-call-classify';
import type { ActivityResultBlock } from '@beeline/api-contract/phone';
import {
  formatMessageTarget,
  humanizeAppName,
  parseAgentAddress,
  sanitizeIdsInText,
  type ToolIdentityLookup,
} from './tool-identity-lookup';
import { stripRecognizedDisplayPrefix } from './tool-display-paths';
import { parsePatchFiles } from './tool-output-patch';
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
  queryChips,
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

export type SheetBadge = {
  label: string;
  tone?: 'danger' | 'accent' | 'muted';
};

export type ToolSheetBody =
  | { kind: 'secret'; notice: string }
  | {
      kind: 'sent-message';
      fromTo?: string;
      tag?: string;
      text: string;
    }
  | SheetCodeBlock
  | {
      kind: 'diff';
      files: SheetDiffFile[];
      truncated?: boolean;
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
      chips?: string[];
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
  badge?: 'Bounded' | 'Truncated';
  badges: SheetBadge[];
  /** Primary Zone 1 block (alias of `blocks[0]`) for single-block consumers/tests. */
  body: ToolSheetBody;
  /** Ordered Zone 1 universal ACP result blocks. */
  blocks: ToolSheetBody[];
  /** Auto-expand Zone 2 invocation block (e.g. silent observed exit-0 commands). */
  autoExpandZone2?: boolean;
  /** Keep raw output out of the disclosure when the sheet already shows it. */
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
      return { kind: 'empty', heading: 'No items returned', chips: queryChips(opts.inputObj) };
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
        chips: queryChips(opts.inputObj),
      };
    }
    if (
      visibleEntries.length === 1 &&
      Array.isArray(visibleEntries[0]![1]) &&
      (visibleEntries[0]![1] as unknown[]).length === 0
    ) {
      const key = visibleEntries[0]![0];
      const noun = humanizeFieldKey(key).toLowerCase();
      const chips = queryChips(opts.inputObj);
      return {
        kind: 'empty',
        heading: key === 'tools' ? 'No matching tools returned' : `No ${noun} returned`,
        ...(chips ? { detail: 'Looked up:', chips } : {}),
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
    const rows: SheetKvRow[] = visibleEntries.map(([key, value]) => {
      const formatted = formatScalarValue(value, opts.lookup);
      return {
        key: humanizeFieldKey(key),
        value: formatted.text,
        ...(formatted.mono ? { mono: true } : {}),
        ...(formatted.muted ? { muted: true } : {}),
        ...(formatted.text.length > 42 ? { stacked: true } : {}),
      };
    });
    return {
      kind: 'kv-card',
      receipt: opts.shownReceipt,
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
  if (opts.sanitized && opts.boundedOrTruncated) return 'Copy sanitized excerpt';
  if (opts.sanitized) return 'Copy sanitized';
  if (opts.boundedOrTruncated) return 'Copy excerpt';
  if (opts.isJson) return 'Copy JSON';
  return 'Copy raw';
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
  const cleanedSource = rawSource ? cleanToolOutputText(rawSource) : '';
  const shownReceipt =
    !params.outputHidden && params.receipt?.trim()
      ? sanitizeIdsInText(params.receipt.trim(), params.lookup)
      : undefined;

  let title = params.title;
  let subtitle = params.subtitle;
  const appName = humanizeAppName(typeof inputObj?.app === 'string' ? inputObj.app : undefined);
  const appRaw = typeof inputObj?.app === 'string' ? inputObj.app : undefined;
  const subTool = typeof inputObj?.tool === 'string' ? inputObj.tool : undefined;
  if (appName && !subTool && /tools$/i.test(title)) {
    title = typeof inputObj?.query === 'string' ? `Searched ${appName} tools` : `Listed ${appName} tools`;
    if (!subtitle) {
      const verdict = params.outcome && {
        failure: 'Failed', running: 'Running', success: 'Succeeded',
      }[params.outcome];
      subtitle = [appRaw, verdict].filter(Boolean).join(' · ');
    }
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
  } else if (isWebSearch && !subtitle) {
    subtitle = 'web search';
  }
  const isCodeSearch = params.searchScope === 'code' ||
    /^(?:grep|glob)\b/i.test(title) ||
    typeof inputObj?.pattern === 'string' || typeof inputObj?.glob === 'string';
  const isGrantedCommand = /^(?:granted command|(?:mcp\.[\w-]+\.)?run_granted_command)$/i.test(title);
  const allowProseFormatting =
    !isCodeSearch && !params.command?.trim() &&
    params.outcome !== 'failure' &&
    !params.signal &&
    !(typeof params.exitCode === 'number' && params.exitCode !== 0);

  const badges: SheetBadge[] = [];
  let statusLine: string | undefined;
  let statusTone: 'danger' | 'muted' = 'muted';

  if (params.signal) {
    statusTone = 'danger';
    badges.push({ label: `Signalled · ${params.signal}`, tone: 'danger' });
  } else if (typeof params.exitCode === 'number' && params.exitCode !== 0) {
    statusLine = 'Failed';
    statusTone = 'danger';
    badges.push({ label: `Exit (${params.exitCode})`, tone: 'danger' });
  } else if (params.outcome === 'failure') {
    statusLine = 'Failed';
    statusTone = 'danger';
  } else if (params.outcome === 'running') {
    statusLine = 'Running';
  } else if (params.exitCode === 0 && !cleanedSource.trim() && !params.blocks?.length) {
    statusLine = 'Exited (0) · no output';
  } else if (params.terminalOnly) {
    statusLine = 'Completed · terminal handle only';
  } else {
    statusLine = 'Completed';
  }

  if (params.outputHidden) {
    const secretBlock: ToolSheetBody = {
      kind: 'secret',
      notice: params.detail || 'Output hidden: contains a secret.',
    };
    return {
      title,
      subtitle,
      statusLine,
      statusTone,
      badges,
      body: secretBlock,
      blocks: [secretBlock],
      rawLabel: 'Raw output',
      copyLabel: 'Copy raw',
      canCopy: false,
    };
  }

  const rawText = cleanedSource.trim() || undefined;

  const finalize = (opts: {
    blocks: ToolSheetBody[];
    badge?: 'Bounded' | 'Truncated';
    rawLabel: string;
    rawTextOverride?: string;
    autoExpandZone2?: boolean;
    zone1ShowsMonoVerbatim?: boolean;
    silentCommandOnly?: boolean;
    isJson?: boolean;
    isDiffBounded?: boolean;
    titleOverride?: string;
    subtitleOverride?: string;
  }): ToolSheetPresentation => {
    const finalBadges = [...badges];
    const isBoundedOrTruncated = Boolean(
      opts.badge || params.outputTruncated || opts.isDiffBounded || params.omittedCount,
    );
    const derivedBadge: 'Bounded' | 'Truncated' | undefined =
      opts.badge ?? (params.outputTruncated || opts.isDiffBounded ? 'Bounded' : undefined);
    if (opts.isDiffBounded) {
      finalBadges.push({ label: 'Bounded diff', tone: 'accent' });
    } else if (derivedBadge) {
      finalBadges.push({ label: derivedBadge, tone: 'accent' });
    }
    if (params.sanitized) {
      finalBadges.push({ label: 'Sanitized', tone: 'muted' });
    }
    const finalRaw = opts.silentCommandOnly ? params.command?.trim() : opts.rawTextOverride ?? rawText;
    opts.blocks = withCaptureGap(opts.blocks, params);
    return {
      title: opts.titleOverride ?? title,
      subtitle: opts.subtitleOverride ?? subtitle,
      statusLine,
      statusTone,
      ...(derivedBadge ? { badge: derivedBadge } : {}),
      badges: finalBadges,
      body: opts.blocks[0]!,
      blocks: opts.blocks,
      ...(opts.autoExpandZone2 ? { autoExpandZone2: true } : {}),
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
        ? `${params.lookup.speakerName} → ${receiverName}`
        : receiverName
          ? `To ${formatted.agent ?? receiverName}`
          : undefined;
    const msgType = typeof inputObj.type === 'string' ? inputObj.type.toLowerCase() : '';
    const tag = msgType === 'reply' ? 'Reply' : msgType === 'blocked' ? 'Blocker' : undefined;
    const result = unwrapMcpOutputObject(cleanedSource);
    const sent = params.outcome !== 'failure' &&
      (result?.stored === true || result?.published === true || result?.queued === true);
    const messageTitle = formatted.agent
      ? `${sent ? 'Sent message' : 'Message'} to ${formatted.agent}`
      : sent ? 'Sent message' : 'Message';
    const resultReceipt = typeof result?.receipt === 'string' && result.receipt.trim()
      ? sanitizeIdsInText(result.receipt.trim(), params.lookup)
      : undefined;
    const statusTail = shownReceipt ?? resultReceipt ??
      (params.outcome === 'failure' ? 'Failed' : result?.queued === true ? 'Queued' : sent ? 'Sent' : undefined);
    const messageSub = [formatted.place, statusTail].filter(Boolean).join(' · ');
    return finalize({
      titleOverride: messageTitle,
      subtitleOverride: subtitle ?? (messageSub || undefined),
      blocks: [{ kind: 'sent-message', fromTo, tag, text: inputObj.text.trim() }],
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
        if (isMixed && !isCodeSearch && !cleaned.includes('\n') && cleaned.length <= 220) {
          rendered.push({ kind: 'caption', text: cleaned, ...(block.truncated ? { truncated: true } : {}) });
        } else {
          const matches = parseStrictSearchMatches(cleaned, isCodeSearch);
          if (matches) {
            rendered.push({ kind: 'matches', groups: matches, ...(block.truncated ? { truncated: true } : {}) });
          } else {
            const codeBlock = isCodeSearch ? undefined : parseCodeReadBlock({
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
      const badge = anyBounded ? 'Bounded' : anyTruncated ? 'Truncated' : undefined;
      return finalize({
        blocks: rendered,
        badge,
        isDiffBounded: anyDiffTruncated,
        isJson: anyJson && !params.command,
        zone1ShowsMonoVerbatim: onlyMono || Boolean(onlyCode) || (isGrantedCommand && rendered[0]?.kind === 'prose'),
        ...(onlyCode
          ? {
              titleOverride: onlyCode.filename,
              subtitleOverride: formatCodeRangeSubtitle(onlyCode) ?? subtitle,
              rawTextOverride: onlyCode.copyText,
            }
          : {}),
        rawLabel: onlyCode
          ? 'Arguments'
          : anyJson
            ? params.command?.trim()
              ? 'Parameters & Raw JSON'
              : 'Raw JSON'
            : params.command?.trim()
              ? 'Invocation'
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
      rawLabel: 'Raw patch',
      rawTextOverride: rawText || rawDiff,
    });
  }
  if (/^(?:diff --git |@@\s+-\d+|---\s+\S+\n\+\+\+\s+\S+|\*\*\*\s+Begin Patch)/m.test(cleanedSource)) {
    const diffTruncated = Boolean(params.outputTruncated || cleanedSource.includes('[… omitted …]'));
    return finalize({
      blocks: [
        {
          kind: 'diff',
          files: parsePatchFiles(cleanedSource, params.files?.[0]?.path ?? 'Patch', diffTruncated),
          ...(diffTruncated ? { truncated: true } : {}),
        },
      ],
      isDiffBounded: diffTruncated,
      rawLabel: 'Raw patch',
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
          rawLabel: params.input?.trim() ? 'Arguments & raw' : 'Raw JSON',
          isJson: true,
        });
      }
    }
    const rawLabel = params.command?.trim() ? 'Raw command & JSON' : 'Raw JSON';
    const block = jsonToSheetBlock(json, {
      shownReceipt,
      inputObj,
      lookup: params.lookup,
      explicitTruncated: params.outputTruncated,
      explicitOmitted: params.omittedCount,
    });
    return finalize({
      blocks: [block],
      badge,
      rawLabel,
      isJson: true,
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
    if (params.outcome === 'running' && !params.command?.trim()) {
      return finalize({
        blocks: summaryAddsDetail ? [{ kind: 'caption', text: shownSummary! }] : [],
        rawLabel: params.input?.trim() ? 'Raw arguments' : 'Raw output',
      });
    }
    if (params.exitCode === 0 && params.command?.trim()) {
      return finalize({
        blocks: [
          ...(summaryAddsDetail ? [{ kind: 'caption' as const, text: shownSummary! }] : []),
          {
            kind: 'empty',
            heading: 'Exited (0) · no output',
            detail: 'Observed exit 0, empty stdout/stderr',
          },
        ],
        autoExpandZone2: true,
        zone1ShowsMonoVerbatim: summaryAddsDetail,
        silentCommandOnly: true,
        rawLabel: 'Command',
      });
    }
    if (summaryAddsDetail) {
      return finalize({
        blocks: [{ kind: 'caption', text: shownSummary! }],
        autoExpandZone2: Boolean(params.command?.trim() || params.input?.trim()),
        zone1ShowsMonoVerbatim: true,
        silentCommandOnly: Boolean(params.command?.trim() && !params.input?.trim()),
        rawLabel: params.command?.trim() ? 'Command' : 'Raw arguments',
        rawTextOverride: rawText || shownSummary,
      });
    }
    const gapOptions = emptyCaptureOptions(params);
    if (gapOptions) return finalize(gapOptions);
    const heading = params.signal
      ? `Signalled · ${params.signal}`
      : statusTone === 'danger'
        ? 'Failed with no output'
        : 'Completed';
    const detail = params.terminalOnly
      ? 'Adapter reported completion without an exit code or captured text.'
      : statusTone === 'danger' ? undefined : 'No output captured for this step.';
    return finalize({
      blocks: [{ kind: 'empty', heading, ...(detail ? { detail } : {}) }],
      autoExpandZone2: Boolean(params.command?.trim() || params.input?.trim()),
      silentCommandOnly: Boolean(params.command?.trim() && !params.input?.trim()),
      rawLabel: params.command?.trim() ? 'Command' : 'Raw arguments',
    });
  }

  // Strict grouped matches
  const strictMatches = parseStrictSearchMatches(cleanedSource, isCodeSearch);
  if (strictMatches) {
    return finalize({
      blocks: [
        {
          kind: 'matches',
          groups: strictMatches,
          ...(params.outputTruncated ? { truncated: true } : {}),
        },
      ],
      rawLabel: params.command?.trim() ? 'Invocation & raw matches' : 'Raw matches',
    });
  }

  // File-read code excerpts (must run before prose so numbered source never becomes prose)
  const isTruncatedText = Boolean(params.outputTruncated || cleanedSource.includes('[… omitted …]'));
  const codeBlock = isCodeSearch ? undefined : parseCodeReadBlock({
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
        zone1ShowsMonoVerbatim: isGrantedCommand,
        rawLabel: params.input?.trim() && !isGrantedCommand ? 'Arguments & raw' : 'Raw output',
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
    rawLabel: params.command?.trim() ? 'Invocation' : 'Arguments',
  });
}
