// Proof entry for the artifact-viewer-glyphs change. Not imported by the
// shipped app. It mounts the production viewers, browser viewer and composer
// with a controlled byte transport:
//   ?view=pdf|pdf-stall|game|game-nav|image|text|code|browser|composer
//   &theme=light|dark &palette=stone|brass &desktop=1
// Run through Expo web with serve.mjs; see README.md.
import 'react-native-get-random-values';
import '../../sources/polyfills/arrayFindLast';
import '../../sources/polyfills/usePressability';
import * as Font from 'expo-font';
import React, { useEffect, useState } from 'react';
import { Linking, Platform } from 'react-native';
import { registerRootComponent } from 'expo';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { KeyboardAvoidingView, KeyboardProvider } from 'react-native-keyboard-controller';
import { TamaguiProvider, Theme, YStack } from 'tamagui';
import { tamaguiConfig, themeName } from '@/ui/tamagui.config';
import { monolithSession } from '@/auth/monolith-session';
import { LiveConnection } from '@/sync/transport/live-connection';
import type { AttachmentReference } from '@beeline/buzz-client';
import { ArtifactViewerScreen } from '@/components/buzz/ArtifactViewer';
import { DesktopArtifactPane } from '@/components/buzz/DesktopArtifactPane';
import { ComputerSessionViewer, type ComputerSessionView } from '@/components/buzz/ComputerSession';
import { ConversationComposer } from '@/components/buzz/ConversationComposer';
import { publishViewerConversation } from '@/buzz/viewer-conversation';
import { COVER_PNG, GAME_HTML, NOTES_TXT, PLAN_PDF } from './fixtures';

// Web reads the page query; the Android fixture reads a deep link,
// beeline://proof?view=…, so one entry serves both.
let params = new URLSearchParams(globalThis.location?.search ?? '');
let view = '', dark = false, palette: 'stone' | 'brass' = 'stone', desktop = false, composer = 'both';
function readParams(next: URLSearchParams) {
  params = next;
  view = params.get('view') ?? 'pdf';
  dark = params.get('theme') === 'dark';
  palette = params.get('palette') === 'brass' ? 'brass' : 'stone';
  desktop = params.get('desktop') === '1';
  composer = params.get('with') ?? 'both';
}
readParams(params);

const viewer = 'a'.repeat(64);
const files = {
  '11111111-1111-4111-8111-111111111111': { ...PLAN_PDF, mimeType: 'application/pdf', stall: false },
  '22222222-2222-4222-8222-222222222222': { ...PLAN_PDF, mimeType: 'application/pdf', stall: true },
  '33333333-3333-4333-8333-333333333333': { ...GAME_HTML, mimeType: 'application/vnd.beeline.game+html', stall: false },
  '44444444-4444-4444-8444-444444444444': { ...COVER_PNG, mimeType: 'image/png', stall: false },
  '55555555-5555-4555-8555-555555555555': { ...NOTES_TXT, mimeType: 'text/plain', stall: false },
} as const;
type FileId = keyof typeof files;
const bytes = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

monolithSession.identityId = async () => viewer;
monolithSession.fetch = (async (input: string) => {
  const id = Object.keys(files).find((key) => input.includes(key)) as FileId | undefined;
  if (!id) throw new Error(`Unexpected proof fetch: ${input}`);
  // The stalled PDF: the download starts and never finishes.
  if (files[id].stall) return new Promise<Response>(() => {});
  return new Response(bytes(files[id].base64), { headers: { 'content-type': files[id].mimeType } });
}) as typeof monolithSession.fetch;
LiveConnection.prototype.request = (async (name: string, body: { objectId?: string }) => {
  if (name === 'readMediaMetadata') {
    const file = files[body.objectId as FileId];
    return { objectId: body.objectId, sha256: file.sha256, mimeType: file.mimeType, size: file.size, expiresAt: Date.now() + 3600000 };
  }
  // game-nav: a play link on a stand-in isolated host. shots.mjs serves a page there
  // that tries to open another page, so the viewer reaches its blocked-navigation state.
  if (name === 'readMediaPlayback' && view === 'game-nav') return { url: `https://games.proof.test/play/${body.objectId}` };
  if (name === 'openComputerSession') return { access: `proof.${Date.now() + 3600000}` };
  if (name === 'reportDiagnostics' || name === 'funnelOnboarding') return {};
  throw new Error(`Unexpected proof operation: ${name}`);
}) as LiveConnection['request'];

function attachment(id: FileId, name: string, title: string): AttachmentReference {
  return { url: `/v1/media/${id}`, name, title, mimeType: files[id].mimeType, size: files[id].size, kind: 'artifact' } as AttachmentReference;
}
const pick: Record<string, AttachmentReference> = {
  pdf: attachment('11111111-1111-4111-8111-111111111111', 'launch-plan.pdf', 'launch-plan.pdf'),
  'pdf-stall': attachment('22222222-2222-4222-8222-222222222222', 'launch-plan.pdf', 'launch-plan.pdf'),
  game: attachment('33333333-3333-4333-8333-333333333333', 'orbit.html', 'orbit.html'),
  'game-nav': attachment('33333333-3333-4333-8333-333333333333', 'orbit.html', 'orbit.html'),
  image: attachment('44444444-4444-4444-8444-444444444444', 'cover.png', 'cover.png'),
  text: attachment('55555555-5555-4555-8555-555555555555', 'notes.txt', 'notes.txt'),
};
const code = {
  type: 'code' as const, title: 'deploy.ts', inscription: 'typescript · 5 lines',
  code: "export async function deploy(env: string) {\n  const build = await bundle(env);\n  await upload(build, { region: 'iad' });\n  return build.id;\n}",
  language: 'typescript',
};
const session = () => ({
  id: 'proof-session', title: 'Browser', status: 'live',
  // The Android emulator reaches the host's stub page through 10.0.2.2.
  url: `http://${Platform.OS === 'web' ? globalThis.location?.hostname : '10.0.2.2'}:8113/s/proof-session/${params.get('kb') === '1' ? '?keyboard=1' : ''}`,
  access: `proof.${Date.now() + 3600000}`,
}) as ComputerSessionView;
const no = () => undefined;
// The viewers show their stream and dock only while their Room is in focus.
publishViewerConversation({ roomId: 'proof-room', messages: [], send: async () => true });

function Composer() {
  const [value, setValue] = useState('');
  return (
    <YStack flex={1} justifyContent="flex-end" padding="3" testID="proof-composer">
      <ConversationComposer value={value} height={26} focused={false} disabled={false} onBlur={no} onFocus={no}
        onChangeText={setValue} onContentSizeChange={no} onKeyPress={no} onSend={no} onAttach={no} placeholder="Message #beeline"
        {...(composer !== 'files' ? { reply: { handle: 'ruby', preview: 'Agreed. Reopen goes away everywhere.' }, onCancelReply: no } : {})}
        {...(composer !== 'reply' ? { attachments: [
          { uri: `data:image/png;base64,${COVER_PNG.base64}`, name: 'cover.png', mimeType: 'image/png', sizeLabel: '18 KB', uploadState: 'uploaded' as const },
          { uri: 'file:///launch-plan.pdf', name: 'launch-plan.pdf', mimeType: 'application/pdf', sizeLabel: '1 KB', uploadState: 'uploaded' as const },
        ], onRemoveAttachment: no } : {})} />
    </YStack>
  );
}

function Proof() {
  if (view === 'composer') return <Composer />;
  // The app's full-screen modal keeps its content above the phone keyboard; this stands in for it.
  if (view === 'browser') return (
    <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
      <ComputerSessionViewer session={session()} desktop={desktop} roomId="proof-room" agentHandle="ruby" onClose={no} />
    </KeyboardAvoidingView>
  );
  if (view === 'code') return <ArtifactViewerScreen document={code} authorHandle="ruby" roomId="proof-room" onClose={no} />;
  const file = pick[view] ?? pick.pdf!;
  return desktop
    ? <DesktopArtifactPane attachment={file} authorHandle="ruby" onClose={no} />
    : <ArtifactViewerScreen attachment={file} authorHandle="ruby" roomId="proof-room" onClose={no} />;
}

function Root() {
  const [fontsReady, setFontsReady] = useState(false);
  const [link, setLink] = useState('');
  useEffect(() => {
    if (Platform.OS === 'web') return;
    const take = (url: string | null) => { if (url) { readParams(new URL(url).searchParams); setLink(url); } };
    void Linking.getInitialURL().then(take);
    const subscription = Linking.addEventListener('url', (event) => take(event.url));
    return () => subscription.remove();
  }, []);
  useEffect(() => {
    void Font.loadAsync({
      'SpaceGrotesk-Regular': require('../../sources/assets/fonts/SpaceGrotesk-Regular.ttf'),
      'SpaceGrotesk-Medium': require('../../sources/assets/fonts/SpaceGrotesk-Medium.ttf'),
      'SpaceGrotesk-SemiBold': require('../../sources/assets/fonts/SpaceGrotesk-SemiBold.ttf'),
      'IBMPlexMono-Regular': require('../../sources/assets/fonts/IBMPlexMono-Regular.ttf'),
    }).then(() => setFontsReady(true));
  }, []);
  if (!fontsReady) return null;
  // Stone Light/Dark are the Stone palette; Bone and Obsidian are Brass.
  const name = themeName(dark ? 'dark' : 'light', palette);
  return (
    <SafeAreaProvider>
      <KeyboardProvider>
        <TamaguiProvider config={tamaguiConfig} defaultTheme={name}>
          <Theme name={name}>
            <YStack key={link} flex={1} height={Platform.OS === 'web' ? '100vh' : undefined} backgroundColor="canvas" testID="proof-root"><Proof /></YStack>
          </Theme>
        </TamaguiProvider>
      </KeyboardProvider>
    </SafeAreaProvider>
  );
}

registerRootComponent(Root);
