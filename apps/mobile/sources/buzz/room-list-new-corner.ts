import * as Haptics from 'expo-haptics';
import { Modal } from '@/modal';
import { phoneOperationFailureReason } from '@/sync/transport/monolith-operation';
import {
  newCornerOpenAttempt,
  openRandomNamedCorner,
  type CornerOpenAttempt,
} from './open-random-corner';
import { cornerOpenUnreachable, isCornerOpenUnreachable } from './corner-open-status';
import { CORNER_LABEL } from './vocabulary';

/**
 * A failed corner open, said out loud. When the server never answered (the
 * request timed out or the network refused it), the global banner owns recovery.
 * A server refusal keeps its own reason.
 */
export function alertCornerOpenFailure(error: unknown, roomId: string, retry: () => void): void {
  void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
  const unreachable = isCornerOpenUnreachable(error);
  if (unreachable) {
    cornerOpenUnreachable(roomId, unreachable.timedOut, retry);
    return;
  }
  Modal.alert(`Could not open ${CORNER_LABEL}`, phoneOperationFailureReason(error));
}

/**
 * Long-press / New thread action on a Room: mints a randomly named thread
 * attempt, transitions immediately into an interactive pending thread shell when
 * `openPendingCorner` is supplied, and binds the authoritative `cornerId` once
 * `createCorner` resolves (or rolls back with draft preserved on terminal failure).
 */
export async function openRoomListCorner(input: {
  roomId: string;
  createCorner: ((roomId: string, title: string, cornerId: string) => Promise<string>) | null;
  openCorner?: (cornerId: string, title: string) => void;
  openPendingCorner?: (attemptId: string, title: string) => void;
  bindCorner?: (attemptId: string, cornerId: string, title: string) => void;
  rollbackCorner?: (attemptId: string, draft: string) => void;
  restoreDraft?: (draft: string, attemptId: string) => void;
  isPendingCornerVisible?: (attemptId: string) => boolean;
  attempt?: CornerOpenAttempt;
  retry: (attempt: CornerOpenAttempt) => void;
}): Promise<void> {
  const { createCorner } = input;
  if (!createCorner) {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    Modal.alert(
      `Could not open ${CORNER_LABEL}`,
      `A new ${CORNER_LABEL} could not be opened while chats are loading. Try again.`,
    );
    return;
  }
  const attempt = input.attempt ?? newCornerOpenAttempt();
  try {
    await openRandomNamedCorner({
      createCorner,
      roomId: input.roomId,
      attempt,
      openPendingCorner: input.openPendingCorner,
      bindCorner: input.openPendingCorner
        ? (attemptId, cornerId, title) => {
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            input.bindCorner?.(attemptId, cornerId, title);
          }
        : undefined,
      rollbackCorner: input.rollbackCorner,
      restoreDraft: input.restoreDraft,
      isPendingCornerVisible: input.isPendingCornerVisible,
      openCorner: input.openCorner
        ? (cornerId, title) => {
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            input.openCorner!(cornerId, title);
          }
        : undefined,
    });
  } catch (err) {
    alertCornerOpenFailure(err, input.roomId, () => input.retry(attempt));
  }
}
