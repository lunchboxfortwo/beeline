import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cornerOpenEnded, cornerOpenStatus } from './corner-open-status';
import { openRandomNamedCorner } from './open-random-corner';
import {
  claimVisiblePendingCornerAttempt,
  getPendingCornerAttempt,
  holdPendingCornerDraft,
  resetPendingCornerAttempts,
  setPendingCornerAttemptDraft,
  waitForPendingCornerAttempt,
} from './pending-corner-attempt';

describe('openRandomNamedCorner optimistic pending thread shell', () => {
  beforeEach(() => {
    cornerOpenEnded();
    resetPendingCornerAttempts();
  });

  it('transitions immediately on tap with attemptId and binds authoritative cornerId on resolution while preserving draft', async () => {
    let resolveCreate!: (id: string) => void;
    const createCorner = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const openPendingCorner = vi.fn();
    const bindCorner = vi.fn();
    const rollbackCorner = vi.fn();

    const pending = openRandomNamedCorner({
      roomId: 'room-a',
      createCorner,
      openPendingCorner,
      bindCorner,
      rollbackCorner,
    });

    // Immediate navigation BEFORE createCorner resolves.
    expect(openPendingCorner).toHaveBeenCalledTimes(1);
    const [attemptId, title] = openPendingCorner.mock.calls[0] as [string, string];
    expect(attemptId).toBeTruthy();
    expect(bindCorner).not.toHaveBeenCalled();
    expect(cornerOpenStatus()).toMatchObject({ status: 'pending', roomId: 'room-a' });
    expect(getPendingCornerAttempt(attemptId)).toMatchObject({
      attemptId,
      parentRoomId: 'room-a',
      title,
      status: 'pending',
      authoritativeCornerId: null,
    });

    // User types a composer draft during createCorner network flight.
    setPendingCornerAttemptDraft(attemptId, 'Investigate cold boot latency');
    const waiter = waitForPendingCornerAttempt(attemptId);

    resolveCreate('corner-authoritative-1');
    const result = await pending;

    expect(result).toEqual({ id: 'corner-authoritative-1', title, attemptId });
    await expect(waiter).resolves.toBe('corner-authoritative-1');
    expect(bindCorner).toHaveBeenCalledExactlyOnceWith(attemptId, 'corner-authoritative-1', title);
    expect(rollbackCorner).not.toHaveBeenCalled();
    expect(getPendingCornerAttempt(attemptId)).toMatchObject({
      status: 'bound',
      authoritativeCornerId: 'corner-authoritative-1',
      draft: 'Investigate cold boot latency',
    });
    expect(cornerOpenStatus()).toEqual({ status: 'idle' });
  });

  it('rolls back navigation and preserves composer draft on terminal failure when attemptId still owns the visible route', async () => {
    let rejectCreate!: (err: Error) => void;
    const createCorner = vi.fn(
      () =>
        new Promise<string>((_resolve, reject) => {
          rejectCreate = reject;
        }),
    );
    const openPendingCorner = vi.fn();
    const rollbackCorner = vi.fn();
    const restoreDraft = vi.fn();
    let releaseVisible: (() => void) | undefined;

    const pending = openRandomNamedCorner({
      roomId: 'room-a',
      createCorner,
      openPendingCorner: (attemptId, title) => {
        openPendingCorner(attemptId, title);
        releaseVisible = claimVisiblePendingCornerAttempt(attemptId);
      },
      rollbackCorner,
      restoreDraft,
    });

    const [attemptId] = openPendingCorner.mock.calls[0] as [string, string];
    holdPendingCornerDraft(attemptId, 'First submitted message');
    holdPendingCornerDraft(attemptId, 'Second submitted message');
    setPendingCornerAttemptDraft(attemptId, 'Keep this typed message');

    rejectCreate(new Error('forbidden'));
    await expect(pending).rejects.toThrow('forbidden');

    const draft = 'First submitted message\nSecond submitted message\nKeep this typed message';
    expect(rollbackCorner).toHaveBeenCalledExactlyOnceWith(attemptId, draft);
    expect(restoreDraft).toHaveBeenCalledExactlyOnceWith(draft, attemptId);
    expect(getPendingCornerAttempt(attemptId)?.status).toBe('failed');
    releaseVisible?.();
  });

  it('does NOT pop navigation on terminal failure if user already navigated away from attemptId (Emberus Landmine #6)', async () => {
    let rejectCreate!: (err: Error) => void;
    const createCorner = vi.fn(
      () =>
        new Promise<string>((_resolve, reject) => {
          rejectCreate = reject;
        }),
    );
    const openPendingCorner = vi.fn();
    const rollbackCorner = vi.fn();
    const restoreDraft = vi.fn();
    let releaseVisible: (() => void) | undefined;

    const pending = openRandomNamedCorner({
      roomId: 'room-a',
      createCorner,
      openPendingCorner: (attemptId, title) => {
        openPendingCorner(attemptId, title);
        releaseVisible = claimVisiblePendingCornerAttempt(attemptId);
      },
      rollbackCorner,
      restoreDraft,
    });

    const [attemptId] = openPendingCorner.mock.calls[0] as [string, string];
    setPendingCornerAttemptDraft(attemptId, 'Draft before leaving');
    // User navigates away to another screen before createCorner fails.
    releaseVisible?.();

    rejectCreate(new Error('network error'));
    await expect(pending).rejects.toThrow('network error');

    // Route ownership guard prevents popping the user's current screen!
    expect(rollbackCorner).not.toHaveBeenCalled();
    // Draft is still preserved.
    expect(restoreDraft).toHaveBeenCalledExactlyOnceWith('Draft before leaving', attemptId);
  });
});
