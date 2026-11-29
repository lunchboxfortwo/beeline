import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_THREE_PANE_WIDTH,
  setDesktopDimensions,
  setDesktopPaneOpen,
  useDesktopLayout,
} from './desktop-layout-state';
import { initialDesktopWorkPaneState, transitionDesktopWorkPane } from './desktop-workbench-state';
import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';

vi.mock('@react-native-async-storage/async-storage', () => ({ default: {} }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function readLayout() {
  let current!: ReturnType<typeof useDesktopLayout>;
  function Probe() {
    current = useDesktopLayout();
    return null;
  }
  let tree!: ReturnType<typeof create>;
  act(() => {
    tree = create(React.createElement(Probe));
  });
  return {
    get: () => current,
    unmount: () => act(() => tree.unmount()),
  };
}

describe('desktop layout state', () => {
  beforeEach(() => {
    setDesktopPaneOpen(false);
    setDesktopDimensions(0, 0);
  });

  it('keeps the left sidebar open when opening the RHS pane on wide desktop screens (>= 1280px)', () => {
    const probe = readLayout();
    try {
      act(() => setDesktopDimensions(1440, 300));
      act(() => setDesktopPaneOpen(true));
      expect(probe.get()).toMatchObject({
        availableWidth: 1140,
        windowWidth: 1440,
        paneOpen: true,
        showRoomList: true,
      });

      act(() => setDesktopDimensions(DESKTOP_THREE_PANE_WIDTH, 300));
      expect(probe.get().showRoomList).toBe(true);
    } finally {
      probe.unmount();
    }
  });

  it('auto-hides the left sidebar below 1280px while the RHS pane is open and restores it on close', () => {
    const probe = readLayout();
    try {
      act(() => setDesktopDimensions(1080, 300));
      expect(probe.get().showRoomList).toBe(true);

      act(() => setDesktopPaneOpen(true));
      expect(probe.get().showRoomList).toBe(false);

      expect(probe.get()).toMatchObject({
        availableWidth: 1080,
        workPaneWidth: 780,
        windowWidth: 1080,
        paneOpen: true,
        showRoomList: false,
      });

      act(() => setDesktopPaneOpen(false));
      expect(probe.get().showRoomList).toBe(true);
      expect(probe.get().availableWidth).toBe(780);
    } finally {
      probe.unmount();
    }
  });

  it.each([
    { mode: 'direct', widths: [900] },
    { mode: 'stepwise', widths: [1180, 1080, 900] },
  ])('closes a wide image pane once when resizing to 900 ($mode)', ({ widths }) => {
    const probe = readLayout();
    try {
      act(() => setDesktopDimensions(1440, 300));
      const image = { url: 'https://example.com/fixture.png', name: 'fixture.png', mimeType: 'image/png', size: 8192 };
      let { state } = transitionDesktopWorkPane(initialDesktopWorkPaneState(probe.get().workPaneWidth), {
        type: 'open-artifact', artifact: { attachment: image }, primary: 'room',
      });
      expect(state.content).toMatchObject({ kind: 'artifact' });
      act(() => setDesktopPaneOpen(true));
      for (const width of widths) {
        act(() => setDesktopDimensions(width, 300));
        state = transitionDesktopWorkPane(state, { type: 'resize', width: probe.get().workPaneWidth }).state;
        if (width > 900) {
          expect(state.content).toMatchObject({ kind: 'artifact' });
          expect(probe.get().availableWidth).toBe(width);
        }
      }

      expect(state).toEqual({ widthMode: 'narrow', content: null });
      act(() => setDesktopPaneOpen(false));
      expect(probe.get()).toMatchObject({ availableWidth: 600, workPaneWidth: 600, showRoomList: true });
      expect(transitionDesktopWorkPane(state, {
        type: 'open-artifact', artifact: { attachment: image }, primary: 'room',
      }).placement).toBe('primary');
    } finally {
      probe.unmount();
    }
  });
});
