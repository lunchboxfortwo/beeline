// Proof frame: the production chat info screen for #wargame in Tubing Crew,
// as a workspace admin or a member (?role=member), Bone or Obsidian (?theme=).
import React from 'react';
// @ts-expect-error Standalone browser frame uses installed react-dom.
import { createRoot } from 'react-dom/client';
import { TamaguiProvider, Theme, YStack } from 'tamagui';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { tamaguiConfig, themeName } from '@/ui/tamagui.config';
import { ChatInfoScreen } from '@/ui/screens/chat-info/ChatInfoScreen';

const params = new URLSearchParams(location.search);
const mode = params.get('theme') === 'bone' ? 'light' : 'dark';
const name = themeName(mode, 'brass');
const admin = params.get('role') !== 'member';
const width = Number(params.get('width') ?? 390);
const height = Number(params.get('height') ?? 844);
const member = (pubkey: string, kind: 'human' | 'agent', handle: string) => ({ identity: { pubkey, kind, name: handle, handle }, role: 'member' });
(globalThis as any).__frame = {
    calls: [] as unknown[],
    room: {
        room: { id: 'room', workspaceId: 'w', name: 'wargame', visibility: 'public' },
        members: [member('a', 'human', 'lunchboxfortwo'), member('b', 'human', 'chloropine'), member('c', 'agent', 'ruby')],
        viewer: { identity: { kind: 'human', pubkey: 'a' }, permissions: { manage: admin, send: true } },
        messages: [], latestAgentTurns: [],
    },
};
createRoot(document.getElementById('root')!).render(
    <SafeAreaProvider initialMetrics={{ frame: { x: 0, y: 0, width, height }, insets: { top: 0, left: 0, right: 0, bottom: 0 } }}>
        <TamaguiProvider config={tamaguiConfig} defaultTheme={name}>
            <Theme name={name}>
                <YStack backgroundColor="$background" width="100%" height="100vh"><ChatInfoScreen roomId="room" close={() => {}} /></YStack>
            </Theme>
        </TamaguiProvider>
    </SafeAreaProvider>,
);
