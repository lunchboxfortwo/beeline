import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  back: vi.fn(),
  replace: vi.fn(),
  canGoBack: vi.fn(() => true),
  prefetchRoomOpen: vi.fn(),
  alert: vi.fn(),
}));

vi.mock('expo-router', () => ({
  router: {
    push: mocks.push,
    back: mocks.back,
    replace: mocks.replace,
    canGoBack: mocks.canGoBack,
  },
}));
vi.mock('expo-haptics', () => ({
  notificationAsync: vi.fn(),
  NotificationFeedbackType: { Success: 'success', Error: 'error' },
}));
vi.mock('@/modal', () => ({ Modal: { alert: mocks.alert } }));
vi.mock('@/push/push-room-prefetch', () => ({ prefetchRoomOpen: mocks.prefetchRoomOpen }));
vi.mock('@/sync/transport/monolith-operation', () => ({
  phoneOperationFailureReason: (err: unknown) => (err as Error).message,
}));

import { cornerOpenEnded } from '@/buzz/corner-open-status';
import { takeCornerComposerDraft } from '@/buzz/message-corner-forward';
import {
  claimVisiblePendingCornerAttempt,
  getPendingCornerAttempt,
  resetPendingCornerAttempts,
  setPendingCornerAttemptDraft,
} from '@/buzz/pending-corner-attempt';
import { useNewThread } from './use-new-thread';

describe('useNewThread instant pending shell', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cornerOpenEnded();
    resetPendingCornerAttempts();
    takeCornerComposerDraft('room-a');
  });

  it('pushes pending thread shell synchronously on tap and binds authoritative cornerId on resolution', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    let resolveCreate!: (id: string) => void;
    const transport = {
      createHumanCorner: vi.fn(
        () =>
          new Promise<string>((resolve) => {
            resolveCreate = resolve;
          }),
      ),
    };
    let open!: ReturnType<typeof useNewThread>;
    function Harness() {
      open = useNewThread(() => transport as unknown as Parameters<typeof useNewThread>[0] extends () => infer R ? R : never);
      return null;
    }

    let tree!: ReturnType<typeof create>;
    try {
      act(() => {
        tree = create(<Harness />);
      });
      let pending!: Promise<void>;
      act(() => {
        pending = open('room-a');
      });

      // Immediately navigated to pending thread shell before network resolves.
      expect(mocks.push).toHaveBeenCalledTimes(1);
      const href = mocks.push.mock.calls[0]![0] as {
        pathname: string;
        params: { channelId: string; parent: string; attemptId: string; title: string };
      };
      expect(href.pathname).toBe('/beeline/chat/[channelId]');
      expect(href.params.parent).toBe('room-a');
      expect(href.params.channelId).toBe(`pending-corner:${href.params.attemptId}`);
      expect(transport.createHumanCorner).toHaveBeenCalledTimes(1);

      // Typing in the pending composer stays intact across authoritative binding.
      setPendingCornerAttemptDraft(href.params.attemptId, 'Draft while creating');
      await act(async () => {
        resolveCreate('corner-999');
        await pending;
      });

      expect(getPendingCornerAttempt(href.params.attemptId)).toMatchObject({
        status: 'bound',
        authoritativeCornerId: 'corner-999',
        draft: 'Draft while creating',
      });
      expect(mocks.prefetchRoomOpen).toHaveBeenCalledExactlyOnceWith('corner-999');
      expect(mocks.back).not.toHaveBeenCalled();
    } finally {
      act(() => tree.unmount());
    }
  });

  it('guards rollback by route ownership and preserves composer draft on terminal failure', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    let rejectCreate!: (err: Error) => void;
    const transport = {
      createHumanCorner: vi.fn(
        () =>
          new Promise<string>((_resolve, reject) => {
            rejectCreate = reject;
          }),
      ),
    };
    let open!: ReturnType<typeof useNewThread>;
    function Harness() {
      open = useNewThread(() => transport as unknown as Parameters<typeof useNewThread>[0] extends () => infer R ? R : never);
      return null;
    }

    let tree!: ReturnType<typeof create>;
    try {
      act(() => {
        tree = create(<Harness />);
      });

      // Case 1: User stays on pending thread -> rolls back navigation & preserves draft.
      let pending!: Promise<void>;
      act(() => {
        pending = open('room-a');
      });
      const attempt1 = (mocks.push.mock.calls[0]![0] as { params: { attemptId: string } }).params.attemptId;
      const release1 = claimVisiblePendingCornerAttempt(attempt1);
      setPendingCornerAttemptDraft(attempt1, 'Preserved rollback draft');

      await act(async () => {
        rejectCreate(new Error('forbidden'));
        await pending;
      });
      release1();

      expect(mocks.back).toHaveBeenCalledTimes(1);
      expect(takeCornerComposerDraft('room-a')).toBe('Preserved rollback draft');

      // Case 2: User navigates away BEFORE failure -> does NOT pop navigation!
      mocks.push.mockClear();
      mocks.back.mockClear();
      act(() => {
        pending = open('room-a');
      });
      const attempt2 = (mocks.push.mock.calls[0]![0] as { params: { attemptId: string } }).params.attemptId;
      const release2 = claimVisiblePendingCornerAttempt(attempt2);
      setPendingCornerAttemptDraft(attempt2, 'Draft saved after leaving');
      release2(); // User left pending shell.

      await act(async () => {
        rejectCreate(new Error('server rejected'));
        await pending;
      });

      expect(mocks.back).not.toHaveBeenCalled();
      expect(takeCornerComposerDraft('room-a')).toBe('Draft saved after leaving');
    } finally {
      act(() => tree.unmount());
    }
  });
});
