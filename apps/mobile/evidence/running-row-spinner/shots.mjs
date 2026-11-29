// Screenshots the proof at phone width and desktop width in Bone and Obsidian
// after expanding the tool list, and prints whether a row spinner is present.
//   node shots.mjs <out dir> <prefix> [base url]
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.PROOF_PLAYWRIGHT ?? 'playwright-core');
const [out = 'shots', prefix = 'after', base = 'http://127.0.0.1:8131/'] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const surfaces = { phone: { viewport: { width: 390, height: 520 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }, web: { viewport: { width: 1100, height: 420 }, deviceScaleFactor: 1 } };
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  for (const [surface, options] of Object.entries(surfaces)) {
    for (const [theme, label] of [['light', 'bone'], ['dark', 'obsidian']]) {
      const context = await browser.newContext(options);
      const page = await context.newPage();
      await page.goto(`${base}?theme=${theme}`);
      await page.locator('[data-testid^="tool-run-group-"]').first().click();
      await page.getByText('Running', { exact: true }).waitFor();
      await page.waitForTimeout(400);
      const spinners = await page.locator('[data-testid^="activity-verdict-"]').count();
      await page.screenshot({ path: `${out}/${prefix}-${surface}-${label}.png` });
      console.log(`${prefix} ${surface} ${label}: row spinners=${spinners}`);
      await context.close();
    }
  }
} finally { await browser.close(); }
