import { useSyncExternalStore } from 'react';

/** Minimum total window width that keeps all three desktop panes visible together. */
export const DESKTOP_THREE_PANE_WIDTH = 1280;

// Presentation only; durable Room state remains server-owned.
let snapshot = { availableWidth: 0, workPaneWidth: 0, windowWidth: 0, navigationWidth: 0, paneOpen: false, showRoomList: true };
const listeners = new Set<() => void>();

function update(windowWidth: number, navigationWidth: number, paneOpen: boolean) {
  if (windowWidth === snapshot.windowWidth && navigationWidth === snapshot.navigationWidth && paneOpen === snapshot.paneOpen) return;
  const showRoomList = !paneOpen || windowWidth >= DESKTOP_THREE_PANE_WIDTH;
  // Pane admission must not depend on the extra space that opening it creates.
  const workPaneWidth = windowWidth - navigationWidth;
  const availableWidth = showRoomList ? workPaneWidth : windowWidth;
  snapshot = { availableWidth, workPaneWidth, windowWidth, navigationWidth, paneOpen, showRoomList };
  listeners.forEach((listener) => listener());
}
export function setDesktopDimensions(windowWidth: number, navigationWidth: number) {
  update(windowWidth, navigationWidth, snapshot.paneOpen);
}
export function setDesktopPaneOpen(paneOpen: boolean) {
  update(snapshot.windowWidth, snapshot.navigationWidth, paneOpen);
}
export function useDesktopLayout() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => snapshot,
    () => snapshot,
  );
}
