import { afterEach, expect, it, vi } from 'vitest';
import { applyDesktopLoopbackServer } from './desktop-loopback.web';

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each([
  ['http://127.0.0.1:43123', 'http://127.0.0.1:43123'],
  ['https://evil.example', undefined],
  ['http://localhost:43123', undefined],
  ['http://127.0.0.1:43123/path', undefined],
  ['http://127.0.0.1.evil.example:43123', undefined],
])('uses the desktop loopback server %s only when it is loopback', (value, expected) => {
  vi.stubGlobal('__BEELINE_LOOPBACK_SERVER__', value);
  const config: { buzzyMonolithUrl?: string } = {};
  applyDesktopLoopbackServer(config);
  expect(config.buzzyMonolithUrl).toBe(expected);
});
