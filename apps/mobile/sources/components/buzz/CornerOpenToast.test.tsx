import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock('tamagui', () => ({
  YStack: (props: Record<string, unknown>) => React.createElement('YStack', props),
}));
vi.mock('./IndexRow', () => ({
  InlineRow: (props: Record<string, unknown>) => React.createElement('InlineRow', props),
}));
vi.mock('@/ui/grammar', () => ({
  STEP: { '4': 16 },
  T: (props: Record<string, unknown>) => React.createElement('T', props),
}));

import { cornerOpenEnded, cornerOpenStarted } from '@/buzz/corner-open-status';
import {
  claimVisiblePendingCornerAttempt,
  resetPendingCornerAttempts,
} from '@/buzz/pending-corner-attempt';
import { CornerOpenToast } from './CornerOpenToast';

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  cornerOpenEnded();
  resetPendingCornerAttempts();
});

afterEach(() => {
  cornerOpenEnded();
  resetPendingCornerAttempts();
});

it('hides the bottom waiting toast while an optimistic pending thread shell owns the visible route', () => {
  let tree: ReturnType<typeof create>;
  act(() => {
    tree = create(<CornerOpenToast />);
  });
  expect(tree!.toJSON()).toBeNull();

  act(() => {
    cornerOpenStarted('room-1');
  });
  expect(tree!.toJSON()).not.toBeNull();

  let releaseVisible!: () => void;
  act(() => {
    releaseVisible = claimVisiblePendingCornerAttempt('attempt-1');
  });
  // Inside the interactive pending shell, the bottom composer must remain unobstructed.
  expect(tree!.toJSON()).toBeNull();

  act(() => {
    releaseVisible();
  });
  // Navigating back while creation is still in flight restores the pending indicator.
  expect(tree!.toJSON()).not.toBeNull();
});
