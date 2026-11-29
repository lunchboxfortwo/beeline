import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as Fonts from 'expo-font';
import { expect, it, vi } from 'vitest';
import { loadLaunchFonts } from './launch-fonts.native';

vi.mock('expo-font', () => ({ getLoadedFonts: vi.fn(), loadAsync: vi.fn() }));

const bundledFaces = [
  'IBMPlexMono-Regular',
  'IBMPlexMono-Italic',
  'IBMPlexMono-SemiBold',
  'SpaceGrotesk-Regular',
  'SpaceGrotesk-Medium',
  'SpaceGrotesk-SemiBold',
];

const webRoot = process.env.BEELINE_TEST_WEB_EXPORT_DIR ?? 'public';

it('skips runtime loading when a native build already embeds every face', () => {
  vi.mocked(Fonts.getLoadedFonts).mockReturnValue(bundledFaces);

  expect(loadLaunchFonts()).toBeUndefined();
  expect(Fonts.loadAsync).not.toHaveBeenCalled();
});

it('runs Expo font embedding for the native assets and adds them to the iOS plist', () => {
  const json = execFileSync(
    process.execPath,
    ['node_modules/expo/bin/cli', 'config', '--type', 'introspect', '--json'],
    { encoding: 'utf8', env: { ...process.env, CI: '1' } },
  );
  const config = JSON.parse(json);
  const plugins = config.plugins.filter((entry: unknown) => Array.isArray(entry) && entry[0] === 'expo-font');
  const fontFiles = bundledFaces.map((face) => `${face}.ttf`);
  expect(plugins).toEqual([['expo-font', { fonts: fontFiles.map((name) => `./sources/assets/fonts/${name}`) }]]);
  expect(config._internal.modResults.ios.infoPlist.UIAppFonts).toEqual(fontFiles);
}, 20_000);

it('serves each CSS font from one WOFF2 asset and preloads the launch faces', () => {
  const html = readFileSync(join(webRoot, 'index.html'), 'utf8');
  const preloads = html.match(/<link\b[^>]*as="font"[^>]*>/g) ?? [];
  expect(preloads).toHaveLength(2);
  for (const face of ['SpaceGrotesk-Regular', 'SpaceGrotesk-SemiBold']) {
    expect(preloads).toContainEqual(expect.stringMatching(
      new RegExp(`rel="preload" href="/fonts/${face}\\.woff2" as="font" type="font/woff2" crossorigin`),
    ));
  }
  for (const face of bundledFaces) {
    expect(html).toContain(`font-family:${face};src:url("/fonts/${face}.woff2") format("woff2");font-display:swap`);
    expect(readFileSync(join(webRoot, 'fonts', `${face}.woff2`)).subarray(0, 4).toString()).toBe('wOF2');
  }
  for (const family of ['SpaceGrotesk-Regular-Fallback', 'SpaceGrotesk-SemiBold-Fallback', 'IBMPlexMono-Fallback']) {
    expect(html).toMatch(new RegExp(`font-family:${family};[^}]+size-adjust:[^}]+ascent-override:[^}]+descent-override:`));
  }
  if (process.env.BEELINE_TEST_WEB_EXPORT_DIR) {
    const files = readdirSync(webRoot, { recursive: true }) as string[];
    expect(files.filter((name) => /(?:SpaceGrotesk|IBMPlexMono).*\.ttf$/.test(name))).toEqual([]);
  }
});
