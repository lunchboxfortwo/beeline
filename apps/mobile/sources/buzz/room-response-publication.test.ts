import { expect, it, vi } from 'vitest';
import { SurfaceResponseCache } from '@/buzz/surface-registry';
import { isRoomView, type RoomView } from '@beeline/api-contract/phone';
import { SurfaceRegistry, surfaceCacheKey } from './surface-registry';

it('publishes a completed Room read before native interactions release disk persistence', async () => {
  const writes: Array<() => Promise<void>> = [];
  const saved = new Map<string, string>();
  const cache = new SurfaceRegistry(new SurfaceResponseCache({ get: async key => saved.get(key) ?? null,
    set: async (key, value) => { saved.set(key, value); }, remove: async key => { saved.delete(key); } }),
    value => value, (_address, value) => value,
    (_key, work) => new Promise(resolve => { writes.push(async () => { await work(); resolve(); }); }));
  const address = { relayOrigin: 'https://relay.test', viewerPubkey: 'viewer', endpoint: '/room/11111111-1111-4111-8111-111111111111' };
  const view = { room: { id: '11111111-1111-4111-8111-111111111111', name: 'Beeline', archived: false, createdAt: 1, updatedAt: 1 },
    repositoryResolution: 'none', messages: [], members: [], latestAgentTurns: [], viewer: { identity: { pubkey: 'viewer', kind: 'human', name: 'Captain' },
      role: 'owner', permissions: { send: true, manage: true } }, watchFilters: [] } as RoomView;
  const paint = vi.fn();
  cache.subscribe(address, paint);
  const guard = vi.fn(isRoomView);
  const persisted = cache.write(address, view, guard);
  expect(cache.peek(address, guard)).toBe(view);
  expect(guard).toHaveBeenCalledOnce();
  expect(paint).toHaveBeenCalledOnce();
  expect(saved.size).toBe(0);
  await writes.shift()!();
  await persisted;
  expect(saved.size).toBe(1);
});

it.each(['remove', 'cross-tab removal', 'account reset'])('discards a pending Room read across %s and readmission', async boundary => {
  const storage = { get: async () => null, set: vi.fn(), remove: vi.fn() };
  const cache = new SurfaceRegistry(new SurfaceResponseCache(storage), value => value);
  const address = { relayOrigin: 'https://relay.test', viewerPubkey: 'viewer', endpoint: '/room/a' };
  const guard = (value: unknown): value is string => typeof value === 'string';
  let reply!: (value: string) => void;
  const pending = cache.fetch(address, guard, () => new Promise(resolve => { reply = resolve; }));
  if (boundary === 'remove') await cache.remove(address);
  else if (boundary === 'cross-tab removal') cache.adoptStored(surfaceCacheKey(address), undefined);
  else cache.clear();
  await cache.fetch(address, guard, async () => 'readmitted');
  reply('before removal');
  expect(await pending).toBeNull();
  expect(cache.peek(address, guard)).toBe('readmitted');
  expect(storage.set).toHaveBeenCalledTimes(1);
});
