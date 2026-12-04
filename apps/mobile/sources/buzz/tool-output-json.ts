import type { ToolIdentityLookup } from './tool-identity-lookup';
import type { SheetKvRow, ToolSheetBody } from './tool-output-format';
import {
  formatProseLinkLabel,
  formatScalarValue,
  humanizeFieldKey,
  parseReadableProse,
  summarizeCardItem,
  type ParsedJsonResult,
  type SheetProseLink,
} from './tool-output-parsers';

export function jsonToSheetBlock(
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

export function extractJsonProseBlock(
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
