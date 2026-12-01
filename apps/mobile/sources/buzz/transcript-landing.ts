/**
 * Where a chat open lands: the newest end, or the row with this id (the unread
 * boundary row or a linked message). It is never an index; the row is found
 * in the current rows on every pass. While that row is not in the window yet
 * (its read is loading), the list rests at the newest end and keeps the id.
 */
export type TranscriptLanding = { kind: 'tail' } | { kind: 'message'; id: string };

const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

/** Whether a web key event scrolls the focused list (the reader scrolling by keyboard). */
export function isScrollKey(event: unknown): boolean {
  const key = (event as { key?: unknown } | null)?.key;
  return typeof key === 'string' && SCROLL_KEYS.has(key);
}
