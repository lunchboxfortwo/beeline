import { expect, it, vi } from 'vitest';
import {
  createHandledActionStore,
  formatNotificationReplyText,
  handleNotificationAction,
  notificationActionCategories,
  readNotificationAction,
  type NotificationActionDeps,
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
  const dismiss = vi.fn(async () => {});
  const keys = new Set<string>();
  const deps = {
    platform: 'android' as const,
    decideGrant,
    sendReply: vi.fn(),
    newMessageId: () => 'unused',
    present,
    dismiss,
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
  expect(dismiss).not.toHaveBeenCalled();
  expect(present).not.toHaveBeenCalled();
  finish();
  await expect(Promise.all([task, listener])).resolves.toEqual(['done', null]);
  await expect(handleNotificationAction(payload, deps)).resolves.toBeNull();
  expect(decideGrant).toHaveBeenCalledOnce();
  expect(dismiss).toHaveBeenCalledExactlyOnceWith('native-grant', 'grant');
  expect(present).not.toHaveBeenCalled();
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
  const dismiss = vi.fn(async () => {});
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
      dismiss,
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
  expect(dismiss).toHaveBeenCalledExactlyOnceWith(
    'reply-agent-1', 'reply', { deliveryId: 'msg-1', attempt: '0' },
  );
  expect(present).not.toHaveBeenCalled();
});

const grantResponse = (decision: 'once' | 'always' | 'deny') => ({
  actionIdentifier: `grant-${decision}`,
  notification: { request: {
    identifier: 'grant-alert',
    content: { body: 'Grant request', data: { categoryId: 'beeline-grant', grantId: 'grant' } },
  } },
});

const replyResponse = {
  actionIdentifier: 'reply',
  userText: 'keep this draft',
  notification: { request: {
    identifier: 'notification',
    content: {
      body: 'Original message',
      data: { categoryId: 'beeline-reply', channelId: 'room', messageId: 'message', authorName: 'Crayon' },
    },
  } },
};

function actionDeps(platform: NotificationActionDeps['platform']) {
  return {
    platform,
    decideGrant: vi.fn(async () => {}),
    sendReply: vi.fn(async () => {}),
    newMessageId: () => 'reply',
    present: vi.fn<NotificationActionDeps['present']>(async () => {}),
    dismiss: vi.fn(async () => {}),
    handled: { claim: async () => true },
    inFlight: new Map(),
    log: vi.fn(),
  };
}

it.each([
  ['ios', 'once'],
  ['ios', 'always'],
  ['ios', 'deny'],
  ['android', 'always'],
  ['android', 'deny'],
] as const)('dismisses the %s grant push after a %s decision', async (platform, decision) => {
  const deps = actionDeps(platform);

  await expect(handleNotificationAction(grantResponse(decision), deps)).resolves.toBe('done');
  expect(deps.decideGrant).toHaveBeenCalledExactlyOnceWith('grant', decision);
  expect(deps.dismiss).toHaveBeenCalledExactlyOnceWith('grant-alert', 'grant');
  expect(deps.present).not.toHaveBeenCalled();
});

it.each(['ios', 'android'] as const)('dismisses an already answered grant push on %s', async (platform) => {
  const deps = actionDeps(platform);
  deps.decideGrant.mockRejectedValueOnce(Object.assign(new Error('Already answered'), { status: 409 }));

  await expect(handleNotificationAction(grantResponse('once'), deps)).resolves.toBe('settled');
  expect(deps.dismiss).toHaveBeenCalledExactlyOnceWith('grant-alert', 'grant');
  expect(deps.present).not.toHaveBeenCalled();
});

it('dismisses an iOS reply push after sending', async () => {
  const deps = actionDeps('ios');

  await expect(handleNotificationAction(replyResponse, deps)).resolves.toBe('done');
  expect(deps.sendReply).toHaveBeenCalledOnce();
  expect(deps.dismiss).toHaveBeenCalledExactlyOnceWith('notification', 'reply');
  expect(deps.present).not.toHaveBeenCalled();
});

it('logs a dismissal failure without failing or presenting a retry for a sent reply', async () => {
  const deps = actionDeps('android');
  deps.dismiss.mockRejectedValueOnce(new Error('Dismiss unavailable'));

  await expect(handleNotificationAction(replyResponse, deps)).resolves.toBe('done');
  expect(deps.log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Dismiss unavailable'));
  expect(deps.present).not.toHaveBeenCalled();
});

it.each([
  ['android', 'grant-alert', 'Grant request'],
  ['ios', 'grant-alert#retry-1', "Couldn't answer · Grant request · tap to open"],
] as const)('re-offers a failed %s grant decision and dismisses it when the retry succeeds', async (platform, identifier, body) => {
  const deps = actionDeps(platform);
  deps.decideGrant.mockRejectedValueOnce(new Error('Offline'));

  await expect(handleNotificationAction(grantResponse('once'), deps)).resolves.toBe('failed');
  expect(deps.dismiss).not.toHaveBeenCalled();
  expect(deps.present).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    identifier,
    body,
    categoryIdentifier: 'beeline-grant',
    data: expect.objectContaining({ grantId: 'grant', attempt: '1' }),
  }));
  const [[retry]] = deps.present.mock.calls;
  await expect(handleNotificationAction({
    actionIdentifier: 'grant-once',
    notification: { request: { identifier: retry.identifier, content: retry } },
  }, deps)).resolves.toBe('done');
  expect(deps.dismiss).toHaveBeenCalledExactlyOnceWith(identifier, 'grant');
  expect(deps.present).toHaveBeenCalledOnce();
});

it.each([
  ['android', 'notification', 'Original message'],
  ['ios', 'notification#retry-1', "Couldn't send your reply to Crayon · tap to open"],
] as const)('re-offers a failed %s reply with its draft and dismisses it when the retry succeeds', async (platform, identifier, body) => {
  const deps = actionDeps(platform);
  deps.sendReply.mockRejectedValueOnce(new Error('Offline'));

  await expect(handleNotificationAction(replyResponse, deps)).resolves.toBe('failed');
  expect(deps.dismiss).not.toHaveBeenCalled();
  expect(deps.present).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    identifier,
    body,
    categoryIdentifier: 'beeline-reply',
    data: expect.objectContaining({ replyDraft: 'keep this draft', attempt: '1' }),
  }));
  const [[retry]] = deps.present.mock.calls;
  await expect(handleNotificationAction({
    actionIdentifier: 'reply',
    userText: 'keep this draft',
    notification: { request: { identifier: retry.identifier, content: retry } },
  }, deps)).resolves.toBe('done');
  if (platform === 'android') {
    expect(deps.dismiss).toHaveBeenCalledExactlyOnceWith(identifier, 'reply', { deliveryId: 'message', attempt: '1' });
  } else {
    expect(deps.dismiss).toHaveBeenCalledExactlyOnceWith(identifier, 'reply');
  }
  expect(deps.present).toHaveBeenCalledOnce();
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
  const dismiss = vi.fn(async () => {});
  const handled = createHandledActionStore({
    getItem: async () => null,
    setItem: async () => { throw new Error('Storage unavailable'); },
  });
  await expect(handleNotificationAction(replyResponse, {
    platform: 'android', decideGrant: vi.fn(), sendReply, newMessageId: () => 'unused',
    present, dismiss, handled, inFlight: new Map(),
  })).resolves.toBe('failed');
  expect(sendReply).not.toHaveBeenCalled();
  expect(dismiss).not.toHaveBeenCalled();
  expect(present).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    identifier: 'notification', data: expect.objectContaining({ replyDraft: 'keep this draft' }),
  }));
});

it('answers separate deliveries for the same source message through the same Android notification slot', async () => {
  let saved: string | null = null;
  const sendReply = vi.fn(async () => {});
  const dismiss = vi.fn(async () => {});
  const deps = {
    platform: 'android' as const, decideGrant: vi.fn(), sendReply, newMessageId: () => 'reply',
    present: vi.fn(), dismiss, inFlight: new Map(), handled: createHandledActionStore({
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
  expect(dismiss.mock.calls).toEqual([
    ['room-slot', 'reply', { deliveryId: 'first-delivery', attempt: '0' }],
    ['room-slot', 'reply', { deliveryId: 'second-delivery', attempt: '0' }],
  ]);
  expect(deps.present).not.toHaveBeenCalled();
});
