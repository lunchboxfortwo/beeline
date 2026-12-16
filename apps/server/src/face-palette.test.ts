import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { identityPalette as mobilePalette } from '../../mobile/sources/buzz/identity-mark.js';
import { identityPalette } from './face-palette.generated.js';

it.each([
  ['c', 'agent', { hueIndex: 4, hue: 240, mid: '#8b8bd0', bright: '#bfbfe3', deep: '#1a1a33' }],
  ['a', 'human', { hueIndex: 5, hue: 60, mid: '#a6a66e', bright: '#c1c19e', deep: '#2d2d1f' }],
  ['c', 'workspace', { hueIndex: 12, hue: 40, mid: '#b89651', bright: '#cbb68a', deep: '#332a1a' }],
] as const)('preserves the mobile identity colors for %s (%s)', (seed, kind, baseline) => {
  const id = seed.repeat(64);
  expect(identityPalette(id, kind)).toEqual(baseline);
  expect(identityPalette(id, kind)).toEqual(mobilePalette(id, kind));
});

it('keeps the server palette in sync with the email art generator', () => {
  const generator = fileURLToPath(new URL('../scripts/generate-email-art.mjs', import.meta.url));
  execFileSync(process.execPath, [generator, '--check'], { stdio: 'pipe' });
});
