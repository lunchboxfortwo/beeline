import { v4 as randomUUID } from 'uuid';
import { cornerOpenEnded, cornerOpenStarted } from './corner-open-status';
import {
  beginPendingCornerAttempt,
  bindPendingCornerAttempt,
  failPendingCornerAttempt,
} from './pending-corner-attempt';
import { randomCornerName } from './random-corner-name';

/**
 * One corner open: its optimistic shell attempt id, title, and client-chosen
 * corner id. A retry repeats the same cornerId so the server returns the corner
 * the first try created instead of opening a second one, while retaining any
 * draft typed during the failed flight.
 */
export type CornerOpenAttempt = {
  attemptId?: string;
  title: string;
  cornerId: string;
  draft?: string;
};

export function newCornerOpenAttempt(random?: () => number): CornerOpenAttempt {
  return {
    attemptId: randomUUID(),
    title: randomCornerName(random),
    cornerId: randomUUID(),
  };
}

export type OpenRandomNamedCornerInput = {
  createCorner: (roomId: string, title: string, cornerId: string) => Promise<string>;
  roomId: string;
  /** Opens the authoritative corner when not using an optimistic pending shell. */
  openCorner?: (cornerId: string, title: string) => void;
  /** Opens the interactive pending thread shell immediately keyed by attemptId. */
  openPendingCorner?: (attemptId: string, title: string) => void;
  /** Binds the authoritative cornerId in place when createCorner resolves. */
  bindCorner?: (attemptId: string, cornerId: string, title: string) => void;
  /** Rolls back navigation when createCorner fails while attemptId still owns the visible route. */
  rollbackCorner?: (attemptId: string, draft: string) => void;
  /** Preserves any draft typed during the failed flight (whether rolled back or left early). */
  restoreDraft?: (draft: string, attemptId: string) => void;
  /** Optional route-ownership guard; defaults to the pending-attempt store's visible screen check. */
  isPendingCornerVisible?: (attemptId: string) => boolean;
  /** Initial composer draft to seed into the pending shell. */
  initialDraft?: string;
  random?: () => number;
  /** The attempt to repeat; a fresh one when absent. */
  attempt?: CornerOpenAttempt;
};

/**
 * Create a human thread whose name is three words ending in `thread`, transitioning
 * immediately into an interactive pending thread shell when `openPendingCorner` is
 * provided and binding the authoritative `cornerId` once `createCorner` resolves.
 */
export async function openRandomNamedCorner(
  input: OpenRandomNamedCornerInput,
): Promise<{ id: string; title: string; attemptId: string }> {
  const attempt = input.attempt ?? newCornerOpenAttempt(input.random);
  const attemptId = attempt.attemptId ?? randomUUID();
  const { title, cornerId } = attempt;
  const optimistic = Boolean(input.openPendingCorner);

  cornerOpenStarted(input.roomId);
  if (optimistic) {
    beginPendingCornerAttempt({
      attemptId,
      parentRoomId: input.roomId,
      title,
      clientCornerId: cornerId,
      initialDraft: input.initialDraft ?? attempt.draft,
    });
    input.openPendingCorner!(attemptId, title);
  }

  let id: string;
  try {
    id = await input.createCorner(input.roomId, title, cornerId);
  } catch (error) {
    if (optimistic) {
      const { draft, ownedRoute } = failPendingCornerAttempt(attemptId, error);
      if (draft) {
        attempt.draft = draft;
        input.restoreDraft?.(draft, attemptId);
      }
      const stillVisible = input.isPendingCornerVisible
        ? input.isPendingCornerVisible(attemptId)
        : ownedRoute;
      if (stillVisible) {
        input.rollbackCorner?.(attemptId, draft);
      }
    }
    throw error;
  } finally {
    cornerOpenEnded();
  }

  if (optimistic) {
    bindPendingCornerAttempt(attemptId, id);
    input.bindCorner?.(attemptId, id, title);
  } else {
    input.openCorner?.(id, title);
  }
  return { id, title, attemptId };
}
