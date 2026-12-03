import * as React from 'react';
import type { DesktopWorkPaneContent } from '@/buzz/desktop-workbench-state';
import { useSurfaceFocus } from '@/buzz/use-surface-focus';
import { DesktopArtifactPane } from '@/components/buzz/DesktopArtifactPane';
import { desktopArtifactOpening, desktopArtifactPaneLayout } from '@/buzz/desktop-artifact-pane';
import { ComputerSessionViewer } from '@/components/buzz/ComputerSession';
import { ToolRunInspector } from './buzz/ToolRunInspector';
import { DesktopViewerPane } from './DesktopViewerPane';

export function DesktopRoomInspector({ roomId, content, onClose }: {
  roomId: string;
  content: DesktopWorkPaneContent;
  onClose(): void;
}) {
  const focused = useSurfaceFocus();
  const layout = content.kind === 'artifact' ? desktopArtifactPaneLayout(content.artifact) : 'document';
  return <DesktopViewerPane key={content.kind === 'activity' ? 'activity' : layout} layout={layout} initialShare={content.kind === 'activity' ? 0.55 : undefined}>
    {content.kind === 'artifact' ? (
      <DesktopArtifactPane key={desktopArtifactOpening(content.artifact)} {...content.artifact}
        roomId={content.artifact.roomId ?? roomId} onClose={onClose} />
    ) : content.kind === 'activity' ? (
      <ToolRunInspector selection={content.selection} onClose={onClose} />
    ) : (
      <ComputerSessionViewer session={content.session} active={focused} onClose={onClose}
        roomId={roomId} agentHandle={content.session.agentHandle} desktop />
    )}
  </DesktopViewerPane>;
}
