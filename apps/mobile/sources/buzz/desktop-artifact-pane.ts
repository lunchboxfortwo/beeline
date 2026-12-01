import type { AttachmentReference } from '@beeline/api-contract/phone';
import { artifactFormat } from '@/buzz/artifact';
import type { DesktopViewerLayout } from '@/buzz/desktop-workbench-state';

export type DesktopArtifactSelection = {
  attachment: AttachmentReference;
  markdown?: never;
  /** Every live file of the message, so the pane pages through them. */
  groupAttachments?: readonly AttachmentReference[];
  authorHandle?: string;
  roomId?: string;
} | {
  attachment?: never;
  markdown: { title: string; text: string; revision: number };
  groupAttachments?: never;
  authorHandle?: string;
  roomId?: string;
};

const listeners = new Set<(selection: DesktopArtifactSelection) => boolean>();

export function desktopArtifactPaneLayout({ attachment }: DesktopArtifactSelection): DesktopViewerLayout {
  return attachment && artifactFormat(attachment.mimeType) === 'image' ? 'image' : 'document';
}

/**
 * The desktop work pane is a sibling surface of the Room route, so artifact
 * selection travels as a tiny module event — the same presentation-only
 * pattern as corner selection (`desktop-work-pane.ts`). The URL stays on the
 * Room; the pane renders the selected artifact. The pane keeps no
 * copy here: what it shows lives only in its one pane state.
 *
 * Returns false when no second pane took the artifact (a narrow window, a
 * direct message), so the caller opens the full-screen viewer instead.
 */
export function openArtifactInDesktopWorkPane(selection: DesktopArtifactSelection): boolean {
  for (const listener of listeners) {
    if (listener(selection)) return true;
  }
  return false;
}

export function subscribeDesktopArtifact(
  listener: (selection: DesktopArtifactSelection) => boolean,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const openings = new WeakMap<DesktopArtifactSelection, number>();
let openingCount = 0;

/**
 * A key for one open of the pane. Every Open press hands over a new
 * selection, so opening the file that is already showing starts it again
 * (an interactive artifact restarts from its first frame). Re-renders of the
 * same selection keep the same key.
 */
export function desktopArtifactOpening(selection: DesktopArtifactSelection): number {
  let opening = openings.get(selection);
  if (opening === undefined) {
    opening = ++openingCount;
    openings.set(selection, opening);
  }
  return opening;
}
