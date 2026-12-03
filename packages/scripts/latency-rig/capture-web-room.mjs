#!/usr/bin/env node
// Select the seeded busy Room in an already signed-in local browser.
import { chromium } from 'playwright';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { completeRoomFrame } from './web-room-frame.mjs';
import { percentile } from './analyze.mjs';

const endpoint = process.env.LATENCY_RIG_CDP ?? 'http://127.0.0.1:18083';
if (!['localhost', '127.0.0.1'].includes(new URL(endpoint).hostname)) throw Error('Loopback CDP required');
const browser = await chromium.connectOverCDP(endpoint);
const targetId = createHash('sha256').update('beeline-latency-rig:message:10kb-answer').digest('hex');
try {
  const page = browser.contexts().flatMap(context => context.pages()).find(p => p.url().startsWith('http://127.0.0.1:'));
  if (!page) throw Error('Open the local web export and select Latency Rig 200 first');
  const session = await page.context().newCDPSession(page);
  const cpuRate = Number(process.env.LATENCY_RIG_CPU_RATE ?? 1);
  await session.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
  await session.send('Network.enable');
  let fullReads = 0;
  session.on('Network.webSocketFrameSent', ({ response }) => {
    if (response.opcode !== 1) return;
    try {
      if (JSON.parse(response.payloadData).op === 'readRoom') fullReads++;
    } catch { /* Other protocols share the page. */ }
  });
  await page.evaluate(`window.__completeRoomFrame = ${completeRoomFrame}; void 0`);
  const captures = [];
  for (let capture = 0; capture < 2; capture++) {
    const samples = [];
    const frameCounts = {};
    for (let sample = 0; sample < 20; sample++) {
      await page.getByLabel('#Rig room 002', { exact: true }).click();
      await page.getByTestId('chat-title').filter({ hasText: 'Rig room 002', visible: true }).first().waitFor();
      const readsBefore = fullReads;
      const result = await page.evaluate(id => new Promise((resolve, reject) => {
        const row = document.querySelector('[aria-label="#Rig room 001"]');
        const start = performance.now();
        let candidate;
        let frames = 0;
        const counts = {};
        const deadline = setTimeout(() => reject(Error('Complete Room frame timed out')), 10000);
        function observe() {
          frames++;
          const failures = window.__completeRoomFrame(document, id, true);
          for (const [key, failed] of Object.entries(failures)) counts[key] = (counts[key] ?? 0) + Number(failed);
          if (Object.values(failures).some(Boolean)) candidate = undefined;
          else if (candidate) {
            clearTimeout(deadline);
            resolve({ durationMs: performance.now() - start, framesToResult: candidate, counts });
            return;
          } else candidate = frames;
          requestAnimationFrame(observe);
        }
        row.click();
        requestAnimationFrame(observe);
      }), targetId);
      samples.push({ ...result, fullReads: fullReads - readsBefore });
      for (const [key, count] of Object.entries(result.counts)) frameCounts[key] = (frameCounts[key] ?? 0) + count;
    }
    const durations = samples.map(s => s.durationMs);
    captures.push({ capture, cohort: 'rapid-revisit', samples, frameCounts,
      p50: percentile(durations, .5), p95: percentile(durations, .95), p99: percentile(durations, .99),
      pass: samples.every(s => s.framesToResult === 1 && s.fullReads === 0) });
  }
  const environment = await page.evaluate(() => ({
    userAgent: navigator.userAgent, viewport: [innerWidth, innerHeight], dpr: devicePixelRatio,
    scripts: [...document.scripts].map(script => script.src),
  }));
  await writeFile(process.argv[2] ?? 'web-room.json', JSON.stringify({ endpoint, cpuRate, browser: environment, captures }, null, 2) + '\n');
  if (captures.some(c => !c.pass)) process.exitCode = 1;
} finally {
  await browser.close();
}
