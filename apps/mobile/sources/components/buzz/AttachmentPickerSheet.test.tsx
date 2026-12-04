import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';

const back = vi.hoisted(() => ({ listeners: [] as (() => boolean)[] }));
const platform = vi.hoisted(() => ({ OS: 'android' }));
vi.mock('react-native', () => ({
  Platform: platform,
  BackHandler: {
    addEventListener: (_: string, handler: () => boolean) => {
      back.listeners.push(handler);
      return { remove: () => { back.listeners = back.listeners.filter((h) => h !== handler); } };
    },
  },
}));
vi.mock('@/ui/lower-keyboard', () => ({ lowerKeyboard: () => undefined }));
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
import { AttachmentPickerSheet } from './AttachmentPickerSheet';

it('ATTACH-BACK-1: one Back closes Attach and leaves the chat open; the next Back leaves the chat', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const leaveChat = vi.fn(() => true);
  const pick = vi.fn();
  back.listeners = [leaveChat];
  const pressBack = () => {
    for (const listener of [...back.listeners].reverse()) if (listener()) break;
  };
  function Chat() {
    const [visible, setVisible] = React.useState(true);
    return <AttachmentPickerSheet visible={visible} onClose={() => setVisible(false)} onPickPhoto={pick} onPickDocument={pick} />;
  }
  let tree: ReturnType<typeof create>;
  act(() => { tree = create(<Chat />); });
  expect(tree!.root.findByType('HullModal').props.visible).toBe(true);
  act(pressBack);
  expect(tree!.root.findByType('HullModal').props.visible).toBe(false);
  expect(leaveChat).not.toHaveBeenCalled();
  expect(pick).not.toHaveBeenCalled();
  act(pressBack);
  expect(leaveChat).toHaveBeenCalledOnce();
  act(() => tree!.unmount());
  expect(back.listeners).toEqual([leaveChat]);
});

it.each(['photo', 'document'])('opens the iOS %s picker after the Attach sheet dismisses', (kind) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  platform.OS = 'ios';
  const pickPhoto = vi.fn();
  const pickDocument = vi.fn();
  function Chat() {
    const [visible, setVisible] = React.useState(true);
    return <AttachmentPickerSheet visible={visible} onClose={() => setVisible(false)} onPickPhoto={pickPhoto} onPickDocument={pickDocument} />;
  }
  let tree!: ReturnType<typeof create>;
  try {
    act(() => { tree = create(<Chat />); });
    const row = tree.root.findByProps({ testID: `attachment-picker-${kind}`, label: kind === 'photo' ? 'Photos' : 'Files' });
    act(() => row.props.onPress());
    const sheet = tree.root.findByType('HullModal');
    expect(sheet.props.visible).toBe(false);
    expect(pickPhoto).not.toHaveBeenCalled();
    expect(pickDocument).not.toHaveBeenCalled();
    act(() => sheet.props.onDismiss());
    act(() => sheet.props.onDismiss());
    expect(pickPhoto).toHaveBeenCalledTimes(kind === 'photo' ? 1 : 0);
    expect(pickDocument).toHaveBeenCalledTimes(kind === 'document' ? 1 : 0);
  } finally {
    if (tree) act(() => tree.unmount());
    platform.OS = 'android';
  }
});
