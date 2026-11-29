// Measures the composer card gaps: reply to buttons, reply to thumbnails, thumbnails to buttons.
import { chromium } from 'playwright';
const base = process.argv[2] ?? 'http://127.0.0.1:8111/';
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
for (const w of ['reply', 'files', 'both']) {
  const p = await b.newPage({ viewport: { width: 412, height: 860 } });
  await p.goto(`${base}?view=composer&with=${w}&palette=stone&theme=light`, { timeout: 240000 });
  await p.waitForSelector('[data-testid="proof-composer"]', { timeout: 240000 });
  await p.waitForTimeout(1500);
  const m = await p.evaluate(() => {
    const box = (sel) => document.querySelector(sel)?.getBoundingClientRect();
    const reply = box('[data-testid="reply-composer-banner"]');
    const thumbs = [...document.querySelectorAll('[data-testid^="pending-chat-attachment-"]')].map((n) => n.getBoundingClientRect()).filter((r) => r.height === 48);
    const row = box('[data-testid="room-composer-input-row"]') ?? box('[data-testid$="-composer-input-row"]');
    const cs = reply && getComputedStyle(document.querySelector('[data-testid="reply-composer-banner"]'));
    const t = thumbs[0];
    return {
      replyBorderBottom: cs ? cs.borderBottomWidth : null,
      replyToButtons: reply && !t ? Math.round(row.top - reply.bottom) : null,
      replyToThumbnails: reply && t ? Math.round(t.top - reply.bottom) : null,
      thumbnailsToButtons: t ? Math.round(row.top - t.bottom) : null,
    };
  });
  console.log(w, JSON.stringify(m));
  await p.close();
}
await b.close();
