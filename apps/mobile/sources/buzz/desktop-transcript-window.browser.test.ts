// Exercise the native Selection and clipboard in Chromium. DOM emulators do
// not implement extending a mouse selection while its scrollport moves.
import { existsSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

const executablePath = [process.env.CHROME, chromium.executablePath(), '/usr/bin/google-chrome']
  .find((binary): binary is string => !!binary && existsSync(binary));

it.skipIf(!executablePath)('windows both short and long transcripts, anchors prepends, and copies a visible selection through inspector resize', async () => {
  const bundle = await build({
    write: false, bundle: true, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    // Metro tries each source extension with and without the platform suffix.
    resolveExtensions: ['.web.ts', '.ts', '.web.tsx', '.tsx', '.web.js', '.js', '.jsx', '.json'],
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { DesktopTranscriptWindow } from './sources/buzz/desktop-transcript-window';
      const viewport = document.querySelector('main');
      const list = { current: null };
      const bindings = { list, onOpen: () => list.current.toNewest(), onVisible() {}, onSize() {}, tailPinThreshold: 32 };
      const ids = Array.from({ length: 1000 }, (_, index) => 'row-' + index);
      const render = id => <div data-row-id={id} style={{ padding: 12, minHeight: 38 }}>{id} • transcript • {id}</div>;
      const root = createRoot(viewport);
      window.jump = index => list.current.toRow(index, ids[index], "top");
      window.show = (count, first = 0) => root.render(<DesktopTranscriptWindow ids={ids.slice(first, count)} bindings={bindings} before={<div style={{ height: 240 }}>Thread brief</div>} render={render} />);
      window.show(900, 100);
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
    await page.setContent('<main data-desktop-transcript style="overflow:auto;height:600px;width:100%"></main><textarea></textarea>');
    await page.addStyleTag({ path: 'sources/theme.css' });
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    const rows = page.locator('[data-row-id]');
    await rows.first().waitFor();
    expect(await rows.count()).toBeLessThan(100);
    const main = page.locator('main');
    const gap = () => main.evaluate(n => n.scrollHeight - n.scrollTop - n.clientHeight);
    await expect.poll(gap).toBeLessThan(2);
    const show = (end: number, first: number) => page.evaluate(([end, first]) =>
      (window as unknown as {show(end: number, first: number): void}).show(end!, first!), [end, first]);
    await show(1000, 100);
    await expect.poll(gap).toBeLessThan(2);
    await page.evaluate(() => (window as unknown as { jump(index: number): void }).jump(400));
    const anchor = page.locator('[data-row-id="row-500"]');
    const top = () => anchor.evaluate(n => Math.round(n.getBoundingClientRect().top));
    await expect.poll(top).toBe(8);
    const measured = await page.evaluateHandle(() => {
      const touched = new Set<Element>();
      const bounds = Element.prototype.getBoundingClientRect;
      Element.prototype.getBoundingClientRect = function () {
        if (this.closest('[data-index]')) touched.add(this);
        return bounds.call(this);
      };
      return touched;
    });
    await show(1000, 0);
    await expect.poll(top).toBe(8);
    const start = (await anchor.boundingBox())!;
    await page.mouse.move(start.x + 12, start.y + 20);
    await page.mouse.down();
    await page.mouse.move(start.x + 120, start.y + 320, { steps: 12 });
    await page.mouse.up();
    const selected = await page.evaluate(() => document.getSelection()!.toString());
    const selectedIds = [...selected.matchAll(/row-(\d+)/g)].map(match => Number(match[1]));
    const last = Math.max(...selectedIds);
    expect(last).toBeGreaterThan(500);
    expect([...new Set(selectedIds)]).toEqual(Array.from({ length: last - 499 }, (_, index) => index + 500));
    await page.evaluate(() => { document.querySelector('main')!.style.width = '45%'; });
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(await page.evaluate(() => document.getSelection()!.toString())).toBe(selected);
    await page.keyboard.press('Control+c');
    await page.locator('textarea').focus();
    await page.keyboard.press('Control+v');
    expect(await page.locator('textarea').inputValue()).toBe(selected);
    await page.evaluate(() => document.getSelection()!.removeAllRanges());
    await expect.poll(() => rows.count()).toBeLessThan(100);
    expect(await measured.evaluate(touched => touched.size)).toBeLessThan(100);
    await show(350, 0);
    await expect.poll(() => rows.count()).toBeLessThan(100);
  } finally {
    await browser.close();
  }
}, 30_000);

it.skipIf(!executablePath)('keeps the oldest row in place while older pages land at the top and settle', async () => {
  const bundle = await build({
    write: false, bundle: true, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    resolveExtensions: ['.web.ts', '.ts', '.web.tsx', '.tsx', '.web.js', '.js', '.jsx', '.json'],
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React, { useEffect, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { DesktopTranscriptWindow } from './sources/buzz/desktop-transcript-window';
      const list = { current: null };
      const bindings = { list, onOpen: () => list.current.toNewest(), onVisible() {}, onSize() {}, tailPinThreshold: 32 };
      const ids = Array.from({ length: 1000 }, (_, index) => 'row-' + index);
      // Mixed heights; some rows grow after they mount, like an image loading.
      function Row({ id }) {
        const n = Number(id.slice(4));
        const [loaded, setLoaded] = useState(false);
        useEffect(() => { const timer = setTimeout(() => setLoaded(true), 100); return () => clearTimeout(timer); }, []);
        return <div data-row-id={id} style={{ padding: 12, minHeight: 38 + (n * 37) % 220 + (loaded && n % 5 === 2 ? 120 : 0) }}>{id}</div>;
      }
      const root = createRoot(document.querySelector('main'));
      // While a page loads, the lead block shows a loading line and grows.
      window.show = (first, loading) => root.render(<DesktopTranscriptWindow ids={ids.slice(first)} bindings={bindings}
        before={<div style={{ height: loading ? 64 : 40 }}>Thread brief</div>} render={id => <Row id={id} />} />);
      window.show(900, false);
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 700 } });
    await page.setContent('<main data-desktop-transcript style="overflow:auto;height:600px;width:100%"></main>');
    await page.addStyleTag({ path: 'sources/theme.css' });
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    await page.locator('[data-row-id]').first().waitFor();
    const frames = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const show = (first: number, loading: boolean) => page.evaluate(([first, loading]) =>
      (window as unknown as { show(first: number, loading: boolean): void }).show(first as number, loading as boolean), [first, loading]);
    const topOf = (id: string) => page.evaluate(id =>
      document.querySelector(`[data-row-id="${id}"]`)?.getBoundingClientRect().top ?? null, id);
    for (const first of [800, 700, 600]) {
      const oldest = `row-${first + 100}`;
      // The reader reaches the top, which asks for the next older page.
      await page.evaluate(() => { document.querySelector('main')!.scrollTop = 10; });
      await frames();
      await show(first + 100, true);
      await frames();
      const before = await topOf(oldest);
      await show(first, false);
      await frames();
      expect(await topOf(oldest)).toBe(before);
      await page.waitForTimeout(250);
      await frames();
      expect(await topOf(oldest)).toBe(before);
    }
  } finally {
    await browser.close();
  }
}, 30_000);
