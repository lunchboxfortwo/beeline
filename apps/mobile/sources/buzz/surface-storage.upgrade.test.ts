vi.mock('@/buzz/room-transition-work', () => ({
  deferRoomWrite: (_key: string, work: () => Promise<void>) => work(),
}));
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const mmkv = vi.hoisted(() => {
  const stores = new Map<string, Map<string, string>>();
  const reads: Array<{ id: string; key: string }> = [];
  return { stores, reads };
});

vi.mock('react-native-mmkv', () => ({
  MMKV: class {
    private readonly values: Map<string, string>;
    private readonly id: string;

    constructor({ id }: { id: string }) {
      this.id = id;
      this.values = mmkv.stores.get(id) ?? new Map<string, string>();
      mmkv.stores.set(id, this.values);
    }

    getString(key: string) {
      mmkv.reads.push({ id: this.id, key });
      return this.values.get(key);
    }

    set(key: string, value: string) {
      this.values.set(key, value);
    }

    delete(key: string) {
      this.values.delete(key);
    }

    getAllKeys() {
      return [...this.values.keys()];
    }
  },
}));

import {
  clearMobileSurfaceStorage,
  mobileSurfaceCache,
  surfaceAddress,
} from './surface-storage';
import { isRoomView } from '@beeline/api-contract/phone';
import { surfaceCacheKey } from '@/buzz/surface-registry';

const LEGACY_STORE = 'buzz-local-cache';
const LEGACY_KEY = 'buzz-local-cache-v3';
const legacyFixture = readFileSync(
  new URL('./fixtures/surface-storage-upgrade/v3-release-0.2.18.json', import.meta.url),
  'utf8',
);

describe('STATE-UPGRADE gate — server-indexed surface storage', () => {
  it('removes retired needs-you disk entries at startup without touching other surfaces', async () => {
    const responseStore = mmkv.stores.get('buzz-surface-responses')!;
    const key = (endpoint: string, viewer = 'viewer') => `surface.${encodeURIComponent(surfaceCacheKey(
      surfaceAddress('https://usebeeline.app', viewer, endpoint, { workspaceId: 'ws' }),
    ))}`;
    const oldKeys = [key('/workspace/:id/needs-you'), key('/workspace/:id/needs-you', 'other-viewer')];
    for (const retired of oldKeys) responseStore.set(retired, JSON.stringify({ items: [{ messageId: 'old' }] }));
    const chatsKey = key('/workspace/:id/chats');
    responseStore.set(chatsKey, 'saved chats');
    responseStore.set('surface.bad-json', 'unrelated');
    vi.resetModules();
    await import('./surface-storage');
    for (const retired of oldKeys) expect(responseStore.has(retired)).toBe(false);
    expect(responseStore.get(chatsKey)).toBe('saved chats');
    expect(responseStore.get('surface.bad-json')).toBe('unrelated');
  });

  it('moves an earlier build\'s saved Room response into the Room query cache and retires the old copy', async () => {
    const responseStore = mmkv.stores.get('buzz-surface-responses')!;
    const roomId = '11111111-1111-4111-8111-111111111111';
    const viewer = 'b'.repeat(64);
    const legacyKey = `surface.${encodeURIComponent(surfaceCacheKey(surfaceAddress('https://usebeeline.app', viewer, `/room/${roomId}`)))}`;
    const saved = {
      room: { id: roomId, workspaceId: '22222222-2222-4222-8222-222222222222', name: 'Room', archived: false, createdAt: 1, updatedAt: 1 },
      messages: [{ id: '1'.repeat(64), text: 'saved before the upgrade', createdAt: 1, presentation: 'message',
        author: { pubkey: 'c'.repeat(64), kind: 'human', name: 'Ada' } }],
      members: [], latestAgentTurns: [], repositoryResolution: 'none', watchFilters: [{ '#h': [roomId] }],
      viewer: { identity: { pubkey: viewer, kind: 'human', name: 'Captain' }, role: 'owner', permissions: { send: true, manage: true } },
    };
    responseStore.set(legacyKey, JSON.stringify(saved));
    vi.resetModules();
    await import('./surface-storage');
    const { readPersistedRoom } = await import('./room-query');
    const { identityScope } = await import('./identity-records');
    expect(responseStore.has(legacyKey)).toBe(false);
    const restored = readPersistedRoom(identityScope('https://usebeeline.app', viewer), roomId);
    expect(restored?.pages[0]?.kind === 'tail' && restored.pages[0].view.messages.map(row => row.text))
      .toEqual(['saved before the upgrade']);
  });

  it('drops saved surfaces and Rooms holding a bare "Agent" placeholder once, keeping real agent profiles', async () => {
    const responseStore = mmkv.stores.get('buzz-surface-responses')!;
    const key = (endpoint: string) =>
      `surface.${encodeURIComponent(surfaceCacheKey(surfaceAddress('https://usebeeline.app', 'viewer', endpoint)))}`;
    const human = { pubkey: 'person', kind: 'human', name: 'Ada', handle: 'ada' };
    const placeholder = { pubkey: 'agent', kind: 'agent', name: 'Agent' };
    const scrubbedChats = key('/workspace/:id/chats');
    const scrubbedAgents = key('/workspace/:id');
    const realChats = key('/workspace/:id/bookmarks');
    const scrubbedRoom = 'room-["room","scope","scrubbed"]';
    const realRoom = 'room-["room","scope","real"]';
    const real = JSON.stringify({ author: { pubkey: 'system', kind: 'agent', name: 'Agent', handle: 'agent' }, viewer: human });
    responseStore.set('agent-profile-cache-version', '1');
    responseStore.set(scrubbedChats, JSON.stringify({ chats: [{ latestMessage: { author: placeholder } }], viewer: human }));
    responseStore.set(scrubbedAgents, JSON.stringify({ items: [{ agentId: 'agent', agentName: 'Agent' }] }));
    responseStore.set(realChats, real);
    responseStore.set(scrubbedRoom, JSON.stringify({ state: { data: { pages: [{ view: { messages: [{ author: placeholder }] } }] } } }));
    responseStore.set(realRoom, real);

    vi.resetModules();
    await import('./surface-storage');

    expect(responseStore.has(scrubbedChats)).toBe(false);
    expect(responseStore.has(scrubbedAgents)).toBe(false);
    expect(responseStore.has(scrubbedRoom)).toBe(false);
    expect(responseStore.get(realChats)).toBe(real);
    expect(responseStore.get(realRoom)).toBe(real);
    expect(responseStore.get('agent-profile-cache-version')).toBe('2');

    // Saved again with the real name; a later start keeps it.
    const minerva = JSON.stringify({ author: { pubkey: 'agent', kind: 'agent', name: 'Minerva', handle: 'minerva' } });
    await mobileSurfaceCache.write(surfaceAddress('https://usebeeline.app', 'viewer', '/saved-profile'),
      JSON.parse(minerva), (value): value is unknown => true);
    responseStore.set(scrubbedRoom, JSON.stringify({ author: placeholder }));
    vi.resetModules();
    await import('./surface-storage');
    expect(responseStore.get(key('/saved-profile'))).toBe(minerva);
    expect(responseStore.has(scrubbedRoom)).toBe(true);
  });

  it('boots beside the release-v3 WorkspaceSnapshot without reading or rewriting it', async () => {
    const legacy = mmkv.stores.get(LEGACY_STORE) ?? new Map<string, string>();
    legacy.set(LEGACY_KEY, legacyFixture);
    mmkv.stores.set(LEGACY_STORE, legacy);
    mmkv.reads.length = 0;

    await expect(
      mobileSurfaceCache.read(
        surfaceAddress(
          'https://usebeeline.app',
          'a'.repeat(64),
          '/room/7d111868-52eb-43ab-98ae-8a6c49b92da8',
        ),
        isRoomView,
      ),
    ).resolves.toBeNull();
    clearMobileSurfaceStorage();

    // The new response and outbox namespaces start empty. The retired v3
    // snapshot is deliberately inert—not decoded, migrated, or treated as
    // Room truth—and remains available for rollback instead of crashing boot.
    expect(mmkv.reads.some((read) => read.id === LEGACY_STORE)).toBe(false);
    expect(mmkv.stores.get(LEGACY_STORE)?.get(LEGACY_KEY)).toBe(legacyFixture);
  });

  it('evicts malformed data written under the new response contract', async () => {
    const responseStore = mmkv.stores.get('buzz-surface-responses')!;
    const address = surfaceAddress(
      'https://usebeeline.app',
      'b'.repeat(64),
      '/room/80a5a6f1-fb5a-493b-93eb-f3db33f696e6',
    );
    const key = `surface.${encodeURIComponent(surfaceCacheKey(address))}`;
    responseStore.set(key, '{not-json');

    await expect(mobileSurfaceCache.read(address, isRoomView)).resolves.toBeNull();

    expect(responseStore.has(key)).toBe(false);
    expect(mmkv.stores.get(LEGACY_STORE)?.get(LEGACY_KEY)).toBe(legacyFixture);
  });

  it('scrubs retired agent notices from an existing response cache on write and restore', async () => {
    const address = surfaceAddress(
      'https://usebeeline.app',
      'c'.repeat(64),
      '/room/80a5a6f1-fb5a-493b-93eb-f3db33f696e6',
    );
    const retired =
      'Still working on this — my coding backend is taking longer than usual to respond.';
    const modelUnavailable =
      'Model unavailable · claude-sonnet-5\n' +
      'The requested model is no longer offered by this provider.\n' +
      'Open this agent’s settings, choose a value from the live model catalog, then restart the agent.';
    const validationUnavailable =
      'Model validation unavailable · gpt-5\n' +
      'The live harness catalog could not verify "gpt-5".\n' +
      'Restore access to the selected harness and its live catalog, then restart the agent.';
    const surface = {
      messages: [
        { id: 'retired', text: retired },
        { id: 'model-unavailable', text: modelUnavailable },
        { id: 'validation-unavailable', text: validationUnavailable },
        { id: 'answer', text: 'Done.' },
      ],
    };
    const isSurface = (value: unknown): value is typeof surface =>
      Boolean(value) && typeof value === 'object';

    await mobileSurfaceCache.write(address, surface, isSurface);
    await expect(mobileSurfaceCache.read(address, isSurface)).resolves.toEqual({
      messages: [{ id: 'answer', text: 'Done.' }],
    });

    const key = `surface.${encodeURIComponent(surfaceCacheKey(address))}`;
    const stored = mmkv.stores.get('buzz-surface-responses')?.get(key);
    expect(stored).not.toContain(retired);
    expect(stored).not.toContain(modelUnavailable);
    expect(stored).not.toContain(validationUnavailable);
  });
});
