import React from 'react';
// @ts-expect-error No renderer declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  View: 'View', Text: 'Text', Image: 'Image', ScrollView: 'ScrollView',
  Platform: { OS: 'web' }, NativeModules: {},
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
}));
vi.mock('expo-image', () => ({ Image: 'ExpoImage' }));
vi.mock('@/auth/monolith-session', () => ({
  MonolithRequestTimeoutError: class extends Error {},
  monolithSession: { authorization: async () => 'fixture-access' },
}));
vi.mock('@/buzz/runtime-config', () => ({ getBuzzRuntimeConfig: () => ({ monolithUrl: 'http://fixture.invalid' }) }));
vi.mock('@/buzz/room-corner-store', () => ({
  acceptCornerStatusFrame: vi.fn(), noteCornerLaneReleased: vi.fn(),
  noteCornerLaneSubscribed: vi.fn(), noteCornerSocketDropped: vi.fn(), noteRoomCornersChanged: vi.fn(),
}));
vi.mock('@/buzz/artifact-link', () => ({
  subscribeArtifactBytesPurge: () => () => {}, fetchArtifactText: vi.fn(),
}));
vi.mock('./IndexRow', () => ({ IndexRow: 'IndexRow' }));
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-reanimated', () => ({ default: { View: 'AnimatedView' } }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

import { ArtifactImage } from './ArtifactMedia';
import { reconnectNow, resetSharedLiveConnection, sharedLiveConnection, useConnectionFailure } from '@/sync/transport/live-connection';

class Socket {
  static instances: Socket[] = [];
  readyState = 0;
  requests: { id: string; op: string }[] = [];
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor() { Socket.instances.push(this); }
  send(frame: string) { const value = JSON.parse(frame); if (value.t === 'req') this.requests.push(value); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  drop() { this.close(); this.onclose?.(); }
  reply(index: number, result: unknown) { this.onmessage?.({ data: JSON.stringify({ t: 'res', id: this.requests[index].id, ok: true, result }) }); }
}
const ID = '11111111-1111-4111-8111-111111111111';
const attachment = { url: `/v1/media/${ID}`, name: 'image.png', mimeType: 'image/png', size: 3 };
let tree: any;
function BannerProbe() { return React.createElement('Banner', { failed: useConnectionFailure() }); }
async function render() {
  await act(async () => { tree = create(<><BannerProbe /><ArtifactImage attachment={attachment} fit="cover" testID="image" /></>); });
}
async function flush() { await act(async () => { await vi.advanceTimersByTimeAsync(0); }); }
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers(); vi.stubGlobal('WebSocket', Socket); Socket.instances = [];
});
afterEach(async () => {
  if (tree) await act(async () => tree.unmount()); tree = undefined;
  resetSharedLiveConnection(); vi.useRealTimers(); vi.unstubAllGlobals();
});

it('retries a failed direct-URL image once after confirmed socket recovery without reloading healthy images', async () => {
  const connection = sharedLiveConnection();
  const failed = connection.request('reactToMessage', { roomId: 'a', messageId: 'm', emoji: '👍' }).catch(error => error);
  await flush(); const first = Socket.instances[0]; first.open(); first.drop(); await failed;
  await flush(); Socket.instances[1].drop(); await flush();
  connection.reconnectNow(); await flush(); const socket = Socket.instances[2]; socket.open();

  await render();
  expect(tree.root.findByType('Banner').props.failed).toBe(true);
  expect(tree.root.findByType('img').props.src).toBe(`http://fixture.invalid/v1/media/${ID}`);

  // Simulate direct image fetch failure while offline.
  await act(async () => tree.root.findByType('img').props.onError());
  expect(tree.root.findByProps({ testID: 'artifact-image-failed' })).toBeDefined();

  // Confirmed reconnect clears the banner and retries the direct image once.
  await act(async () => reconnectNow());
  expect(tree.root.findByProps({ testID: 'artifact-image-failed' })).toBeDefined();
  await act(async () => socket.reply(0, { workspaces: [] }));
  expect(tree.root.findByType('Banner').props.failed).toBe(false);
  expect(tree.root.findAllByProps({ testID: 'artifact-image-failed' })).toHaveLength(0);
  expect(tree.root.findByType('img').props.src).toBe(`http://fixture.invalid/v1/media/${ID}`);
  expect(Socket.instances).toHaveLength(3);
});
