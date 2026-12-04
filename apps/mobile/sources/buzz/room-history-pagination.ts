import type { RoomViewMessage } from '@beeline/api-contract/phone';

export type RoomHistoryCursor = { readonly createdAt: number; readonly id: string; readonly micros?: number };

/**
 * A fresh tail replaced the one the history walk is pinned to. Rows that slid
 * out of it are still history the walk will never read again, so return them
 * to keep on screen. Return null when the two tails share no row: the rows
 * between them were never read, and the pinned cursor would page past them.
 */
export function displacedTailRows(
  previous: readonly RoomViewMessage[],
  next: readonly RoomViewMessage[],
): readonly RoomViewMessage[] | null {
  const oldest = next[0];
  if (!previous.length || !oldest) return [];
  const nextIds = new Set(next.map((message) => message.id));
  if (!previous.some((message) => nextIds.has(message.id))) return null;
  const at = (message: RoomViewMessage) => message.createdAtMs ?? message.createdAt * 1_000;
  return previous.filter(
    (message) =>
      !nextIds.has(message.id) &&
      (at(message) - at(oldest) || message.id.localeCompare(oldest.id)) < 0,
  );
}

