import { expect, it, vi } from 'vitest';
import {
  createHandledActionStore,
  formatNotificationReplyText,
  handleNotificationAction,
  notificationActionCategories,
  readNotificationAction,
} from './notification-actions';

it.each([
  ['ios', ['Always', 'Once', 'Deny']],
  ['android', ['Deny', 'Once', 'Always']],
] as const)('labels the %s grant actions Always, Once and Deny', (platform, titles) => {
  const grant = notificationActionCategories(platform).find((category) => category.identifier === 'beeline-grant')!;
  expect(grant.actions.map((action) => action.buttonTitle)).toEqual(titles);
});

it('answers a raw Android task response with dataString once and waits for its outcome', async () => {
  const payload = {
    actionIdentifier: 'grant-once',
    notification: {
      request: {
        identifier: 'native-grant',
        content: {
          dataString: JSON.stringify({
            categoryId: 'beeline-grant',
            grantId: 'grant',
            messageId: 'message',
          }),
        },
      },
    },
  };
  let finish!: () => void;
  let started!: () => void;
  const answering = new Promise<void>((resolve) => {
    started = resolve;
  });
  const decideGrant = vi.fn(() => {
    started();
    return new Promise<void>((resolve) => {
      finish = resolve;
    });
  });
  const present = vi.fn(async () => {});
  const keys = new Set<string>();
  const deps = {
    platform: 'android' as const,
    decideGrant,
    sendReply: vi.fn(),
    newMessageId: () => 'unused',
    present,
    handled: {
      claim: async (key: string) => {
        if (keys.has(key)) return false;
        keys.add(key);
        return true;
      },
    },
    inFlight: new Map(),
  };
  expect(readNotificationAction(payload)).toMatchObject({ grantId: 'grant', decision: 'once' });
  const task = handleNotificationAction(payload, deps);
  const listener = handleNotificationAction(payload, deps);
  await answering;
  expect(decideGrant).toHaveBeenCalledWith('grant', 'once');
  expect(present).not.toHaveBeenCalled();
  finish();
  await expect(Promise.all([task, listener])).resolves.toEqual(['done', null]);
  expect(present).toHaveBeenCalledOnce();
  await expect(handleNotificationAction(payload, deps)).resolves.toBeNull();
  expect(decideGrant).toHaveBeenCalledOnce();
});

it('ignores malformed native dataString', () => {
  expect(
    readNotificationAction({
      actionIdentifier: 'grant-once',
      notification: {
        request: {
          identifier: 'native-grant',
          content: { dataString: '{' },
        },
      },
    }),
  ).toBeNull();
});

it('tags the replied-to agent on inline notification replies unless the user already wrote a live @handle', async () => {
  expect(formatNotificationReplyText('ship it', 'crayon')).toBe('@crayon ship it');
  expect(formatNotificationReplyText('ship it', '@crayon')).toBe('@crayon ship it');
  expect(formatNotificationReplyText('@crayon ship it', 'crayon')).toBe('@crayon ship it');
  expect(formatNotificationReplyText('ask @speedy to check', 'crayon')).toBe(
    'ask @speedy to check',
  );
  expect(formatNotificationReplyText('email bob@example.com', 'crayon')).toBe(
    '@crayon email bob@example.com',
  );
  expect(formatNotificationReplyText('check `@grunt` in logs', 'crayon')).toBe(
    '@crayon check `@grunt` in logs',
  );
  expect(formatNotificationReplyText('quoted "@grunt" line', 'crayon')).toBe(
    '@crayon quoted "@grunt" line',
  );
  expect(formatNotificationReplyText('> @grunt\nlooks good', 'crayon')).toBe(
    '@crayon\n> @grunt\nlooks good',
  );
  expect(
    formatNotificationReplyText('take a look\n\nFORWARDED FROM #beeline · @maya', 'crayon'),
  ).toBe('@crayon take a look\n\nFORWARDED FROM #beeline · @maya');
  expect(formatNotificationReplyText('plain human reply')).toBe('plain human reply');

  const sendReply = vi.fn(async () => {});
  const present = vi.fn(async () => {});
  const keys = new Set<string>();
  const payload = {
    actionIdentifier: 'reply',
    userText: 'looks good, merge it',
    notification: {
      request: {
        identifier: 'reply-agent-1',
        content: {
          body: 'Crayon: Opened PR #208',
          data: {
            categoryId: 'beeline-reply',
            channelId: 'corner-1',
            cornerId: 'corner-1',
            messageId: 'msg-1',
            authorName: 'Crayon',
            agentHandle: 'crayon',
          },
        },
      },
    },
  };
  await expect(
    handleNotificationAction(payload, {
      platform: 'android',
      decideGrant: vi.fn(),
      sendReply,
      newMessageId: () => 'reply-msg-1',
      present,
      handled: {
        claim: async (key: string) => {
          if (keys.has(key)) return false;
          keys.add(key);
          return true;
        },
      },
      inFlight: new Map(),
    }),
  ).resolves.toBe('done');
  expect(sendReply).toHaveBeenCalledWith({
    roomId: 'corner-1',
    parentMessageId: 'msg-1',
    text: '@crayon looks good, merge it',
    messageId: 'reply-msg-1',
  });
  expect(present).toHaveBeenCalledWith(
    expect.objectContaining({
      body: 'Crayon: Opened PR #208\nYou: @crayon looks good, merge it',
      subtitle: 'Replied',
    }),
  );
});

it('claims simultaneous actions with one storage read each and preserves both across runtimes', async () => {
  let saved: string | null = null;
  const storage = {
    getItem: vi.fn(async () => saved),
    setItem: vi.fn(async (_key: string, value: string) => { saved = value; }),
  };
  const store = createHandledActionStore(storage);

  await expect(Promise.all([store.claim('first'), store.claim('second')])).resolves.toEqual([true, true]);
  expect(storage.getItem).toHaveBeenCalledTimes(2);
  expect(storage.setItem).toHaveBeenCalledTimes(2);
  const reopened = createHandledActionStore(storage);
  await expect(Promise.all([reopened.claim('first'), reopened.claim('second')])).resolves.toEqual([false, false]);
});

it('replaces the sending notification if the action cannot be saved on device', async () => {
  const sendReply = vi.fn();
  const present = vi.fn(async () => {});
  const handled = createHandledActionStore({
    getItem: async () => null,
    setItem: async () => { throw new Error('Storage unavailable'); },
  });
  const payload = {
    actionIdentifier: 'reply',
    userText: 'keep this draft',
    notification: { request: {
      identifier: 'notification',
      content: { data: { categoryId: 'beeline-reply', channelId: 'room', messageId: 'message' } },
    } },
  };

  await expect(handleNotificationAction(payload, {
    platform: 'android', decideGrant: vi.fn(), sendReply, newMessageId: () => 'unused',
    present, handled, inFlight: new Map(),
  })).resolves.toBe('failed');
  expect(sendReply).not.toHaveBeenCalled();
  expect(present).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    identifier: 'notification', data: expect.objectContaining({ replyDraft: 'keep this draft' }),
  }));
});

it('answers separate deliveries for the same source message through the same Android notification slot', async () => {
  let saved: string | null = null;
  const sendReply = vi.fn(async () => {});
  const present = vi.fn(async () => {});
  const deps = {
    platform: 'android' as const, decideGrant: vi.fn(), sendReply, newMessageId: () => 'reply',
    present, inFlight: new Map(), handled: createHandledActionStore({
      getItem: async () => saved,
      setItem: async (_key, value) => { saved = value; },
    }),
  };
  const reply = (deliveryId: string, userText: string) => handleNotificationAction({
    actionIdentifier: 'reply', userText,
    notification: { request: {
      identifier: 'room-slot',
      content: { data: { deliveryId, categoryId: 'beeline-reply', channelId: 'room', messageId: 'message' } },
    } },
  }, deps);

  await expect(reply('first-delivery', 'first reply')).resolves.toBe('done');
  await expect(reply('second-delivery', 'second reply')).resolves.toBe('done');
  await expect(reply('second-delivery', 'second reply')).resolves.toBeNull();
  expect(sendReply.mock.calls).toHaveLength(2);
  expect(present).toHaveBeenCalledTimes(2);
});
