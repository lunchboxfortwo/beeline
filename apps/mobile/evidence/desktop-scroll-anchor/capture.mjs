import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import pg from 'pg';
import { hash, uuid, viewer, workspace } from '../../../../packages/scripts/latency-rig/web-fixtures.mjs';
import { fixtureContext, fixtureSignIn } from '../../../../packages/scripts/latency-rig/web-signin.mjs';

const [variant, webUrl, outputDir] = process.argv.slice(2);
assert(['before', 'after'].includes(variant), 'Pass before or after as the first argument.');
const origin = new URL(webUrl);
const backend = new URL(process.env.LATENCY_RIG_WEB_BACKEND);
const databaseUrl = new URL(process.env.LATENCY_RIG_DATABASE_URL);
assert.equal(origin.hostname, '127.0.0.1');
assert.equal(backend.hostname, '127.0.0.1');
assert(['127.0.0.1', 'localhost'].includes(databaseUrl.hostname));
assert.match(databaseUrl.pathname, /^\/beeline_latency_rig_desktop_anchor/);
assert([null, '/var/run/postgresql'].includes(databaseUrl.searchParams.get('host')));

const out = resolve(outputDir);
await mkdir(out, { recursive: true });
const db = new pg.Client({ connectionString: databaseUrl.href });
await db.connect();
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/google-chrome',
  args: ['--no-sandbox'],
});

async function seedRoom(theme) {
  const fixture = `desktop-anchor-${variant}-${theme}`;
  const roomId = uuid(fixture);
  await db.query(
    'INSERT INTO rooms(id,workspace_id,created_by,name) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
    [roomId, workspace, viewer, 'Desktop anchor proof'],
  );
  await db.query(
    `INSERT INTO memberships(workspace_id,room_id,identity_id,role)
     SELECT $1,$2,$3,'owner' WHERE NOT EXISTS (
       SELECT 1 FROM memberships WHERE room_id=$2 AND identity_id=$3 AND removed_at IS NULL)`,
    [workspace, roomId, viewer],
  );
  await db.query('DELETE FROM messages WHERE room_id=$1', [roomId]);
  for (let index = 1; index <= 70; index += 1) {
    const text = `Fixture message ${index}\nA second line of transcript text.\nA third line of transcript text.\nA fourth line of transcript text.`;
    await db.query(
      'INSERT INTO messages(id,room_id,author_id,text,created_at) VALUES($1,$2,$3,$4,$5)',
      [hash(`${fixture}:${index}`), roomId, viewer, text, new Date(Date.UTC(2026, 1, 1, 12, index))],
    );
  }
  return roomId;
}

async function frames(page, count = 4) {
  await page.evaluate(n => new Promise(resolve => {
    function next() {
      if (--n === 0) resolve();
      else requestAnimationFrame(next);
    }
    requestAnimationFrame(next);
  }), count);
}

async function record(page, action, waitFor) {
  await page.evaluate(() => { window.anchorFrames.length = 0; });
  await frames(page, 2);
  await action();
  if (waitFor) await waitFor();
  await frames(page);
  return page.evaluate(() => window.anchorFrames.slice());
}

async function fillFourLines(input) {
  await input.fill('First draft line');
  for (const text of ['Second draft line', 'Third draft line', 'Fourth draft line']) {
    await input.press('Shift+Enter');
    await input.pressSequentially(text);
  }
  assert.equal((await input.inputValue()).split('\n').length, 4);
}

async function capture(theme, state) {
  const roomId = await seedRoom(theme);
  const contextOptions = { origin, backend, blockedRequests: [], capture: theme, storageState: state };
  const context = await fixtureContext(browser, contextOptions);
  const secondContext = await fixtureContext(browser, contextOptions);
  const route = `/beeline/chat/${roomId}`;
  try {
    await context.addInitScript(mode => {
      localStorage.setItem('beeline.settings.appearance-system-v1', 'done');
      localStorage.setItem('beeline.settings.palette-stone-v1', 'done');
      localStorage.setItem('beeline.settings.local-settings', JSON.stringify({ palette: 'brass', appearance: mode }));
      window.anchorFrames = [];
      function sample(now) {
        const viewport = document.querySelector('[data-testid="chat-messages"]');
        const rows = [...(viewport?.querySelectorAll('[data-row-id]') ?? [])];
        if (rows.length) {
          const bounds = viewport.getBoundingClientRect();
          const last = rows.at(-1);
          const firstVisible = rows.find(row => {
            const rect = row.getBoundingClientRect();
            return rect.bottom > bounds.top && rect.top < bounds.bottom;
          });
          if (firstVisible) window.anchorFrames.push({
            ms: Math.round(now),
            rows: rows.length,
            newestId: last.dataset.rowId,
            scrollTop: viewport.scrollTop,
            scrollHeight: viewport.scrollHeight,
            clientHeight: viewport.clientHeight,
            distFromBottom: viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight,
            gap: bounds.bottom - last.getBoundingClientRect().bottom,
            firstVisibleId: firstVisible.dataset.rowId,
            firstVisibleOffset: firstVisible.getBoundingClientRect().top - bounds.top,
          });
        }
        requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
    }, theme === 'bone' ? 'light' : 'dark');

    const page = await context.newPage();
    await page.setViewportSize({ width: 1280, height: 850 });
    await page.goto(route);
    const viewport = page.getByTestId('chat-messages');
    const input = page.getByTestId('chat-input');
    await viewport.getByText('Fixture message 70', { exact: false }).waitFor();
    await page.waitForFunction(() => window.anchorFrames.length >= 8);
    const cold = await page.evaluate(() => window.anchorFrames.slice());
    const paletteClass = theme === 'bone' ? 't_light_brass' : 't_dark_brass';
    assert(await page.locator(`.${paletteClass}`).count(), `Expected ${paletteClass} in the rendered app.`);

    const other = await secondContext.newPage();
    await other.setViewportSize({ width: 1280, height: 850 });
    await other.goto(route);
    await other.getByTestId('chat-messages').getByText('Fixture message 70', { exact: false }).waitFor();
    await page.bringToFront();

    const composer = await record(page, () => fillFourLines(input));
    await page.screenshot({ path: resolve(out, `${variant}-${theme}.png`) });
    await input.fill('');
    await frames(page);
    const send = async (page, message) => {
      const field = page.getByTestId('chat-input');
      await field.fill(message);
      await field.press('Enter');
    };
    const received = text => () => viewport.getByText(text, { exact: true }).waitFor();
    const liveText = 'Desktop scroll proof from another browser';
    const live = await record(page, () => send(other, liveText), received(liveText));
    const ownText = 'Desktop scroll proof from this browser';
    const own = await record(page, () => send(page, ownText), received(ownText));

    await viewport.hover();
    await page.mouse.wheel(0, -920);
    await page.waitForFunction(() => window.anchorFrames.at(-1)?.distFromBottom > 500);
    await frames(page, 8);
    const beforeReading = await page.evaluate(() => window.anchorFrames.at(-1));
    const readingText = 'Desktop scroll proof while reading history';
    const reading = await record(page, async () => {
      await fillFourLines(input);
      await send(other, readingText);
    }, received(readingText));
    return { theme, cold, composer, live, own, beforeReading, reading };
  } finally {
    await secondContext.close();
    await context.close();
  }
}

try {
  const signIn = await fixtureContext(browser, { origin, backend, blockedRequests: [], capture: 'sign-in' });
  const state = await fixtureSignIn(signIn, process.env.LATENCY_RIG_REVIEW_SECRET);
  await signIn.close();
  const captures = [];
  for (const theme of ['bone', 'obsidian']) {
    captures.push(await capture(theme, state));
    console.log(`Captured ${variant} ${theme}`);
  }
  await writeFile(resolve(out, `${variant}-frames.json`), JSON.stringify({
    variant, browser: browser.version(), viewport: [1280, 850], captures,
  }, null, 2) + '\n');
  if (variant === 'after') for (const { theme, cold, composer, live, own, beforeReading, reading } of captures) {
    const bottom = sample => sample.distFromBottom <= 8;
    assert(cold.length > 0 && cold.every(bottom), `${theme}: cold open moved off the tail.`);
    assert(composer.at(-1).clientHeight < composer[0].clientHeight, `${theme}: composer did not grow.`);
    assert(composer.every(frame => frame.gap >= 0) && bottom(composer.at(-1)),
      `${theme}: grown composer covered the newest row.`);
    for (const report of [live, own]) {
      const newRows = report.filter(frame => frame.newestId !== report[0].newestId);
      assert(newRows.length > 0 && newRows.every(frame => bottom(frame) && frame.gap >= 0),
        `${theme}: a new row painted below the viewport.`);
    }
    assert(reading.length > 0 && reading.every(frame => frame.firstVisibleId === beforeReading.firstVisibleId &&
      Math.abs(frame.firstVisibleOffset - beforeReading.firstVisibleOffset) <= 1),
    `${theme}: the history reading anchor moved.`);
  }
} finally {
  await browser.close();
  await db.end();
}
