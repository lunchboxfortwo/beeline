import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';

const route = vi.hoisted(() => ({ path: '/beeline/channels', listeners: new Set<() => void>() }));
const stackRender = vi.hoisted(() => vi.fn());
type StackLayout = (props: { state: { index: number; routes: { name: string }[] }; children: React.ReactNode }) => React.ReactNode;
let stackLayout: StackLayout | undefined;
type ScreenLayout = (props: { route: { name: string }; children: React.ReactElement }) => React.ReactElement;
let setStackRoutes: React.Dispatch<React.SetStateAction<string[]>>;
const replace = vi.hoisted(() => vi.fn());
const session = vi.hoisted(() => ({ mayRedirect: undefined as undefined | (() => boolean) }));
vi.mock('expo-router', async () => {
  const React = await import('react');
  const Stack = Object.assign(({ layout, screenLayout: wrapScreen }: { layout?: StackLayout; screenLayout?: ScreenLayout }) => {
    const [names, setNames] = React.useState(['index']);
    setStackRoutes = setNames;
    stackLayout = layout;
    stackRender();
    const index = names.length - 1;
    const scene = React.createElement('Scene', { name: names[index] });
    const wrapped = wrapScreen?.({ route: { name: names[index] }, children: scene }) ?? scene;
    return layout ? layout({ state: { index, routes: names.map(name => ({ name })) }, children: wrapped }) : wrapped;
  }, { Screen: () => null });
  return {
    Stack, router: { replace },
    usePathname: () => React.useSyncExternalStore(
      (listener) => { route.listeners.add(listener); return () => { route.listeners.delete(listener); }; },
      () => route.path,
    ),
  };
});
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/navigation/use-remember-last-page', () => ({ useRememberLastPage: () => {} }));
vi.mock('tamagui', () => ({ YStack: 'View', useTheme: () => ({ canvas: { val: 'black' } }), useThemeName: () => 'dark' }));
vi.mock('@/auth/session-required', () => ({ watchSessionRequired: (_onRequired: () => void, _session: unknown, mayRedirect: () => boolean) => { session.mayRedirect = mayRedirect; return () => {}; } }));
vi.mock('@/components/StatusBarProvider', () => ({ statusBarStyleForTheme: () => 'light' }));
vi.mock('@/components/buzz/ConnectionStatus', () => ({ ConnectionStatus: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/components/buzz/CornerOpenToast', () => ({ CornerOpenToast: () => null }));
const ShellPath = React.createContext<string | undefined>(undefined);
vi.mock('@/ui/shell/PhoneTabScreen', () => ({
  PhoneTabScreen: (props: { route: { name: string }; children: React.ReactElement }) =>
    React.createElement('TabScreen', { ...props, shellPath: React.useContext(ShellPath) }),
}));
vi.mock('@/ui/shell/WorkspaceTabShell', () => ({
  WorkspaceTabShell: ({ routePath, children }: { routePath?: string; children: React.ReactNode }) =>
    <ShellPath.Provider value={routePath}>{React.createElement('WorkspaceShell', { routePath }, children)}</ShellPath.Provider>,
}));
import RootLayout from './_layout';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

it('moves between list, Room and redemption without rebuilding the stack options', async () => {
  let tree: ReturnType<typeof create>;
  await act(async () => { tree = create(<RootLayout />); });
  const initial = stackRender.mock.calls.length;
  for (const path of ['/beeline/chat/room', '/beeline/channels', '/review/local']) {
    await act(async () => { route.path = path; route.listeners.forEach((listener) => listener()); });
    expect(session.mayRedirect?.()).toBe(!path.startsWith('/review/'));
  }
  expect(stackRender.mock.calls.length).toBe(initial);
  await act(async () => tree.unmount());
});

it('places tabs inside each native screen so a chat never resizes the retained list', async () => {
  let tree: ReturnType<typeof create>;
  await act(async () => { tree = create(<RootLayout />); });
  expect(tree.root.findByType('TabScreen').props).toMatchObject({ route: { name: 'index' }, shellPath: '/index' });
  expect(tree.root.findAllByType('Tabs')).toHaveLength(0);
  await act(async () => tree.unmount());
});

it('passes the active stack route to the same shell in every push and pop commit', async () => {
  route.path = '/beeline/channels';
  let tree: ReturnType<typeof create>;
  const commits: Array<[string, string]> = [];
  await act(async () => { tree = create(<React.Profiler id="stack" onRender={(_id, phase) => {
    if (phase === 'mount') return;
    commits.push([tree.root.findByType('Scene').props.name, tree.root.findByType('WorkspaceShell').props.routePath]);
  }}><RootLayout /></React.Profiler>); });
  const shell = tree.root.findByType('WorkspaceShell');
  const layout = stackLayout;
  for (const root of ['index', 'beeline/channels', 'beeline/tray', 'beeline/people', 'beeline/settings/index']) {
    const chat = 'beeline/chat/[channelId]';
    await act(async () => setStackRoutes([root]));
    commits.length = 0;
    // Expo's global pathname remains stale while the navigator commits both changes.
    await act(async () => setStackRoutes([root, chat]));
    await act(async () => setStackRoutes([root]));
    expect(commits).toEqual([[chat, `/${chat}`], [root, `/${root}`]]);
    expect(tree.root.findByType('WorkspaceShell')).toBe(shell);
    expect(stackLayout).toBe(layout);
  }
  await act(async () => tree.unmount());
});
