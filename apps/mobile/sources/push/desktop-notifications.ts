import { deviceTimeZone, localizeReportTimes } from '@beeline/api-contract/report-time';
import type { ChatListItem, RoomViewMessage } from '@beeline/api-contract/phone';
import { cornerTitle, directMessageTitle, roomTitle } from '@beeline/api-contract/phone';
import { getEffectiveRelayUrl, loadBuzzIdentity } from '@/auth/buzz-identity-storage';
import { subscribeClientReset } from '@/sync/client-reset';
import { getOpenBuzzChannelId } from '@/buzz/open-room-tracker';
import { getBuzzPushEnabled } from './buzz-push-registration';
import { loadStoredPushLevel } from './push-level-storage';
import { desktopMessageMayNotify } from './desktop-notification-policy';
import { RoomViewClient } from '@/sync/transport';
import { sharedLiveConnection } from '@/sync/transport/live-connection';
import { readManagedIdentity } from '@/buzz/managed-identity-surface';
import { chatWatchFiltersKey } from '@/buzz/chat-list-delta';
import { invalidatesWorkspaceList } from '@/buzz/workspace-list-invalidation';
import { acquireChatList, type ChatListHandle } from '@/buzz/chat-list-store';
import {
  applyCornerListRead,
  cornerReadMark,
  getRoomCorners,
  getRoomCornerSummary,
  roomOpenCornerRows,
  subscribeRoomCornerSummaries,
} from '@/buzz/room-corner-store';
import { isTauri } from '@/utils/isTauri';

/**
 * The notification's title, from the same chat-title module as the in-app
 * header and list: `@peer` for a DM, `#room ↳ corner` for a corner (when its
 * parent Room is known), `#room` for a Room.
 */
function desktopNotificationTitle(
  room: Pick<ChatListItem, 'room' | 'directMessage'>,
  parentRoomName?: string,
): string {
  if (room.directMessage) return directMessageTitle(room.directMessage.peer);
  if (parentRoomName !== undefined)
    return cornerTitle(parentRoomName, room.room.name, room.room.id);
  return roomTitle(room.room.name) ?? room.room.name;
}

/** The desktop plugin's injected Notification constructor lacks DOM click events. */
export function showClickableDesktopNotification(
  title: string, body: string, onClick: () => void,
): boolean {
  if (typeof window.Notification?.prototype?.addEventListener !== 'function') return false;
  const notification = new window.Notification(title, { body });
  notification.addEventListener('click', () => {
    notification.close();
    window.focus();
    onClick();
  }, { once: true });
  return true;
}

export async function showDesktopMessageNotification(
  title: string, body: string, onClick: () => void,
  sendNotification: (options: { title: string; body: string }) => void,
): Promise<void> {
  if (showClickableDesktopNotification(title, body, onClick)) return;
  const opened = await import('@tauri-apps/api/core')
    .then(({ invoke }) => invoke<boolean | null>('desktop_notify_message', { title, body }))
    .catch(() => null);
  if (opened === null) sendNotification({ title, body });
  else if (opened) onClick();
}

/** The Tauri process must remain running and connected. A quit app has no desktop remote token. */
export function startDesktopNotifications(): () => void {
  if (!isTauri()) return () => undefined;
  let disposed = false;
  let generation = 0;
  let stopSession: (() => void) | undefined;
  let stopRooms: (() => void) | undefined;
  let stopLists: (() => void) | undefined;
  let stopWorkspaces: (() => void) | undefined;
  let stopConnected: (() => void) | undefined;

  async function startForIdentity() {
    const current = ++generation;
    stopLists?.();
    stopLists = undefined;
    stopRooms?.();
    stopWorkspaces?.();
    stopConnected?.();
    const identity = await loadBuzzIdentity();
    if (!identity || disposed || current !== generation) return;
    // Permission belongs to the installed native app. This request is
    // independent of the phone's FCM/APNs device-token registration.
    const native = await import('@tauri-apps/plugin-notification');
    if (!(await native.isPermissionGranted())) await native.requestPermission();
    if (disposed || current !== generation) return;
    const live = sharedLiveConnection();
    const relayUrl = await getEffectiveRelayUrl();
    if (disposed || current !== generation) return;
    const reader = new RoomViewClient({ baseUrl: relayUrl, identity });
    // Each Workspace's Rooms come from the app-level Room list store.
    const lists = new Map<string, { handle: ChatListHandle; stop: () => void }>();
    // Each parent's corner summary as last read, so a change re-reads only that parent.
    const cornerKeys = new Map<string, string>();
    let watchKey = '';
    let initialReadDone = false;
    let refreshing = false;
    let pendingRefresh = false;
    let reconnectReadPending = false;
    let following = false;
    let pendingFollow = false;
    // A Room's corner count lives in the corner store, so its changes follow too.
    const stopSummaries = subscribeRoomCornerSummaries(() => void follow());
    stopLists = () => {
      stopSummaries();
      for (const list of lists.values()) {
        list.stop();
        list.handle.release();
      }
      lists.clear();
    };

    function parents(): ChatListItem[] {
      return [...lists.values()].flatMap(({ handle }) => handle.current()?.chats ?? []);
    }

    function cornerRows() {
      return parents()
        .filter((parent) => (getRoomCornerSummary(parent.room.id)?.cornerCount ?? 0) > 0)
        .flatMap((parent) =>
          roomOpenCornerRows(getRoomCorners(parent.room.id)).map((item) => ({ parent, item })),
        );
    }

    function notificationRoom(roomId: string) {
      const room = parents().find((item) => item.room.id === roomId);
      if (room) return { room, parentName: undefined };
      const found = cornerRows().find(({ item }) => item.corner.id === roomId);
      return (
        found && {
          room: {
            room: found.item.corner,
            unread: false,
          } as ChatListItem,
          parentName: found.parent.room.name,
        }
      );
    }
    const seen = new Set<string>();
    const startedAt = Date.now();

    async function display(roomId: string, message: RoomViewMessage) {
      if (disposed || current !== generation || seen.has(message.id)) return;
      seen.add(message.id);
      if (seen.size > 1_000) seen.delete(seen.values().next().value!);
      // Replayed socket frames and edits must not turn old content into a new alert.
      if ((message.createdAtMs ?? message.createdAt * 1000) < startedAt) return;
      const found = notificationRoom(roomId);
      if (!found) return;
      const { room, parentName } = found;
      // Most live rows need no network or plugin work. In particular a
      // foreground message must never wait on the notification path.
      if (document.hasFocus() || getOpenBuzzChannelId() === roomId) return;
      const enabled = await getBuzzPushEnabled(identity!.publicKey);
      if (!enabled) return;
      const managed = await readManagedIdentity().catch(() => null);
      const level = managed?.pushLevel ?? (await loadStoredPushLevel(identity!.publicKey));
      const needsReply =
        !room.directMessage &&
        message.reply &&
        !message.mentionPubkeys?.includes(identity!.publicKey);
      const needsTurn =
        message.presentation === 'message' && message.author.kind === 'agent' && message.requestId;
      const view = needsReply || needsTurn ? await reader.room(roomId).catch(() => null) : null;
      const repliedToViewer =
        view?.messages.some(
          (row) => row.id === message.reply?.eventId && row.author.pubkey === identity!.publicKey,
        ) ?? false;
      const turn = view?.latestAgentTurns?.find(
        (item) =>
          item.agentPubkey === message.author.pubkey && item.requestId === message.requestId,
      );
      const finalAgentTurn =
        turn?.status === 'complete' &&
        !view?.messages.some(
          (row) =>
            row.author.pubkey === message.author.pubkey &&
            row.requestId === message.requestId &&
            row.presentation === 'message' &&
            !row.deleted &&
            (row.createdAt > message.createdAt ||
              (row.createdAt === message.createdAt && row.id > message.id)),
        );
      if (
        !desktopMessageMayNotify({
          message,
          room,
          viewerPubkey: identity!.publicKey,
          level,
          repliedToViewer,
          finalAgentTurn,
          openChannelId: getOpenBuzzChannelId(),
          windowFocused: document.hasFocus(),
        })
      )
        return;
      if (!(await native.isPermissionGranted()) || disposed || current !== generation) return;
      const prose = localizeReportTimes(message.text, managed?.timeZone ?? deviceTimeZone());
      const title = desktopNotificationTitle(room, parentName);
      const body = (room.directMessage ? prose : `${message.author.name}: ${prose}`).slice(0, 240);
      await showDesktopMessageNotification(title, body, () => {
        if (disposed || current !== generation) return;
        void import('expo-router').then(({ router }) => {
          if (disposed || current !== generation) return;
          router.navigate({ pathname: '/beeline/chat/[channelId]', params: {
            channelId: roomId, communityId: room.room.workspaceId, notificationMessageId: message.id,
            notificationResponseId: message.id,
          } });
        }).catch(report);
      }, native.sendNotification);
    }

    /** Read the Workspace list, hold each Workspace's Room list, and read each once more. */
    async function refresh(coalesceReconnect = false) {
      if (refreshing) {
        if (coalesceReconnect && reconnectReadPending) return;
        pendingRefresh = true;
        return;
      }
      refreshing = true;
      reconnectReadPending = coalesceReconnect;
      try {
        const workspaces = await reader.workspaces();
        reconnectReadPending = false;
        if (disposed || current !== generation) return;
        const ids = new Set(workspaces.workspaces.map((workspace) => workspace.id));
        for (const [id, list] of lists) {
          if (ids.has(id)) continue;
          list.stop();
          list.handle.release();
          lists.delete(id);
        }
        for (const id of ids) {
          const held = lists.get(id);
          if (held) {
            held.handle.force();
            continue;
          }
          const handle = acquireChatList(
            { relayUrl, viewerPubkey: identity!.publicKey, workspaceId: id },
            // Notifications need the list current whenever the app runs.
            { visible: () => true, onError: report },
          );
          lists.set(id, { handle, stop: handle.subscribe(() => void follow()) });
        }
        // A covering refresh reads the corners again too.
        cornerKeys.clear();
        await follow();
      } catch (error) {
        report(error);
      } finally {
        refreshing = false;
        reconnectReadPending = false;
        if (pendingRefresh && !disposed && current === generation) {
          pendingRefresh = false;
          void refresh();
        }
      }
    }

    /** Follow the held Room lists: read the corners they name and watch every Room for messages. */
    async function follow() {
      if (following) {
        pendingFollow = true;
        return;
      }
      following = true;
      try {
        const views = [...lists.values()].flatMap(({ handle }) => {
          const view = handle.current();
          return view ? [view] : [];
        });
        const rooms = views.flatMap((view) => view.chats);
        // A corner is its own Room and its messages do not ride the parent's
        // socket filter. Read each active parent with corners so the same
        // signed-in member can receive an exact tag there too.
        const cornerCount = (room: ChatListItem) =>
          getRoomCornerSummary(room.room.id)?.cornerCount ?? 0;
        const cornerParents = rooms.filter((room) => cornerCount(room) > 0);
        const parentIds = new Set(cornerParents.map((room) => room.room.id));
        for (const id of cornerKeys.keys()) if (!parentIds.has(id)) cornerKeys.delete(id);
        const changed = cornerParents.flatMap((room) => {
          const key = JSON.stringify(getRoomCornerSummary(room.room.id));
          return cornerKeys.get(room.room.id) === key ? [] : [{ id: room.room.id, key }];
        });
        if (changed.length) {
          const marks = changed.map(({ id }) => cornerReadMark(id));
          const cornerReads = await Promise.all(changed.map(({ id }) => reader.corners(id)));
          if (disposed || current !== generation) return;
          cornerReads.forEach((result, index) => {
            const { id, key } = changed[index]!;
            applyCornerListRead(id, result, marks[index]!);
            cornerKeys.set(id, key);
          });
        }
        const filters = [
          ...views.flatMap((view) => view.watchFilters),
          ...cornerRows().map(({ item }) => ({ '#h': [item.corner.id] })),
        ];
        const nextKey = chatWatchFiltersKey(filters);
        if (nextKey === watchKey) return;
        const nextStop = filters.length
          ? await live.register(filters, (event) => {
              const wire = event.monolithLive;
              if (wire.type === 'message-delta')
                void display(wire.roomId, wire.message).catch(report);
            })
          : undefined;
        if (disposed || current !== generation) {
          nextStop?.();
          return;
        }
        stopRooms?.();
        stopRooms = nextStop;
        watchKey = nextKey;
      } catch (error) {
        report(error);
      } finally {
        following = false;
        if (pendingFollow && !disposed && current === generation) {
          pendingFollow = false;
          void follow();
        }
      }
    }

    const workspaceStop = await live.register([], (event) => {
      if (!invalidatesWorkspaceList(event)) return;
      const isReconnect =
        !event.missedUpdates &&
        event.monolithLive.type === 'invalidate' &&
        event.monolithLive.reason === 'reconnect';
      // Drop pre-open reconnect invalidations because subscribeConnected covers them;
      // server missed-updates always queue a covering read, even during initial/reconnect reads.
      if (isReconnect && (!initialReadDone || !live.commandState().ready)) return;
      void refresh(isReconnect);
    });
    if (disposed || current !== generation) {
      workspaceStop();
      return;
    }
    stopWorkspaces = workspaceStop;
    // Clients never poll: workspace-level invalidate events and the
    // room/corner subscriptions' message-deltas are the ordinary drive. The
    // one exception is a genuine reconnect, where the socket itself may have
    // missed events while it was down — a single covering re-read then, not
    // a recurring timer, is what reconciles it.
    stopConnected = live.subscribeConnected(() => {
      if (!initialReadDone || disposed || current !== generation) return;
      void refresh(true);
    });
    await refresh();
    initialReadDone = true;
  }

  function report(error: unknown) {
    console.warn('[desktop-notifications]', error);
  }
  stopSession = subscribeClientReset(() => void startForIdentity().catch(report));
  void startForIdentity().catch(report);
  return () => {
    disposed = true;
    generation += 1;
    stopSession?.();
    stopLists?.();
    stopRooms?.();
    stopWorkspaces?.();
    stopConnected?.();
  };
}
