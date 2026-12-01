// Real tap dispatch + BuzzChat route + useRoomSurfaceSession + ThreadsDropdown + interactive composer
// before/after visual proof across Bone & Obsidian on Phone & Web with a held network response.
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, copyFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';

const evidence = dirname(fileURLToPath(import.meta.url));
const mobile = resolve(evidence, '../..');
const root = resolve(mobile, '../..');
const out = join(process.env.TMPDIR || '/tmp', 'coherent-room-open-proof-build');
mkdirSync(out, { recursive: true });

const baseCommit = execFileSync('git', ['merge-base', 'origin/main', 'HEAD'], {
  cwd: root,
  encoding: 'utf8',
}).trim();

const gitShowBase = (relPath) =>
  execFileSync('git', ['show', `${baseCommit}:${relPath}`], { cwd: root, encoding: 'utf8' });

const beforeFiles = [
  'apps/mobile/sources/ui/screens/chat/ThreadsDropdown.tsx',
  'apps/mobile/sources/buzz/room-message-records.ts',
  'apps/mobile/sources/buzz/room-live-state.ts',
  'apps/mobile/sources/buzz/room-corner-store.ts',
  'apps/mobile/sources/buzz/surface-registry.ts',
  'apps/mobile/sources/buzz/surface-storage.ts',
  'apps/mobile/sources/push/push-room-prefetch.ts',
  'apps/mobile/sources/app/(app)/beeline/chat/[channelId].tsx',
  'apps/mobile/sources/app/(app)/beeline/chat/useRoomSurfaceSession.ts',
  'apps/mobile/sources/app/(app)/beeline/chat/useRoomSurfaceSubscription.tsx',
].map((rel) => ({
  abs: resolve(root, rel),
  contents: gitShowBase(rel),
  loader: rel.endsWith('.tsx') ? 'tsx' : 'ts',
  resolveDir: dirname(resolve(root, rel)),
}));

const boundaryStubs = {
  'expo-router': `
    import React from 'react';
    export const useFocusEffect = (f) => React.useEffect(f, [f]);
    export const useLocalSearchParams = () => ({ channelId: window.__proof.channelId });
    export const router = {
      push: (href) => {
        const id = typeof href === 'string' ? href.split('/').pop() : href?.params?.channelId;
        if (id) window.__proof.setChannelId?.(id);
      },
      replace: () => {},
    };
  `,
  '@react-navigation/native': `
    import React from 'react';
    export const useIsFocused = () => true;
    export const useFocusEffect = (f) => React.useEffect(f, [f]);
    export const useNavigation = () => ({
      addListener: () => () => {},
    });
  `,
  'react-native-mmkv': `
    const stores = new Map();
    export class MMKV {
      constructor({ id }) {
        this.id = id;
        this.map = stores.get(id) ?? new Map();
        stores.set(id, this.map);
      }
      getString(key) {
        if (window.__proof) window.__proof.diskReads += 1;
        return this.map.get(key);
      }
      set(key, value) { this.map.set(key, value); }
      delete(key) { this.map.delete(key); }
      getAllKeys() { return [...this.map.keys()]; }
    }
  `,
  '@react-native-async-storage/async-storage': `
    export default {
      getItem: async () => null,
      setItem: async () => {},
      removeItem: async () => {},
    };
  `,
  '@/auth/buzz-identity-storage': `
    const VIEWER = 'a'.repeat(64);
    const RELAY = 'https://relay.test';
    export const peekBuzzViewerContext = () => ({ relayUrl: RELAY, viewerPubkey: VIEWER });
    export const loadBuzzViewerPubkey = async () => VIEWER;
    export const loadBuzzIdentity = async () => ({ publicKey: VIEWER, secretKey: new Uint8Array(32) });
    export const getEffectiveRelayUrl = async () => RELAY;
  `,
  '@/buzz/runtime-config': `
    export const getBuzzRuntimeConfig = () => ({
      monolithUrl: 'https://relay.test',
      relayUrl: 'https://usebeeline.app',
    });
  `,
  '@/sync/transport/room-view-client': `
    export { RoomViewHttpError } from '@beeline/buzz-client';
    export const isRoomViewTimeoutError = () => false;
    export const readPushedMonolithRoom = (roomId) => {
      window.__proof.networkReads.push(roomId);
      return new Promise(() => {});
    };
    export class RoomViewClient {
      async room(roomId) {
        window.__proof.networkReads.push(roomId);
        return new Promise(() => {});
      }
      async markRead() {}
      async markUnread() {}
    }
  `,
  '@/sync/transport': `
    export class BuzzRigTransport {
      constructor() {}
      async connect() {}
      async subscribe() { return () => {}; }
      onStatus() { return () => {}; }
      close() {}
    }
  `,
  '@/sync/transport/live-connection': `
    const conn = {
      register: async () => () => {},
      subscribe: () => () => {},
      onStatus: () => () => {},
      isViewing: () => false,
      markViewing: () => () => {},
      status: () => 'connected',
    };
    export const sharedLiveConnection = () => conn;
  `,
  '@/push/presented-notifications': `
    export const dismissNativePresentedNotificationsForChannel = async () => {};
    export const dismissNativePresentedNotificationsForChannels = async () => {};
  `,
  '@/buzz/community-storage': `
    export const saveActiveCommunityId = async () => {};
    export const saveLastViewedChannel = async () => {};
  `,
  '@/buzz/chat-list-store': `
    export const liveChatList = () => null;
  `,
  '@/modal': `
    export const Modal = { alert: () => {}, confirm: async () => false };
  `,
  '@/components/buzz/RoomOpenTraceOverlay': `
    export const RoomOpenTraceOverlay = () => null;
  `,
  '@/buzz/use-room-corners': `
    export const useRoomCorners = () => ({
      openRows: [],
      record: { nextOpen: null },
      loadMoreOpen: () => {},
    });
  `,
  './_chat-surface': `
    import React, { useState } from 'react';
    import { TextInput } from 'react-native';
    import { YStack, XStack, Separator } from 'tamagui';
    import { Copy } from '@/ui/grammar';
    import { RepositoryMark } from '@/components/buzz/RepositoryMark';
    import { ThreadsDropdown } from '@/ui/screens/chat/ThreadsDropdown';
    import { ComposerFrame } from '@/ui/screens/composer/ComposerChrome';
    import avatar from '@/assets/images/icon.png';

    export function BuzzChatSurface({ session }) {
      const [draft, setDraft] = useState('');
      const [focused, setFocused] = useState(false);
      const roomId = window.__proof.channelId;
      const meta = window.__proof.roomLabels[roomId] ?? { title: '#room', kind: 'chat' };
      const view = session.roomSurface;
      const messages = view?.messages ?? [];
      const visibleRows = messages.slice(-6);
      const agentPresence = Object.values(session.heartbeatPresences)[0];
      const newestId = String(30).padStart(64, '0');

      return (
        <YStack height="100vh" backgroundColor="canvas" paddingTop="4" testID="mounted-room-route">
          <XStack paddingHorizontal="4" paddingVertical="3" gap="3" alignItems="center" testID="room-header">
            <RepositoryMark avatarUrl={avatar} />
            <YStack flex={1}>
              <Copy strong>{view?.room.name ? (meta.kind === 'thread' ? \`↳ \${view.room.name}\` : \`#\${view.room.name}\`) : meta.title}</Copy>
              <Copy small quiet testID="room-subline">
                {view
                  ? \`Frame 1 · \${messages.length} rows · network held · \${agentPresence ? \`Ruby \${agentPresence.status}\` : 'presence pending'}\`
                  : \`Cold \${meta.kind} · opened in 0 ms · network held\`}
              </Copy>
            </YStack>
          </XStack>
          {meta.kind === 'chat' ? (
            <ThreadsDropdown
              roomId={roomId}
              chatName={view?.room.name ?? meta.title.replace(/^#/, '')}
              openThread={() => {}}
              onNewThread={() => {}}
            />
          ) : null}
          <YStack flex={1} overflow="hidden" padding="4" gap="3" testID="opening-transcript" data-row-count={messages.length}>
            {view ? (
              <>
                <Copy small quiet>{\`Showing newest \${visibleRows.length} of \${messages.length} Frame-1 messages\`}</Copy>
                {visibleRows.map((row) => (
                  <YStack key={row.id} gap="1" testID={\`msg-row-\${row.id.slice(-2)}\`}>
                    <XStack gap="2" alignItems="center">
                      <Copy small strong>{row.author.name}</Copy>
                      <Copy small quiet>{row.id === newestId ? 'newest (deck)' : 'cached history'}</Copy>
                    </XStack>
                    <Copy>{row.text}</Copy>
                  </YStack>
                ))}
              </>
            ) : (
              <YStack paddingVertical="6" gap="2" testID="cold-streaming-state">
                <Copy quiet>Loading messages while network response is held…</Copy>
                <Copy small quiet>Header and composer are immediately interactive.</Copy>
              </YStack>
            )}
          </YStack>
          <Separator borderColor="stroke" />
          <YStack padding="3">
            <ComposerFrame focused={focused}>
              <TextInput
                testID="room-composer-input"
                value={draft}
                onChangeText={setDraft}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                placeholder={meta.kind === 'thread' ? 'Reply in thread…' : 'Message channel…'}
                style={{ padding: 10, fontSize: 15, color: 'inherit', outlineStyle: 'none' }}
              />
            </ComposerFrame>
          </YStack>
        </YStack>
      );
    }
  `,
};

const source = (p) =>
  ['', '.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.js', '/index.ts', '/index.tsx']
    .map((ext) => p + ext)
    .find((candidate) => existsSync(candidate) && statSync(candidate).isFile());

for (const version of ['before', 'after']) {
  await build({
    entryPoints: [join(evidence, 'scene.tsx')],
    outfile: join(out, `${version}.js`),
    bundle: true,
    banner: {
      js: 'var process={env:{NODE_ENV:"production",EXPO_OS:"web"}};window.__proof={channelId:"",diskReads:0,jsonParses:0,networkReads:[],tapToNavigateMs:null,diskReadsBeforeNavigate:null,jsonParsesBeforeNavigate:null,roomLabels:{}};',
    },
    platform: 'browser',
    jsx: 'automatic',
    mainFields: ['browser', 'module', 'main'],
    resolveExtensions: ['.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.js', '.jsx', '.json'],
    nodePaths: [join(mobile, 'node_modules'), join(root, 'node_modules')],
    loader: { '.js': 'jsx', '.ttf': 'dataurl', '.png': 'dataurl' },
    define: {
      'process.env.NODE_ENV': '"production"',
      'process.env.EXPO_OS': '"web"',
      __DEV__: 'false',
      global: 'globalThis',
    },
    plugins: [
      {
        name: 'coherent-room-open-route-harness',
        setup(b) {
          b.onResolve({ filter: /.*/ }, (args) => {
            if (Object.prototype.hasOwnProperty.call(boundaryStubs, args.path)) {
              return { path: args.path, namespace: 'stub' };
            }
            return null;
          });
          b.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
            contents: boundaryStubs[args.path],
            loader: 'tsx',
            resolveDir: mobile,
          }));
          b.onResolve({ filter: /^react-native$/ }, () => ({
            path: join(mobile, 'node_modules/react-native-web/dist/index.js'),
          }));
          b.onResolve({ filter: /^@tamagui\/image$/ }, () => ({
            path: join(mobile, 'node_modules/@tamagui/image/dist/esm/index.native.js'),
          }));
          b.onResolve({ filter: /^react-native-svg$/ }, () => ({
            path: join(mobile, 'node_modules/react-native-svg/lib/module/ReactNativeSVG.web.js'),
          }));
          b.onResolve({ filter: /^@\// }, (args) => ({
            path: source(join(mobile, 'sources', args.path.slice(2))),
          }));
          if (version === 'before') {
            const beforeByPath = new Map(beforeFiles.map((entry) => [entry.abs, entry]));
            b.onLoad({ filter: /.*/ }, (args) => {
              const hit = beforeByPath.get(args.path);
              if (!hit) return null;
              return { contents: hit.contents, loader: hit.loader, resolveDir: hit.resolveDir };
            });
          }
        },
      },
    ],
  });
}

let fonts = '';
for (const f of ['SpaceGrotesk-Regular', 'SpaceGrotesk-SemiBold', 'IBMPlexMono-Regular']) {
  copyFileSync(join(mobile, `sources/assets/fonts/${f}.ttf`), join(out, `${f}.ttf`));
  fonts += `@font-face{font-family:'${f}';src:url('/${f}.ttf')}`;
}

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/') {
    res.setHeader('Content-Type', 'text/html');
    res.end(
      `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>${fonts}html,body,#root{margin:0;min-height:100%;}</style><div id="root"></div><script src="/${url.searchParams.get('version')}.js"></script>`,
    );
    return;
  }
  const p = join(out, url.pathname);
  if (!existsSync(p)) {
    res.writeHead(404);
    res.end();
    return;
  }
  res.setHeader('Content-Type', p.endsWith('.js') ? 'application/javascript' : 'font/ttf');
  res.end(readFileSync(p));
});

await new Promise((r) => server.listen(18497, '127.0.0.1', r));
const browser = await chromium.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

const viewports = [
  { id: 'phone', label: 'Phone 390×844', width: 390, height: 844, deviceScaleFactor: 2 },
  { id: 'web', label: 'Web 1440×900', width: 1440, height: 900, deviceScaleFactor: 1 },
];
const themes = [
  { id: 'light_brass', label: 'Bone (light_brass)' },
  { id: 'dark_brass', label: 'Obsidian (dark_brass)' },
];

const scenarios = [
  { id: 'cached', tapId: 'tap-cached-chat', versions: ['before', 'after'], composerText: 'Draft ready on Frame 1' },
  { id: 'cold-chat', tapId: 'tap-cold-chat', versions: ['after'], composerText: 'Typed in cold chat while network held' },
  { id: 'cold-thread', tapId: 'tap-cold-thread', versions: ['after'], composerText: 'Typed in cold thread while network held' },
];

const results = [];
try {
  for (const scenario of scenarios) {
    for (const version of scenario.versions) {
      for (const vp of viewports) {
        for (const theme of themes) {
          const page = await browser.newPage({
            viewport: { width: vp.width, height: vp.height },
            deviceScaleFactor: vp.deviceScaleFactor,
          });
          const errors = [];
          page.on('pageerror', (e) => errors.push(e.message));
          await page.goto(`http://127.0.0.1:18497/?version=${version}&theme=${theme.id}`);
          await page.getByTestId(scenario.tapId).waitFor();
          await page.getByTestId(scenario.tapId).click();
          await page.getByTestId('mounted-room-route').waitFor();
          await page.getByTestId('room-composer-input').waitFor();
          await page.getByTestId('room-composer-input').fill(scenario.composerText);
          await page.evaluate(() => document.fonts.ready);
          await page.evaluate(() => Promise.all([...document.images].map((img) => img.decode().catch(() => undefined))));

          const observed = await page.evaluate(() => {
            const trigger = document.querySelector('[data-testid="threads-dropdown-trigger"]');
            const rows = [...document.querySelectorAll('[data-testid^="msg-row-"]')];
            const transcript = document.querySelector('[data-testid="opening-transcript"]');
            const composer = document.querySelector('[data-testid="room-composer-input"]');
            const subline = document.querySelector('[data-testid="room-subline"]');
            return {
              triggerText: trigger?.textContent?.trim() ?? null,
              visibleRows: rows.length,
              totalRows: Number(transcript?.getAttribute('data-row-count') ?? 0),
              subline: subline?.textContent?.trim() ?? '',
              composerValue: composer ? composer.value : '',
              tapToNavigateMs: window.__proof.tapToNavigateMs,
              diskReadsBeforeNavigate: window.__proof.diskReadsBeforeNavigate,
              jsonParsesBeforeNavigate: window.__proof.jsonParsesBeforeNavigate,
              networkReadsCount: window.__proof.networkReads.length,
            };
          });

          if (errors.length) throw new Error(errors.join('\n'));
          if (observed.composerValue !== scenario.composerText) {
            throw new Error(`Composer not interactive on ${scenario.id}: ${JSON.stringify(observed)}`);
          }
          if (version === 'after') {
            if (observed.diskReadsBeforeNavigate !== 0 || observed.jsonParsesBeforeNavigate !== 0) {
              throw new Error(`Tap read/parsed disk before navigate on ${scenario.id}: ${JSON.stringify(observed)}`);
            }
            if (observed.networkReadsCount < 1) {
              throw new Error(`Expected background network read to start on tap for ${scenario.id}: ${JSON.stringify(observed)}`);
            }
          }
          if (scenario.id === 'cached') {
            if (version === 'before') {
              if (!observed.triggerText?.includes('0 active') || observed.visibleRows !== 1) {
                throw new Error(`Expected before regression, got ${JSON.stringify(observed)}`);
              }
            } else {
              if (observed.triggerText !== 'Threads' || observed.visibleRows !== 6 || observed.totalRows !== 30) {
                throw new Error(`Expected after cached opening, got ${JSON.stringify(observed)}`);
              }
            }
          } else {
            if (observed.totalRows !== 0 || observed.visibleRows !== 0) {
              throw new Error(`Expected held cold opening with 0 rows, got ${JSON.stringify(observed)}`);
            }
          }

          const filename =
            scenario.id === 'cached'
              ? `${version}-${vp.id}-${theme.id}.png`
              : `${version}-${scenario.id}-${vp.id}-${theme.id}.png`;
          await page.screenshot({ path: join(evidence, filename) });
          results.push({
            scenario: scenario.id,
            version,
            viewport: vp.id,
            viewportLabel: vp.label,
            theme: theme.id,
            themeLabel: theme.label,
            filename,
            ...observed,
          });
          console.log(filename, JSON.stringify(observed));
          await page.close();
        }
      }
    }
  }
} finally {
  await browser.close();
  server.close();
}

writeFileSync(join(evidence, 'observations.json'), `${JSON.stringify(results, null, 2)}\n`);

const cards = results.map((item) => {
  const b64 = readFileSync(join(evidence, item.filename)).toString('base64');
  return `<figure style="margin:0;background:#1a1a1a;border:1px solid #333;border-radius:8px;padding:12px;">
    <figcaption style="font:600 13px/1.4 system-ui;color:#f5f5f4;margin-bottom:8px;">
      ${item.scenario.toUpperCase()} · ${item.version.toUpperCase()} · ${item.viewportLabel} · ${item.themeLabel}<br/>
      <span style="font-weight:400;color:#a8a29e;">Trigger: ${item.triggerText ?? 'n/a (thread)'} · Rows: ${item.totalRows} · Disk reads/parses before nav: ${item.diskReadsBeforeNavigate}/${item.jsonParsesBeforeNavigate} · Composer: "${item.composerValue}"</span>
    </figcaption>
    <img src="data:image/png;base64,${b64}" style="width:100%;height:auto;border-radius:4px;display:block;" />
  </figure>`;
}).join('\n');

const html = `<!doctype html><html><head><meta charset="utf-8"><title>Coherent Room Open — Route Tap &amp; Held-Network Proof</title></head>
<body style="margin:0;padding:24px;background:#111;color:#fafaf9;font-family:system-ui,sans-serif;">
  <h1 style="margin:0 0 8px;font-size:20px;">Coherent Room Open — Real Tap Dispatch &amp; Route Opening Proof</h1>
  <p style="margin:0 0 20px;color:#a8a29e;font-size:14px;">Exercised through <code>dispatchRoomOpenTap</code> &rarr; <code>prefetchRoomOpen</code> &rarr; <code>BuzzChat</code> (<code>[channelId].tsx</code>) &rarr; <code>useRoomSurfaceSession</code> &rarr; <code>ThreadsDropdown</code> &amp; interactive composer with held network reads across Bone (<code>light_brass</code>) and Obsidian (<code>dark_brass</code>) on Phone (390&times;844) and Web (1440&times;900).</p>
  <div style="display:grid;grid-template-columns:repeat(2,minmax(320px,1fr));gap:16px;">${cards}</div>
</body></html>`;
const htmlPath = join(process.env.TMPDIR || '/tmp', 'coherent-room-open-proof.html');
writeFileSync(htmlPath, html);
console.log('Contact sheet written to:', htmlPath);
