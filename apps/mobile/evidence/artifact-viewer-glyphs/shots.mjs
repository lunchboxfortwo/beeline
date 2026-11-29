// Screenshots every proof view in Stone Light, Stone Dark, Bone and Obsidian,
// at phone width and desktop width, and prints what each view reached.
//   node shots.mjs <out dir> [base url]
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';

const [out = 'shots', base = 'http://127.0.0.1:8111/'] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const themes = [['stone', 'light', 'stone-light'], ['stone', 'dark', 'stone-dark'], ['brass', 'light', 'bone'], ['brass', 'dark', 'obsidian']];
const phone = { viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const wide = { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 };
const cases = [
  ['phone', 'pdf', {}], ['phone', 'pdf-stall', { wait: 33_000 }], ['phone', 'game', {}], ['phone', 'image', {}],
  ['phone', 'code', {}], ['phone', 'text', {}],
  ['phone', 'browser', {}], ['phone', 'browser', { kb: true }],
  ['phone', 'composer', { with: 'reply' }], ['phone', 'composer', { with: 'files' }], ['phone', 'composer', { with: 'both' }],
  ['desktop', 'pdf', {}], ['desktop', 'pdf-stall', { wait: 33_000 }], ['desktop', 'game', {}], ['desktop', 'image', {}],
  ['desktop', 'browser', { type: true }],
  ['phone', 'game-nav', { wait: 6000 }], ['desktop', 'game-nav', { wait: 6000 }],
];
// ONLY=composer limits the run to one view.
const only = process.env.ONLY;
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
const states = ['artifact-pdf-loading', 'artifact-pdf-failed', 'artifact-viewer-pdf', 'desktop-artifact-pdf', 'computer-session-typing-ring', 'runnable-artifact-navigation-stopped', 'runnable-artifact-reopen'];

async function shoot([surface, view, options], [palette, theme, themeLabel]) {
  const context = await browser.newContext(surface === 'phone' ? phone : wide);
  const page = await context.newPage();
  // game-nav: the play page loads, then tries to open another page.
  await page.route('https://games.proof.test/**', (route) => route.fulfill({ contentType: 'text/html',
    body: new URL(route.request().url()).pathname.startsWith('/play/')
      ? '<!doctype html><body style="background:#1c1917;color:#fafaf9">Race<script>setTimeout(()=>{location.href="https://games.proof.test/elsewhere"},800)</script>'
      : '<!doctype html><body>Another page' }));
  const query = new URLSearchParams({ view, theme, palette, ...(surface === 'desktop' ? { desktop: '1' } : {}),
    ...(options.kb ? { kb: '1' } : {}), ...(options.with ? { with: options.with } : {}) });
  const name = `${surface}-${view}${options.kb ? '-keyboard' : ''}${options.with ? `-${options.with}` : ''}${options.type ? '-typing' : ''}-${themeLabel}`;
  await page.goto(`${base}?${query}`, { timeout: 240_000 });
  await page.waitForSelector('[data-testid="proof-root"]', { timeout: 240_000 });
  await page.waitForTimeout(options.wait ?? 2500);
  if (options.type) {
    // Click into the stream to type into the live page.
    await page.mouse.click(640, 300);
    await page.waitForTimeout(500);
  }
  const reached = await page.evaluate((ids) => ids.filter((id) => document.querySelector(`[data-testid="${id}"]`)), states);
  await page.screenshot({ path: `${out}/${name}.png` });
  let released = '';
  if (options.type) {
    // Esc twice gives the keys back: the ring goes away.
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
    released = (await page.evaluate(() => Boolean(document.querySelector('[data-testid="computer-session-typing-ring"]')))) ? ' ring after Esc Esc' : ' no ring after Esc Esc';
    await page.screenshot({ path: `${out}/${name}-released.png` });
  }
  console.log(name, JSON.stringify(reached) + released);
  await context.close();
}

for (const theme of themes) {
  await Promise.all(cases.filter(([, view]) => !only || view === only).map((entry) => shoot(entry, theme).catch((error) => console.log('failed', entry[1], theme[2], error.message))));
}
await browser.close();
