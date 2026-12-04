import { expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ OS: 'android' as string, Version: 36 as number | string }));
vi.mock('react-native', () => ({ Platform: platform }));
vi.mock('react-native-keyboard-controller', () => ({ KeyboardChatScrollView: 'KeyboardChatScrollView', KeyboardStickyView: 'KeyboardStickyView' }));

import { chatKeyboardPlatform } from './grammar-chat-keyboard';

it('leaves keyboard dismissal to each platform natively without hijacking Android IME gestures', () => {
  platform.OS = 'android';
  platform.Version = 36;
  expect(chatKeyboardPlatform()).toEqual({
    os: 'android',
    native: true,
    interactiveDismiss: false,
    dismissMode: 'on-drag',
  });

  platform.OS = 'ios';
  expect(chatKeyboardPlatform()).toEqual({
    os: 'ios',
    native: true,
    interactiveDismiss: false,
    dismissMode: 'interactive',
  });

  platform.OS = 'web';
  expect(chatKeyboardPlatform()).toEqual({
    os: 'web',
    native: false,
    interactiveDismiss: false,
    dismissMode: 'on-drag',
  });

  platform.OS = 'android';
  platform.Version = 36;
});
