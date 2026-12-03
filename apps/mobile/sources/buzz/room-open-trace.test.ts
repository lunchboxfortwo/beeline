import { expect, it, vi } from 'vitest';
import { beginRoomVisit, markRoomOpen } from './room-open-trace';

it('drops the first A reply after a rapid A to B to A switch', () => {
  vi.stubGlobal('__DEV__', true);
  vi.stubEnv('NODE_ENV', 'development');
  vi.stubEnv('VITEST', '');
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const first = beginRoomVisit('a', 'nav-dispatch');
    beginRoomVisit('b', 'nav-dispatch');
    const last = beginRoomVisit('a', 'nav-dispatch');
    expect(beginRoomVisit('a', 'route-mount')).toBe(last);
    log.mockClear();
    markRoomOpen(first, 'reply-handled');
    markRoomOpen(last, 'reply-handled');
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toContain(`"visitId":${last.visitId}`);
  } finally {
    log.mockRestore();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});
