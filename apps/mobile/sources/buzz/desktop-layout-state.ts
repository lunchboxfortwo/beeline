import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import {
  desktopWorkPaneWidthMode, initialDesktopWorkPaneState, transitionDesktopWorkPane,
  type DesktopWorkPaneEvent,
} from './desktop-workbench-state';

export const DESKTOP_THREE_PANE_WIDTH = 1280;

const closed = initialDesktopWorkPaneState(0);
const compactLayout = {
  availableWidth: 0,
  workPaneWidth: 0,
  showRoomList: true,
  content: closed.content,
  select: (event: DesktopWorkPaneEvent) => transitionDesktopWorkPane(closed, event),
};

export const DesktopLayoutContext = createContext(compactLayout);
export const useDesktopLayout = () => useContext(DesktopLayoutContext);

export function useDesktopShellLayout(pathname: string, windowWidth: number, navigationWidth: number) {
  const workPaneWidth = windowWidth - navigationWidth;
  const [visit, setVisit] = useState(() => ({ pathname, pane: initialDesktopWorkPaneState(workPaneWidth) }));
  const sameRoute = pathname === visit.pathname;
  // Chat admission uses hysteresis. Other routes accept an artifact at the exact cutoff.
  const previousMode = sameRoute && pathname.startsWith('/beeline/chat/') ? visit.pane.widthMode : undefined;
  const widthMode = desktopWorkPaneWidthMode(workPaneWidth, previousMode);
  const pane = sameRoute && widthMode === visit.pane.widthMode ? visit.pane : { widthMode, content: null };
  // Reset the shell's own selection before committing children at the new route or size.
  if (pane !== visit.pane) setVisit({ pathname, pane });

  const select = useCallback((event: DesktopWorkPaneEvent) => {
    const transition = transitionDesktopWorkPane(pane, event);
    if (transition.state !== pane) setVisit({ pathname, pane: transition.state });
    return transition;
  }, [pane, pathname]);

  const showRoomList = !pane.content || windowWidth >= DESKTOP_THREE_PANE_WIDTH;
  const availableWidth = showRoomList ? workPaneWidth : windowWidth;
  return useMemo(() => ({
    workPaneWidth, availableWidth, showRoomList, content: pane.content, select,
  }), [workPaneWidth, availableWidth, showRoomList, pane.content, select]);
}
