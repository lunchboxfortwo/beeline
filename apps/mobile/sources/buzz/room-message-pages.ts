import type { RoomViewMessage } from '@beeline/api-contract/phone';
import { sameElementRefs } from './use-stable';
import { IdentitySelection } from './identity-records';
import { prune, records, type RoomRecords } from './room-records';

export const readAt = new WeakMap<RoomViewMessage, number>();
const identityRows = new WeakMap<RoomViewMessage, { scope: string; version: number; row: RoomViewMessage }>();

function selectRow(room: RoomRecords, row: RoomViewMessage, version: number) {
  const record = room.messages.get(row.id) ?? row;
  const cached = identityRows.get(record);
  if (cached?.scope === room.scope && cached.version === version) return cached.row;
  const result = new IdentitySelection(room.scope, readAt.get(record) ?? 0).message(record);
  identityRows.set(record, { scope: room.scope, version, row: result });
  return result;
}

export function offerPages(
  key: string, viewKey: string, groups: readonly (readonly RoomViewMessage[])[], version: number,
  accept: (room: RoomRecords, row: RoomViewMessage, shared: boolean) => boolean,
): boolean {
  const room = records(key);
  const previous = room.views.get(viewKey) ?? [];
  let changed = false;
  const pages = groups.map(rows => {
    const existing = previous.find(page => page.rows === rows);
    if (existing) return existing;
    const index = new Map<string, number>();
    rows.forEach((row, position) => {
      index.set(row.id, position);
      if (room.seenRows.has(row) && room.messages.has(row.id)) return;
      room.seenRows.add(row);
      if (accept(room, row, false)) changed = true;
    });
    return { rows, index, dirty: new Set<number>(), selected: undefined as RoomViewMessage[] | undefined };
  });
  room.views.set(viewKey, pages);
  for (const [group, page] of pages.entries()) {
    if (previous.includes(page)) continue;
    selectPage(room, viewKey, page.rows, version);
    const prior = previous[group]?.selected;
    if (prior && sameElementRefs(prior, page.selected!)) page.selected = prior;
  }
  for (const page of previous) if (!pages.includes(page)) prune(room, page.index.keys());
  return changed;
}

export function selectPage(room: RoomRecords | undefined, viewKey: string, rows: readonly RoomViewMessage[], version: number, group?: number) {
  if (!room) return rows;
  const page = room.views.get(viewKey)?.find(page => page.rows === rows);
  if (!page) {
    const next = rows.map(row => selectRow(room, row, version));
    const prior = group === undefined ? undefined : room.views.get(viewKey)?.[group]?.selected;
    return prior && sameElementRefs(prior, next) ? prior : next;
  }
  if (!page.selected || page.identityVersion !== version) {
    page.selected = rows.map(row => selectRow(room, row, version));
    page.identityVersion = version;
  } else if (page.dirty.size) {
    const next = page.selected.slice();
    for (const index of page.dirty) next[index] = selectRow(room, rows[index]!, version);
    page.selected = next;
  }
  page.dirty.clear();
  return page.selected;
}

export type RoomPageEdits = (rows: ReadonlyMap<string, RoomViewMessage>) => (() => void) | undefined;

/** Apply a committed content edit before the window reads its next snapshot. */
export function applyPageEdits(room: RoomRecords, viewKey: string, apply: RoomPageEdits) {
  const pages = room.views.get(viewKey);
  if (!pages) return;
  const changes = new Map<string, RoomViewMessage>();
  for (const page of pages) {
    if (!page.selected || page.identityVersion === undefined) return;
    for (const index of page.dirty) {
      const row = selectRow(room, page.rows[index]!, page.identityVersion);
      changes.set(row.id, row);
    }
  }
  if (!changes.size) return;
  const publish = apply(changes);
  if (!publish) return;
  for (const page of pages) {
    for (const index of page.dirty) page.selected![index] = changes.get(page.rows[index]!.id)!;
    page.dirty.clear();
  }
  publish();
}
