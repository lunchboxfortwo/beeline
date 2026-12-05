import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  stored: new Map<string, string>(),
  operate: vi.fn().mockResolvedValue({}),
  present: vi.fn().mockResolvedValue('notice-1'),
  nativeModule: vi.fn().mockReturnValue(null),
}));

vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: mocks.nativeModule }));
vi.mock('expo-crypto', () => ({ getRandomBytes: () => new Uint8Array(32) }));
vi.mock('expo-notifications', () => ({ scheduleNotificationAsync: mocks.present }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => mocks.stored.get(key) ?? null,
    setItem: async (key: string, value: string) => void mocks.stored.set(key, value),
  },
}));
vi.mock('@/buzz/message-corner-forward', () => ({ stageCornerComposerDraft: vi.fn() }));
vi.mock('@/sync/transport/live-connection', () => ({
  sharedLiveConnection: () => ({ runNotificationAction: (send: () => Promise<unknown>) => send() }),
}));
vi.mock('@/sync/transport/monolith-operation', () => ({ monolithPhoneOperation: mocks.operate }));

import { answerNotificationAction } from './notification-action-runtime';

describe('Android Send on the previous store binary', () => {
  beforeEach(() => {
    mocks.stored.clear();
    mocks.operate.mockClear();
    mocks.present.mockClear();
  });

  it('sends through the JavaScript handler and keeps its delivery ledger when the native module is absent', async () => {
    const send = {
      actionIdentifier: 'reply',
      userText: '  Sounds good  ',
      notification: {
        request: {
          identifier: 'notice-1',
          content: {
            body: 'Can you review this?',
            data: { categoryId: 'beeline-reply', deliveryId: 'delivery-1', channelId: 'room-1', messageId: 'message-1' },
          },
        },
      },
    };

    await expect(answerNotificationAction(send)).resolves.toBe('done');
    await expect(answerNotificationAction(send)).resolves.toBeNull();
    expect(mocks.nativeModule).toHaveBeenCalledWith('BeelineAndroidShadeReply');
    expect(mocks.operate).toHaveBeenCalledExactlyOnceWith('sendRoomReply', {
      roomId: 'room-1',
      parentMessageId: 'message-1',
      text: 'Sounds good',
      messageId: '0'.repeat(64),
      mentions: [],
      attachments: [],
    });
    expect(mocks.present).toHaveBeenCalledOnce();
    expect(mocks.present.mock.calls[0][0]).toMatchObject({
      identifier: 'notice-1',
      content: { subtitle: 'Replied', body: 'Can you review this?\nYou: Sounds good' },
      trigger: { channelId: 'beeline-notification-outcomes' },
    });
    expect(mocks.stored.get('@beeline/push/handled-notification-actions')).toBe('["delivery-1:reply:0"]');
  });
});
