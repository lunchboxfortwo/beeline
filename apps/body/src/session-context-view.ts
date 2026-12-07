import { textToolResult, TOOL_OUTPUT_CAP_BYTES } from './tool-output-budget.js';

const PAGE_SIZE = 12;
const PREVIEW_BYTES = 4_096;
const DETAIL_PREFIX = 'details:';
export const SESSION_DETAILS_BUDGET_BYTES = Math.floor(TOOL_OUTPUT_CAP_BYTES * 0.75);

export function fitsSessionTool(value: unknown, cap = TOOL_OUTPUT_CAP_BYTES): boolean {
  return Buffer.byteLength(JSON.stringify(textToolResult(JSON.stringify(value)))) <= cap;
}

export function detailRead(path: string, offset = 0) {
  return { facet: 'session', name: `${DETAIL_PREFIX}${path}`, ...(offset ? { cursor: { offset } } : {}) };
}

type DetailNotes = Record<string, {
  count?: number;
  counts?: Record<string, number>;
  read: ReturnType<typeof detailRead>;
}>;

function listPreview(values: unknown[], path: string, offset: number, cap: number): unknown[] {
  const items: unknown[] = [];
  for (const value of values.slice(offset, offset + PAGE_SIZE)) {
    const end = offset + items.length + 1;
    if (!fitsSessionTool({ items: [...items, value], count: values.length, offset, next: detailRead(path, end) }, cap)) break;
    items.push(value);
  }
  return items;
}

function preview(value: unknown, path: string, notes: DetailNotes, counts: Record<string, number>, offsets: Record<string, number>): unknown {
  if (Array.isArray(value)) {
    const offset = offsets[path] ?? 0;
    counts[path] = value.length;
    const items = listPreview(value, path, offset, PREVIEW_BYTES);
    const end = offset + items.length;
    if (end < value.length) notes[path] = { count: value.length, read: detailRead(path, end) };
    return items;
  }
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, preview(child, `${path}.${key}`, notes, counts, offsets)]));
}

export function boundedSessionDetails(essentials: object, context: Record<string, unknown>, offsets: Record<string, number>, budget: number): Record<string, unknown> {
  const sections = Object.entries(context).filter(([, value]) => value !== undefined).map(([key, value]) => {
    const notes: DetailNotes = {};
    const counts: Record<string, number> = {};
    return { key, value: preview(value, key, notes, counts, offsets), notes, counts };
  });
  // Reserve the links first so a large section cannot crowd out the way to read another.
  let more: DetailNotes = Object.fromEntries(sections.map(({ key, counts }) => [key, {
    read: detailRead(key),
    ...(Object.keys(counts).length ? { counts } : {}),
  }]));
  const result: Record<string, unknown> = { ...essentials };
  for (const { key, value, notes } of sections) {
    const { [key]: _omitted, ...remaining } = more;
    const next = { ...remaining, ...notes };
    if (fitsSessionTool({ ...result, [key]: value, more: next }, budget)) {
      result[key] = value;
      more = next;
    }
  }
  return Object.keys(more).length ? { ...result, more } : result;
}

export function readSessionDetail(context: Record<string, unknown>, name: string, offset: number): unknown {
  const path = name.slice(DETAIL_PREFIX.length);
  if (!/^[a-zA-Z0-9.]{1,200}$/.test(path)) throw new Error('Use a session detail name returned by read');
  let value: unknown = context;
  for (const key of path.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return { unavailable: path };
    value = (value as Record<string, unknown>)[key];
  }
  if (Array.isArray(value)) {
    const items = listPreview(value, path, offset, SESSION_DETAILS_BUDGET_BYTES);
    const oversized = !items.length && offset < value.length;
    const end = offset + (oversized ? 1 : items.length);
    return {
      items, count: value.length, offset,
      ...(oversized ? { readItem: detailRead(`${path}.${offset}`) } : {}),
      ...(end < value.length ? { next: detailRead(path, end) } : {}),
    };
  }
  if (!offset && fitsSessionTool({ value }, SESSION_DETAILS_BUDGET_BYTES)) return { value };
  if (typeof value === 'string') {
    const text = value.slice(offset, offset + 3_072);
    const end = offset + text.length;
    return { text, offset, count: value.length, ...(end < value.length ? { next: detailRead(path, end) } : {}) };
  }
  if (value && typeof value === 'object') {
    return { fields: Object.keys(value), readField: detailRead(`${path}.<field>`) };
  }
  return { value };
}
