import type { ActivitySelection } from '@/components/buzz/ToolRunInspector';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { DesktopArtifactSelection } from '@/buzz/desktop-artifact-pane';
import type { ComputerSessionView } from './computer-session';

export const DESKTOP_NAV_MIN_WIDTH = 240;
export const DESKTOP_NAV_MAX_WIDTH = 420;
export const DESKTOP_NAV_DEFAULT_WIDTH = 300;
export const DESKTOP_INSPECTOR_MIN_WIDTH = 320;
export const DESKTOP_INSPECTOR_MAX_WIDTH = 480;
export const DESKTOP_INSPECTOR_DEFAULT_WIDTH = 400;
/** Smallest useful transcript beside an open work pane. */
export const DESKTOP_TRANSCRIPT_MIN_WIDTH = 440;
/** Measured space beside the Room list required to host a work pane. */
export const DESKTOP_WORK_PANE_THRESHOLD =
  DESKTOP_TRANSCRIPT_MIN_WIDTH + DESKTOP_INSPECTOR_MIN_WIDTH;
export const DESKTOP_WORK_PANE_HYSTERESIS = 24;

const NAV_WIDTH_KEY = 'beeline.desktop.nav-width.v1';
const INSPECTOR_WIDTH_KEY = 'beeline.desktop.inspector-width.v1';
const DRAFT_PREFIX = 'beeline.desktop.draft.v1:';

export type DesktopWorkPaneWidthMode = 'wide' | 'narrow';
export type DesktopViewerLayout = 'document' | 'image';

/** The second pane holds one thing at a time, or nothing. */
export type DesktopWorkPaneContent =
  | { kind: 'activity'; selection: ActivitySelection }
  | { kind: 'artifact'; artifact: DesktopArtifactSelection }
  | { kind: 'computer'; session: ComputerSessionView };

export type DesktopWorkPaneState = {
  widthMode: DesktopWorkPaneWidthMode;
  content: DesktopWorkPaneContent | null;
};

export type DesktopWorkPanePrimary = 'room' | 'corner' | 'direct-message';

export type DesktopWorkPaneEvent =
  | { type: 'resize'; width: number }
  | { type: 'close' }
  | { type: 'open-corner'; cornerId: string; primary: DesktopWorkPanePrimary }
  | { type: 'open-activity'; selection: ActivitySelection }
  | { type: 'open-artifact'; artifact: DesktopArtifactSelection; primary: DesktopWorkPanePrimary }
  | { type: 'open-computer'; session: ComputerSessionView; primary: DesktopWorkPanePrimary };

/**
 * `pane`: the second pane now shows it. `primary`: the caller opens a corner
 * in the primary view, or an artifact in the full-screen viewer.
 */
export type DesktopWorkPaneTransition = {
  state: DesktopWorkPaneState;
  placement?: 'pane' | 'primary';
};

export function desktopWorkPaneWidthMode(
  width: number,
  previous?: DesktopWorkPaneWidthMode,
): DesktopWorkPaneWidthMode {
  if (previous === 'wide')
    return width < DESKTOP_WORK_PANE_THRESHOLD ? 'narrow' : 'wide';
  if (previous === 'narrow')
    return width > DESKTOP_WORK_PANE_THRESHOLD + DESKTOP_WORK_PANE_HYSTERESIS ? 'wide' : 'narrow';
  return width >= DESKTOP_WORK_PANE_THRESHOLD ? 'wide' : 'narrow';
}

export function initialDesktopWorkPaneState(width: number): DesktopWorkPaneState {
  return { widthMode: desktopWorkPaneWidthMode(width), content: null };
}

/** What the second pane shows right now; a narrow window shows nothing. */
export function desktopWorkPaneVisibleContent(
  state: DesktopWorkPaneState,
): DesktopWorkPaneContent | null {
  return state.widthMode === 'narrow' ? null : state.content;
}

/**
 * The pane opens only for an artifact clicked in a Room or a corner. Opening
 * one replaces what was there. A narrow window or a direct message cannot
 * host it, so the caller falls back to the full-screen viewer. A corner
 * always opens in the primary view, never in the pane.
 */
export function transitionDesktopWorkPane(
  state: DesktopWorkPaneState,
  event: DesktopWorkPaneEvent,
): DesktopWorkPaneTransition {
  switch (event.type) {
    case 'resize': {
      const widthMode = desktopWorkPaneWidthMode(event.width, state.widthMode);
      if (widthMode === state.widthMode) return { state };
      return { state: { widthMode, content: widthMode === 'wide' ? state.content : null } };
    }
    case 'close':
      return { state: { ...state, content: null } };
    case 'open-corner':
      return { state, placement: 'primary' };
    case 'open-activity':
      if (state.widthMode === 'narrow') return { state, placement: 'primary' };
      return { state: { ...state, content: { kind: 'activity', selection: event.selection } }, placement: 'pane' };
    case 'open-artifact':
      if (state.widthMode === 'narrow' || event.primary === 'direct-message')
        return { state, placement: 'primary' };
      return {
        state: { ...state, content: { kind: 'artifact', artifact: event.artifact } },
        placement: 'pane',
      };
    case 'open-computer':
      if (state.widthMode === 'narrow' || event.primary === 'direct-message')
        return { state, placement: 'primary' };
      return { state: { ...state, content: { kind: 'computer', session: event.session } }, placement: 'pane' };

  }
}

export function clampDesktopPaneWidth(kind: 'navigation' | 'inspector', width: number): number {
  const [minimum, maximum] =
    kind === 'navigation'
      ? [DESKTOP_NAV_MIN_WIDTH, DESKTOP_NAV_MAX_WIDTH]
      : [DESKTOP_INSPECTOR_MIN_WIDTH, DESKTOP_INSPECTOR_MAX_WIDTH];
  return Math.round(Math.min(maximum, Math.max(minimum, width)));
}

function storedNumber(raw: string | null, fallback: number, kind: 'navigation' | 'inspector') {
  const parsed = raw === null ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) ? clampDesktopPaneWidth(kind, parsed) : fallback;
}

function readWebWidth(key: string) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function initialNavigationWidth() {
  return storedNumber(readWebWidth(NAV_WIDTH_KEY), DESKTOP_NAV_DEFAULT_WIDTH, 'navigation');
}

export async function loadDesktopPaneWidth(kind: 'navigation' | 'inspector'): Promise<number> {
  const key = kind === 'navigation' ? NAV_WIDTH_KEY : INSPECTOR_WIDTH_KEY;
  const fallback =
    kind === 'navigation' ? DESKTOP_NAV_DEFAULT_WIDTH : DESKTOP_INSPECTOR_DEFAULT_WIDTH;
  return storedNumber(await AsyncStorage.getItem(key), fallback, kind);
}

export async function saveDesktopPaneWidth(
  kind: 'navigation' | 'inspector',
  width: number,
): Promise<void> {
  const key = kind === 'navigation' ? NAV_WIDTH_KEY : INSPECTOR_WIDTH_KEY;
  await AsyncStorage.setItem(key, String(clampDesktopPaneWidth(kind, width)));
}

export function desktopDraftKey(roomId: string): string {
  return `${DRAFT_PREFIX}${encodeURIComponent(roomId)}`;
}

export type DesktopComposerKeyAction = 'send' | 'newline' | 'none';

export type DesktopWorkspaceRoute =
  | {
      pathname: '/beeline/chat/[channelId]';
      params: { channelId: string; communityId: string };
    }
  | {
      pathname: '/beeline/channels';
      params: { communityId: string };
    };

/** Keep a desktop Workspace switch URL-addressable, including when it has no Rooms. */
export function desktopWorkspaceRoute(
  workspaceId: string,
  roomIds: readonly string[],
  lastViewedRoomId: string | null,
): DesktopWorkspaceRoute {
  const roomId =
    (lastViewedRoomId && roomIds.includes(lastViewedRoomId) ? lastViewedRoomId : null) ??
    roomIds[0] ??
    null;
  return roomId
    ? {
        pathname: '/beeline/chat/[channelId]',
        params: { channelId: roomId, communityId: workspaceId },
      }
    : { pathname: '/beeline/channels', params: { communityId: workspaceId } };
}

export function desktopComposerKeyAction(
  platform: string,
  key: string,
  shiftKey: boolean,
): DesktopComposerKeyAction {
  if (platform !== 'web' || key !== 'Enter') return 'none';
  return shiftKey ? 'newline' : 'send';
}

/** The pane uses the measured chat row, including when the Room list returns. */
export function desktopDocumentPaneWidth(availableWidth: number, requested = availableWidth * 0.55): number {
  if (!Number.isFinite(availableWidth))
    return Number.isFinite(requested) ? requested : DESKTOP_INSPECTOR_DEFAULT_WIDTH;
  return Math.max(0, Math.min(Math.max(DESKTOP_INSPECTOR_MIN_WIDTH, requested), availableWidth - DESKTOP_TRANSCRIPT_MIN_WIDTH));
}

/** Images keep the chat as the primary pane, with room for its transcript. */
export function desktopImagePaneWidth(availableWidth: number, requested = DESKTOP_INSPECTOR_DEFAULT_WIDTH): number {
  const preferred = clampDesktopPaneWidth('inspector', requested);
  if (!Number.isFinite(availableWidth)) return preferred;
  return Math.max(0, Math.min(preferred, Math.floor(availableWidth / 2), availableWidth - DESKTOP_TRANSCRIPT_MIN_WIDTH));
}

/** Restore only explicitly dragged widths, separately for each viewer layout. */
const VIEWER_WIDTH_KEY = 'beeline.desktop.viewer-width.v1';
const IMAGE_WIDTH_KEY = 'beeline.desktop.image-width.v1';
export async function loadDesktopViewerWidth(layout: DesktopViewerLayout = 'document'): Promise<number | undefined> {
  return parseViewerWidth(await AsyncStorage.getItem(layout === 'image' ? IMAGE_WIDTH_KEY : VIEWER_WIDTH_KEY), layout);
}
export function initialViewerWidth(layout: DesktopViewerLayout) {
  return parseViewerWidth(readWebWidth(layout === 'image' ? IMAGE_WIDTH_KEY : VIEWER_WIDTH_KEY), layout);
}
function parseViewerWidth(raw: string | null, layout: DesktopViewerLayout) {
  const width = raw === null ? NaN : Number(raw);
  if (!Number.isFinite(width)) return undefined;
  return layout === 'image' ? clampDesktopPaneWidth('inspector', width) : Math.max(DESKTOP_INSPECTOR_MIN_WIDTH, width);
}
export async function saveDesktopViewerWidth(width: number, layout: DesktopViewerLayout = 'document'): Promise<void> {
  if (layout === 'image') {
    await AsyncStorage.setItem(IMAGE_WIDTH_KEY, String(clampDesktopPaneWidth('inspector', width)));
  } else {
    await AsyncStorage.setItem(VIEWER_WIDTH_KEY, String(Math.round(width)));
  }
}
