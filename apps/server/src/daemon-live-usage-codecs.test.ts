import { describe, expect, it } from 'vitest';
import { helperUsageCodecs } from './daemon-live.js';

const validSource = { connectionId: 'conn-1', epoch: 1 };
const validAccount = { provider: 'claude', key: 'id:' + 'a'.repeat(32) };
const validUsage = {
  updatedAt: 1_700_000_000,
  windows: [
    {
      rateLimitType: 'five_hour',
      status: 'allowed' as const,
      utilization: 0.42,
      resetsAt: 1_700_003_600,
      updatedAt: 1_700_000_000,
      label: '5-hour',
    },
  ],
  context: { used: 1200, size: 200_000 },
  free: { used: 100, limit: 1000, resetsAt: 1_700_010_000, paused: false },
  spend: { today: 1.5, week: 10, limit: 50, remaining: 40, rejected: false },
  plan: 'Pro',
  credits: { remaining: 25 },
  read: { status: 'fresh' as const, at: 1_700_000_000, reason: 'ok', retryAfter: 60 },
  account: validAccount,
  sharedWith: ['Ruby'],
  machine: 'squire',
};

describe('helperUsageCodecs', () => {
  it('exports only the exact three helper usage codecs and rejects route widening', () => {
    for (const bad of ['getDaemonBootstrap', 'postRoomMessage', 'toString', 'constructor', '__proto__', '']) {
      expect(() => helperUsageCodecs(bad as never)).toThrow('Helper usage route unavailable');
    }
  });

  it('accepts valid minimal and full inputs for all three operations, including null-prototype objects', () => {
    const publishInput = {
      agentId: 'agent-1',
      usage: validUsage,
      revision: 'rev-1',
      ownerId: 'owner-1',
      source: validSource,
    };
    expect(helperUsageCodecs('publishAgentUsageAccount').params.parse(publishInput)).toEqual(publishInput);

    const attachInput = Object.assign(Object.create(null), {
      agentId: 'agent-1',
      account: validAccount,
      revision: 'rev-1',
      source: validSource,
    });
    expect(helperUsageCodecs('attachAgentUsageAccount').params.parse(attachInput)).toEqual(attachInput);

    const postMinimal = { agentId: 'agent-1', usage: { updatedAt: 1, windows: [] } };
    expect(helperUsageCodecs('postAgentUsage').params.parse(postMinimal)).toEqual(postMinimal);

    const postFull = {
      agentId: 'agent-1',
      usage: validUsage,
      usageSource: { v: 1 as const, ownerId: 'owner-1', source: validSource, revision: 2 },
    };
    expect(helperUsageCodecs('postAgentUsage').params.parse(postFull)).toEqual(postFull);
  });

  it('rejects any extra caller input field on all three operations', () => {
    expect(() =>
      helperUsageCodecs('postAgentUsage').params.parse({
        agentId: 'synthetic',
        usage: { updatedAt: 1, windows: [] },
        arbitrary: true,
      }),
    ).toThrow('Helper usage unknown input field');

    expect(() =>
      helperUsageCodecs('publishAgentUsageAccount').params.parse({
        agentId: 'agent-1',
        usage: { updatedAt: 1, windows: [] },
        revision: 'rev-1',
        ownerId: 'owner-1',
        source: validSource,
        extra: undefined,
      }),
    ).toThrow('Helper usage unknown input field');

    expect(() =>
      helperUsageCodecs('attachAgentUsageAccount').params.parse(
        JSON.parse(
          JSON.stringify({
            agentId: 'agent-1',
            account: validAccount,
            revision: 'rev-1',
            source: validSource,
          }).replace(/}$/, ',"__proto__":{}}'),
        ),
      ),
    ).toThrow('Helper usage unknown input field');
  });

  it('rejects getters, non-enumerables, symbols, exotic prototypes, cycles, non-finite numbers, sparse arrays, and oversized payloads before inspecting fields', () => {
    let getterCalled = false;
    const withGetter = {
      agentId: 'agent-1',
      usage: { updatedAt: 1, windows: [] },
    };
    Object.defineProperty(withGetter, 'usageSource', {
      enumerable: true,
      get() {
        getterCalled = true;
        return undefined;
      },
    });
    expect(() => helperUsageCodecs('postAgentUsage').params.parse(withGetter)).toThrow('accessor');
    expect(getterCalled).toBe(false);

    const withNestedGetter = {
      agentId: 'agent-1',
      usage: {
        updatedAt: 1,
        windows: [],
        get plan() {
          getterCalled = true;
          return 'Pro';
        },
      },
    };
    expect(() => helperUsageCodecs('postAgentUsage').params.parse(withNestedGetter)).toThrow('accessor');
    expect(getterCalled).toBe(false);

    const withNonEnumerable = { agentId: 'agent-1', usage: { updatedAt: 1, windows: [] } };
    Object.defineProperty(withNonEnumerable, 'hidden', { enumerable: false, value: 1 });
    expect(() => helperUsageCodecs('postAgentUsage').params.parse(withNonEnumerable)).toThrow('non-enumerable');

    const withSymbol = { agentId: 'agent-1', usage: { updatedAt: 1, windows: [] }, [Symbol('s')]: 1 };
    expect(() => helperUsageCodecs('postAgentUsage').params.parse(withSymbol)).toThrow('symbol');

    class Exotic {
      agentId = 'agent-1';
      usage = { updatedAt: 1, windows: [] };
    }
    expect(() => helperUsageCodecs('postAgentUsage').params.parse(new Exotic())).toThrow('non-JSON object');
    expect(() =>
      helperUsageCodecs('postAgentUsage').params.parse({
        agentId: 'agent-1',
        usage: { updatedAt: 1, windows: [], read: new Date() },
      }),
    ).toThrow('non-JSON object');

    const cyclic: Record<string, unknown> = { agentId: 'agent-1', usage: { updatedAt: 1, windows: [] } };
    cyclic.self = cyclic;
    expect(() => helperUsageCodecs('postAgentUsage').params.parse(cyclic)).toThrow('cyclic');

    expect(() =>
      helperUsageCodecs('postAgentUsage').params.parse({
        agentId: 'agent-1',
        usage: { updatedAt: Number.NaN, windows: [] },
      }),
    ).toThrow('non-JSON value');

    expect(() =>
      helperUsageCodecs('postAgentUsage').params.parse({
        agentId: 'agent-1',
        usage: { updatedAt: Number.POSITIVE_INFINITY, windows: [] },
      }),
    ).toThrow('non-JSON value');

    // eslint-disable-next-line no-sparse-arrays
    const sparse = [,];
    expect(() =>
      helperUsageCodecs('postAgentUsage').params.parse({
        agentId: 'agent-1',
        usage: { updatedAt: 1, windows: sparse },
      }),
    ).toThrow('invalid array');

    expect(() =>
      helperUsageCodecs('postAgentUsage').params.parse({
        agentId: 'agent-1',
        usage: { updatedAt: 1, windows: [], plan: 'x'.repeat(65 * 1024) },
      }),
    ).toThrow('byte limit');
  });

  it('uses intrinsic Array.prototype.every for windows and sharedWith so shadowed every properties are never invoked', () => {
    let everyCalled = false;
    const windows = [{ rateLimitType: 'five_hour', status: 'allowed' as const, updatedAt: 1 }];
    Object.defineProperty(windows, 'every', {
      enumerable: true,
      get() {
        everyCalled = true;
        return () => false;
      },
    });
    const sharedWith = ['Ruby'];
    Object.defineProperty(sharedWith, 'every', {
      enumerable: true,
      get() {
        everyCalled = true;
        return () => false;
      },
    });
    const valid = { agentId: 'agent-1', usage: { updatedAt: 1, windows, sharedWith } };
    expect(helperUsageCodecs('postAgentUsage').params.parse(valid)).toBe(valid);
    expect(everyCalled).toBe(false);

    // A shadowed every returning true must not bypass element validation either.
    const badWindows: unknown[] = [{ rateLimitType: 'five_hour', status: 'bogus', updatedAt: 1 }];
    Object.defineProperty(badWindows, 'every', { value: () => true });
    expect(() =>
      helperUsageCodecs('postAgentUsage').params.parse({
        agentId: 'agent-1',
        usage: { updatedAt: 1, windows: badWindows },
      }),
    ).toThrow('contract mismatch');

    const badShared: unknown[] = [123];
    Object.defineProperty(badShared, 'every', { value: () => true });
    expect(() =>
      helperUsageCodecs('postAgentUsage').params.parse({
        agentId: 'agent-1',
        usage: { updatedAt: 1, windows: [], sharedWith: badShared },
      }),
    ).toThrow('contract mismatch');
  });

  it('rejects invalid nested field types across all three operations', () => {
    expect(() =>
      helperUsageCodecs('postAgentUsage').params.parse({
        agentId: 'agent-1',
        usage: { updatedAt: 1, windows: [{ rateLimitType: 'five_hour', status: 'bogus', updatedAt: 1 }] },
      }),
    ).toThrow('contract mismatch');

    expect(() =>
      helperUsageCodecs('postAgentUsage').params.parse({
        agentId: 'agent-1',
        usage: { updatedAt: 1, windows: [], read: { status: 'offline', at: 1 } },
      }),
    ).toThrow('contract mismatch');

    expect(() =>
      helperUsageCodecs('postAgentUsage').params.parse({
        agentId: 'agent-1',
        usage: { updatedAt: 1, windows: [] },
        usageSource: { v: 2, ownerId: 'owner-1', source: validSource, revision: 1 },
      }),
    ).toThrow('contract mismatch');

    expect(() =>
      helperUsageCodecs('attachAgentUsageAccount').params.parse({
        agentId: 'agent-1',
        account: { provider: 'claude' },
        revision: 'rev-1',
        source: validSource,
      }),
    ).toThrow('contract mismatch');

    expect(() =>
      helperUsageCodecs('publishAgentUsageAccount').params.parse({
        agentId: 'agent-1',
        usage: { updatedAt: 1, windows: [] },
        revision: 'rev-1',
        ownerId: 'owner-1',
        source: { connectionId: 'conn-1', epoch: '1' },
      }),
    ).toThrow('contract mismatch');
  });

  it('validates output shapes and rejects malformed or exotic results', () => {
    expect(() =>
      helperUsageCodecs('publishAgentUsageAccount').result.parse({ id: 'missing-published-account', createdAt: 1 }),
    ).toThrow('contract mismatch');

    expect(() =>
      helperUsageCodecs('publishAgentUsageAccount').result.parse({
        id: 'ok',
        createdAt: 1,
        accountId: 'acc-1',
        ownerId: 'owner-1',
        revision: 'rev-1',
        superseded: false,
      }),
    ).toThrow('contract mismatch');

    expect(
      helperUsageCodecs('publishAgentUsageAccount').result.parse({
        id: 'ok',
        createdAt: 1,
        accountId: 'acc-1',
        ownerId: 'owner-1',
        revision: 'rev-1',
        superseded: true,
        receipt: 'done',
      }),
    ).toMatchObject({ id: 'ok', superseded: true });

    expect(helperUsageCodecs('attachAgentUsageAccount').result.parse({ id: 'ok', createdAt: 1 })).toEqual({
      id: 'ok',
      createdAt: 1,
    });

    expect(() => helperUsageCodecs('postAgentUsage').result.parse({ id: 'ok' })).toThrow('contract mismatch');

    expect(() =>
      helperUsageCodecs('attachAgentUsageAccount').result.parse({
        id: 'ok',
        get createdAt() {
          return 1;
        },
      }),
    ).toThrow('accessor');

    // Result codecs do not apply the caller input byte budget.
    expect(
      helperUsageCodecs('postAgentUsage').result.parse({
        id: 'ok',
        createdAt: 1,
        receipt: 'r'.repeat(70 * 1024),
      }),
    ).toMatchObject({ id: 'ok' });
  });
});
