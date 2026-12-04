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

const stubNativePlugin = {
  name: 'stub-native',
  setup(b: import('esbuild').PluginBuild) {
    b.onResolve({ filter: /^(react-native|expo-|@react-navigation\/|tamagui|@shopify\/flash-list|@sentry\/|@\/ui\/grammar|@\/sync\/|@\/track\/)/ }, args => ({
      path: args.path, namespace: 'stub',
    }));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
      contents: "module.exports = new Proxy({ Platform: { OS: 'web' }, useFocusEffect: () => {}, router: {} }, { get: (t, k) => k in t ? t[k] : () => () => {} });",
      loader: 'js',
    }));
  },
};

it.skipIf(!executablePath)('keeps opened chats pinned to the tip through sliding, disjoint, and folded refreshes while preserving scrolled-up anchors (chat-open-tip-1)', async () => {
  const bundle = await build({
    write: false, bundle: true, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    resolveExtensions: ['.web.ts', '.ts', '.web.tsx', '.tsx', '.web.js', '.js', '.jsx', '.json'],
    plugins: [stubNativePlugin],
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React, { useRef, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { DesktopTranscriptWindow } from './sources/buzz/desktop-transcript-window';
      import { useDesktopTranscriptScroll } from './sources/buzz/desktop-transcript-scroll';

      type Row = { id: string; text: string; timestamp: number; isUser: boolean; height: number };
      const makeRows = (start: number, count: number, height: number, prefix = 'm-'): Row[] =>
        Array.from({ length: count }, (_, i) => ({
          id: prefix + (start + i), text: prefix + (start + i), timestamp: start + i, isUser: false, height,
        }));

      function Harness() {
        const [rows, setRows] = useState<Row[]>(() => makeRows(0, 50, 86));
        const [beforeHeight, setBeforeHeight] = useState(16);
        const [loadingEarlier, setLoadingEarlier] = useState(false);
        const rowsRef = useRef(rows);
        rowsRef.current = rows;
        const byId = new Map(rows.map(r => [r.id, r]));
        const olderCalls = useRef(0);
        const scroll = useDesktopTranscriptScroll({
          decodedId: 'room-1', enabled: true, transcriptMessages: rows, transcriptMessagesRef: rowsRef,
          transcriptHostIdsRef: { current: new Map() }, voiceCallId: null, tailPinThreshold: 32,
          observeTailPinned() {}, rowForKey: k => byId.get(k), observeVisibleTranscriptMessages() {},
          notification: { messageAnchorId: '' },
          history: {
            hasAuthoritativeRead: true, roomClient: {}, cacheViewerPubkey: 'viewer',
            roomSurface: { room: { id: 'room-1' } },
            loadOlderTranscriptMessages: () => { olderCalls.current += 1; },
          },
        });
        Object.assign(window, {
          setRows, setBeforeHeight, setLoadingEarlier,
          makeRows,
          growRow: (id: string, height: number) => {
            const el = document.querySelector('[data-row-id="' + id + '"] > div') as HTMLElement | null;
            if (el) el.style.height = height + 'px';
          },
          setHeaderDomHeight: (height: number) => {
            const el = document.querySelector('[data-test-header]') as HTMLElement | null;
            if (el) el.style.height = height + 'px';
          },
          getState: () => {
            const vp = scroll.viewport.current!;
            return {
              scrollTop: Math.round(vp.scrollTop),
              gap: Math.round(vp.scrollHeight - vp.clientHeight - vp.scrollTop),
              pinned: scroll.controller.isPinnedToTail(),
              olderCalls: olderCalls.current,
            };
          },
        });
        return (
          <main data-desktop-transcript="" ref={scroll.viewport} onScroll={scroll.handleScroll} style={{ overflow: 'auto', overflowAnchor: 'none', height: 600, width: 720 }}>
            <DesktopTranscriptWindow
              ids={rows.map(r => r.id)}
              bindings={scroll.windowBindings}
              before={<>
                <div data-test-header="" style={{ height: beforeHeight }} />
                {loadingEarlier ? <div data-loading-earlier="" style={{ height: 28 }}>Loading earlier messages…</div> : null}
              </>}
              render={id => {
                const r = byId.get(id)!;
                return <div data-row-id={id} style={{ paddingBottom: 10 }}><div style={{ height: r.height }}>{r.text}</div></div>;
              }}
            />
          </main>
        );
      }
      createRoot(document.getElementById('root')!).render(<Harness />);
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    await page.setContent('<div id="root"></div>');
    await page.addStyleTag({ path: 'sources/theme.css' });
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    await page.locator('[data-row-id]').first().waitFor();
    const state = () => page.evaluate(() => (window as any).getState() as { scrollTop: number; gap: number; pinned: boolean; olderCalls: number });
    await expect.poll(async () => (await state()).gap).toBeLessThan(2);

    // 1. Overlapping sliding tail (same count 50 -> 50) + async row growth via directDomUpdates
    await page.evaluate(() => (window as any).setRows((window as any).makeRows(5, 50, 86)));
    await expect.poll(async () => (await state()).gap).toBeLessThan(2);
    await page.evaluate(() => { for (let i = 50; i <= 54; i++) (window as any).growRow('m-' + i, 210); });
    await expect.poll(async () => (await state()).gap).toBeLessThan(2);
    expect((await state()).pinned).toBe(true);
    expect((await state()).olderCalls).toBe(0);
    const newestBox = await page.locator('[data-row-id="m-54"]').boundingBox();
    const vpBox = await page.locator('main').boundingBox();
    expect(newestBox!.y + newestBox!.height).toBeLessThanOrEqual(vpBox!.y + vpBox!.height + 2);

    // 2. Disjoint stale cache: short -> tall, then tall -> short
    await page.evaluate(() => (window as any).setRows((window as any).makeRows(100, 50, 220)));
    await expect.poll(async () => (await state()).gap).toBeLessThan(2);
    expect((await state()).pinned).toBe(true);
    await page.evaluate(() => (window as any).setRows((window as any).makeRows(200, 50, 56)));
    await expect.poll(async () => (await state()).gap).toBeLessThan(2);
    expect((await state()).pinned).toBe(true);

    // 3. Folded / fewer rows with new tail key (50 -> 48), plus header grow/shrink while pinned
    await page.evaluate(() => (window as any).setRows((window as any).makeRows(202, 48, 120)));
    await expect.poll(async () => (await state()).gap).toBeLessThan(2);
    expect((await state()).pinned).toBe(true);
    expect((await state()).olderCalls).toBe(0);
    await page.evaluate(() => (window as any).setBeforeHeight(116));
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect((await state()).gap).toBeLessThan(2);
    expect((await state()).pinned).toBe(true);
    await page.evaluate(() => (window as any).setBeforeHeight(16));
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect((await state()).gap).toBeLessThan(2);
    expect((await state()).pinned).toBe(true);

    // 4. Reader scrolls up via overlay scrollbar (scrollTop decreases without wheel/scrollend):
    //    must unpin, stay anchored when tail slides or header resizes (with overflow-anchor: none),
    //    and load older history when reaching top.
    await page.evaluate(() => {
      const vp = document.querySelector('main')!;
      vp.scrollTop = Math.max(0, vp.scrollTop - 1500);
    });
    await expect.poll(async () => (await state()).pinned).toBe(false);
    const anchor = page.locator('[data-row-id="m-235"]');
    const beforeTop = Math.round((await anchor.boundingBox())!.y);
    await page.evaluate(() => (window as any).setRows((window as any).makeRows(205, 50, 120)));
    await page.waitForTimeout(80);
    expect((await state()).pinned).toBe(false);
    expect(Math.round((await anchor.boundingBox())!.y)).toBe(beforeTop);

    // Header height grow/shrink (both React re-render and async DOM resize) preserves visible row position.
    await page.evaluate(() => (window as any).setBeforeHeight(116));
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(Math.round((await anchor.boundingBox())!.y)).toBe(beforeTop);
    await page.evaluate(() => (window as any).setHeaderDomHeight(216));
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(Math.round((await anchor.boundingBox())!.y)).toBe(beforeTop);
    await page.evaluate(() => (window as any).setHeaderDomHeight(16));
    await page.evaluate(() => (window as any).setBeforeHeight(16));
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(Math.round((await anchor.boundingBox())!.y)).toBe(beforeTop);

    // Loading-earlier line appearing and disappearing preserves visible row position both mid-list and near top.
    await page.evaluate(() => (window as any).setLoadingEarlier(true));
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(Math.round((await anchor.boundingBox())!.y)).toBe(beforeTop);
    await page.evaluate(() => (window as any).setLoadingEarlier(false));
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(Math.round((await anchor.boundingBox())!.y)).toBe(beforeTop);

    await page.evaluate(() => { document.querySelector('main')!.scrollTop = 16; });
    await expect.poll(async () => (await state()).olderCalls).toBeGreaterThan(0);
    const nearTopAnchor = page.locator('[data-row-id="m-206"]');
    const nearTopBefore = Math.round((await nearTopAnchor.boundingBox())!.y);
    await page.evaluate(() => (window as any).setLoadingEarlier(true));
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(Math.round((await nearTopAnchor.boundingBox())!.y)).toBe(nearTopBefore);
    await page.evaluate(() => (window as any).setLoadingEarlier(false));
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(Math.round((await nearTopAnchor.boundingBox())!.y)).toBe(nearTopBefore);
  } finally {
    await browser.close();
  }
}, 30_000);

it.skipIf(!executablePath)('warm notification jumps land on exact loaded messages and skip too-old targets without loading history (warm-jump-repro)', async () => {
  const bundle = await build({
    write: false, bundle: true, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    resolveExtensions: ['.web.ts', '.ts', '.web.tsx', '.tsx', '.web.js', '.js', '.jsx', '.json'],
    plugins: [stubNativePlugin],
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import React, { useRef, useState } from 'react';
      import { createRoot } from 'react-dom/client';
      import { DesktopTranscriptWindow } from './sources/buzz/desktop-transcript-window';
      import { useDesktopTranscriptScroll } from './sources/buzz/desktop-transcript-scroll';

      type Row = { id: string; text: string; timestamp: number; isUser: boolean; height: number };
      const makeRows = (start: number, count: number, height = 80): Row[] =>
        Array.from({ length: count }, (_, i) => ({
          id: 'm-' + (start + i), text: 'Message ' + (start + i), timestamp: start + i, isUser: false, height,
        }));

      function Harness() {
        const [rows, setRows] = useState<Row[]>(() => makeRows(0, 50));
        const [dest, setDest] = useState<{ id: string; responseId?: string; settled: boolean }>({ id: '', settled: true });
        const rowsRef = useRef(rows);
        rowsRef.current = rows;
        const byId = new Map(rows.map(r => [r.id, r]));
        const flashed = useRef<string[]>([]);
        const finished = useRef(0);
        const olderCalls = useRef(0);
        const scroll = useDesktopTranscriptScroll({
          decodedId: 'room-1', enabled: true, transcriptMessages: rows, transcriptMessagesRef: rowsRef,
          transcriptHostIdsRef: { current: new Map() }, voiceCallId: null, tailPinThreshold: 32,
          observeTailPinned() {}, rowForKey: k => byId.get(k),
          observeVisibleTranscriptMessages: info => scroll.controller.observeVisibleRows(info.viewableItems.map(t => t.item)),
          notification: {
            messageAnchorId: dest.id,
            notificationMessageId: dest.id || undefined,
            notificationResponseId: dest.responseId,
            finishTargetJump: () => { finished.current += 1; },
            raiseSourceLandingFlash: id => { flashed.current.push(id); finished.current += 1; },
          },
          history: {
            hasAuthoritativeRead: true, openingReadSettled: true, destinationReadSettled: dest.settled,
            roomClient: {}, cacheViewerPubkey: 'viewer', roomSurface: { room: { id: 'room-1' } },
            loadOlderTranscriptMessages: () => { olderCalls.current += 1; },
          },
        });
        Object.assign(window, {
          setRows, setDest, makeRows,
          getState: () => ({
            flashed: [...flashed.current],
            finished: finished.current,
            olderCalls: olderCalls.current,
          }),
        });
        return (
          <main data-desktop-transcript="" ref={scroll.viewport} onScroll={scroll.handleScroll} style={{ overflow: 'auto', overflowAnchor: 'none', height: 600, width: 720 }}>
            <DesktopTranscriptWindow
              ids={rows.map(r => r.id)}
              bindings={scroll.windowBindings}
              render={id => {
                const r = byId.get(id)!;
                return <div data-row-id={id} style={{ paddingBottom: 8 }}><div style={{ height: r.height }}>{r.text}</div></div>;
              }}
            />
          </main>
        );
      }
      createRoot(document.getElementById('root')!).render(<Harness />);
    ` },
  });
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    await page.setContent('<div id="root"></div>');
    await page.addStyleTag({ path: 'sources/theme.css' });
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
    await page.locator('[data-row-id]').first().waitFor();
    const state = () => page.evaluate(() => (window as any).getState() as { flashed: string[]; finished: number; olderCalls: number });
    const vpBox = (await page.locator('main').boundingBox())!;

    // Scroll up on warm open chat before a brand-new message notification arrives.
    await page.evaluate(() => { document.querySelector('main')!.scrollTop = 1000; });

    // 1. Warm tap for brand-new m-50 while fresh room read is still in flight -> wait cleanly.
    await page.evaluate(() => (window as any).setDest({ id: 'm-50', responseId: 'tap-1', settled: false }));
    await page.waitForTimeout(80);
    expect(await state()).toEqual({ flashed: [], finished: 0, olderCalls: 0 });

    // 2. Fresh room read delivers m-50 -> jumps directly to m-50 in viewport and flashes it.
    await page.evaluate(() => {
      (window as any).setRows((window as any).makeRows(0, 51));
      (window as any).setDest({ id: 'm-50', responseId: 'tap-1', settled: true });
    });
    await expect.poll(async () => (await state()).flashed).toEqual(['m-50']);
    const latestBox = (await page.locator('[data-row-id="m-50"]').boundingBox())!;
    expect(latestBox.y).toBeGreaterThanOrEqual(vpBox.y - 2);
    expect(latestBox.y + latestBox.height).toBeLessThanOrEqual(vpBox.y + vpBox.height + 2);

    // 3. Jump to an exact loaded mid-transcript message m-10 -> aligns m-10 at viewport top.
    await page.evaluate(() => (window as any).setDest({ id: 'm-10', responseId: 'tap-2', settled: true }));
    await expect.poll(async () => (await state()).flashed).toEqual(['m-50', 'm-10']);
    const midBox = (await page.locator('[data-row-id="m-10"]').boundingBox())!;
    expect(Math.abs(midBox.y - vpBox.y)).toBeLessThanOrEqual(4);

    // 4. Too-old target absent after fresh read -> finishes cleanly without loading older history or opening a modal.
    const finishedBefore = (await state()).finished;
    await page.evaluate(() => (window as any).setDest({ id: 'm-ancient', responseId: 'tap-3', settled: false }));
    await page.waitForTimeout(60);
    expect((await state()).finished).toBe(finishedBefore);
    await page.evaluate(() => (window as any).setDest({ id: 'm-ancient', responseId: 'tap-3', settled: true }));
    await expect.poll(async () => (await state()).finished).toBe(finishedBefore + 1);
    expect((await state()).olderCalls).toBe(0);
    expect((await state()).flashed).toEqual(['m-50', 'm-10']);
    expect(await page.locator('[data-testid="message-context"]').count()).toBe(0);
  } finally {
    await browser.close();
  }
}, 30_000);

it.skipIf(!executablePath)('keeps the oldest message text in place while older pages land at the top and settle', async () => {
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
        // The oldest loaded row opens its group with a date line and byline.
        return <div data-row-id={id} style={{ padding: 12 }}>
          {id === window.oldest && <div style={{ height: 60 }}>Today · Author</div>}
          <div data-body={id} style={{ minHeight: 14 + (n * 37) % 220 + (loaded && n % 5 === 2 ? 120 : 0) }}>{id}</div>
        </div>;
      }
      const root = createRoot(document.querySelector('main'));
      window.show = (first) => (window.oldest = ids[first], root.render(<DesktopTranscriptWindow ids={ids.slice(first)} bindings={bindings}
        before={<div style={{ height: 40 }}>Thread brief</div>} render={id => <Row id={id} />} />));
      window.show(900);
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
    const show = (first: number) => page.evaluate(first =>
      (window as unknown as { show(first: number): void }).show(first), first);
    const topOf = (id: string) => page.evaluate(id =>
      document.querySelector(`[data-body="${id}"]`)?.getBoundingClientRect().top ?? null, id);
    for (const first of [800, 700, 600]) {
      const oldest = `row-${first + 100}`;
      // The reader reaches the top, which asks for the next older page.
      await page.evaluate(() => { document.querySelector('main')!.scrollTop = 10; });
      await frames();
      const before = await topOf(oldest);
      await show(first);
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
