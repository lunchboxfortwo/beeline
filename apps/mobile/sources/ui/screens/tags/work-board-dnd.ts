import type { WorkItemView } from '@beeline/api-contract/phone';

export type DropSectionKey = 'progress' | 'backlog' | 'done';
export type DropWorkState = 'in-progress' | 'backlog' | 'done';

/** A box in window coordinates. */
export type Rect = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
export type Point = { readonly x: number; readonly y: number };
export type SectionBounds = { readonly y: number; readonly height: number };

export const DROP_SECTIONS = ['progress', 'backlog', 'done'] as const;

const SECTION_STATE: Record<DropSectionKey, DropWorkState> = {
  progress: 'in-progress',
  backlog: 'backlog',
  done: 'done',
};

export const SECTION_TITLE: Record<DropSectionKey, string> = {
  progress: 'In progress',
  backlog: 'Backlog',
  done: 'Done',
};

export function sectionTargetState(section: DropSectionKey): DropWorkState {
  return SECTION_STATE[section];
}

export function itemColumnKey(item: Pick<WorkItemView, 'state'>): DropSectionKey {
  if (item.state === 'backlog') return 'backlog';
  if (item.state === 'done') return 'done';
  return 'progress';
}

export function canDragWorkItem(
  item: Pick<WorkItemView, 'roomArchived'>,
  hasMove: boolean,
): boolean {
  return hasMove && item.roomArchived !== true;
}

export function shouldMoveWorkItem(
  item: Pick<WorkItemView, 'state' | 'roomArchived'>,
  target: DropSectionKey,
): boolean {
  if (item.roomArchived === true) return false;
  return itemColumnKey(item) !== target;
}

/** A touch must rest this long before the row lifts; moving first scrolls instead. */
export const DRAG_HOLD_MS = 320;
/** A mouse lifts the row after this much movement. */
export const DRAG_MOUSE_SLOP_PX = 4;
/** On touch the lifted copy floats this far above the finger, so the finger never hides it. */
export const DRAG_TOUCH_LIFT_GAP_PX = 12;
export const DRAG_SCROLL_EDGE_PX = 72;
export const DRAG_SCROLL_STEP_PX = 24;
/** The pinned section name (44) plus its drop slot (44 and an 8 gap). */
export const PINNED_HEAD_PX = 96;

export type DragSource = 'touch' | 'mouse' | 'keyboard';

export type DragState =
  | { readonly phase: 'idle' }
  | {
      readonly phase: 'dragging';
      readonly id: string;
      readonly from: DropSectionKey;
      /** The section under the card (or chosen with the keyboard); may be `from`. */
      readonly over: DropSectionKey | null;
      readonly source: DragSource;
    };

export type DragEvent =
  | { readonly type: 'pick'; readonly id: string; readonly from: DropSectionKey; readonly source: DragSource }
  | { readonly type: 'over'; readonly section: DropSectionKey | null }
  | { readonly type: 'step'; readonly delta: 1 | -1 }
  | { readonly type: 'end' };

export const IDLE: DragState = { phase: 'idle' };

/** The drag state machine shared by touch, mouse and keyboard. Drop and cancel both end at idle. */
export function dragReducer(state: DragState, event: DragEvent): DragState {
  switch (event.type) {
    case 'pick':
      return state.phase === 'idle'
        ? {
            phase: 'dragging',
            id: event.id,
            from: event.from,
            over: event.source === 'keyboard' ? event.from : null,
            source: event.source,
          }
        : state;
    case 'over':
      return state.phase === 'dragging' && state.over !== event.section
        ? { ...state, over: event.section }
        : state;
    case 'step': {
      if (state.phase !== 'dragging') return state;
      const at = DROP_SECTIONS.indexOf(state.over ?? state.from);
      const next = DROP_SECTIONS[Math.min(DROP_SECTIONS.length - 1, Math.max(0, at + event.delta))]!;
      return next === state.over ? state : { ...state, over: next };
    }
    case 'end':
      return IDLE;
  }
}

/** The section a drop would move the task to: never its own section, never outside one. */
export function dropTarget(state: DragState): DropSectionKey | null {
  if (state.phase !== 'dragging' || !state.over || state.over === state.from) return null;
  return state.over;
}

function inside(rect: Rect | undefined | null, point: Point): boolean {
  return Boolean(
    rect &&
      point.x >= rect.x &&
      point.x <= rect.x + rect.width &&
      point.y >= rect.y &&
      point.y <= rect.y + rect.height,
  );
}

/**
 * The section under a window point. Only what the list shows counts, so a point outside the
 * visible list is over nothing. Desktop columns span the whole list height, so there only the
 * column's horizontal band matters.
 */
export function hitSection(
  sections: Partial<Record<DropSectionKey, Rect>>,
  viewport: Rect | null,
  point: Point,
  columns: boolean,
): DropSectionKey | null {
  if (!viewport || !inside(viewport, point)) return null;
  for (const key of DROP_SECTIONS) {
    const box = sections[key];
    if (!box) continue;
    if (columns ? point.x >= box.x && point.x <= box.x + box.width : inside(box, point)) return key;
  }
  return null;
}

/**
 * The target's name and slot pin to the top of the visible list once its own name has scrolled
 * above it, for as long as the section still fills the pinned space.
 */
export function shouldPinSlot(
  head: Rect | undefined,
  section: Rect | undefined,
  viewport: Rect | null,
  pinnedHeight = PINNED_HEAD_PX,
): boolean {
  if (!head || !section || !viewport) return false;
  return head.y < viewport.y && section.y + section.height > viewport.y + pinnedHeight;
}

/** Where the pointer holds the lifted copy: the grab point for a mouse, above the finger for touch. */
export function grabOffset(source: DragSource, point: Point, row: Rect): Point {
  return {
    x: point.x - row.x,
    y: source === 'touch' ? row.height + DRAG_TOUCH_LIFT_GAP_PX : point.y - row.y,
  };
}

/** The board's own order (apps/server/src/work-board.ts): live before idle, newest change first. */
export function compareBoardOrder(
  a: Pick<WorkItemView, 'idle' | 'updatedAt' | 'id'>,
  b: Pick<WorkItemView, 'idle' | 'updatedAt' | 'id'>,
): number {
  return (
    Number(Boolean(a.idle)) - Number(Boolean(b.idle)) ||
    b.updatedAt - a.updatedAt ||
    a.id.localeCompare(b.id)
  );
}

/** How many of a section's rows a moved task will be listed after (0: right under the name). */
export function landingIndex(
  list: readonly Pick<WorkItemView, 'idle' | 'updatedAt' | 'id'>[],
  item: Pick<WorkItemView, 'idle' | 'id'>,
  nowSeconds: number,
): number {
  const moved = { idle: item.idle, id: item.id, updatedAt: nowSeconds };
  return list.filter((row) => row.id !== item.id && compareBoardOrder(row, moved) < 0).length;
}

export type PendingMove = { readonly to: DropWorkState; readonly at: number; readonly settled: boolean };

/**
 * Shows dropped tasks in their new section until the board confirms the move. The server lists a
 * changed task as just updated, so it is placed the same way here. Needs you asks keep their place.
 */
export function applyPendingMoves(
  items: readonly WorkItemView[],
  pending: Readonly<Record<string, PendingMove>>,
): WorkItemView[] {
  if (!Object.keys(pending).length) return items as WorkItemView[];
  const asks = items.filter((item) => item.ask);
  const rest = items
    .filter((item) => !item.ask)
    .map((item) => {
      const move = pending[item.id];
      return move ? { ...item, state: move.to, updatedAt: Math.max(item.updatedAt, move.at) } : item;
    });
  return [...asks, ...rest.sort(compareBoardOrder)];
}

/** Drops pending moves the board now shows, and settled ones once a newer board arrives. */
export function prunePendingMoves(
  items: readonly Pick<WorkItemView, 'id' | 'state'>[],
  pending: Readonly<Record<string, PendingMove>>,
  boardChanged: boolean,
): Record<string, PendingMove> {
  const next: Record<string, PendingMove> = {};
  for (const [id, move] of Object.entries(pending)) {
    const item = items.find((entry) => entry.id === id);
    if (!item) continue;
    if (itemColumnKey(item) === itemColumnKey({ state: move.to })) continue;
    if (boardChanged && move.settled) continue;
    next[id] = move;
  }
  return next;
}

/** Compute vertical scroll delta when a dragged touch approaches the top or bottom viewport edge. */
export function edgeAutoScrollDelta({
  pageY,
  viewport,
  edgePx = DRAG_SCROLL_EDGE_PX,
  stepPx = DRAG_SCROLL_STEP_PX,
}: {
  pageY: number | null | undefined;
  viewport: SectionBounds | null;
  edgePx?: number;
  stepPx?: number;
}): number {
  if (typeof pageY !== 'number' || Number.isNaN(pageY) || !viewport || viewport.height <= 0) {
    return 0;
  }
  const effectiveEdge = Math.min(edgePx, viewport.height / 3);
  if (effectiveEdge <= 0) return 0;
  const topZone = viewport.y + effectiveEdge;
  const bottomZone = viewport.y + viewport.height - effectiveEdge;
  if (pageY < topZone) {
    const ratio = Math.min(1, Math.max(0.25, (topZone - pageY) / effectiveEdge));
    return -Math.round(stepPx * ratio);
  }
  if (pageY > bottomZone) {
    const ratio = Math.min(1, Math.max(0.25, (pageY - bottomZone) / effectiveEdge));
    return Math.round(stepPx * ratio);
  }
  return 0;
}

export function clampScrollOffset(
  nextY: number,
  contentHeight: number,
  viewportHeight: number,
): number {
  const maxScroll = Math.max(0, contentHeight - viewportHeight);
  return Math.min(maxScroll, Math.max(0, nextY));
}

type Measurable = {
  measure?: (
    cb: (x: number, y: number, width: number, height: number, pageX: number, pageY: number) => void,
  ) => void;
  measureInWindow?: (cb: (x: number, y: number, width: number, height: number) => void) => void;
  getBoundingClientRect?: () => { left: number; top: number; width: number; height: number };
};

/**
 * Rect of a native view or a web element in the frame the drag pointer uses;
 * calls back only for a laid-out box. Native views use `measure` page
 * coordinates, which share the root-view frame of the gesture's absoluteX/Y.
 * Android's `measureInWindow` leaves out the status bar, so its rects sat one
 * status bar (52 dp on a Pixel) above the finger.
 */
export function measureWindowRect(node: unknown, done: (rect: Rect) => void): void {
  const host = node as Measurable | null | undefined;
  if (!host) return;
  if (typeof host.getBoundingClientRect === 'function') {
    const box = host.getBoundingClientRect();
    if (box.width || box.height) done({ x: box.left, y: box.top, width: box.width, height: box.height });
    return;
  }
  if (typeof host.measure === 'function') {
    host.measure((_x, _y, width, height, pageX, pageY) => {
      if (width || height) done({ x: pageX, y: pageY, width, height });
    });
    return;
  }
  host.measureInWindow?.((x, y, width, height) => {
    if (width || height) done({ x, y, width, height });
  });
}

/** Screen-reader lines for each step of a move. */
export const dragAnnouncement = {
  pick: (title: string, source: DragSource) =>
    source === 'keyboard'
      ? `Picked up ${title}. Arrow keys choose a section, Enter drops, Escape cancels`
      : `Picked up ${title}`,
  over: (section: DropSectionKey) => `Over ${SECTION_TITLE[section]}`,
  moved: (title: string, section: DropSectionKey) => `${title} moved to ${SECTION_TITLE[section]}`,
  cancelled: 'Move cancelled',
  undone: (section: DropSectionKey) => `Moved back to ${SECTION_TITLE[section]}`,
};
