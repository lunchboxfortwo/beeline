import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { beforeEach, expect, it, vi } from 'vitest';

const route = vi.hoisted(() => ({ pathname: '/', focused: true, replace: vi.fn() }));
vi.mock('expo-router', () => ({ usePathname: () => route.pathname, router: { replace: route.replace } }));
vi.mock('@react-navigation/native', () => ({ useIsFocused: () => route.focused }));
const lifetime = vi.hoisted(() => ({ mounts: 0, leaves: 0 }));
vi.mock('./beeline/channels', () => ({ default: () => {
  React.useEffect(() => { lifetime.mounts++; return () => { lifetime.leaves++; }; }, []);
  return React.createElement('RoomDeck');
} }));
import Index from './index';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(() => { route.pathname = '/'; route.focused = true; route.replace.mockClear(); });
it('mounts the Room deck directly without a landing replace', async () => {
  let tree: ReturnType<typeof create>;
  await act(async () => { tree = create(<Index />); });
  expect(tree!.root.findAllByType('RoomDeck')).toHaveLength(1);
  expect(route.replace).not.toHaveBeenCalled();
  await act(async () => tree.unmount());
});
it('waits for the index scene to own focus when a deep link starts on the transient root pathname', async () => {
  route.focused = false;
  let tree: ReturnType<typeof create>;
  await act(async () => { tree = create(<Index />); });
  expect(tree!.toJSON()).toBeNull();
  route.focused = true;
  await act(async () => tree.update(<Index />));
  expect(tree!.root.findAllByType('RoomDeck')).toHaveLength(1);
  expect(route.replace).not.toHaveBeenCalled();
  await act(async () => tree.unmount());
});

it('retains the drawn deck while a Room is open so Back reuses its list and scroll', async () => {
  let tree: ReturnType<typeof create>;
  const mounts = lifetime.mounts;
  const leaves = lifetime.leaves;
  await act(async () => { tree = create(<Index />); });
  for (const focused of [false, true]) {
    route.focused = focused;
    await act(async () => tree.update(<Index />));
  }
  expect(lifetime.mounts - mounts).toBe(1);
  expect(lifetime.leaves - leaves).toBe(0);
  await act(async () => tree.unmount());
});
