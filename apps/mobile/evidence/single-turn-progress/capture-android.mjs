// Captures native Android screenshots on the shared emulator via Expo Go in Bone and Obsidian.
// Usage: node capture-android.mjs <out dir> <prefix> <metro-log-path> [port]
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const [
  out = 'apps/mobile/evidence/single-turn-progress',
  prefix = 'after',
  metroLog = '',
  port = '8135',
] = process.argv.slice(2);
mkdirSync(out, { recursive: true });

const ADB_ARGS = ['-H', '127.0.0.1', '-P', '5037', '-s', 'emulator-5554'];
const adb = (args, opts = {}) =>
  execFileSync('adb', [...ADB_ARGS, ...args], { encoding: 'utf8', ...opts });
const adbBuf = (args) => execFileSync('adb', [...ADB_ARGS, ...args]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readLog() {
  try {
    return readFileSync(metroLog, 'utf8');
  } catch {
    return '';
  }
}

async function waitForLog(needle, timeoutMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (readLog().includes(needle)) return true;
    await sleep(400);
  }
  return false;
}

function focusedApp() {
  try {
    return adb(['shell', 'dumpsys', 'window']).match(/mCurrentFocus=[^\n]+/)?.[0] ?? '';
  } catch {
    return '';
  }
}

function openUrl(theme) {
  adb(['reverse', `tcp:${port}`, `tcp:${port}`]);
  adb([
    'shell',
    'am',
    'start',
    '-a',
    'android.intent.action.VIEW',
    '-d',
    `exp://127.0.0.1:${port}/--/?theme=${theme}`,
    'host.exp.exponent',
  ]);
}

if (metroLog) {
  const ready = await waitForLog(`Waiting on http://localhost:${port}`, 60_000);
  if (!ready) throw new Error(`Metro did not become ready on port ${port}`);
  await sleep(1000);
}

adb(['shell', 'am', 'force-stop', 'host.exp.exponent']);
await sleep(500);

let bundled = false;
for (let attempt = 1; attempt <= 4; attempt++) {
  openUrl('light');
  // Wait up to 8s for Metro to start bundling, or finish bundling.
  const started = await waitForLog('Android ./index.ts', 8000);
  if (started) {
    bundled = await waitForLog('Android Bundled', 60_000);
    if (bundled) break;
  }
  console.log(`Attempt ${attempt}: bundle not started yet (focus=${focusedApp()}), retrying launch...`);
  await sleep(1500);
}
if (!bundled) throw new Error('Metro did not finish bundling Android entry');

function dumpXml() {
  adb(['shell', 'uiautomator', 'dump', '/sdcard/window_dump.xml']);
  return adb(['shell', 'cat', '/sdcard/window_dump.xml']);
}

function measure(xml) {
  const workingAvatars = (xml.match(/content-desc="[^"]*, working"/g) ?? []).length;
  const toolSpinners = (xml.match(/content-desc="Tool running"/g) ?? []).length;
  const statusSpinners = (xml.match(/resource-id="turn-progress-glyph"/g) ?? []).length;
  const hasRunningCommand = xml.includes('Running command');
  const hasStatusLine = xml.includes('Crayon mulling');
  return { workingAvatars, toolSpinners, statusSpinners, hasRunningCommand, hasStatusLine };
}

function dismissDevMenu() {
  try {
    const xml = dumpXml();
    if (!xml.includes('developer menu') && !xml.includes('Continue') && !xml.includes('Go home') && !xml.includes('SDK version:')) {
      return false;
    }
    const cont = xml.match(/text="Continue"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
    if (cont) {
      const x = Math.round((Number(cont[1]) + Number(cont[3])) / 2);
      const y = Math.round((Number(cont[2]) + Number(cont[4])) / 2);
      console.log(`Tapping Continue at ${x},${y}`);
      adb(['shell', 'input', 'tap', String(x), String(y)]);
      return true;
    }
    console.log('Dismissing Expo Go dev menu sheet via Back/scrim');
    adb(['shell', 'input', 'keyevent', '4']);
    return true;
  } catch {
    return false;
  }
}

await sleep(7500);
for (let i = 0; i < 4 && !focusedApp().includes('host.exp.exponent'); i++) {
  openUrl('light');
  await sleep(1500);
}
const boneFocus = focusedApp();
console.log(`Focus before ${prefix}-phone-bone:`, boneFocus);
if (!boneFocus.includes('host.exp.exponent')) {
  throw new Error(`Expo Go lost focus before ${prefix}-phone-bone: ${boneFocus}`);
}
writeFileSync(`${out}/${prefix}-phone-bone.png`, adbBuf(['exec-out', 'screencap', '-p']));
console.log(`Captured ${out}/${prefix}-phone-bone.png`);

for (let i = 0; i < 4; i++) {
  openUrl('dark');
  await sleep(1800);
  if (focusedApp().includes('host.exp.exponent')) break;
}
const obsidianFocus = focusedApp();
console.log(`Focus before ${prefix}-phone-obsidian:`, obsidianFocus);
if (!obsidianFocus.includes('host.exp.exponent')) {
  throw new Error(`Expo Go lost focus before ${prefix}-phone-obsidian: ${obsidianFocus}`);
}
writeFileSync(`${out}/${prefix}-phone-obsidian.png`, adbBuf(['exec-out', 'screencap', '-p']));
console.log(`Captured ${out}/${prefix}-phone-obsidian.png`);
