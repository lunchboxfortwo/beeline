import { afterEach, expect, it, vi } from 'vitest';

const constants = vi.hoisted(() => ({
  expoConfig: { version: '0.2.22', extra: { app: {} } },
  manifest2: { metadata: { branchName: 'release-v0.1.244' } },
}));
vi.mock('expo-constants', () => ({ default: constants }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('recovers the running OTA release from its branch when the release stamp is missing', async () => {
  vi.stubEnv('EXPO_PUBLIC_BEELINE_RELEASE_VERSION', '');
  const { loadAppConfig } = await import('./appConfig');
  expect(loadAppConfig()).toMatchObject({ releaseVersion: 'v0.1.244', appVersion: '0.2.22' });
});

it('reads the release stamp bundled by the exporter', async () => {
  vi.stubEnv('EXPO_PUBLIC_BEELINE_RELEASE_VERSION', 'v0.1.245-rc.10');
  const { loadAppConfig } = await import('./appConfig');
  expect(loadAppConfig().releaseVersion).toBe('v0.1.245-rc.10');
});

it.each([
  ['http://127.0.0.1:43123', 'http://127.0.0.1:43123'],
  ['https://evil.example', undefined],
  ['http://localhost:43123', undefined],
  ['http://127.0.0.1:43123/path', undefined],
  ['http://127.0.0.1.evil.example:43123', undefined],
])('uses the desktop loopback server %s only when it is loopback', async (value, expected) => {
  vi.stubEnv('EXPO_PUBLIC_BUZZY_MONOLITH_URL', '');
  vi.stubGlobal('__BEELINE_LOOPBACK_SERVER__', value);
  const { loadAppConfig } = await import('./appConfig');
  expect(loadAppConfig().buzzyMonolithUrl).toBe(expected);
});
