#!/usr/bin/env node
/** Export committed native Room frames from a fixture log. */
import { readFile, writeFile } from 'node:fs/promises';
import { nativeArrivalMoment } from './room-arrivals.mjs';

const [input, output, variant = 'cold'] = process.argv.slice(2);
if (!input || !output) throw new Error('usage: room-marks.mjs logcat.txt moments.ndjson [variant]');
const moments = [];
for (const line of (await readFile(input, 'utf8')).split(/\r?\n/)) {
  const match = /LATENCY_VISIBLE (\{.*\})/.exec(line);
  if (!match || JSON.parse(match[1]).case !== variant) continue;
  const moment = nativeArrivalMoment(line, variant);
  moments.push({ ...moment, endMs: moment.paintMs, clockDomain: 'device' });
}
if (!moments.length) throw new Error('No committed native frames for ' + variant);
await writeFile(output, moments.map(moment => JSON.stringify(moment)).join('\n') + '\n');
