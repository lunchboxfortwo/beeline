import React from 'react';
import { DesktopRoomInspector } from '@/components/DesktopRoomInspector';
import type { DesktopWorkPaneContent } from '@/buzz/desktop-workbench-state';

export function ChatSurfaceWorkPane({ inspectorRoomId, displayedDesktopWorkPaneContent, closeDesktopWorkPane }: {
  inspectorRoomId: string | null;
  displayedDesktopWorkPaneContent: DesktopWorkPaneContent | null;
  closeDesktopWorkPane(): void;
}) {
  return inspectorRoomId && displayedDesktopWorkPaneContent ? <DesktopRoomInspector
    roomId={inspectorRoomId} content={displayedDesktopWorkPaneContent} onClose={closeDesktopWorkPane}
  /> : null;
}
