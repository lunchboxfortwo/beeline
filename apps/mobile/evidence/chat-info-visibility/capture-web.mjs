// node capture-web.mjs <before-dir> <after-dir> <out-dir>
// Serve each frame build and capture chat info: Bone/Obsidian, admin/member, phone 390x844 and web 1280x900.
// Install playwright-core into a temporary prefix and point CIV_PLAYWRIGHT at its index.mjs.
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
const { chromium } = await import(process.env.CIV_PLAYWRIGHT ?? 'playwright-core');
const [before, after, out] = process.argv.slice(2).map(p => resolve(p));
mkdirSync(out, { recursive: true });
const serve = dir => new Promise(ok => {
  const server = createServer((req, res) => {
    const file = join(dir, new URL(req.url, 'http://x').pathname.replace(/^\/$/, '/index.html'));
    let body;
    try { body = readFileSync(file); } catch { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': file.endsWith('.js') ? 'text/javascript' : 'text/html' });
    res.end(body);
  });
  server.listen(0, '127.0.0.1', () => ok(server));
});
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const results = [];
try {
  for (const [side, dir] of [['before', before], ['after', after]]) {
    const server = await serve(dir);
    const port = server.address().port;
    for (const [device, width, height] of [['phone', 390, 844], ['web', 1280, 900]]) for (const theme of ['bone', 'obsidian']) for (const role of ['admin', 'member']) {
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: device === 'phone' ? 2 : 1 });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${port}/?theme=${theme}&role=${role}&width=${width}&height=${height}`);
      await page.getByText('Mute notifications').waitFor();
      const name = `${side}-${device}-${theme}-${role}`;
      await page.screenshot({ path: join(out, `${name}.png`) });
      const row = page.getByTestId('chat-visibility');
      const result = { name, errors, header: await page.getByTestId('chat-kind').innerText(), visibilityRow: await row.count() ? await row.innerText() : null };
      if (side === 'after') {
        if (role === 'admin') {
          await row.click();
          await page.getByTestId('visibility-invite-only').waitFor();
          await page.waitForTimeout(800);
          await page.screenshot({ path: join(out, `${name}-sheet.png`) });
          result.sheet = await page.getByTestId('sheet-visibility').innerText();
          await page.getByTestId('visibility-invite-only').click();
          await page.getByText('Private · 3 members').waitFor();
          await page.waitForTimeout(400);
          await page.screenshot({ path: join(out, `${name}-private.png`) });
          result.headerAfter = await page.getByTestId('chat-kind').innerText();
          result.rowAfter = await row.innerText();
          result.calls = await page.evaluate(() => globalThis.__frame.calls);
        } else {
          await row.click({ force: true });
          await page.waitForTimeout(300);
          result.sheetOpenedOnTap = await page.getByTestId('visibility-invite-only').count() > 0;
          result.calls = await page.evaluate(() => globalThis.__frame.calls);
        }
      }
      results.push(result);
      await page.close();
    }
    server.close();
  }
} finally { await browser.close(); }
writeFileSync(join(out, 'results.json'), JSON.stringify(results, null, 2) + '\n');
console.log(JSON.stringify(results, null, 1));
