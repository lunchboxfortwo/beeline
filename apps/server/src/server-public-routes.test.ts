import { describe, expect, it, vi } from 'vitest';
import { fixtureScope1 } from './test-support-server.test-support.js';

describe('public server routes', () => {
  const scope = fixtureScope1();

  it.each(['join.usebeeline.app', 'server.usebeeline.app'])(
    'serves the exact cacheable crawl policy without authentication on %s',
    async (host) => {
      const database = { query: vi.fn(), transaction: vi.fn() };
      const response = await scope.get('/robots.txt', database, {}, { headers: { host } });

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(response.headers.get('cache-control')).toBe('public, max-age=86400');
      expect(await response.text()).toBe('User-agent: *\nAllow: /$\nDisallow: /\n');
      expect(database.query).not.toHaveBeenCalled();
    },
  );

  it('preserves the unauthenticated health probe', async () => {
    const database = { query: vi.fn(), transaction: vi.fn() };
    const response = await scope.get('/healthz', database);

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ ok: true });
    expect(database.query).not.toHaveBeenCalled();
  });
});
