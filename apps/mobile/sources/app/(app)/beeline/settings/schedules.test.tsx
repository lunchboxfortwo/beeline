// This suite exercises an installed old-server path, with explicit legacy negotiation.


vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('@/sync/storage', () => ({ useLocalSetting: () => 'medium' }));
vi.mock('@/utils/responsive', () => ({ useIsDesktop: () => false }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn(async (_text: string) => true) }));
vi.mock('expo-haptics', () => ({ ImpactFeedbackStyle: { Light: 'Light' }, impactAsync: async () => undefined }));
vi.mock('react-native-keyboard-controller', async () => { const R = await import('react'); return { KeyboardAvoidingView: (props: any) => R.createElement('View', props, props.children) }; });

import React from 'react';
// @ts-expect-error No renderer declarations.
import { act, create } from 'react-test-renderer';
import { beforeEach, expect, it, vi } from 'vitest';
const room = vi.hoisted(() => vi.fn(async () => ({ room: { name: 'Room' }, viewer: { permissions: { manage: true } }, members: [{ identity: { kind: 'agent', pubkey: 'agent-1', name: 'Hoots' } }] })));
const operation = vi.hoisted(() => vi.fn(async (name: string, _input?: unknown) => name === 'readScheduledWork' ? { roomName: 'Room', agentNames: [['agent-1', 'Hoots']], recentRuns: [{ routineId: 'daily', roomId: 'room', messageId: 'posted', text: 'Posted morning summary', at: 1790000000 }], schedules: [
  { id: 'daily', roomId: 'room', agentId: 'agent-1', cadence: { kind: 'interval', everyMinutes: 60 }, message: 'Morning summary', nextRunAt: 1790000000, runCount: 14 },
  { id: 'video', title: 'Post youtube video', maxRuns: 1, roomId: 'corner-1', agentId: 'agent-1', cadence: { kind: 'interval', everyMinutes: 1440 }, message: 'Start the workflow', nextRunAt: 1790000000, runCount: 2, workflowSlug: 'post_youtube_video', corner: { id: 'corner-1', name: 'video' } },
], subscriptions: [{ id: 'sub', roomId: 'room', agentId: 'agent-1', source: 'repository', event: 'issue.opened', repository: 'owner/widgets', prompt: 'Triage new issues.', firedCount: 3 }] } : {}));
const focus = vi.hoisted(() => ({ active: true }));
vi.mock('@/buzz/use-surface-focus', () => ({ useSurfaceFocus: () => focus.active }));
const params = vi.hoisted(() => ({ value: { roomId: 'room', workspaceId: 'ws' } as Record<string, string> }));
const router = vi.hoisted(() => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn() }));
vi.mock('expo-router', () => ({ router, useLocalSearchParams: () => params.value, useFocusEffect: (effect: any) => React.useEffect(effect, [effect]) }));
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const host = (name: string) => (props: any) => createElement(name, props, props.children);
  return { AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) }, Platform: { OS: 'ios', select: (options: any) => options.ios ?? options.default }, StyleSheet: { flatten: (style: any): any => Array.isArray(style) ? Object.assign({}, ...style.map((part: any) => Array.isArray(part) ? Object.assign({}, ...part) : part)) : style }, Pressable: host('Pressable'), TouchableOpacity: host('TouchableOpacity'), Text: host('Text'), ScrollView: host('ScrollView'), View: host('View') };
});
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('@expo/vector-icons/Ionicons', () => ({ default: () => null }));
vi.mock('@/utils/use-fine-pointer', () => ({ useFinePointer: () => false }));
vi.mock('@/components/buzz/WorkflowRunLine', () => ({ WorkflowRunLine: () => null }));
vi.mock('@/components/buzz/SurfaceGlyphLoader', () => ({ SurfaceGlyphLoader: () => null }));
vi.mock('@/auth/buzz-identity-storage', () => ({ loadBuzzIdentity: async () => ({ publicKey: 'viewer' }), getEffectiveRelayUrl: async () => 'http://local' }));
vi.mock('@/sync/transport/room-view-client', () => ({ RoomViewClient: class { room = room; } }));
const roomView = vi.hoisted(() => ({ manage: true, reads: [] as (string | undefined)[] }));
vi.mock('@/ui/screens/members/use-room-view', () => ({ useRoomView: (roomId: string | undefined) => {
  roomView.reads.push(roomId);
  return { room: roomId ? { viewer: { permissions: { manage: roomView.manage } } } : null };
} }));
const PhoneError = vi.hoisted(() => class MonolithPhoneOperationError extends Error {
  constructor(readonly operation: string, readonly status: number, readonly code: string) {
    super(`Monolith ${operation} failed (${status}): ${code}`);
    this.name = 'MonolithPhoneOperationError';
  }
});
vi.mock('@/sync/transport/monolith-operation', () => ({ monolithPhoneOperation: operation, MonolithPhoneOperationError: PhoneError }));
vi.mock('@/sync/transport/live-connection', () => ({ sharedLiveConnection: () => ({
  register: async () => () => undefined,
}) }));
vi.mock('@/buzz/surface-storage', () => {
  const values = new Map<string, unknown>();
  const listeners = new Map<string, Set<() => void>>();
  const key = (address: { endpoint: string; params?: Record<string, unknown> }) =>
    `${address.endpoint}:${JSON.stringify(address.params ?? {})}`;
  const notify = (address: { endpoint: string; params?: Record<string, unknown> }) =>
    listeners.get(key(address))?.forEach((listener) => listener());
  return {
    surfaceAddress: (_relay: string, _viewer: string, endpoint: string, params?: Record<string, unknown>) =>
      ({ endpoint, params }),
    mobileSurfaceCache: {
      clear: () => { values.clear(); listeners.forEach((items) => items.forEach((listener) => listener())); },
      peek: (address: { endpoint: string; params?: Record<string, unknown> }) => values.get(key(address)) ?? null,
      read: async (address: { endpoint: string; params?: Record<string, unknown> }) => values.get(key(address)) ?? null,
      write: async (address: { endpoint: string; params?: Record<string, unknown> }, value: unknown) => {
        values.set(key(address), value); notify(address);
      },
      fetch: async (address: { endpoint: string; params?: Record<string, unknown> }, _guard: unknown,
        request: () => Promise<unknown>) => { const value = await request(); values.set(key(address), value); notify(address); return value; },
      subscribe: (address: { endpoint: string; params?: Record<string, unknown> }, listener: () => void) => {
        const items = listeners.get(key(address)) ?? new Set<() => void>();
        items.add(listener); listeners.set(key(address), items);
        return () => { items.delete(listener); };
      },
    },
  };
});
import { mobileSurfaceCache } from '@/buzz/surface-storage';
import { ThreadGlyph, typeStyle } from '@/ui/grammar';
import { resetClientState } from '@/sync/client-reset';
import { scheduleTrigger, scheduleWhere, subscriptionWhere, subscriptionTitle, subscriptionWhen } from '@/buzz/scheduled-work';
import * as Clipboard from 'expo-clipboard';
import ScheduledWork, { orderScheduledWork } from './schedules';
import PromptSchedule from './schedule';
import Subscription from './subscription';

beforeEach(() => {
  focus.active = true;
  resetClientState();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  router.push.mockClear();
  router.back.mockClear();
  operation.mockClear();
  mobileSurfaceCache.clear();
});

/** The pressable row itself, not the part that passes its testID down. */
const press = (tree: any, testID: string) =>
  tree.root.find((node: any) => node.props?.testID === testID && typeof node.props.onPress === 'function').props.onPress();

async function render(element: React.ReactElement) {
  let tree: any;
  await act(async () => { tree = create(element); });
  return tree;
}

it('orders timers soonest first across all call sites, then subscriptions', () => {
  const cornerA = { id: 'a', name: 'A corner' };
  const cornerB = { id: 'b', name: 'B corner' };
  const schedule = (id: string, nextRunAt: number, corner?: typeof cornerA) =>
    ({ id, nextRunAt, corner } as any);
  const subscription = (id: string, corner?: typeof cornerA) => ({ id, corner } as any);
  const ordered = orderScheduledWork(
    [schedule('b-late', 30, cornerB), schedule('room-late', 20),
      schedule('a', 10, cornerA), schedule('room-early', 5), schedule('b-early', 1, cornerB)],
    [subscription('b-sub', cornerB), subscription('room-sub'), subscription('a-sub', cornerA)],
  );
  expect(ordered.map((entry) => entry.value.id)).toEqual([
    'b-early', 'room-early', 'a', 'room-late', 'b-late', 'b-sub', 'room-sub', 'a-sub',
  ]);
});

it('lists every entry as one row in the shared grammar, each opening its own page', async () => {
  params.value = { roomId: 'room', workspaceId: 'ws' };
  const tree = await render(<ScheduledWork />);
  try {
    const row = (testID: string) => tree.root.findByProps({ testID });
    // 'daily' arrives with no title, the way a nameless agent schedule does;
    // the row still reads what it runs from the prompt.
    expect(row('scheduled-work-daily').props).toMatchObject({ label: 'Morning summary' });
    expect(row('scheduled-work-video').props).toMatchObject({ label: 'Post youtube video' });
    expect(row('scheduled-work-video').props.leading).toBeTruthy();
    const videoRow = row('scheduled-work-video');
    const threadGlyph = videoRow.findByType(ThreadGlyph);
    expect(threadGlyph.props.size).toBe(18);
    const glyphSlot = videoRow.findAll(
      (n: any) => n.type === 'YStack' && n.props.height === typeStyle('body', 'medium').lineHeight && n.props.justifyContent === 'center',
    );
    expect(glyphSlot.some((slot: any) => slot.findAllByType(ThreadGlyph).length === 1)).toBe(true);
    expect(row('scheduled-work-daily').props.leading).toBeUndefined();
    expect(row('subscription-sub').props.leading).toBeUndefined();
    expect(row('subscription-sub').props).toMatchObject({ label: 'Triage new issues', detail: 'On new issue in owner/widgets\n@Hoots · this chat' });
    act(() => row('scheduled-work-daily').props.onPress());
    act(() => row('scheduled-work-video').props.onPress());
    act(() => row('subscription-sub').props.onPress());
    expect(router.push.mock.calls.map(([href]) => href)).toEqual([
      { pathname: '/beeline/settings/schedule', params: { roomId: 'room', scheduleId: 'daily' } },
      { pathname: '/beeline/settings/schedule', params: { roomId: 'room', scheduleId: 'video' } },
      { pathname: '/beeline/settings/subscription', params: { roomId: 'room', subscriptionId: 'sub' } },
    ]);
    // No stop control and no delivery timestamps on the list.
    expect(tree.root.findAll((node: any) => /stop|revoke/i.test(String(node.props?.testID ?? ''))).length).toBe(0);
  } finally { await act(async () => tree.unmount()); }
});

it('stops a prompt schedule from its page only after the confirm step', async () => {
  params.value = { roomId: 'room', scheduleId: 'daily' };
  const tree = await render(<PromptSchedule />);
  try {
    expect(tree.root.findByProps({ testID: 'scheduled-work-prompt' }).props.children).toBe('Morning summary');
    expect(tree.root.findByProps({ testID: 'scheduled-work-facts-when' }).props.label).toBe('Schedule');
    await act(async () => press(tree, 'stop-schedule'));
    expect(operation.mock.calls.filter(([name]) => name === 'deleteRoomSchedule')).toHaveLength(0);
    await act(async () => press(tree, 'stop-schedule-confirm'));
    expect(operation).toHaveBeenCalledWith('deleteRoomSchedule', { roomId: 'room', scheduleId: 'daily' });
    expect(router.back).toHaveBeenCalled();
  } finally { await act(async () => tree.unmount()); }
});

it('stops a subscription from its page only after the same confirm step', async () => {
  params.value = { roomId: 'room', subscriptionId: 'sub' };
  const tree = await render(<Subscription />);
  try {
    expect(tree.root.findByProps({ testID: 'scheduled-work-facts-when' }).props.detail).toBe('On new issue in owner/widgets');
    expect(tree.root.findByProps({ testID: 'scheduled-work-prompt' }).props.children).toBe('Triage new issues.');
    await act(async () => press(tree, 'stop-subscription'));
    expect(operation.mock.calls.filter(([name]) => name === 'deleteRoomSubscription')).toHaveLength(0);
    await act(async () => press(tree, 'stop-subscription-confirm'));
    expect(operation).toHaveBeenCalledWith('deleteRoomSubscription', { roomId: 'room', subscriptionId: 'sub' });
    expect(router.back).toHaveBeenCalled();
  } finally { await act(async () => tree.unmount()); }
});

/** Every word the page shows, joined. */
const words = (tree: any) => tree.root.findAll((node: any) => node.type === 'Text')
  .flatMap((node: any) => [node.props.children].flat()).filter((child: unknown) => typeof child === 'string').join(' ');

/**
 * Answers each stop with `failure`, the way the server answered on the phone.
 * With `gone`, the row is deleted once the page has loaded it, so the reads
 * after that stop omit it.
 */
function failStops(failure: (name: string) => Error, gone?: string) {
  const original = operation.getMockImplementation()!;
  let deleted = false;
  operation.mockImplementation(async (name: string, input?: unknown): Promise<any> => {
    if (name === 'deleteRoomSchedule' || name === 'deleteRoomSubscription') {
      deleted = true;
      throw failure(name);
    }
    const value: any = await original(name, input);
    return name === 'readScheduledWork' && gone && deleted ? { ...value,
      schedules: value.schedules.filter((item: any) => item.id !== gone),
      subscriptions: value.subscriptions.filter((item: any) => item.id !== gone) } : value;
  });
  return () => operation.mockImplementation(original);
}

it.each([
  ['schedule', PromptSchedule, { scheduleId: 'daily' }, 'stop-schedule', 'schedule not found', 'schedule-gone'],
  ['subscription', Subscription, { subscriptionId: 'sub' }, 'stop-subscription', 'subscription not found', 'subscription-gone'],
] as const)('R1: shows a %s the server already deleted as stopped, with no error', async (_kind, Page, ids, stopId, code, goneId) => {
  params.value = { roomId: 'room', ...ids };
  const restore = failStops((name) => new PhoneError(name, 404, code), Object.values(ids)[0]);
  const tree = await render(<Page />);
  try {
    await act(async () => press(tree, stopId));
    await act(async () => press(tree, `${stopId}-confirm`));
    expect(tree.root.findAll((node: any) => /stop-error/.test(String(node.props?.testID ?? '')))).toHaveLength(0);
    expect(tree.root.findByProps({ testID: goneId })).toBeTruthy();
    expect(words(tree)).not.toMatch(/Could not|Monolith|404/);
    // The list is read again rather than trusting the stale copy.
    expect(operation.mock.calls.filter(([name]) => name === 'readScheduledWork').length).toBeGreaterThan(1);
  } finally { restore(); await act(async () => tree.unmount()); }
});

it.each([
  ['schedule', PromptSchedule, { scheduleId: 'daily' }, 'stop-schedule', 'deleteRoomSchedule', 503, 'request failed'],
  ['schedule', PromptSchedule, { scheduleId: 'daily' }, 'stop-schedule', 'deleteRoomSchedule', 404, 'room not found'],
  ['subscription', Subscription, { subscriptionId: 'sub' }, 'stop-subscription', 'deleteRoomSubscription', 503, 'request failed'],
] as const)('R1: says a failed %s stop in one plain sentence and tries the stop again', async (kind, Page, ids, stopId, stopOperation, status, code) => {
  params.value = { roomId: 'room', ...ids };
  const restore = failStops((name) => new PhoneError(name, status, code));
  const tree = await render(<Page />);
  try {
    await act(async () => press(tree, stopId));
    await act(async () => press(tree, `${stopId}-confirm`));
    const banner = tree.root.find((node: any) => typeof node.type === 'string' && node.props.testID === `${kind}-stop-error`);
    expect(banner).toBeTruthy();
    expect(words(tree)).toContain(`Could not stop this ${kind}.`);
    expect(words(tree)).toContain('Retry');
    expect(words(tree)).not.toMatch(/MonolithPhoneOperationError|deleteRoom|\(\d{3}\)|not found/);
    expect(router.back).not.toHaveBeenCalled();
    await act(async () => press(tree, `${kind}-stop-error-retry`));
    expect(operation.mock.calls.filter(([name]) => name === stopOperation)).toHaveLength(2);
  } finally { restore(); await act(async () => tree.unmount()); }
});

it.each([
  ['schedule', PromptSchedule, { scheduleId: 'daily' }, 'stop-schedule'],
  ['subscription', Subscription, { subscriptionId: 'sub' }, 'stop-subscription'],
] as const)('cancels a %s stop without changing the routine', async (_kind, Page, ids, stopId) => {
  params.value = { roomId: 'room', ...ids };
  const tree = await render(<Page />);
  try {
    await act(async () => press(tree, stopId));
    const cancel = tree.root.find((node: any) => node.type === 'Button' && node.props.testID === `${stopId}-cancel`);
    const confirm = tree.root.find((node: any) => node.type === 'Button' && node.props.testID === `${stopId}-confirm`);
    const row = (node: any): any => node.parent.type === 'XStack' ? node.parent : row(node.parent);
    expect(row(cancel) === row(confirm)).toBe(true);
    await act(async () => press(tree, `${stopId}-cancel`));
    expect(tree.root.findAll((node: any) => node.props.testID === `${stopId}-confirm`)).toHaveLength(0);
    expect(operation.mock.calls.some(([name]) => name.startsWith('delete'))).toBe(false);
  } finally { await act(async () => tree.unmount()); }
});

it('names the page Routines and opens the agent, destination and posted message', async () => {
  params.value = { roomId: 'room' };
  const list = await render(<ScheduledWork />);
  expect(words(list)).toContain('Routines');
  await act(async () => list.unmount());
  params.value = { roomId: 'room', scheduleId: 'daily' };
  const tree = await render(<PromptSchedule />);
  try {
    act(() => press(tree, 'routine-agent'));
    expect(router.push).toHaveBeenCalledWith('/beeline/agent-profile?agentId=agent-1');
    act(() => press(tree, 'routine-destination'));
    expect(router.push).toHaveBeenCalledWith({ pathname: '/beeline/chat/[channelId]', params: { channelId: 'room' } });
    act(() => press(tree, 'routine-run-posted'));
    expect(router.push).toHaveBeenCalledWith({ pathname: '/beeline/chat/[channelId]', params: { channelId: 'room', jumpTo: 'posted' } });
  } finally { await act(async () => tree.unmount()); }
});

it('names empty and legacy corner names through the shared title grammar (J40)', async () => {
  params.value = { roomId: 'room', workspaceId: 'ws' };
  const original = operation.getMockImplementation()!;
  const base = { agentId: 'agent-1', cadence: { kind: 'interval', everyMinutes: 60 }, message: 'Check in', nextRunAt: 1790000000, runCount: 1 };
  operation.mockImplementation(async (name: string): Promise<any> => name === 'readScheduledWork' ? { roomName: 'Room', agentNames: [['agent-1', 'Hoots']], schedules: [
    { ...base, id: 'unnamed', roomId: 'abcdef12-3456', corner: { id: 'abcdef12-3456', name: '' } },
    { ...base, id: 'legacy', roomId: 'corner-2', corner: { id: 'corner-2', name: '#Room/fix-auth' } },
  ], subscriptions: [
    { id: 'sub', roomId: 'corner-3', agentId: 'agent-1', source: 'repository', event: 'issue.opened', repository: 'owner/widgets', prompt: 'Triage.', firedCount: 0, corner: { id: 'corner-3', name: 'room/triage' } },
  ] } : {});
  try {
    const tree = await render(<ScheduledWork />);
    const row = (testID: string) => tree.root.findByProps({ testID });
    expect(row('scheduled-work-unnamed').props.detail).toContain('@Hoots');
    expect(row('scheduled-work-legacy').props.detail).toContain('@Hoots');
    expect(row('subscription-sub').props.detail).toContain('@Hoots · triage');
    tree.unmount();
  } finally {
    operation.mockImplementation(original);
  }
});

it('keeps old subscription rows named and dates a one-time wake in local time', () => {
  expect(subscriptionTitle({ prompt: '   ' } as any)).toBe('React to this event');
  expect(subscriptionWhen({ source: 'room', event: 'check-failed' } as any))
    .toBe('On thread checks failing');
  const now = new Date(2026, 9, 22, 12);
  const next = new Date(2026, 9, 23, 10);
  expect(scheduleTrigger({ maxRuns: 1, nextRunAt: next.getTime() / 1000 } as any, now))
    .toMatch(/^Tomorrow at 10:00 /);
});


it('uses the server DM flag for location and fallback trigger wording, not a missing Room name', () => {
  expect(scheduleWhere({}, null, true)).toBe('this DM');
  expect(subscriptionWhere({} as any, null, true)).toBe('this DM');
  expect(scheduleWhere({}, null)).toBe('this chat');
  expect(scheduleWhere({}, 'Room', false)).toBe('this chat');
  expect(subscriptionWhen({ source: 'room', event: 'joined' } as any, true)).toBe('On someone joining this DM');
  expect(subscriptionWhen({ source: 'room', event: 'other' } as any, true)).toBe('On an event in this DM');
});

it('shows paused schedules and subscriptions without claiming a next run', () => {
  expect(scheduleTrigger({ paused: true } as any)).toBe('Paused while you were away');
  expect(subscriptionWhen({ paused: true, registrationStatus: 'registering' } as any)).toBe('Paused while you were away');
});

it('retains the routines list during blur and restores focus without an empty first paint', async () => {
  params.value = { roomId: 'room' };
  const tree = await render(<ScheduledWork />);
  try {
    expect(words(tree)).toContain('Morning summary');
    const reads = operation.mock.calls.length;
    focus.active = false;
    await act(async () => tree.update(<ScheduledWork />));
    expect(words(tree)).toContain('Morning summary');
    expect(tree.root.findAll((node: any) => node.props.testID === 'scheduled-work-empty')).toHaveLength(0);
    expect(operation.mock.calls.length).toBe(reads);
    focus.active = true;
    await act(async () => tree.update(<ScheduledWork />));
    expect(words(tree)).toContain('Morning summary');
  } finally { await act(async () => tree.unmount()); }
});

const HOOK = { id: 'hook', roomId: 'corner-1', agentId: 'agent-1', source: 'webhook', event: 'webhook.called', prompt: 'Answer the live prompt.',
  corner: { id: 'corner-1', name: 'live' },
  webhook: { url: 'https://api.example/hooks/hook', tokenSuffix: 'a7f2', tokenCreatedAt: 1790000000 } };

/** Serves a thread's webhook routine from the chat, and answers token reads with `token`. */
function serveWebhook(token: (name: string, input: any) => Promise<{ token: string }>, isDirectMessage = false) {
  const original = operation.getMockImplementation()!;
  operation.mockImplementation(async (name: string, input?: any): Promise<any> => {
    if (name === 'revealWebhookToken' || name === 'rotateWebhookToken') return token(name, input);
    const value: any = await original(name, input);
    return name === 'readScheduledWork' ? { ...value, isDirectMessage, subscriptions: [...value.subscriptions, HOOK] } : value;
  });
  return () => operation.mockImplementation(original);
}
const tokenText = (tree: any) => tree.root.findByProps({ testID: 'routine-webhook-token-value' }).props.children;
const has = (tree: any, testID: string) => tree.root.findAll((node: any) => node.props?.testID === testID).length > 0;

it('shows no Webhook section on a routine that is not a webhook', async () => {
  params.value = { roomId: 'room', subscriptionId: 'sub' };
  const restore = serveWebhook(async () => ({ token: 'never' }));
  const tree = await render(<Subscription />);
  try {
    expect(words(tree)).toContain('Recent runs');
    expect(has(tree, 'routine-webhook')).toBe(false);
  } finally { restore(); await act(async () => tree.unmount()); }
});

it('copies the URL, shows, copies and hides the token of a thread webhook using the chat ID, and drops it on leaving', async () => {
  params.value = { roomId: 'room', subscriptionId: 'hook' };
  roomView.manage = true;
  const restore = serveWebhook(async () => ({ token: 'bl_whk_secret_a7f2' }));
  let tree = await render(<Subscription />);
  try {
    // Webhook comes last, after Recent runs.
    const text = words(tree);
    expect(text.indexOf('Webhook')).toBeGreaterThan(text.indexOf('Recent runs'));
    expect(tokenText(tree)).toBe('••••••••••••a7f2');
    await act(async () => press(tree, 'routine-webhook-copy-url'));
    expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith('https://api.example/hooks/hook');
    await act(async () => press(tree, 'routine-webhook-show'));
    // The thread's routine is read through its parent chat, not the thread ID.
    expect(operation).toHaveBeenCalledWith('revealWebhookToken', { roomId: 'room', subscriptionId: 'hook' });
    expect(tokenText(tree)).toBe('bl_whk_secret_a7f2');
    await act(async () => press(tree, 'routine-webhook-copy-token'));
    expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith('bl_whk_secret_a7f2');
    expect(words(tree)).toContain('Copied');
    await act(async () => press(tree, 'routine-webhook-hide'));
    expect(tokenText(tree)).toBe('••••••••••••a7f2');
    await act(async () => press(tree, 'routine-webhook-show'));
    expect(tokenText(tree)).toBe('bl_whk_secret_a7f2');
    await act(async () => tree.unmount());
    const reveals = operation.mock.calls.filter(([name]) => name === 'revealWebhookToken').length;
    tree = await render(<Subscription />);
    expect(tokenText(tree)).toBe('••••••••••••a7f2');
    expect(operation.mock.calls.filter(([name]) => name === 'revealWebhookToken')).toHaveLength(reveals);
  } finally { restore(); await act(async () => tree.unmount()); }
});

it('resets the token only after the inline confirmation, then shows the new one', async () => {
  params.value = { roomId: 'room', subscriptionId: 'hook' };
  roomView.manage = true;
  const restore = serveWebhook(async () => ({ token: 'bl_whk_fresh_9b1c' }));
  const tree = await render(<Subscription />);
  try {
    await act(async () => press(tree, 'routine-webhook-reset'));
    expect(words(tree)).toContain('The current token stops working right away.');
    expect(operation.mock.calls.some(([name]) => name === 'rotateWebhookToken')).toBe(false);
    await act(async () => press(tree, 'routine-webhook-reset-cancel'));
    expect(has(tree, 'routine-webhook-reset-confirm')).toBe(false);
    expect(operation.mock.calls.some(([name]) => name === 'rotateWebhookToken')).toBe(false);
    await act(async () => press(tree, 'routine-webhook-reset'));
    const reads = operation.mock.calls.filter(([name]) => name === 'readScheduledWork').length;
    await act(async () => press(tree, 'routine-webhook-reset-confirm-button'));
    expect(operation).toHaveBeenCalledWith('rotateWebhookToken', { roomId: 'room', subscriptionId: 'hook' });
    expect(tokenText(tree)).toBe('bl_whk_fresh_9b1c');
    // The new suffix is read back from the server.
    expect(operation.mock.calls.filter(([name]) => name === 'readScheduledWork').length).toBeGreaterThan(reads);
  } finally { restore(); await act(async () => tree.unmount()); }
});

it.each([
  ['the screen loses focus', () => { focus.active = false; }],
  ['the viewer loses manage permission', () => { roomView.manage = false; }],
] as const)('masks the token, closes Reset and drops answers on the way when %s', async (_when, lose) => {
  params.value = { roomId: 'room', subscriptionId: 'hook' };
  roomView.manage = true;
  let answer!: (value: { token: string }) => void;
  const restore = serveWebhook((name) => name === 'revealWebhookToken' && !answer
    ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve({ token: 'bl_whk_secret_a7f2' }));
  const tree = await render(<Subscription />);
  const regain = async () => { focus.active = true; roomView.manage = true; await act(async () => tree.update(<Subscription />)); };
  try {
    // A Show still waiting for the server when the screen goes away is dropped.
    await act(async () => press(tree, 'routine-webhook-show'));
    lose();
    await act(async () => tree.update(<Subscription />));
    await act(async () => answer({ token: 'bl_whk_late_a7f2' }));
    await regain();
    expect(tokenText(tree)).toBe('••••••••••••a7f2');
    // A shown token and an open Reset confirmation are both gone after it.
    await act(async () => press(tree, 'routine-webhook-show'));
    expect(tokenText(tree)).toBe('bl_whk_secret_a7f2');
    lose();
    await act(async () => tree.update(<Subscription />));
    expect(tokenText(tree)).toBe('••••••••••••a7f2');
    await regain();
    expect(tokenText(tree)).toBe('••••••••••••a7f2');
    await act(async () => press(tree, 'routine-webhook-reset'));
    lose();
    await act(async () => tree.update(<Subscription />));
    await regain();
    expect(has(tree, 'routine-webhook-reset-confirm')).toBe(false);
  } finally { restore(); focus.active = true; roomView.manage = true; await act(async () => tree.unmount()); }
});

it.each([
  ['URL', 'routine-webhook-copy-url'],
  ['token', 'routine-webhook-copy-token'],
] as const)('says Copied for the %s only when the latest clipboard write succeeds, and keeps it selectable', async (_what, button) => {
  params.value = { roomId: 'room', subscriptionId: 'hook' };
  roomView.manage = true;
  const restore = serveWebhook(async () => ({ token: 'bl_whk_secret_a7f2' }));
  const tree = await render(<Subscription />);
  try {
    await act(async () => press(tree, 'routine-webhook-show'));
    for (const failure of [async () => false, async () => { throw new Error('denied'); }]) {
      vi.mocked(Clipboard.setStringAsync).mockImplementationOnce(failure);
      await act(async () => press(tree, button));
      expect(has(tree, 'routine-webhook-copied')).toBe(false);
      expect(words(tree)).toContain("Couldn't copy.");
    }
    await act(async () => press(tree, button));
    expect(has(tree, 'routine-webhook-copied')).toBe(true);
    expect(has(tree, 'routine-webhook-copy-failed')).toBe(false);
    // Out of order: the first write succeeds after the second one failed. The newer failure stays.
    let first!: (ok: boolean) => void;
    vi.mocked(Clipboard.setStringAsync)
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => { first = resolve; }))
      .mockImplementationOnce(async () => false);
    await act(async () => press(tree, button));
    await act(async () => press(tree, button));
    await act(async () => first(true));
    expect(has(tree, 'routine-webhook-copied')).toBe(false);
    expect(has(tree, 'routine-webhook-copy-failed')).toBe(true);
    // The fallback works: both values can be selected and copied by hand.
    for (const value of ['routine-webhook-url-value', 'routine-webhook-token-value']) {
      expect(tree.root.findByProps({ testID: value }).props).toMatchObject({ selectable: true, userSelect: 'text' });
    }
  } finally { restore(); await act(async () => tree.unmount()); }
});

it.each([
  ['show', 'routine-webhook-show', undefined, "Couldn't show the token."],
  ['reset', 'routine-webhook-reset', 'routine-webhook-reset-confirm-button', "Couldn't reset the token."],
] as const)('says a refused %s inline and keeps the token hidden', async (_kind, first, second, message) => {
  params.value = { roomId: 'room', subscriptionId: 'hook' };
  roomView.manage = true;
  const restore = serveWebhook(async (name) => { throw new PhoneError(name, 403, 'Workspace admin required'); });
  const tree = await render(<Subscription />);
  try {
    await act(async () => press(tree, first));
    if (second) await act(async () => press(tree, second));
    expect(words(tree)).toContain(message);
    expect(words(tree)).not.toMatch(/Workspace admin required|403/);
    if (!second) expect(tokenText(tree)).toBe('••••••••••••a7f2');
  } finally { restore(); await act(async () => tree.unmount()); }
});

it.each([
  ['a chat member who is not a Workspace admin', false, false, false],
  ['a Workspace admin', false, true, true],
  ['a DM participant', true, false, true],
] as const)('offers Show and Reset to %s only when the server allows it', async (_who, isDirectMessage, manage, offered) => {
  params.value = { roomId: 'room', subscriptionId: 'hook' };
  roomView.manage = manage;
  const restore = serveWebhook(async () => ({ token: 'x' }), isDirectMessage);
  const tree = await render(<Subscription />);
  try {
    expect(has(tree, 'routine-webhook-copy-url')).toBe(true);
    expect(has(tree, 'routine-webhook-show')).toBe(offered);
    expect(has(tree, 'routine-webhook-reset')).toBe(offered);
    expect(tokenText(tree)).toBe('••••••••••••a7f2');
  } finally { restore(); roomView.manage = true; await act(async () => tree.unmount()); }
});

it('lists only one thread\'s routines when opened from that thread', async () => {
  params.value = { roomId: 'room', workspaceId: 'ws', cornerId: 'corner-1' };
  const restore = serveWebhook(async () => ({ token: 'x' }));
  const tree = await render(<ScheduledWork />);
  try {
    expect(has(tree, 'scheduled-work-video')).toBe(true);
    expect(has(tree, 'subscription-hook')).toBe(true);
    expect(has(tree, 'scheduled-work-daily')).toBe(false);
    expect(has(tree, 'subscription-sub')).toBe(false);
    act(() => tree.root.findByProps({ testID: 'subscription-hook' }).props.onPress());
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/beeline/settings/subscription', params: { roomId: 'room', subscriptionId: 'hook' } });
  } finally { restore(); await act(async () => tree.unmount()); }
});
