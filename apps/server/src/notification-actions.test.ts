import { expect, it, vi } from 'vitest';
import { GRANT_PUSH_ACTIONS, PUSH_ACTION_CATEGORIES } from '@beeline/api-contract/phone';
import { handleNotificationAction } from '../../mobile/sources/push/notification-actions.js';

it.each((['android', 'ios'] as const).flatMap(platform =>
  (['once', 'always', 'deny'] as const).map(decision => ({ platform, decision })),
))('R1: $platform dismisses the request after $decision', async ({ platform, decision }) => {
  const present = vi.fn(async () => {});
  const dismiss = vi.fn(async () => {});
  const decisions: unknown[][] = [];
  const result = await handleNotificationAction({
    actionIdentifier: GRANT_PUSH_ACTIONS[decision],
    notification: { request: { identifier: 'grant-notification', content: {
      body: 'Jellybean wants to run node packages/scripts/live-a.mjs',
      data: { categoryId: PUSH_ACTION_CATEGORIES.grant, grantId: 'grant-1',
        agentName: 'Jellybean', grantKind: 'command', grantTarget: 'node packages/scripts/live-a.mjs' },
    } } },
  }, {
    platform,
    decideGrant: async (...args) => { decisions.push(args); },
    sendReply: async () => { throw new Error('Unexpected reply'); },
    newMessageId: () => 'unused',
    present,
    dismiss,
    handled: { claim: async () => true },
    inFlight: new Map(),
  });
  expect(result).toBe('done');
  expect(decisions).toEqual([['grant-1', decision]]);
  expect(dismiss.mock.calls).toEqual([['grant-notification', 'grant']]);
  expect(present).not.toHaveBeenCalled();
});
