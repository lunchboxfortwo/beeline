import { beforeEach, expect, it, vi } from 'vitest';

const platformState = vi.hoisted(() => ({ OS: 'ios' as string }));
const notificationsLoaded = vi.hoisted(() => vi.fn());
const notificationsApi = vi.hoisted(() => ({
  getPresentedNotificationsAsync: vi.fn(async () => [] as Array<{ request: { identifier: string; content?: { data?: unknown } } }>),
  dismissNotificationAsync: vi.fn(async () => {}),
  setBadgeCountAsync: vi.fn(async () => {}),
}));

vi.mock('react-native', () => ({ Platform: platformState }));
vi.mock('expo-notifications', () => {
  notificationsLoaded();
  return notificationsApi;
});

import {
  dismissAndroidInlineReply,
  dismissNativePresentedNotificationsForChannel,
  dismissNativePresentedNotificationsForChannels,
  dismissNativePresentedNotificationsForGrant,
  dismissPresentedNotificationsForChannels,
} from './presented-notifications';
import { ACTION_OUTCOME_DATA_KEY, INLINE_REPLY_DISMISSAL } from './notification-actions';
import { decideForegroundNotificationDisplay } from './foreground-policy';

beforeEach(() => {
  platformState.OS = 'ios';
  notificationsLoaded.mockClear();
  notificationsApi.getPresentedNotificationsAsync.mockReset().mockResolvedValue([]);
  notificationsApi.dismissNotificationAsync.mockReset().mockResolvedValue(undefined);
  notificationsApi.setBadgeCountAsync.mockReset().mockResolvedValue(undefined);
});

it('dismisses a read card from an Expo envelope while a later unread card stays presented', async () => {
  const presented = ['read', 'cursor', 'later'].map(eventId => ({
    request: { identifier: eventId, content: { data: { data: { type: 'agent-attention', channelId: 'chat', eventId } } } },
  }));
  const api = {
    getPresentedNotificationsAsync: async () => presented,
    dismissNotificationAsync: vi.fn(async () => {}),
    setBadgeCountAsync: vi.fn(async () => {}),
  };
  await dismissPresentedNotificationsForChannels([{ channelId: 'chat', messageId: 'cursor', readMessageIds: ['read'] }], api, 'ios');
  expect(api.dismissNotificationAsync.mock.calls).toEqual([['read'], ['cursor']]);
  expect(api.setBadgeCountAsync).not.toHaveBeenCalled();
});

it('uses a foreign Android notification tag to clear only the read message in its own Room', async () => {
  const entry = (channel: string, message: string) => ({
    request: { identifier: 'expo-notifications://foreign_notifications?tag=' + encodeURIComponent(channel + ':' + message) },
  });
  const read = entry('room', 'read');
  const api = { getPresentedNotificationsAsync: async () => [read, entry('room', 'later'), entry('other', 'read')],
    dismissNotificationAsync: vi.fn(async () => {}), setBadgeCountAsync: vi.fn(async () => {}) };
  await dismissPresentedNotificationsForChannels([{ channelId: 'room', messageId: 'read' }], api, 'android');
  expect(api.dismissNotificationAsync).toHaveBeenCalledExactlyOnceWith(read.request.identifier);
});

it('skips expo-notifications completely on non-native platforms', async () => {
  vi.resetModules();
  platformState.OS = 'web';
  const fresh = await import('./presented-notifications');

  await fresh.dismissNativePresentedNotificationsForChannel('room-a');
  await fresh.dismissNativePresentedNotificationsForGrant('grant-a');
  await fresh.dismissNativePresentedNotificationsForChannels(
    [{ channelId: 'room-a', messageId: 'm1', readMessageIds: ['m1'] }],
    { keepActionOutcomes: true },
  );

  expect(notificationsLoaded).not.toHaveBeenCalled();
  expect(notificationsApi.getPresentedNotificationsAsync).not.toHaveBeenCalled();
  expect(notificationsApi.dismissNotificationAsync).not.toHaveBeenCalled();
});

it.each(['ios', 'android'] as const)('dismisses every presented push for the answered grant on %s', async (os) => {
  platformState.OS = os;
  notificationsApi.getPresentedNotificationsAsync.mockResolvedValue([
    { request: { identifier: 'grant-push', content: { data: { grantId: 'grant-a' } } } },
    { request: { identifier: 'grant-retry', content: { data: { grantId: 'grant-a', attempt: '1' } } } },
    { request: { identifier: 'other-grant', content: { data: { grantId: 'grant-b' } } } },
    { request: { identifier: 'room-message', content: { data: { channelId: 'room-a' } } } },
    { request: { identifier: 'missing-data' } },
  ]);

  await dismissNativePresentedNotificationsForGrant('grant-a');

  expect(notificationsApi.dismissNotificationAsync.mock.calls).toEqual([['grant-push'], ['grant-retry']]);
  expect(notificationsApi.setBadgeCountAsync).not.toHaveBeenCalled();
});

it('logs a failed grant push dismissal and still attempts the other matching rows', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const error = new Error('Dismiss unavailable');
  notificationsApi.dismissNotificationAsync.mockRejectedValueOnce(error);
  notificationsApi.getPresentedNotificationsAsync.mockResolvedValue([
    { request: { identifier: 'first', content: { data: { grantId: 'grant-a' } } } },
    { request: { identifier: 'second', content: { data: { grantId: 'grant-a' } } } },
  ]);

  try {
    await expect(dismissNativePresentedNotificationsForGrant('grant-a')).resolves.toBeUndefined();
    expect(notificationsApi.dismissNotificationAsync.mock.calls).toEqual([['first'], ['second']]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('dismiss'), error);
  } finally {
    warn.mockRestore();
  }
});

it('skips the Android inline reply rewrite when the first dismissal clears the row', async () => {
  const rewrite = vi.fn();

  await dismissAndroidInlineReply('reply-push', notificationsApi, rewrite);

  expect(notificationsApi.dismissNotificationAsync).toHaveBeenCalledExactlyOnceWith('reply-push');
  expect(rewrite).not.toHaveBeenCalled();
});

it('waits for a retained Android reply row to be silently rewritten before dismissing it again', async () => {
  const content = {
    title: 'Original title',
    body: 'Original message',
    data: { type: 'channel-activity', channelId: 'room-a', messageId: 'm1' },
  };
  const replacementData = { ...content.data, [ACTION_OUTCOME_DATA_KEY]: INLINE_REPLY_DISMISSAL };
  const original = { request: { identifier: 'reply-push', content } };
  const replacement = { request: { identifier: 'reply-push', content: { ...content, data: replacementData } } };
  notificationsApi.getPresentedNotificationsAsync
    .mockResolvedValueOnce([original])
    .mockResolvedValueOnce([original])
    .mockResolvedValueOnce([replacement])
    .mockResolvedValueOnce([replacement]);
  const rewrite = vi.fn(async () => {
    expect(notificationsApi.dismissNotificationAsync).toHaveBeenCalledOnce();
  });
  notificationsApi.dismissNotificationAsync
    .mockResolvedValueOnce(undefined)
    .mockImplementationOnce(async () => {
      expect(notificationsApi.getPresentedNotificationsAsync).toHaveBeenCalledTimes(3);
    });

  await dismissAndroidInlineReply('reply-push', notificationsApi, rewrite);

  expect(rewrite).toHaveBeenCalledExactlyOnceWith({
    identifier: 'reply-push',
    title: content.title,
    body: content.body,
    data: replacementData,
    quiet: true,
  });
  expect(decideForegroundNotificationDisplay({
    appState: 'active',
    openChannelId: 'room-a',
    data: replacementData,
  })).toMatchObject({ shouldPresent: true, shouldPlaySound: false });
  expect(notificationsApi.dismissNotificationAsync.mock.calls).toEqual([
    ['reply-push'],
    ['reply-push'],
    ['reply-push'],
  ]);
});

it.each(['ios', 'android'] as const)(
  'dismisses matching channel notifications on %s through the native helper',
  async (os) => {
    platformState.OS = os;
    notificationsApi.getPresentedNotificationsAsync.mockResolvedValue([
      {
        request: {
          identifier: 'room-alert',
          content: { data: { type: 'channel-activity', channelId: 'room-a', messageId: 'm1' } },
        },
      },
      {
        request: {
          identifier: 'other-alert',
          content: { data: { type: 'channel-activity', channelId: 'room-b', messageId: 'm2' } },
        },
      },
    ]);

    await dismissNativePresentedNotificationsForChannel('room-a');

    expect(notificationsApi.dismissNotificationAsync).toHaveBeenCalledExactlyOnceWith('room-alert');
  },
);

it.each(['ios', 'android'] as const)(
  'dismisses read-cursor notifications on %s while preserving action outcomes when requested',
  async (os) => {
    platformState.OS = os;
    notificationsApi.getPresentedNotificationsAsync.mockResolvedValue([
      {
        request: {
          identifier: 'read-alert',
          content: { data: { type: 'channel-activity', channelId: 'room-a', messageId: 'm1' } },
        },
      },
      {
        request: {
          identifier: 'reply-outcome',
          content: {
            data: {
              type: 'channel-activity',
              channelId: 'room-a',
              messageId: 'm1',
              [ACTION_OUTCOME_DATA_KEY]: 'true',
            },
          },
        },
      },
      {
        request: {
          identifier: 'unread-alert',
          content: { data: { type: 'channel-activity', channelId: 'room-a', messageId: 'm2' } },
        },
      },
    ]);

    await dismissNativePresentedNotificationsForChannels(
      [{ channelId: 'room-a', messageId: 'm1', readMessageIds: ['m1'] }],
      { keepActionOutcomes: true },
    );

    expect(notificationsApi.dismissNotificationAsync).toHaveBeenCalledExactlyOnceWith('read-alert');
  },
);
