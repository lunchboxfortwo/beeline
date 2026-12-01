import { openRandomNamedCorner, type OpenRandomNamedCornerInput } from './open-random-corner';

/** Forward or rolled-back text waiting for a room's composer, keyed by room id. */
const stagedDrafts = new Map<string, string>();
const draftListeners = new Map<string, Set<() => void>>();

/** Hand a composer draft to the corner or parent chat screen. */
export function stageCornerComposerDraft(cornerId: string, text: string): void {
  stagedDrafts.set(cornerId, text);
  const listeners = draftListeners.get(cornerId);
  if (listeners) {
    for (const listener of [...listeners]) listener();
  }
}

/** Read a staged draft once; a second mount of the same corner starts empty. */
export function takeCornerComposerDraft(cornerId: string): string | undefined {
  const text = stagedDrafts.get(cornerId);
  stagedDrafts.delete(cornerId);
  return text;
}

/** Subscribe to drafts staged for an already-mounted room (e.g., pending thread rollback). */
export function subscribeCornerComposerDraft(roomId: string, listener: () => void): () => void {
  let set = draftListeners.get(roomId);
  if (!set) {
    set = new Set();
    draftListeners.set(roomId, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) draftListeners.delete(roomId);
  };
}

export type ForwardMessageToNewCornerInput = Omit<OpenRandomNamedCornerInput, 'createCorner'> & {
  confirm: () => Promise<boolean>;
  /** The message already formatted as a forward. */
  forwardText: string;
  /** The swiped message's server id; the server marks it with the opened corner. */
  sourceMessageId: string;
  createCorner: (
    roomId: string,
    title: string,
    sourceMessageId: string,
    cornerId: string,
  ) => Promise<string>;
};

/**
 * Mobile swipe-right on a message: after the person confirms, create a
 * human-owned corner FROM that message (the server leaves the "corner opened"
 * marker beneath it) and open it with the message staged as a forward in its
 * composer. Declining creates nothing.
 */
export async function forwardMessageToNewCorner(
  input: ForwardMessageToNewCornerInput,
): Promise<{ id: string; title: string } | null> {
  if (!(await input.confirm())) return null;
  return openRandomNamedCorner({
    ...input,
    createCorner: (roomId, title, cornerId) =>
      input.createCorner(roomId, title, input.sourceMessageId, cornerId),
    openCorner: (cornerId, title) => {
      stageCornerComposerDraft(cornerId, input.forwardText);
      input.openCorner?.(cornerId, title);
    },
  });
}
