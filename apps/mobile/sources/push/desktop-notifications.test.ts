import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  invoke: vi.fn(),
  summaries: new Map<string, { cornerCount: number; revision: number }>(),
  summaryListeners: new Set<() => void>(),
  corners: vi.fn(async (_roomId: string) => ({ corners: [] })),
  workspaces: vi.fn(async () => ({ workspaces: [{ id: 'workspace' }] })),
  acquireChatList: vi.fn((_scope: { workspaceId: string }) => ({
    current: () => ({
      chats: ['parent-a', 'parent-b'].map((id) => ({ room: { id, name: id } })),
      watchFilters: [],
    }),
    subscribe: () => () => {},
    release() {},
    force() {},
  })),
  live: undefined as unknown as import('@/sync/transport/live-connection').LiveConnection,
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'macos' },
  NativeModules: {},
  NativeEventEmitter: class {
    addListener() {
      return { remove: () => {} };
    }
  },
  AppState: {
    currentState: 'active',
    addEventListener: () => ({ remove: () => {} }),
  },
}));
vi.mock('react', () => ({
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));
vi.mock('@/auth/monolith-session', () => ({
  MonolithRequestTimeoutError: class MonolithRequestTimeoutError extends Error {},
  MonolithSessionChangedError: class MonolithSessionChangedError extends Error {},
  monolithSession: { authorization: async () => 'fixture-access', invalidateAuthorization: vi.fn() },
}));
vi.mock('@/utils/isTauri', () => ({ isTauri: () => true }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: fixture.invoke }));
vi.mock('@tauri-apps/plugin-notification', () => ({
  isPermissionGranted: async () => true,
  requestPermission: async () => 'granted',
}));
vi.mock('@/auth/buzz-identity-storage', () => ({
  loadBuzzIdentity: async () => ({ publicKey: 'viewer' }),
  getEffectiveRelayUrl: async () => 'http://relay',
}));
vi.mock('@/sync/client-reset', () => ({ subscribeClientReset: () => () => {} }));
vi.mock('@/buzz/open-room-tracker', () => ({ getOpenBuzzChannelId: () => null }));
vi.mock('./buzz-push-registration', () => ({ getBuzzPushEnabled: async () => true }));
vi.mock('./push-level-storage', () => ({ loadStoredPushLevel: async () => 'all' }));
vi.mock('@/buzz/managed-identity-surface', () => ({ readManagedIdentity: async () => null }));
vi.mock('@/sync/transport/live-connection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/sync/transport/live-connection')>();
  return {
    ...actual,
    sharedLiveConnection: () => fixture.live,
  };
});
vi.mock('@/sync/transport', () => ({
  RoomViewClient: class {
    workspaces() {
      return fixture.workspaces();
    }
    corners(roomId: string) {
      return fixture.corners(roomId);
    }
  },
}));
vi.mock('@/buzz/chat-list-store', () => ({
  acquireChatList: (scope: { workspaceId: string }) => fixture.acquireChatList(scope),
}));
vi.mock('@/buzz/room-corner-store', () => ({
  applyCornerListRead() {},
  cornerReadMark: () => ({}),
  getRoomCorners: () => [],
  roomOpenCornerRows: () => [],
  getRoomCornerSummary: (roomId: string) => fixture.summaries.get(roomId),
  subscribeRoomCornerSummaries: (listener: () => void) => {
    fixture.summaryListeners.add(listener);
    return () => fixture.summaryListeners.delete(listener);
  },
}));

import { LiveConnection } from '@/sync/transport/live-connection';
import { showClickableDesktopNotification, showDesktopMessageNotification, startDesktopNotifications } from './desktop-notifications';

class FakeSocket {
  static readonly OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 0;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  onerror?: () => void;
  constructor(_url: string, _protocols?: string[]) {
    FakeSocket.instances.push(this);
  }
  send(_frame: string) {}
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  emit(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.();
  }
}

beforeEach(() => {
  FakeSocket.instances = [];
  fixture.summaries.clear();
  fixture.summaryListeners.clear();
  fixture.corners.mockReset().mockImplementation(async () => ({ corners: [] }));
  fixture.workspaces.mockReset().mockImplementation(async () => ({ workspaces: [{ id: 'workspace' }] }));
  fixture.acquireChatList.mockClear();
  vi.stubGlobal('WebSocket', FakeSocket);
  fixture.live = new LiveConnection({
    authorization: async () => 'fixture-access',
    liveUrl: () => 'ws://relay/v1/phone/live',
    subscribeIdentityChange: () => () => {},
  });
});

afterEach(() => {
  fixture.live.dispose();
  vi.unstubAllGlobals();
});

it('re-reads corners only for the parent whose corner summary changed', async () => {
  fixture.summaries.set('parent-a', { cornerCount: 1, revision: 1 });
  fixture.summaries.set('parent-b', { cornerCount: 2, revision: 1 });
  const stop = startDesktopNotifications();
  await vi.waitFor(() => expect(fixture.corners).toHaveBeenCalledTimes(2));
  expect(fixture.corners.mock.calls.map(([roomId]) => roomId).sort()).toEqual([
    'parent-a',
    'parent-b',
  ]);

  fixture.corners.mockClear();
  fixture.summaries.set('parent-a', { cornerCount: 1, revision: 2 });
  for (const listener of fixture.summaryListeners) listener();
  await vi.waitFor(() => expect(fixture.corners).toHaveBeenCalledOnce());
  expect(fixture.corners).toHaveBeenCalledWith('parent-a');

  fixture.corners.mockClear();
  for (const listener of fixture.summaryListeners) listener();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(fixture.corners).not.toHaveBeenCalled();
  stop();
});


it('focuses the desktop window and runs the delivery-specific callback on a web notification click', () => {
  const focus = vi.fn();
  const open = vi.fn();
  let shown: EventTarget;
  class ClickableNotification extends EventTarget {
    constructor() { super(); shown = this; }
    close() {}
  }
  vi.stubGlobal('window', { Notification: ClickableNotification, focus });
  try {
    expect(showClickableDesktopNotification('Room', 'Reply', open)).toBe(true);
    shown!.dispatchEvent(new Event('click'));
    expect(focus).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
    window.Notification = function () {} as unknown as typeof Notification;
    expect(showClickableDesktopNotification('Room', 'Reply', open)).toBe(false);
  } finally { vi.unstubAllGlobals(); }
});

it.each([true, false, null])('opens a native desktop message only when the banner is clicked (%s)', async (opened) => {
  vi.stubGlobal('window', {});
  fixture.invoke.mockResolvedValueOnce(opened);
  const open = vi.fn();
  const send = vi.fn();
  await showDesktopMessageNotification('Room', 'Reply', open, send);
  expect(fixture.invoke).toHaveBeenLastCalledWith('desktop_notify_message', { title: 'Room', body: 'Reply' });
  expect(open).toHaveBeenCalledTimes(opened === true ? 1 : 0);
  if (opened === null) expect(send).toHaveBeenCalledExactlyOnceWith({ title: 'Room', body: 'Reply' });
  else expect(send).not.toHaveBeenCalled();
});

it('queues missed-updates during initial follow and reconnect reads while coalescing actual reconnects', async () => {
  fixture.summaries.set('parent-a', { cornerCount: 1, revision: 1 });
  let resolveInitialRead!: (value: { workspaces: { id: string }[] }) => void;
  fixture.workspaces.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveInitialRead = resolve;
      }),
  );
  let resolveInitialCorners!: (value: { corners: never[] }) => void;
  fixture.corners.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveInitialCorners = resolve;
      }),
  );
  const stop = startDesktopNotifications();
  try {
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    await vi.waitFor(() => expect(fixture.workspaces).toHaveBeenCalledTimes(1));
    const socket1 = FakeSocket.instances[0]!;
    // Opening the initial socket while the opening read is in flight must not double-refresh.
    socket1.open();
    // Stale first workspace snapshot returns, leaving initial follow() pending on corners().
    resolveInitialRead({ workspaces: [{ id: 'workspace' }] });
    await vi.waitFor(() => expect(fixture.corners).toHaveBeenCalledTimes(1));

    // A server missed-updates frame arriving while initial follow() is still pending
    // (before initialReadDone flips true) must queue a covering workspace read.
    fixture.workspaces.mockResolvedValueOnce({
      workspaces: [{ id: 'workspace' }, { id: 'workspace-during-follow' }],
    });
    socket1.emit({ type: 'missed-updates', roomIds: [], streams: [], workspace: true });
    resolveInitialCorners({ corners: [] });
    await vi.waitFor(() => expect(fixture.workspaces).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(fixture.acquireChatList).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: 'workspace-during-follow' }),
      ),
    );

    // Server missed-updates on an idle already-connected socket does not fire subscribeConnected.
    fixture.workspaces.mockResolvedValueOnce({
      workspaces: [
        { id: 'workspace' },
        { id: 'workspace-during-follow' },
        { id: 'workspace-after-idle' },
      ],
    });
    socket1.emit({ type: 'missed-updates', roomIds: [], streams: [], workspace: true });
    await vi.waitFor(() => expect(fixture.workspaces).toHaveBeenCalledTimes(3));
    await vi.waitFor(() =>
      expect(fixture.acquireChatList).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: 'workspace-after-idle' }),
      ),
    );

    // Actual disconnect drops the pre-open reconnect invalidation and runs one refresh on open.
    let resolveReconnectRead!: (value: { workspaces: { id: string }[] }) => void;
    fixture.workspaces.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReconnectRead = resolve;
        }),
    );
    socket1.drop();
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fixture.workspaces).toHaveBeenCalledTimes(3);

    const socket2 = FakeSocket.instances[1]!;
    socket2.open();
    await vi.waitFor(() => expect(fixture.workspaces).toHaveBeenCalledTimes(4));

    // A synthetic reconnect invalidation while that reconnect read is in flight coalesces.
    fixture.live.refreshRoom();
    resolveReconnectRead({
      workspaces: [
        { id: 'workspace' },
        { id: 'workspace-during-follow' },
        { id: 'workspace-after-idle' },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fixture.workspaces).toHaveBeenCalledTimes(4);

    // By contrast, a real server missed-updates frame arriving during a paused reconnect read
    // whose snapshot may be stale must NOT coalesce and must queue a covering read.
    let resolveStaleReconnectRead!: (value: { workspaces: { id: string }[] }) => void;
    fixture.workspaces.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStaleReconnectRead = resolve;
        }),
    );
    socket2.drop();
    await vi.waitFor(() => expect(FakeSocket.instances).toHaveLength(3));
    const socket3 = FakeSocket.instances[2]!;
    socket3.open();
    await vi.waitFor(() => expect(fixture.workspaces).toHaveBeenCalledTimes(5));

    fixture.workspaces.mockResolvedValueOnce({
      workspaces: [
        { id: 'workspace' },
        { id: 'workspace-during-follow' },
        { id: 'workspace-after-idle' },
        { id: 'workspace-during-reconnect' },
      ],
    });
    socket3.emit({ type: 'missed-updates', roomIds: [], streams: [], workspace: true });
    resolveStaleReconnectRead({
      workspaces: [
        { id: 'workspace' },
        { id: 'workspace-during-follow' },
        { id: 'workspace-after-idle' },
      ],
    });
    await vi.waitFor(() => expect(fixture.workspaces).toHaveBeenCalledTimes(6));
    await vi.waitFor(() =>
      expect(fixture.acquireChatList).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: 'workspace-during-reconnect' }),
      ),
    );
  } finally {
    stop();
  }
});
