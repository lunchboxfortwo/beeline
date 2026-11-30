import * as React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import type { VoiceCallState } from '@/buzz/use-voice-call';

vi.mock('react-native', () => {
  const host = (name: string) => (props: any) => React.createElement(name, props, props.children);
  return { StyleSheet: { create: (value: unknown) => value }, Platform: { OS: 'android' }, View: host('View'), Text: host('Text'), Image: host('Image'),
    ScrollView: host('ScrollView'), Pressable: host('Pressable') };
});
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('./SurfaceGlyphLoader', () => ({ SurfaceGlyphLoader: 'View' }));
import { VoiceBar } from './VoiceBar';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('listens, mutes and ends the call from the bar without an agent strip', async () => {
  const agents = [
    { pubkey: 'alan', kind: 'agent' as const, name: 'Alan', face: 'fox' },
    { pubkey: 'jimmy', kind: 'agent' as const, name: 'Jimmy', face: 'owl' },
  ];
  const voice = { agents, target: 'alan', speaker: null, muted: false, level: 0.4, humans: 1, connecting: false,
    aim: vi.fn(), toggleMute: vi.fn(), end: vi.fn() } as unknown as VoiceCallState;
  let tree: any;
  await act(async () => { tree = create(<VoiceBar voice={voice} />); });
  try {
    const chip = (label: string) => tree.root.find((node: any) => node.type === 'Button' && node.props['aria-label'] === label);
    expect(tree.root.findAll((node: any) => node.props?.testID === 'conversation-target-strip')).toHaveLength(0);
    const status = tree.root.find((node: any) => node.type === 'XStack' && node.props.testID === 'voice-waveform');
    expect(status.props['aria-label']).toBe('Listening');
    // While it listens, the bar draws the speaking waveform.
    expect(tree.root.findAll((node: any) => node.props?.testID === 'voice-level-line')).not.toHaveLength(0);
    chip('Mute microphone').props.onPress();
    expect(voice.toggleMute).toHaveBeenCalled();
    chip('End call').props.onPress();
    expect(voice.end).toHaveBeenCalled();
  } finally { await act(async () => tree.unmount()); }
});


it('keeps the caller waveform while the agent speaks', async () => {
  const voice = { agents: [{ pubkey: 'monarch', kind: 'agent' as const, name: 'Monarch' }], target: null, speaker: 'monarch', muted: false, level: 0.2,
    connecting: false, aim: vi.fn(), toggleMute: vi.fn(), end: vi.fn() } as unknown as VoiceCallState;
  let tree: any;
  await act(async () => { tree = create(<VoiceBar voice={voice} />); });
  try {
    expect(tree.root.find((node: any) => node.type === 'XStack' && node.props.testID === 'voice-waveform').props['aria-label']).toBe('Listening');
    expect(tree.root.findAll((node: any) => node.props?.testID === 'voice-level-line')).not.toHaveLength(0);
  } finally { await act(async () => tree.unmount()); }
});
