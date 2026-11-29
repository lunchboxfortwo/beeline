// node capture.mjs <url> <out-dir>: screenshot the grant cards in Stone light and dark, with the second card's Details open.
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
const [url, outDir] = process.argv.slice(2, 4);
const out = resolve(outDir);
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
try {
  for (const theme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    await page.goto(`${url}?theme=${theme}`);
    await page.getByTestId('grant-g2-details-toggle').click();
    await page.getByTestId('grant-g2-script-toggle').click();
    await page.getByText('Runs', { exact: true }).waitFor();
    await page.screenshot({ path: resolve(out, `stone-${theme}.png`), fullPage: true });
    await page.close();
  }
} finally {
  await browser.close();
}
