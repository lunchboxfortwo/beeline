import React from 'react';
import { Linking } from 'react-native';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentSignInCard } from './AgentSignInCard';

vi.mock('react-native', () => ({ Linking: { openURL: vi.fn() }, Platform: { OS: 'web' } }));
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('./AppMark', () => ({ AppMark: () => null }));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllGlobals());

it.each([
  { harness: 'claude', kind: 'paste-code', authorizeUrl: 'https://claude.ai/oauth/authorize?client_id=example', label: 'Open claude.ai' },
  { harness: 'codex', kind: 'device-code', authorizeUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-EFGH', label: 'Open sign-in page' },
] as const)('opens the $kind card URL', ({ label, ...flow }) => {
  let tree: ReturnType<typeof create>;
  act(() => {
    tree = create(<AgentSignInCard agentName="Emberus" isOwner onStart={vi.fn()} onSubmit={vi.fn()}
      card={{ agentId: 'agent', ownerId: 'owner', status: 'pending', ...flow }} />);
  });
  const open = tree.root.findByProps({ testID: 'agent-sign-in-open', accessibilityRole: 'button' });
  expect(open.props.accessibilityLabel).toBe(label);
  expect(open.props.alignSelf).toBe('stretch');
  expect(open.findByProps({ testID: 'button-destination-external' })).toBeDefined();
  act(() => open.props.onPress());
  expect(Linking.openURL).toHaveBeenCalledExactlyOnceWith(flow.authorizeUrl);
  act(() => tree.unmount());
});

it('opens Google only when the Antigravity owner presses the button', async () => {
  const link = 'https://accounts.google.com/o/oauth2/auth?state=fixture';
  const onStart = vi.fn().mockResolvedValue(link);
  const onSubmit = vi.fn().mockResolvedValue(undefined);
  const card = {
    agentId: 'agent', ownerId: 'owner', harness: 'antigravity', status: 'pending', kind: 'paste-code',
  } as const;
  const render = (authorizeUrl?: string) =>
    <AgentSignInCard agentName="Carbon" isOwner onStart={onStart} onSubmit={onSubmit}
      card={{ ...card, ...(authorizeUrl ? { authorizeUrl } : {}) }} />;
  let tree: ReturnType<typeof create>;
  act(() => { tree = create(render()); });
  expect(onStart).not.toHaveBeenCalled();
  const start = tree.root.findByProps({ testID: 'agent-sign-in-start', accessibilityRole: 'button' });
  await act(async () => { start.props.onPress(); });
  expect(onStart).toHaveBeenCalledOnce();
  expect(Linking.openURL).toHaveBeenCalledExactlyOnceWith(link);
  act(() => tree.update(render(link)));

  const input = tree.root.findByProps({ testID: 'agent-sign-in-input', accessibilityLabel: 'Code from Google' });
  expect(input.props.secureTextEntry).toBe(true);
  expect(input.props.type).toBe('password');
  act(() => input.props.onChangeText('test-google-code'));
  const submit = tree.root.findByProps({ testID: 'agent-sign-in-submit', accessibilityRole: 'button' });
  await act(async () => { submit.props.onPress(); });
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith('test-google-code');
  act(() => tree.unmount());
});
