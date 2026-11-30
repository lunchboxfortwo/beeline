// Screenshots the single-turn-progress proof across Bone & Obsidian on phone (390x720)
// and web (1100x680), reporting counts of working-ring avatars, tool spinners, and status spinners.
//   node shots.mjs <out dir> <prefix> [base url]
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright';

const [out = 'shots', prefix = 'after', base = 'http://127.0.0.1:8133/'] = process.argv.slice(2);
mkdirSync(out, { recursive: true });

const surfaces = {
  phone: {
    viewport: { width: 390, height: 720 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    desktop: '0',
  },
  web: {
    viewport: { width: 1100, height: 680 },
    deviceScaleFactor: 1,
    desktop: '1',
  },
};

const browser = await chromium.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

try {
  for (const [surface, { desktop, ...contextOptions }] of Object.entries(surfaces)) {
    for (const [theme, label] of [
      ['light', 'bone'],
      ['dark', 'obsidian'],
    ]) {
      const context = await browser.newContext(contextOptions);
      const page = await context.newPage();
      page.on('pageerror', (err) => console.error(`[pageerror ${surface}-${label}]`, err.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') console.error(`[console.error ${surface}-${label}]`, msg.text());
      });
      const query = new URLSearchParams({ theme, desktop });
      await page.goto(`${base}?${query}`, { timeout: 60_000 });
      await page.waitForSelector('[data-testid="turn-progress-glyph"]', { timeout: 30_000 });
      await page.waitForSelector('[data-testid^="tool-run-group-"]', { timeout: 30_000 });
      await page.waitForTimeout(600);
      const counts = await page.evaluate(() => {
        const bylineMarks = Array.from(document.querySelectorAll('[data-testid="chat-byline-mark"]'));
        const workingAvatars = bylineMarks.filter((el) =>
          (el.getAttribute('aria-label') ?? '').includes(', working'),
        ).length;
        const toolSpinners = document.querySelectorAll('[aria-label="Tool running"]').length;
        const statusSpinners = document.querySelectorAll('[data-testid="turn-progress-glyph"]').length;
        return { bylineMarks: bylineMarks.length, workingAvatars, toolSpinners, statusSpinners };
      });
      const file = `${out}/${prefix}-${surface}-${label}.png`;
      await page.screenshot({ path: file });
      console.log(`${prefix}-${surface}-${label}: ${JSON.stringify(counts)}`);
      await context.close();
    }
  }
} finally {
  await browser.close();
}
