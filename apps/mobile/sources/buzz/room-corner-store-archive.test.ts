import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CornerListItem, CornerListView } from '@beeline/api-contract/phone';

vi.mock('@/sync/transport/phone-live-events', () => ({ subscribePhoneLiveEvents: () => () => undefined }));
vi.mock('@/sync/client-reset', () => ({ subscribeClientReset: () => () => undefined }));

const store = await import('./room-corner-store');
const { cornerHeaderItem } = await import('./corner-display-state');

const ROOM = 'room-1';

function row(id: string, state: CornerListItem['state'] = 'idle'): CornerListItem {
  return {
    corner: { id, name: id },
    state,
    lifecycle: { lifecycle: 'unknown', checks: 'unknown' },
  } as unknown as CornerListItem;
}

function view(corners: CornerListItem[]): CornerListView {
  return { corners } as unknown as CornerListView;
}

function summaryOf(ids: string[]) {
  return { room: { id: ROOM }, cornerCount: ids.length,
    openCorners: ids.map((id) => ({ id, name: id, state: 'idle' })) } as never;
}

describe('open rows after a thread is archived elsewhere', () => {
  beforeEach(() => store.resetRoomCornerStore());

  it('asks for a fresh read when a newer summary drops a held open row', () => {
    store.applyCornerListRead(ROOM, view([row('a', 'review'), row('b')]), store.cornerReadMark(ROOM));
    expect(store.getRoomCorners(ROOM).wantsRead).toBe(false);
    // The Room list read started after the rows: the archived thread `a` is gone.
    store.applyChatListCorners([summaryOf(['b'])], store.cornerStoreClock());
    expect(store.getRoomCorners(ROOM).wantsRead).toBe(true);
    expect(store.getRoomCorners(ROOM).summary?.cornerCount).toBe(1);
  });

  it('leaves rows alone when a newer summary agrees with them', () => {
    store.applyCornerListRead(ROOM, view([row('a', 'review'), row('b')]), store.cornerReadMark(ROOM));
    store.applyChatListCorners([summaryOf(['a', 'b'])], store.cornerStoreClock());
    expect(store.getRoomCorners(ROOM).wantsRead).toBe(false);
  });

  it('refills later pages when a thread archived there leaves the first page unchanged', () => {
    const firstPage = { ...view([row('a'), row('b')]), nextOpen: 'page-2' } as CornerListView;
    store.applyCornerListRead(ROOM, firstPage, store.cornerReadMark(ROOM));
    store.applyOpenCornerPage(ROOM, [row('c', 'review'), row('d')], undefined, store.cornerReadMark(ROOM));
    store.applyChatListCorners([summaryOf(['a', 'b', 'c', 'd'])], store.cornerStoreClock());
    expect(store.getRoomCorners(ROOM).wantsRead).toBe(false);

    // `c` is archived; the newer summary counts three open threads.
    store.applyChatListCorners([{ ...summaryOf(['a', 'b', 'd']) }], store.cornerStoreClock());
    const marked = store.getRoomCorners(ROOM);
    expect(marked.wantsRead).toBe(true);
    expect(marked.openMoreStale).toBe(true);

    // The reader's first-page read comes back unchanged and keeps the later page stale ...
    store.applyCornerListRead(ROOM, firstPage, store.cornerReadMark(ROOM));
    expect(store.getRoomCorners(ROOM).openMoreStale).toBe(true);
    // ... so it refills the later pages, which drops `c`.
    store.applyOpenCornerPage(ROOM, [row('d')], undefined, store.cornerReadMark(ROOM), true);
    const after = store.getRoomCorners(ROOM);
    expect(store.roomOpenCornerRows(after).map((item) => item.corner.id)).toEqual(['a', 'b', 'd']);
    expect(after.openMoreStale).toBe(false);
  });

  it('keeps later pages stale when a page read started before the summary lands after it', () => {
    const firstPage = { ...view([row('a'), row('b')]), nextOpen: 'page-2' } as CornerListView;
    store.applyCornerListRead(ROOM, firstPage, store.cornerReadMark(ROOM));
    store.applyOpenCornerPage(ROOM, [row('c', 'review'), row('d')], undefined, store.cornerReadMark(ROOM));
    store.applyChatListCorners([summaryOf(['a', 'b', 'c', 'd'])], store.cornerStoreClock());

    // A later-page refresh starts while `c` is still open ...
    const inFlight = store.cornerReadMark(ROOM);
    // ... `c` is archived and the newer summary lands ...
    store.applyChatListCorners([summaryOf(['a', 'b', 'd'])], store.cornerStoreClock());
    // ... then the old page answer arrives with `c` still in it.
    store.applyOpenCornerPage(ROOM, [row('c', 'review'), row('d')], undefined, inFlight, true);
    expect(store.getRoomCorners(ROOM).openMoreStale).toBe(true);

    // The refresh the stale mark asks for drops `c`.
    store.applyOpenCornerPage(ROOM, [row('d')], undefined, store.cornerReadMark(ROOM), true);
    const after = store.getRoomCorners(ROOM);
    expect(store.roomOpenCornerRows(after).map((item) => item.corner.id)).toEqual(['a', 'b', 'd']);
    expect(after.openMoreStale).toBe(false);
  });

  it('marks a partly loaded list stale when the open count drops', () => {
    store.applyCornerListRead(ROOM, { ...view([row('a'), row('b')]), nextOpen: 'page-2' } as CornerListView,
      store.cornerReadMark(ROOM));
    store.applyChatListCorners([{ ...summaryOf(['a', 'b']), cornerCount: 5 }], store.cornerStoreClock());
    store.applyChatListCorners([{ ...summaryOf(['a', 'b']), cornerCount: 4 }], store.cornerStoreClock());
    expect(store.getRoomCorners(ROOM).wantsRead).toBe(true);
  });

  it('ignores a summary older than the held rows', () => {
    const before = store.cornerStoreClock();
    store.applyCornerListRead(ROOM, view([row('a', 'review'), row('b')]), store.cornerReadMark(ROOM));
    store.applyChatListCorners([summaryOf(['b'])], before);
    expect(store.getRoomCorners(ROOM).wantsRead).toBe(false);
  });
});

describe('corner header state', () => {
  it('shows archived when the server says archived, even over a stale review row', () => {
    expect(cornerHeaderItem(row('a', 'review'), true)?.state).toBe('archived');
  });

  it('keeps review for a thread that is not archived', () => {
    expect(cornerHeaderItem(row('a', 'review'), false)?.state).toBe('review');
  });

  it('shows archived with no row yet', () => {
    expect(cornerHeaderItem(undefined, true)?.state).toBe('archived');
    expect(cornerHeaderItem(undefined, false)).toBeUndefined();
  });
});
