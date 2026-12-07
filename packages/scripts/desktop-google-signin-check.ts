/**
 * Google sign-in check for a Linux desktop AppImage, with no human and no real
 * Google. It starts a private PostgreSQL and this checkout's server, whose
 * Google endpoints point at a local stand-in provider, then launches the given
 * AppImage against that server on a private X display. The check taps
 * "Continue with Google". A stand-in system browser follows the server and
 * provider redirects, then hands `beeline://beeline/google-callback` back to
 * the OS. The check passes when the server has issued the app a session for
 * the stand-in Google account and the app shows its signed-in profile step.
 *
 *   node --import tsx packages/scripts/desktop-google-signin-check.ts \
 *     --appimage ~/Downloads/Beeline-x86_64.AppImage [--out DIR] [--break callback|server-callback]
 *
 * The app also keeps a held recovery request that can finish sign-in without
 * the deep link. The app reaches the server through a small proxy that answers
 * those held requests "pending", so only the callback deep link can finish
 * sign-in: the check requires the app's ticket request that follows a valid
 * callback. `--break callback` sends the deep link to an unknown app route and
 * `--break server-callback` returns to the server callback with the wrong
 * state; both must fail.
 * The AppImage must be a test build of the release commit made with
 * `npx tauri build --bundles appimage --features loopback-check`; release
 * builds ignore BEELINE_DESKTOP_LOOPBACK_SERVER and are refused before launch. Requires Xvfb, xdotool, ImageMagick,
 * tesseract, dbus-run-session, xdg-open and PostgreSQL server binaries.
 * Exit 0 on pass; 1 with the last step reached on failure; 2 on bad usage.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DemoOidcProvider } from '../test-helpers/helpers/demo-oidc-provider.js';

const repo = resolve(__dirname, '../..');
const GOOGLE_ISSUER = 'https://accounts.google.com';
const GOOGLE_SUBJECT = 'desktop-signin-check-subject';
const STEP_TIMEOUT_MS = 90_000;

class CheckFailure extends Error {}

function usage(message: string): never {
  console.error(`${message}\nUsage: node --import tsx packages/scripts/desktop-google-signin-check.ts --appimage <path> [--out DIR] [--break callback|server-callback]`);
  process.exit(2);
}

function parseArgs(argv: string[]) {
  let appimage = '';
  let out = '';
  let browserMode = 'deliver';
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => argv[++index] ?? usage(`${flag} needs a value`);
    if (flag === '--appimage') appimage = resolve(value());
    else if (flag === '--out') out = resolve(value());
    else if (flag === '--break') {
      const target = value();
      if (target !== 'callback' && target !== 'server-callback') usage('--break accepts "callback" or "server-callback"');
      browserMode = target === 'callback' ? 'break-app' : 'break-server';
    } else usage(`Unknown argument ${flag}`);
  }
  if (!appimage) usage('--appimage is required');
  if (!existsSync(appimage)) usage(`No AppImage at ${appimage}`);
  return { appimage, out, browserMode };
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  server.close();
  await once(server, 'close');
  return port;
}

function run(command: string, args: string[], options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}) {
  const result = spawnSync(command, args, {
    env: options.env ?? process.env,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 60_000,
  });
  if (result.error) throw new CheckFailure(`${command} could not run: ${result.error.message}`);
  if (result.status !== 0) throw new CheckFailure(`${command} ${args.join(' ')} exited ${result.status}: ${result.stderr.trim().slice(-800)}`);
  return result.stdout;
}

function requireTools(): string {
  for (const tool of ['Xvfb', 'xdotool', 'import', 'convert', 'tesseract', 'dbus-run-session', 'xdg-open', 'pg_config']) {
    if (spawnSync('sh', ['-c', `command -v ${tool}`]).status !== 0) throw new CheckFailure(`${tool} is not installed`);
  }
  return run('pg_config', ['--bindir']).trim();
}

/** Every line of OCR output, with each word's box, from a full-screen capture. */
function screenText(display: string, file: string): { text: string; words: { text: string; line: string; x: number; y: number; w: number; h: number }[] } {
  run('import', ['-display', display, '-window', 'root', file]);
  // Small UI text reads reliably only at twice the size; boxes are halved back.
  const scaled = file.replace(/\.png$/, '.x2.png');
  run('convert', [file, '-resize', '200%', scaled]);
  const tsv = run('tesseract', [scaled, '-', 'tsv'], { timeoutMs: 60_000 });
  rmSync(scaled, { force: true });
  const words = tsv.split('\n').slice(1).map((row) => row.split('\t')).filter((cells) => cells.length >= 12 && cells[11]?.trim())
    .map((cells) => ({
      line: `${cells[2]}.${cells[3]}.${cells[4]}`,
      x: Number(cells[6]) / 2, y: Number(cells[7]) / 2, w: Number(cells[8]) / 2, h: Number(cells[9]) / 2,
      text: cells[11]!.trim(),
    }));
  return { text: words.map((word) => word.text).join(' '), words };
}

function findPhrase(words: ReturnType<typeof screenText>['words'], phrase: string[]) {
  for (let index = 0; index + phrase.length <= words.length; index += 1) {
    const span = words.slice(index, index + phrase.length);
    if (span.every((word, offset) => word.line === span[0]!.line && word.text.toLowerCase().replace(/[^a-z0-9]/g, '') === phrase[offset]!.toLowerCase())) {
      const left = span[0]!.x, right = span.at(-1)!.x + span.at(-1)!.w;
      const top = Math.min(...span.map((word) => word.y)), bottom = Math.max(...span.map((word) => word.y + word.h));
      return { x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2) };
    }
  }
  return null;
}

/**
 * The app's view of the server. Held recovery requests (`waitMs`) are answered
 * "pending" so they cannot finish sign-in; every other request and the live
 * socket pass through. Each later ticket request is recorded with its status.
 */
async function startAppProxy(serverPort: number) {
  const ticketRequests: number[] = [];
  let heldWithheld = 0;
  const target = `127.0.0.1:${serverPort}`;
  const server = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const completion = request.method === 'POST' && request.url === '/auth/oidc/completion';
    if (completion && 'waitMs' in (JSON.parse(body.toString() || '{}') as object)) {
      heldWithheld += 1;
      const origin = request.headers.origin;
      response.writeHead(202, { 'content-type': 'application/json', vary: 'Origin', ...(origin ? { 'access-control-allow-origin': origin } : {}) });
      response.end('{"status":"pending"}');
      return;
    }
    const upstream = httpRequest({ host: '127.0.0.1', port: serverPort, method: request.method, path: request.url, headers: { ...request.headers, host: target } }, (answer) => {
      if (completion) ticketRequests.push(answer.statusCode ?? 0);
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    });
    upstream.on('error', () => response.destroy());
    upstream.end(body);
  });
  server.on('upgrade', (request, socket, head) => {
    const upstream = connect(serverPort, '127.0.0.1', () => {
      const headers = Object.entries({ ...request.headers, host: target }).map(([name, value]) => `${name}: ${value}`).join('\r\n');
      upstream.write(`${request.method} ${request.url} HTTP/1.1\r\n${headers}\r\n\r\n`);
      upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    ticketRequests,
    heldWithheld: () => heldWithheld,
    close: () => server.close(),
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const work = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'desktop-google-check-'));
  const out = options.out || mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'desktop-google-check-out-'));
  mkdirSync(out, { recursive: true });
  const children: ChildProcess[] = [];
  const cleanups: (() => void)[] = [];
  let step = 'starting';
  const reach = (next: string) => {
    step = next;
    console.log(`[check] ${next}`);
  };
  const fail = (reason: string): never => { throw new CheckFailure(`${reason} (last step reached: ${step})`); };
  const browserLog = join(out, 'browser.log');

  const stopAll = () => {
    for (const child of children.reverse()) {
      if (child.exitCode === null && child.pid) {
        try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
      }
    }
    for (const cleanup of cleanups.reverse()) { try { cleanup(); } catch { /* keep cleaning */ } }
  };
  const spawnLogged = (name: string, command: string, args: string[], env: NodeJS.ProcessEnv) => {
    const log = join(out, `${name}.log`);
    writeFileSync(log, '');
    const child = spawn(command, args, { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout!.on('data', (chunk) => writeFileSync(log, chunk, { flag: 'a' }));
    child.stderr!.on('data', (chunk) => writeFileSync(log, chunk, { flag: 'a' }));
    children.push(child);
    return { child, log };
  };
  const waitFor = async <T>(what: string, probe: () => Promise<T | null | undefined> | T | null | undefined, timeoutMs = STEP_TIMEOUT_MS): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await probe();
      if (value) return value;
      if (Date.now() > deadline) return fail(`timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${what}`);
      await sleep(1_000);
    }
  };

  try {
    const pgBin = requireTools();

    // Release builds ignore the loopback server and would talk to production,
    // so refuse them before launch: only loopback-check builds name the variable.
    const unpacked = join(work, 'unpacked');
    mkdirSync(unpacked);
    chmodSync(options.appimage, 0o755);
    spawnSync(options.appimage, ['--appimage-extract', 'usr/bin/*'], { cwd: unpacked, stdio: 'ignore', timeout: 120_000 });
    const shell = join(unpacked, 'squashfs-root/usr/bin/beeline-desktop');
    if (!existsSync(shell)) fail('could not unpack the desktop shell from the AppImage');
    if (!readFileSync(shell).includes('BEELINE_DESKTOP_LOOPBACK_SERVER')) {
      fail('this AppImage was not built with the loopback-check feature, so it cannot be pointed at a local server; release builds never are. Build one with `npx tauri build --bundles appimage --features loopback-check` in apps/mobile. Nothing was launched');
    }
    rmSync(unpacked, { recursive: true, force: true });
    reach('AppImage accepts a loopback server');
    // Build the test AppImage from this same checkout, so server and app share the release commit.
    const commit = run('git', ['-C', repo, 'rev-parse', 'HEAD']).trim();
    const dirty = run('git', ['-C', repo, 'status', '--porcelain', '--untracked-files=no']).trim() !== '';
    const digest = createHash('sha256').update(readFileSync(options.appimage)).digest('hex');
    console.log(`[check] commit ${commit}${dirty ? ' (uncommitted changes)' : ''}; AppImage sha256 ${digest}`);

    // A private PostgreSQL on a socket inside the work directory; no TCP.
    const pgDir = join(work, 'pg');
    run(join(pgBin, 'initdb'), ['-D', join(pgDir, 'data'), '-U', 'checker', '--auth-local=trust'], { timeoutMs: 90_000 });
    run(join(pgBin, 'pg_ctl'), ['-D', join(pgDir, 'data'), '-l', join(out, 'postgres.log'), '-w', '-t', '30', '-o', `-c listen_addresses='' -k ${pgDir}`, 'start'], { timeoutMs: 45_000 });
    cleanups.push(() => run(join(pgBin, 'pg_ctl'), ['-D', join(pgDir, 'data'), '-m', 'immediate', 'stop']));
    run(join(pgBin, 'createdb'), ['-h', pgDir, '-U', 'checker', 'beeline']);
    const databaseUrl = `postgresql://checker@localhost/beeline?host=${encodeURIComponent(pgDir)}`;
    const sql = (query: string) => run('psql', ['-h', pgDir, '-U', 'checker', '-d', 'beeline', '-XAt', '-v', 'ON_ERROR_STOP=1', '-c', query]).trim();
    reach('database ready');

    // The stand-in signs ID tokens as Google's issuer; only the endpoints are local.
    const provider = new DemoOidcProvider();
    provider.claims = { issuer: GOOGLE_ISSUER, subject: GOOGLE_SUBJECT };
    await provider.start();
    cleanups.push(() => void provider.close());
    reach(`stand-in Google at ${provider.baseUrl}`);

    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    const serverEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: work,
      NODE_ENV: 'development',
      HOST: '127.0.0.1',
      PORT: String(port),
      PUBLIC_ORIGIN: origin,
      DATABASE_URL: databaseUrl,
      MIGRATION_DATABASE_URL: databaseUrl,
      BEELINE_SERVER_MACHINES: '1',
      // The Linux desktop webview's origin.
      BEELINE_WEB_APP_ORIGINS: 'tauri://localhost',
      BEELINE_AUTH_TENANTS_JSON: JSON.stringify([{ host: `127.0.0.1:${port}`, community: 'desktop-check', roomCommunityIds: ['desktop-check'], origin }]),
      BEELINE_AUTH_OIDC_ISSUER: GOOGLE_ISSUER,
      BEELINE_AUTH_OIDC_AUTHORIZATION_ENDPOINT: `${provider.baseUrl}/authorize`,
      BEELINE_AUTH_OIDC_TOKEN_ENDPOINT: `${provider.baseUrl}/token`,
      BEELINE_AUTH_OIDC_JWKS_URI: `${provider.baseUrl}/jwks`,
      BEELINE_AUTH_OIDC_CLIENT_ID: provider.clientId,
      BEELINE_AUTH_OIDC_CLIENT_SECRET: provider.clientSecret,
      // Plain-http endpoints are refused unless this is set, and never in production.
      BEELINE_AUTH_ALLOW_INSECURE_OIDC: 'true',
    };
    const serverEntry = join(repo, 'apps/server/src/index.ts');
    run(process.execPath, ['--import', 'tsx', serverEntry, '--migrate'], { env: serverEnv, timeoutMs: 300_000 });
    reach('database migrated');
    spawnLogged('server', process.execPath, ['--import', 'tsx', serverEntry], serverEnv);
    await waitFor('the local server', async () => (await fetch(`${origin}/healthz`).catch(() => null))?.ok, 120_000);
    reach(`local server at ${origin}`);
    const proxy = await startAppProxy(port);
    cleanups.push(proxy.close);

    // Private display, profile, keyring session and default browser.
    const xvfb = spawn('Xvfb', ['-displayfd', '1', '-screen', '0', '1280x900x24', '-nolisten', 'tcp'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    children.push(xvfb);
    const displayNumber = await new Promise<string>((done, reject) => {
      xvfb.stdout!.once('data', (chunk) => done(String(chunk).trim()));
      xvfb.once('exit', () => reject(new CheckFailure('Xvfb exited before choosing a display')));
    });
    const display = `:${displayNumber}`;
    reach(`private display ${display}`);

    const home = join(work, 'home');
    const xdg = {
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local/share'),
      XDG_CACHE_HOME: join(home, '.cache'),
      XDG_STATE_HOME: join(home, '.local/state'),
    };
    for (const directory of Object.values(xdg)) mkdirSync(directory, { recursive: true });
    const browserScript = join(repo, 'packages/scripts/desktop-google-signin-browser.mjs');
    const browserLauncher = join(work, 'stand-in-browser.sh');
    writeFileSync(browserLauncher, `#!/bin/sh\nexec '${process.execPath}' '${browserScript}' '${browserLog}' '${options.browserMode}' "$1"\n`);
    chmodSync(browserLauncher, 0o755);
    mkdirSync(join(xdg.XDG_DATA_HOME, 'applications'), { recursive: true });
    writeFileSync(join(xdg.XDG_DATA_HOME, 'applications/stand-in-browser.desktop'),
      `[Desktop Entry]\nType=Application\nName=Stand-in browser\nExec=${browserLauncher} %u\nMimeType=x-scheme-handler/http;x-scheme-handler/https;\nNoDisplay=true\n`);
    writeFileSync(join(xdg.XDG_CONFIG_HOME, 'mimeapps.list'),
      '[Default Applications]\nx-scheme-handler/http=stand-in-browser.desktop\nx-scheme-handler/https=stand-in-browser.desktop\n');
    writeFileSync(browserLog, '');

    const appEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      ...xdg,
      DISPLAY: display,
      LANG: 'C.UTF-8',
      // No FUSE on headless hosts; the AppImage runtime extracts instead.
      APPIMAGE_EXTRACT_AND_RUN: '1',
      TMPDIR: work,
      BEELINE_DESKTOP_LOOPBACK_SERVER: proxy.origin,
      WEBKIT_DISABLE_COMPOSITING_MODE: '1',
    };
    const startedAt = new Date().toISOString();
    // Its own D-Bus session, so the deep-link second launch forwards to this app
    // only. The shell keeps loopback sessions under a per-server keyring name.
    const app = spawnLogged('app', 'dbus-run-session', ['--', options.appimage], appEnv);
    reach('app launched');

    const shot = (name: string) => join(out, `${name}.png`);
    const button = await waitFor('the "Continue with Google" button', () => {
      if (app.child.exitCode !== null) fail(`the app exited (${app.child.exitCode}); see ${app.log}`);
      return findPhrase(screenText(display, shot('signin-screen')).words, ['Continue', 'with', 'Google']);
    });
    reach('sign-in screen shown');
    run('xdotool', ['mousemove', String(button.x), String(button.y), 'click', '1'], { env: { ...process.env, DISPLAY: display } });
    reach('tapped Continue with Google');

    const browserSteps = () => readFileSync(browserLog, 'utf8').split('\n').filter(Boolean);
    await waitFor('the system browser to open', () => browserSteps().length > 0);
    reach('system browser opened');
    await waitFor('the browser to hand the callback to the app', () => {
      const lines = browserSteps();
      const failure = lines.find((line) => line.startsWith('error'));
      if (failure) fail(`stand-in browser: ${failure}`);
      return lines.some((line) => line.startsWith('deep link opened'));
    });
    reach('callback deep link handed to the OS');
    // With held recovery withheld, this request follows only a callback the app
    // received, matched to its sign-in and validated against its pending state.
    await waitFor('the app to validate the callback and request its ticket', () => {
      if (proxy.ticketRequests.some((status) => status !== 200)) fail(`the app's ticket request after the callback answered ${proxy.ticketRequests.join(', ')}`);
      return proxy.ticketRequests.includes(200);
    }, 30_000);
    reach(`app validated the callback and fetched its ticket (held recovery withheld ${proxy.heldWithheld()}×)`);

    const identity = await waitFor('a session for the stand-in Google account', () => {
      const id = sql(`SELECT p.identity_id FROM identity_external_links l JOIN phone_sessions p ON p.identity_id=l.identity_id
        WHERE l.provider='google' AND l.subject='${GOOGLE_SUBJECT}' AND p.created_at >= '${startedAt}' LIMIT 1`);
      return id || null;
    });
    reach(`session issued to identity ${identity.slice(0, 12)}…`);

    // A new Google account lands on the signed-in profile step, which names Google.
    const final = await waitFor('the signed-in profile screen', () => {
      const screen = screenText(display, shot('signed-in'));
      return findPhrase(screen.words, ['from', 'your', 'google']) ? screen.text : null;
    });
    reach('signed-in screen shown');
    console.log(`[check] screen text: ${final.slice(0, 200)}`);
    console.log(`PASS desktop Google sign-in reached a signed-in screen. Evidence: ${out}`);
  } finally {
    stopAll();
    if (!options.out) console.log(`[check] logs and screenshots kept in ${out}`);
    rmSync(work, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0), (error: unknown) => {
  console.error(`FAIL ${error instanceof CheckFailure ? error.message : (error as Error)?.stack ?? String(error)}`);
  process.exit(1);
});
