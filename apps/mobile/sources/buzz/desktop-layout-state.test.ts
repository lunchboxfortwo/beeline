import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it } from 'vitest';
import { useDesktopShellLayout } from './desktop-layout-state';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

it.each([1080, 1280, 1440])('commits selection, row width and sidebar together at %i', width => {
  const frames: ReturnType<typeof useDesktopShellLayout>[] = [];
  function Probe({ width, route }: { width: number; route: string }) {
    const layout = useDesktopShellLayout(route, width, 300);
    React.useLayoutEffect(() => { frames.push(layout); });
    return null;
  }
  const render = (width: number, route = '/beeline/chat/room') => React.createElement(Probe, { width, route });
  let tree!: ReturnType<typeof create>;
  act(() => { tree = create(render(width)); });
  const last = () => frames[frames.length - 1];
  const open = () => last().select({
    type: 'open-artifact', primary: 'room', artifact: { markdown: { title: 'Example', text: '', revision: 1 } },
  });
  act(() => { open(); });
  expect(frames).toHaveLength(2);
  expect(last()).toMatchObject({
    showRoomList: width >= 1280, workPaneWidth: width - 300,
    availableWidth: width >= 1280 ? width - 300 : width, content: { kind: 'artifact' },
  });
  act(() => { last().select({ type: 'close' }); });
  expect(last()).toMatchObject({ showRoomList: true, content: null, availableWidth: width - 300 });
  act(() => { open(); });
  act(() => tree.update(render(900)));
  expect(last()).toMatchObject({ showRoomList: true, content: null, availableWidth: 600 });
  act(() => tree.update(render(width + 24)));
  expect(last().content).toBeNull();
  act(() => { open(); });
  act(() => tree.update(render(width, '/another-room')));
  expect(last().content).toBeNull();
  act(() => tree.unmount());
});
