// Opens one proof view and prints which PDF state it reaches over time.
import { chromium } from 'playwright';
const [view = 'pdf', wait = '15000', desktop = '0'] = process.argv.slice(2);
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: desktop === '1' ? { width: 1200, height: 800 } : { width: 412, height: 860 } });
page.on('pageerror', e => console.log('pageerror', e.message));
page.on('console', m => { if (m.type() === 'error') console.log('console', m.text().slice(0, 300)); });
await page.goto(`http://127.0.0.1:8111/?view=${view}&desktop=${desktop}`, { timeout: 240000 });
const started = Date.now();
while (Date.now() - started < Number(wait)) {
  const state = await page.evaluate(() => ['artifact-pdf-loading', 'artifact-pdf-failed', 'artifact-viewer-pdf', 'desktop-artifact-pdf', 'artifact-viewer-loading', 'artifact-viewer-failed']
    .filter(id => document.querySelector(`[data-testid="${id}"]`)).join(','));
  const frame = page.frames().find(f => f.url().startsWith('blob:'));
  const canvases = frame ? await frame.evaluate(() => document.querySelectorAll('canvas').length + ' canvas; fallback=' + (document.getElementById('fallback')?.textContent ?? '')).catch(e => 'frame err ' + e.message) : 'no frame';
  console.log(Math.round((Date.now() - started) / 1000) + 's', state, canvases);
  await page.waitForTimeout(3000);
}
await browser.close();
