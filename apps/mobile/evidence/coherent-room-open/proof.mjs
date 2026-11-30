// Real ThreadsDropdown + room-message-records before/after visual proof across Bone & Obsidian on Phone & Web.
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

const beforeDropdown = execFileSync(
  'git',
  ['show', 'HEAD:apps/mobile/sources/ui/screens/chat/ThreadsDropdown.tsx'],
  { cwd: root, encoding: 'utf8' },
);
const beforeRecords = execFileSync(
  'git',
  ['show', 'HEAD:apps/mobile/sources/buzz/room-message-records.ts'],
  { cwd: root, encoding: 'utf8' },
);

const cornerFixture = `
const rows = [
  { id: 'c1', name: 'coherent-room-open', state: 'working' },
  { id: 'c2', name: 'prepared-media-store', state: 'waiting' },
  { id: 'c3', name: 'steady-chat-chrome', state: 'review' },
];
export const useRoomCornerSummary = () => {
  const hydrated = new URLSearchParams(location.search).get('hydrated') === '1';
  return hydrated ? { cornerCount: 3, openCorners: rows } : undefined;
};
export const useRoomCorners = () => ({
  openRows: rows.map((corner) => ({ corner, state: corner.state })),
  record: { nextOpen: null },
  loadMoreOpen: () => {},
});
`;

const source = (p) =>
  ['', '.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.js', '/index.ts', '/index.tsx']
    .map((ext) => p + ext)
    .find((candidate) => existsSync(candidate) && statSync(candidate).isFile());

for (const version of ['before', 'after']) {
  await build({
    entryPoints: [join(evidence, 'scene.tsx')],
    outfile: join(out, `${version}.js`),
    bundle: true,
    banner: { js: 'var process={env:{NODE_ENV:"production",EXPO_OS:"web"}};' },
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
        name: 'coherent-room-open-fixtures',
        setup(b) {
          b.onResolve(
            { filter: /^(expo-router|@react-navigation\/native|@\/buzz\/(room-corner-store|use-room-corners))$/ },
            (args) => ({ path: args.path, namespace: 'fixture' }),
          );
          b.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => ({
            contents:
              args.path === 'expo-router' || args.path === '@react-navigation/native'
                ? `import React from 'react'; export const useFocusEffect = (f) => React.useEffect(f, [f]); export const router = { push: () => {} };`
                : cornerFixture,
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
            b.onLoad({ filter: /\/screens\/chat\/ThreadsDropdown\.tsx$/ }, () => ({
              contents: beforeDropdown,
              loader: 'tsx',
              resolveDir: join(mobile, 'sources/ui/screens/chat'),
            }));
            b.onLoad({ filter: /\/buzz\/room-message-records\.ts$/ }, () => ({
              contents: beforeRecords,
              loader: 'ts',
              resolveDir: join(mobile, 'sources/buzz'),
            }));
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

const results = [];
try {
  for (const version of ['before', 'after']) {
    for (const vp of viewports) {
      for (const theme of themes) {
        const page = await browser.newPage({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: vp.deviceScaleFactor,
        });
        const errors = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.goto(`http://127.0.0.1:18497/?version=${version}&theme=${theme.id}&hydrated=0`);
        await page.getByTestId('threads-dropdown-trigger').waitFor();
        await page.evaluate(() => document.fonts.ready);
        await page.evaluate(() => Promise.all([...document.images].map((img) => img.decode().catch(() => undefined))));
        const observed = await page.evaluate(() => {
          const trigger = document.querySelector('[data-testid="threads-dropdown-trigger"]');
          const rows = [...document.querySelectorAll('[data-testid^="msg-row-"]')];
          const transcript = document.querySelector('[data-testid="opening-transcript"]');
          return {
            triggerText: trigger?.textContent?.trim() ?? '',
            visibleRows: rows.length,
            headerSubline: document.querySelector('[data-testid="room-header"]')?.textContent?.trim() ?? '',
            transcriptText: transcript?.textContent?.slice(0, 120) ?? '',
          };
        });
        if (errors.length) throw new Error(errors.join('\n'));
        if (version === 'before') {
          if (!observed.triggerText.includes('0 active') || observed.visibleRows !== 1) {
            throw new Error(`Expected before regression, got ${JSON.stringify(observed)}`);
          }
        } else {
          if (observed.triggerText !== 'Threads' || observed.visibleRows !== 8) {
            throw new Error(`Expected after fix, got ${JSON.stringify(observed)}`);
          }
        }
        const filename = `${version}-${vp.id}-${theme.id}.png`;
        await page.screenshot({ path: join(evidence, filename) });
        results.push({ version, viewport: vp.id, viewportLabel: vp.label, theme: theme.id, themeLabel: theme.label, filename, ...observed });
        console.log(filename, JSON.stringify(observed));
        await page.close();
      }
    }
  }
} finally {
  await browser.close();
  server.close();
}

writeFileSync(join(evidence, 'observations.json'), `${JSON.stringify(results, null, 2)}\n`);

// Build a self-contained contact-sheet HTML in $TMPDIR for post_artifact review.
const cards = results.map((item) => {
  const b64 = readFileSync(join(evidence, item.filename)).toString('base64');
  return `<figure style="margin:0;background:#1a1a1a;border:1px solid #333;border-radius:8px;padding:12px;">
    <figcaption style="font:600 13px/1.4 system-ui;color:#f5f5f4;margin-bottom:8px;">
      ${item.version.toUpperCase()} · ${item.viewportLabel} · ${item.themeLabel}<br/>
      <span style="font-weight:400;color:#a8a29e;">Trigger: "${item.triggerText}" · Visible rows: ${item.visibleRows}</span>
    </figcaption>
    <img src="data:image/png;base64,${b64}" style="width:100%;height:auto;border-radius:4px;display:block;" />
  </figure>`;
}).join('\n');

const html = `<!doctype html><html><head><meta charset="utf-8"><title>Coherent Room Open — Before & After Proof</title></head>
<body style="margin:0;padding:24px;background:#111;color:#fafaf9;font-family:system-ui,sans-serif;">
  <h1 style="margin:0 0 8px;font-size:20px;">Coherent Room Open — Before &amp; After Frame-1 Opening Proof</h1>
  <p style="margin:0 0 20px;color:#a8a29e;font-size:14px;">Real <code>ThreadsDropdown.tsx</code> + <code>room-message-records.ts</code> (HEAD vs working tree) across Bone (<code>light_brass</code>) and Obsidian (<code>dark_brass</code>) on Phone (390×844) and Web (1440×900).</p>
  <div style="display:grid;grid-template-columns:repeat(2,minmax(320px,1fr));gap:16px;">${cards}</div>
</body></html>`;
const htmlPath = join(process.env.TMPDIR || '/tmp', 'coherent-room-open-proof.html');
writeFileSync(htmlPath, html);
console.log('Contact sheet written to:', htmlPath);
