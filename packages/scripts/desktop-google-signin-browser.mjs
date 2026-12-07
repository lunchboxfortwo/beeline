#!/usr/bin/env node
// The system browser for desktop-google-signin-check.ts. The desktop app opens
// its Google sign-in URL with the OS default browser; the check registers this
// as that default. It follows the server's and the stand-in Google's redirects
// with a cookie jar, like a browser where the user is already signed in to
// Google, then hands the final beeline:// link to the OS with xdg-open.
//
//   desktop-google-signin-browser.mjs <log file> deliver|break-app|break-server <url>
//
// `break-app` sends the beeline:// callback to an unknown app route;
// `break-server` returns to the server callback with the wrong state.
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const [log, mode, start] = process.argv.slice(2);
const note = (line) => appendFileSync(log, `${line}\n`);

async function browse() {
  note(`opened ${new URL(start).origin}${new URL(start).pathname}`);
  if (new URL(start).hostname !== '127.0.0.1') throw new Error(`refusing a non-local sign-in page at ${new URL(start).origin}`);
  const cookies = new Map();
  let url = start;
  for (let hop = 0; hop < 10; hop += 1) {
    const response = await fetch(url, {
      redirect: 'manual',
      headers: cookies.size ? { cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; ') } : {},
    });
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(';');
      const split = pair.indexOf('=');
      cookies.set(pair.slice(0, split).trim(), pair.slice(split + 1).trim());
    }
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) {
      throw new Error(`${new URL(url).pathname} answered ${response.status} without a redirect: ${(await response.text()).slice(0, 300)}`);
    }
    const next = new URL(location, url);
    note(`redirect ${response.status} ${new URL(url).pathname} -> ${next.protocol}//${next.host}${next.pathname}`);
    if (next.protocol === 'beeline:') {
      // A real browser hands the link to whichever app registered the scheme.
      const handler = spawnSync('xdg-mime', ['query', 'default', 'x-scheme-handler/beeline'], { encoding: 'utf8', timeout: 30_000 });
      if (!handler.stdout?.trim()) throw new Error('beeline:// has no registered handler');
      note(`beeline:// handler ${handler.stdout.trim()}`);
      if (mode === 'break-app') next.pathname = '/google-callback-broken';
      const opened = spawnSync('xdg-open', [next.toString()], { encoding: 'utf8', timeout: 30_000 });
      if (opened.status !== 0) throw new Error(`xdg-open could not open the beeline:// link (exit ${opened.status}): ${opened.stderr}`);
      note(`deep link opened beeline://${next.host}${next.pathname}`);
      return;
    }
    if (next.protocol !== 'http:' || next.hostname !== '127.0.0.1') {
      throw new Error(`${new URL(url).pathname} sent the browser to ${next.protocol}//${next.host}${next.pathname} instead of the app's beeline:// callback`);
    }
    if (mode === 'break-server' && next.pathname.endsWith('/callback') && next.searchParams.has('state')) {
      next.searchParams.set('state', 'broken-callback-state');
      note('broke the callback state');
    }
    url = next.toString();
  }
  throw new Error('too many redirects');
}

browse().catch((error) => {
  note(`error ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
