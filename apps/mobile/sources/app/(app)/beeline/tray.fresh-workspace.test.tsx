import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isWorkspaceListView } from '@beeline/api-contract/phone';
import { mobileSurfaceCache, surfaceAddress } from '@/buzz/surface-storage';
import { loadActiveCommunityId, saveActiveCommunityId } from '@/buzz/community-storage';

const state = vi.hoisted(() => ({
  focused: true,
  listener: null as null | ((event: any) => void),
  request: vi.fn(),
  list: { workspaces: [{ id: 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb', name: 'Tubing Crew' }] } as {
    workspaces: { id: string; name: string }[];
  },
}));

vi.mock('tamagui', async () =>
  (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts(),
);
vi.mock('lucide-react-native', async () =>
  (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts(),
);
vi.mock('react-native', () => ({
  Platform: {
    OS: 'ios',
    select: (choices: Record<string, unknown>) => choices.ios ?? choices.default,
  },
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock('expo-router', () => ({
  useLocalSearchParams: () => ({}),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  router: { push: vi.fn(), replace: vi.fn() },
}));
vi.mock('@/utils/responsive', () => ({ useIsDesktop: () => false }));
vi.mock('@/buzz/latency-route-hook', () => ({ useLatencyRouteFrame: () => undefined }));
vi.mock('@/buzz/use-relative-time-refresh', () => ({ useRelativeTimeRefresh: () => undefined }));
vi.mock('@/auth/buzz-identity-storage', () => ({
  getEffectiveRelayUrl: async () => 'https://relay.test',
  loadBuzzIdentity: async () => ({ publicKey: 'viewer', secretKey: new Uint8Array(32) }),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
  },
}));
vi.mock('@/buzz/use-surface-focus', () => ({ useSurfaceFocus: () => state.focused }));
vi.mock('@/sync/transport/live-connection', () => ({
  sharedLiveConnection: () => ({
    register: async (_filters: unknown, listener: (event: any) => void) => {
      state.listener = listener;
      return () => {
        state.listener = null;
      };
    },
  }),
}));
vi.mock('@/buzz/surface-storage', async () => {
  const { SurfaceRegistry } = await import('@/buzz/surface-registry');
  const { SurfaceResponseCache } = await import('@/buzz/surface-registry');
  return {
    surfaceAddress: (relayOrigin: string, viewerPubkey: string, endpoint: string) => ({
      relayOrigin,
      viewerPubkey,
      endpoint,
    }),
    mobileSurfaceCache: new SurfaceRegistry(
      new SurfaceResponseCache({
        get: async () => null,
        set: async () => undefined,
        remove: async () => undefined,
      }),
    ),
  };
});
vi.mock('@/sync/transport/room-view-client', () => ({
  RoomViewClient: class {
    async workspaces() {
      return {
        ...(await state.request()),
        viewer: { pubkey: 'a'.repeat(64), kind: 'human', name: 'Viewer' },
        truncated: false,
        watchFilters: [],
      };
    }
  },
}));
vi.mock('@/buzz/work-board-store', () => ({
  useWorkBoard: (id: string) =>
    id
      ? {
          workspaceId: id,
          workspaceName: 'Tubing Crew',
          viewerId: 'viewer',
          items: [],
          chats: [],
          people: [],
        }
      : null,
  useWorkBoardUnavailable: () => false,
  loadWorkBoard: async () => undefined,
}));
vi.mock('@/ui/screens/tags/WorkBoard', () => ({
  WorkBoard: () => React.createElement('WorkBoard', { testID: 'work-board' }),
}));
vi.mock('@/components/buzz/SurfaceGlyphLoader', () => ({
  SurfaceGlyphLoader: () => React.createElement('SurfaceGlyphLoader'),
}));
vi.mock('@/buzz/work-board-reply', () => ({ sendWorkReply: async () => true }));
vi.mock('@/buzz/corner-navigation', () => ({
  messageJumpHref: () => ({}),
  navigateToRoom: () => undefined,
}));
vi.mock('@/push/push-room-prefetch', () => ({ prefetchPushRoom: () => undefined }));
vi.mock('@/sync/transport/monolith-operation', () => ({
  monolithPhoneOperation: async () => undefined,
}));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: async () => undefined }));

import TrayScreen from './tray';

const hosts = (tree: ReactTestRenderer, testID: string) =>
  tree.root.findAll((node: any) => typeof node.type === 'string' && node.props.testID === testID);
const loaders = (tree: ReactTestRenderer) =>
  tree.root.findAll((node: any) => node.type === 'SurfaceGlyphLoader');
const mounted: ReactTestRenderer[] = [];

beforeEach(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  state.list = {
    workspaces: [{ id: 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb', name: 'Tubing Crew' }],
  };
  state.request.mockReset().mockImplementation(async () => state.list);
  state.listener = null;
  state.focused = true;
  mobileSurfaceCache.clear();
  mobileSurfaceCache.publish(
    surfaceAddress('https://relay.test', 'viewer', '/workspaces'),
    {
      workspaces: [],
      viewer: { pubkey: 'a'.repeat(64), kind: 'human', name: 'Viewer' },
      truncated: false,
      watchFilters: [],
    },
    isWorkspaceListView,
  );
  await saveActiveCommunityId('viewer', null);
});
afterEach(async () => {
  for (const tree of mounted.splice(0)) await act(async () => tree.unmount());
});

it('shows the Tasks list when no Workspace is saved but the viewer belongs to one', async () => {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<TrayScreen />);
  });
  mounted.push(tree);
  await vi.waitFor(() => expect(hosts(tree, 'work-board')).toHaveLength(1));
  expect(hosts(tree, 'tray-no-workspace')).toHaveLength(0);
  expect(state.request).toHaveBeenCalled();
  expect(loaders(tree)).toHaveLength(0);
});

it('keeps a failed discovery unresolved and reads again on reconnect', async () => {
  state.request.mockRejectedValueOnce(new Error('connection lost'));
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<TrayScreen />);
  });
  mounted.push(tree);
  expect(state.request).toHaveBeenCalledTimes(1);
  expect(hosts(tree, 'tray-no-workspace')).toHaveLength(0);
  expect(loaders(tree)).toHaveLength(1);
  await act(async () => {
    state.listener?.({ monolithLive: { type: 'invalidate', roomId: '', reason: 'reconnect' } });
  });
  expect(state.request).toHaveBeenCalledTimes(2);
  expect(hosts(tree, 'work-board')).toHaveLength(1);
  expect(loaders(tree)).toHaveLength(0);
});

it('discovers membership added after a confirmed empty list', async () => {
  state.list = { workspaces: [] };
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(<TrayScreen />);
  });
  mounted.push(tree);
  expect(hosts(tree, 'tray-no-workspace')).toHaveLength(1);
  state.list = {
    workspaces: [{ id: 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb', name: 'Tubing Crew' }],
  };
  await act(async () => {
    state.listener?.({
      monolithLive: { type: 'invalidate', roomId: '', reason: 'postgres:memberships' },
    });
  });
  expect(hosts(tree, 'work-board')).toHaveLength(1);
  expect(hosts(tree, 'tray-no-workspace')).toHaveLength(0);
});

it.each(['postgres:memberships', 'postgres:workspaces', 'reconnect'])(
  'covers an invalidation during an outstanding read: %s',
  async (reason) => {
    let complete!: (value: { workspaces: { id: string; name: string }[] }) => void;
    state.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = create(<TrayScreen />);
    });
    mounted.push(tree);
    expect(state.request).toHaveBeenCalledTimes(1);
    await act(async () => {
      state.listener?.({ monolithLive: { type: 'invalidate', roomId: '', reason } });
      state.listener?.({ monolithLive: { type: 'invalidate', roomId: '', reason } });
    });
    expect(state.request).toHaveBeenCalledTimes(1);
    await act(async () => {
      complete({ workspaces: [] });
    });
    expect(state.request).toHaveBeenCalledTimes(2);
    expect(hosts(tree, 'work-board')).toHaveLength(1);
    expect(hosts(tree, 'tray-no-workspace')).toHaveLength(0);
    expect(loaders(tree)).toHaveLength(0);
  },
);

it.each(['empty', 'failed', 'stale workspace'])(
  'starts a covering read after refocus when the older read returns %s',
  async (outcome) => {
    let complete!: (value: { workspaces: { id: string; name: string }[] }) => void;
    let fail!: (reason: Error) => void;
    state.request.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          complete = resolve;
          fail = reject;
        }),
    );
    state.list = { workspaces: [] };
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = create(<TrayScreen />);
    });
    mounted.push(tree);
    expect(state.request).toHaveBeenCalledTimes(1);
    await act(async () => {
      state.focused = false;
      tree.update(<TrayScreen />);
    });
    expect(state.listener).toBeNull();
    state.list = {
      workspaces: [{ id: 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb', name: 'Tubing Crew' }],
    };
    await act(async () => {
      state.focused = true;
      tree.update(<TrayScreen />);
    });
    expect(state.request).toHaveBeenCalledTimes(1);
    await act(async () => {
      if (outcome === 'failed') fail(new Error('old connection lost'));
      else
        complete({
          workspaces:
            outcome === 'empty'
              ? []
              : [{ id: 'cccccccc-3333-4333-8333-cccccccccccc', name: 'Old Workspace' }],
        });
    });
    expect(state.request).toHaveBeenCalledTimes(2);
    expect(await loadActiveCommunityId('viewer')).toBe('bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb');
    expect(hosts(tree, 'work-board')).toHaveLength(1);
    expect(hosts(tree, 'tray-no-workspace')).toHaveLength(0);
    expect(loaders(tree)).toHaveLength(0);
  },
);
