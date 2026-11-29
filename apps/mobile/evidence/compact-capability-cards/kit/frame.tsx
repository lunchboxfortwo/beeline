// Render the production grant request card with local fixtures.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { TamaguiProvider, Theme, YStack } from 'tamagui';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { tamaguiConfig, themeName } from '@/ui/tamagui.config';
import { GrantRequestCard } from '@/components/buzz/GrantRequestCard';
const params = new URLSearchParams(location.search);
const name = themeName(params.get('theme') === 'light' ? 'light' : 'dark', 'stone');
const OWNER = 'a'.repeat(64);
const agent = { pubkey: 'b'.repeat(64), kind: 'agent', name: 'Ruby', handle: 'ruby', face: 'fox' };
const base = {
  grantId: 'g1', kind: 'command', target: '["sh","-c","cd /home/lunchbox && npx -y impeccable@latest update"]',
  action: 'Update the Impeccable design skill to v4.12.0', purpose: 'apply the update lunchboxfortwo asked for in #beeline',
  touches: '~/.claude/skills/impeccable and the npm cache in ~/.npm',
  capabilities: 'Downloads the impeccable package from npm and rewrites the installed skill files',
  machine: 'squire', status: 'pending', requestedBy: agent, roomId: 'room', createdAt: 1, auto: false,
};
const msg = (id: string, grant: object) => ({ id, text: '', isUser: false, timestamp: 1795923720,
  grantRequest: { agent, owner: { pubkey: OWNER, kind: 'human', name: 'lunchboxfortwo' }, grants: [grant],
    sourceRoomId: 'r', sourceMessageId: 's' } }) as never;
const decided = { decidedBy: { pubkey: OWNER, kind: 'human', name: 'lunchboxfortwo' }, decidedAt: 1795923760 };
const cards = [
  msg('p', base),
  msg('o', { ...base, grantId: 'g2' }),
  msg('a', { ...base, grantId: 'g3', status: 'approved', ...decided }),
  msg('d', { ...base, grantId: 'g4', kind: 'command', action: 'Read Gmail inbox for receipts', status: 'denied', ...decided }),
];
function Scene() {
  return <YStack backgroundColor="canvas" padding="3" gap="3" width={390}>
    {cards.map((m: any) => <GrantRequestCard key={m.id} message={m} viewerIsAgent={false} viewerPubkey={OWNER} actionId={null}
      onDecision={() => {}} onOpenSource={() => {}} />)}
  </YStack>;
}
createRoot(document.getElementById('root')!).render(<SafeAreaProvider><TamaguiProvider config={tamaguiConfig} defaultTheme={name}><Theme name={name}><Scene/></Theme></TamaguiProvider></SafeAreaProvider>);
