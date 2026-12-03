import type { RoomView } from '@beeline/api-contract/phone';

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Give a fresh authenticated Room response structural sharing with the last
 * response. Unchanged JSON subtrees keep their object identity, while every
 * changed field still comes from the new server-owned response.
 */
function shareResponseValue(previous: unknown, next: unknown): unknown {
  if (Object.is(previous, next)) return previous;
  if (Array.isArray(previous) && Array.isArray(next)) {
    let unchanged = previous.length === next.length;
    const shared = next.map((value, index) => {
      const item = shareResponseValue(previous[index], value);
      if (item !== previous[index]) unchanged = false;
      return item;
    });
    return unchanged ? previous : shared;
  }
  if (isRecord(previous) && isRecord(next)) {
    const previousKeys = Object.keys(previous);
    const nextKeys = Object.keys(next);
    let unchanged = previousKeys.length === nextKeys.length;
    const shared: Record<string, unknown> = {};
    for (const key of nextKeys) {
      const value = shareResponseValue(previous[key], next[key]);
      shared[key] = value;
      if (value !== previous[key]) unchanged = false;
    }
    return unchanged ? previous : shared;
  }
  return next;
}

function shareResponseArrayByKey<T>(
  previous: readonly T[],
  next: readonly T[],
  key: (value: T) => string,
): readonly T[] {
  const previousByKey = new Map(previous.map((value) => [key(value), value]));
  const shared = next.map((value) => shareResponseValue(previousByKey.get(key(value)), value) as T);
  return previous.length === shared.length &&
    shared.every((value, index) => value === previous[index])
    ? previous
    : shared;
}

export function reconcileRoomView(previous: RoomView | null, next: RoomView): RoomView {
  if (!previous || previous.room.id !== next.room.id || previous.viewer.identity.pubkey !== next.viewer.identity.pubkey) return next;
  const missing = next.unavailableEnrichment;
  if (missing?.length) {
    if (missing.includes('readCursor') && previous.viewer.readCursor)
      next = { ...next, viewer: { ...next.viewer, readCursor: previous.viewer.readCursor } };
    if (missing.includes('presence')) {
      const held = new Map(previous.members.map(member => [member.identity.pubkey, member.presence]));
      next = { ...next, members: next.members.map(member => {
        const presence = held.get(member.identity.pubkey);
        return presence ? { ...member, presence } : member;
      }) };
    }
    if (missing.includes('tags')) {
      const held = new Map(previous.messages.map(message => [message.id, message.mentionPubkeys]));
      next = { ...next, messages: next.messages.map(message => {
        const mentionPubkeys = held.get(message.id);
        return !message.deleted && mentionPubkeys ? { ...message, mentionPubkeys } : message;
      }) };
    }
  }
  const messages = shareResponseArrayByKey(
    previous.messages,
    next.messages,
    (message) => message.id,
  );
  const members = shareResponseArrayByKey(
    previous.members,
    next.members,
    (member) => member.identity.pubkey,
  );
  const briefing = next.briefing
    ? shareResponseArrayByKey(previous.briefing ?? [], next.briefing, (message) => message.id)
    : undefined;
  return shareResponseValue(previous, {
    ...next,
    messages,
    members,
    ...(briefing ? { briefing } : {}),
  }) as RoomView;
}
