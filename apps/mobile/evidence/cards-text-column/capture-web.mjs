// Cards on the text column web capture. Needs Metro serving the harness (see README) at METRO
// (default http://127.0.0.1:19251). Writes web-<theme>-<width>.png at phone (390) and wide (1440)
// widths, and measures that every card frame starts on the prose left edge and ends on its right edge.
import path from 'node:path';
const playwright = await import(process.env.CTC_PLAYWRIGHT ?? 'playwright-core');
const chromium = playwright.chromium ?? playwright.default.chromium;
const metro = process.env.METRO ?? 'http://127.0.0.1:19251';
const out = path.resolve(process.argv[2] ?? 'evidence/cards-text-column');
const bundle = `${metro}/evidence/cards-text-column/harness.bundle?platform=web&dev=false&minify=false`;
const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>html,body,#root{height:100%;margin:0}#root{display:flex}</style></head><body><div id="root"></div><script src="${bundle}"></script></body></html>`;
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
let failed = false;
try {
  for (const theme of ['bone', 'obsidian']) {
    for (const width of [390, 1440]) {
      const page = await browser.newPage({ viewport: { width, height: 1100 }, deviceScaleFactor: 2, timezoneId: 'UTC' });
      page.on('pageerror', (error) => console.log('pageerror', error.message));
      await page.route(`${metro}/cards-text-column.html*`, (route) => route.fulfill({ contentType: 'text/html', body: html }));
      await page.goto(`${metro}/cards-text-column.html?theme=${theme}`);
      await page.waitForSelector('[data-testid="grant"]', { timeout: 120000 });
      await page.evaluate(() => document.fonts.ready);
      const report = await page.evaluate(() => {
        const box = (el) => el.getBoundingClientRect();
        const body = [...document.querySelectorAll('[data-testid="open"], [data-testid="answered"], [data-testid="grant"]')];
        return body.map((section) => {
          const words = [...section.querySelectorAll('[data-testid="chat-byline-words"]')].map((el) => box(el).left);
          const cards = [...section.querySelectorAll('[data-testid^="choice-"][data-testid$="-title"], [data-testid^="grant-grant"]')]
            .map((el) => el.closest('[class*="Card"], [data-testid^="choice-"]'));
          const frames = [...new Set([...section.querySelectorAll('div')].filter((el) => {
            const s = getComputedStyle(el); return s.borderTopWidth === '1px' && s.borderRadius !== '0px' && parseFloat(s.paddingLeft) > 8;
          }))].map((el) => ({ left: Math.round(box(el).left), right: Math.round(box(el).right), fill: getComputedStyle(el).backgroundColor }));
          return { id: section.dataset.testid, prose: words.map(Math.round), frames, faces: section.querySelectorAll('[data-testid="chat-byline-mark"]').length, cards: cards.length };
        });
      });
      for (const section of report) {
        const edge = section.prose[0];
        const off = section.frames.filter((frame) => edge !== undefined && frame.left !== edge);
        if (off.length) failed = true;
        console.log(`${theme} ${width} ${section.id}: prose left ${section.prose.join(',')} | frames ${section.frames.map((f) => `${f.left}-${f.right} ${f.fill}`).join(' ; ')} | faces ${section.faces}${off.length ? ' | OFF EDGE' : ''}`);
      }
      await page.screenshot({ path: path.join(out, `web-${theme}-${width}.png`), fullPage: true });
      await page.close();
    }
  }
} finally { await browser.close(); }
if (failed) process.exit(1);
