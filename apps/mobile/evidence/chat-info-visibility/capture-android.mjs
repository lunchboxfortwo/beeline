// node capture-android.mjs <serial> <out-dir>
// Opens the chat info proof frame in Chrome on an Android phone (before on port 18601,
// after on 18602, both adb-reversed to local static servers) and captures Bone/Obsidian
// as admin and member with adb screencap. Chrome DevTools (adb-forwarded to 19222) reads
// the page and sends real touch input. For the admin after-build it taps Visibility,
// captures the sheet, taps Private and captures the result.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [serial, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const adb = (...args) => execFileSync('adb', ['-H', '127.0.0.1', '-P', '5037', '-s', serial, ...args], { maxBuffer: 64 << 20 });
const sleep = ms => new Promise(ok => setTimeout(ok, ms));
// Start Chrome so its DevTools socket exists.
adb('reverse', 'tcp:18601', 'tcp:18601');
adb('shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', "'http://127.0.0.1:18601/'", 'com.android.chrome');
await sleep(10000);

async function open(url, port) {
  adb('reverse', `tcp:${port}`, `tcp:${port}`);
  adb('forward', 'tcp:19222', 'localabstract:chrome_devtools_remote');
  const target = await (await fetch(`http://127.0.0.1:19222/json/new?${url.replaceAll("&", "%26")}`, { method: 'PUT' })).json();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, fail) => { socket.onopen = ok; socket.onerror = fail; });
  let id = 0; const pending = new Map();
  socket.onmessage = event => { const m = JSON.parse(event.data); pending.get(m.id)?.(m); pending.delete(m.id); };
  const send = (method, params = {}) => new Promise((ok, fail) => {
    const n = ++id; pending.set(n, ok); socket.send(JSON.stringify({ id: n, method, params }));
    setTimeout(() => { if (pending.delete(n)) fail(new Error(`${method} timed out`)); }, 10_000);
  });
  const evaluate = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true })).result?.result?.value;
  const text = () => evaluate('document.body.innerText');
  const waitFor = async needle => {
    for (let i = 0; i < 60; i++) { if ((await text().catch(() => '') ?? '').includes(needle)) return; await sleep(500); }
    throw new Error('Missing: ' + needle);
  };
  const tap = async testID => {
    const box = await evaluate(`(() => { const r = document.querySelector('[data-testid="${testID}"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x, y: box.y }] });
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  const close = async () => { socket.close(); await fetch(`http://127.0.0.1:19222/json/close/${target.id}`); };
  return { text, waitFor, tap, evaluate, close };
}

const header = body => body.match(/(Public|Private) · [^\n]*members/)?.[0] ?? null;
const shot = name => writeFileSync(join(out, `${name}.png`), adb('exec-out', 'screencap', '-p'));
async function capture(side, port, theme, role) {
  const name = `${side}-android-${theme}-${role}`;
  const page = await open(`http://127.0.0.1:${port}/?theme=${theme}&role=${role}`, port);
  try {
    await page.waitFor('Mute notifications');
    await sleep(1500);
    shot(name);
    const result = { name, visibilityRow: await page.evaluate(`Boolean(document.querySelector('[data-testid="chat-visibility"]'))`), header: header(await page.text()) };
    if (side === 'after') {
      await page.tap('chat-visibility');
      await sleep(1500);
      result.sheetOpened = (await page.text()).includes('Existing members keep their access.');
      if (role === 'admin') {
        shot(`${name}-sheet`);
        await page.tap('visibility-invite-only');
        await page.waitFor('Private · 3 members');
        await sleep(1500);
        shot(`${name}-private`);
        result.headerAfter = header(await page.text());
      }
      result.calls = await page.evaluate('globalThis.__frame.calls');
    }
    return result;
  } finally { await page.close().catch(() => undefined); }
}
const results = [];
for (const [side, port] of [['before', 18601], ['after', 18602]]) for (const theme of ['bone', 'obsidian']) for (const role of ['admin', 'member']) {
  for (let attempt = 1; ; attempt++) {
    try { const result = await capture(side, port, theme, role); results.push(result); console.log(JSON.stringify(result)); break; }
    catch (error) { if (attempt === 3) throw error; console.error(`retry ${side} ${theme} ${role}: ${error.message}`); }
  }
}
writeFileSync(join(out, 'android-results.json'), JSON.stringify(results, null, 2) + '\n');
