// Proof entry for the artifact-viewer navigation-bar fix. Not imported by the
// shipped app. It mounts the production phone viewer on a message with two
// markdown files, so the pager row and the Talk to agent button are shown.
// Built as its own Android app; see README.md.
import 'react-native-get-random-values';
import '../../sources/polyfills/arrayFindLast';
import '../../sources/polyfills/usePressability';
import * as Font from 'expo-font';
import React, { useEffect, useState } from 'react';
import { registerRootComponent } from 'expo';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { TamaguiProvider, Theme, YStack } from 'tamagui';
import { tamaguiConfig, themeName } from '@/ui/tamagui.config';
import { monolithSession } from '@/auth/monolith-session';
import { LiveConnection } from '@/sync/transport/live-connection';
import type { AttachmentReference } from '@beeline/buzz-client';
import { ArtifactViewerScreen } from '@/components/buzz/ArtifactViewer';
import { publishViewerConversation } from '@/buzz/viewer-conversation';
import { PLAN_A, PLAN_B } from './fixtures';

const files = {
  '11111111-1111-4111-8111-111111111111': PLAN_A,
  '22222222-2222-4222-8222-222222222222': PLAN_B,
} as const;
type FileId = keyof typeof files;
const MIME = 'text/markdown';
const bytes = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

monolithSession.identityId = async () => 'a'.repeat(64);
monolithSession.fetch = (async (input: string) => {
  const id = Object.keys(files).find((key) => input.includes(key)) as FileId | undefined;
  if (!id) throw new Error(`Unexpected proof fetch: ${input}`);
  return new Response(bytes(files[id].base64), { headers: { 'content-type': MIME } });
}) as typeof monolithSession.fetch;
LiveConnection.prototype.request = (async (name: string, body: { objectId?: string }) => {
  if (name === 'readMediaMetadata') {
    const file = files[body.objectId as FileId];
    return { objectId: body.objectId, sha256: file.sha256, mimeType: MIME, size: file.size, expiresAt: Date.now() + 3600000 };
  }
  if (name === 'reportDiagnostics' || name === 'funnelOnboarding') return {};
  throw new Error(`Unexpected proof operation: ${name}`);
}) as LiveConnection['request'];

const attachment = (id: FileId, name: string): AttachmentReference =>
  ({ url: `/v1/media/${id}`, name, title: name, mimeType: MIME, size: files[id].size, kind: 'artifact' }) as AttachmentReference;
const group = [attachment('11111111-1111-4111-8111-111111111111', 'plan-a.md'), attachment('22222222-2222-4222-8222-222222222222', 'plan-b.md')];
publishViewerConversation({ roomId: 'proof-room', messages: [], send: async () => true });

function Root() {
  const [fontsReady, setFontsReady] = useState(false);
  useEffect(() => {
    void Font.loadAsync({
      'SpaceGrotesk-Regular': require('../../sources/assets/fonts/SpaceGrotesk-Regular.ttf'),
      'SpaceGrotesk-Medium': require('../../sources/assets/fonts/SpaceGrotesk-Medium.ttf'),
      'SpaceGrotesk-SemiBold': require('../../sources/assets/fonts/SpaceGrotesk-SemiBold.ttf'),
      'IBMPlexMono-Regular': require('../../sources/assets/fonts/IBMPlexMono-Regular.ttf'),
    }).then(() => setFontsReady(true));
  }, []);
  if (!fontsReady) return null;
  const name = themeName('light', 'stone');
  return (
    <SafeAreaProvider>
      <KeyboardProvider>
        <TamaguiProvider config={tamaguiConfig} defaultTheme={name}>
          <Theme name={name}>
            <YStack flex={1} backgroundColor="canvas">
              <ArtifactViewerScreen attachment={group[1]!} groupAttachments={group} authorHandle="grunt"
                roomId="proof-room" onClose={() => undefined} />
            </YStack>
          </Theme>
        </TamaguiProvider>
      </KeyboardProvider>
    </SafeAreaProvider>
  );
}

registerRootComponent(Root);
