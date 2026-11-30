// Screenshots the production ConversationComposer from the artifact-viewer-glyphs
// proof entry (start it with ../artifact-viewer-glyphs/serve.mjs) in Bone and
// Obsidian, phone and desktop, with a quote reply and with a reply plus files.
// It also measures the reply line and the thumbnail gaps.
//   node shots.mjs <out dir> [base url]
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';

const [out = 'shots', base = 'http://127.0.0.1:8111/'] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const themes = [['light', 'bone'], ['dark', 'obsidian']];
const surfaces = {
  phone: { viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  desktop: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
};
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
for (const [surface, options] of Object.entries(surfaces)) {
  for (const [theme, label] of themes) {
    for (const state of ['reply', 'both']) {
      const context = await browser.newContext(options);
      const page = await context.newPage();
      const query = new URLSearchParams({ view: 'composer', theme, palette: 'brass', with: state, ...(surface === 'desktop' ? { desktop: '1' } : {}) });
      await page.goto(`${base}?${query}`, { timeout: 240_000 });
      await page.waitForSelector('[data-testid="reply-composer-banner"]', { timeout: 240_000 });
      await page.waitForTimeout(1500);
      const measured = await page.evaluate(() => {
        const banner = document.querySelector('[data-testid="reply-composer-banner"]');
        const row = document.querySelector('[data-testid="chat-attachment-row"]');
        const style = getComputedStyle(banner);
        const result = { line: `${style.borderBottomWidth} ${style.borderBottomStyle} ${style.borderBottomColor}` };
        if (row) {
          const thumb = row.firstElementChild.getBoundingClientRect();
          result.lineToThumbnail = Math.round(thumb.top - banner.getBoundingClientRect().bottom);
          result.thumbnailToRowEnd = Math.round(row.getBoundingClientRect().bottom - thumb.bottom);
        }
        return result;
      });
      const name = `${surface}-${state}-${label}`;
      const card = page.locator('[data-testid="chat-composer-adjuncts"]').locator('xpath=..');
      await page.screenshot({ path: `${out}/${name}.png`, clip: await clipAround(card, page) });
      console.log(name, JSON.stringify(measured));
      await context.close();
    }
  }
}
await browser.close();

// The composer card plus 24 px of the screen around it.
async function clipAround(locator, page) {
  const box = await locator.boundingBox();
  const size = page.viewportSize();
  const x = Math.max(0, box.x - 24), y = Math.max(0, box.y - 24);
  return { x, y, width: Math.min(size.width - x, box.width + 48), height: Math.min(size.height - y, box.height + 48) };
}
