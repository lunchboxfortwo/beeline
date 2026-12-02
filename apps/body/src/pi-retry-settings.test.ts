import { expect, it } from 'vitest';
import { piRetrySettings, piRoomSettings } from './pi-retry-settings.js';

it.each([undefined, 'openrouter/deepseek/deepseek-v4', 'anthropic/claude-sonnet-4', 'openai/gpt-5'])(
  'lets ordinary Pi provider %s retry a temporary model failure at both layers, twice',
  (model) => {
    expect(piRetrySettings(model === undefined ? undefined : { model })).toEqual({
      retry: { enabled: true, maxRetries: 2, provider: { maxRetries: 2 } },
    });
  },
);

it.each(['grunt', 'grunt/grunt', 'grunt/fast', 'GRUNT/grunt'])(
  'disables Pi client retries when the room selects Grunt model %s',
  (model) => {
    expect(piRetrySettings({ model })).toEqual({
      retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
    });
  },
);

it('includes the 36K Grunt compaction override in generated Pi room settings', () => {
  expect(piRoomSettings({ model: 'grunt/grunt' })).toEqual({
    httpIdleTimeoutMs: 300_000,
    retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
    compaction: {
      modelOverrides: {
        'grunt/grunt': { reserveTokens: 6144, keepRecentTokens: 12000 },
      },
    },
  });
  expect(piRoomSettings({ model: 'openrouter/deepseek/deepseek-v4' })).toEqual({
    httpIdleTimeoutMs: 300_000,
    retry: { enabled: true, maxRetries: 2, provider: { maxRetries: 2 } },
    compaction: {
      modelOverrides: {
        'grunt/grunt': { reserveTokens: 6144, keepRecentTokens: 12000 },
      },
    },
  });
});
