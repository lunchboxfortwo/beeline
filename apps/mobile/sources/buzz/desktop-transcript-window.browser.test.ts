// Exercise the native Selection and clipboard in Chromium. DOM emulators do
// not implement extending a mouse selection while its scrollport moves.
import { existsSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

const executablePath = [process.env.CHROME, chromium.executablePath(), '/usr/bin/google-chrome']
  .find((binary): binary is string => !!binary && existsSync(binary));

it.skipIf(!executablePath)('keeps a native selection through scrolling and inspector resize, then releases its rows', async () => {
  const bundle = await build({
    write: false, bundle: true, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    // Metro tries each source extension with and without the platform suffix.
    resolveExtensions: ['.web.ts', '.ts', '.web.tsx', '.tsx', '.web.js', '.js', '.jsx', '.json'],
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { DesktopTranscriptWindow } from './sources/buzz/desktop-transcript-window';
      const viewport = document.querySelector('main');
      const bindings = { viewport: { current: viewport }, reveal: { current: null } };
      const ids = Array.from({ length: 1000 }, (_, index) => 'row-' + index);
      const render = id => <div data-row-id={id} style={{ padding: 12, minHeight: 38 }}>{id} • transcript • {id}</div>;
      const root = createRoot(viewport);
      window.show = count => root.render(<DesktopTranscriptWindow ids={ids.slice(0, count)} bindings={bindings} render={render} />);
      window.show(1000);
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
    await page.setContent('<main style="overflow:auto;height:600px;width:100%"></main><textarea></textarea>');
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    const rows = page.locator('[data-row-id]');
    await rows.first().waitFor();
    expect(await rows.count()).toBeLessThan(100);
    const start = (await rows.first().boundingBox())!;
    await page.mouse.move(start.x + 12, start.y + 20);
    await page.mouse.down();
    await page.mouse.move(start.x + 90, start.y + 100, { steps: 8 });
    for (let step = 0; step < 52; step++) {
      await page.evaluate(() => {
        document.querySelector('main')!.scrollTop += 512;
        return new Promise(requestAnimationFrame);
      });
      await page.mouse.move(start.x + 120, 500 + step % 2);
    }
    await page.mouse.up();
    const selected = await page.evaluate(() => document.getSelection()!.toString());
    const selectedIds = [...selected.matchAll(/row-(\d+)/g)].map(match => Number(match[1]));
    const last = Math.max(...selectedIds);
    expect(last).toBeGreaterThan(400);
    expect([...new Set(selectedIds)]).toEqual(Array.from({ length: last + 1 }, (_, index) => index));
    await page.evaluate(() => { document.querySelector('main')!.style.width = '45%'; });
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(await page.evaluate(() => document.getSelection()!.toString())).toBe(selected);
    await page.keyboard.press('Control+c');
    await page.locator('textarea').focus();
    await page.keyboard.press('Control+v');
    expect(await page.locator('textarea').inputValue()).toBe(selected);
    await page.evaluate(() => document.getSelection()!.removeAllRanges());
    await expect.poll(() => rows.count()).toBeLessThan(100);
    await page.evaluate(() => (window as unknown as { show(count: number): void }).show(350));
    await expect.poll(() => rows.count()).toBe(350);
    expect(await rows.first().evaluate(el => getComputedStyle(el.parentElement!).contentVisibility)).toBe('auto');
  } finally {
    await browser.close();
  }
}, 30_000);
