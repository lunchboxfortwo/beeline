import { describe, expect, it } from 'vitest';
import { agentHandleFromName } from '@beeline/api-contract/phone';
import { fallbackAgentName, resolveAgentName } from './agent-display';
import { fallbackPersonName, normalizePersonName, personHandle } from './person-name';

describe('agent and person presentation names', () => {
  it('keeps unresolved agent keys out of presentation', () => {
    const codexPubkey = `54f4d261${'0'.repeat(56)}`;
    expect(fallbackAgentName(codexPubkey)).toBe('Agent');
    expect(fallbackAgentName('ab'.repeat(32))).toBe('Agent');
    expect(agentHandleFromName('Quiet Keeper')).toBe('quiet_keeper');
  });

  it('keeps the stable friendly first-name fallback exclusive to people', () => {
    const pubkey = 'cd'.repeat(32);
    expect(fallbackPersonName(pubkey)).toMatch(/^\p{Lu}\p{Ll}+$/u);
    expect(fallbackPersonName(pubkey)).not.toBe(fallbackAgentName(pubkey));
    expect(normalizePersonName('  Ada   Lovelace  ')).toBe('Ada Lovelace');
    expect(personHandle('Ada Lovelace', pubkey)).toBe('adalovelace');
    expect(normalizePersonName('   ')).toBeNull();
  });

  it('resolves reasonable authored agent names and falls back on system markers or invalid names', () => {
    expect(resolveAgentName('Charles', 'agent')).toBe('Charles');
    expect(resolveAgentName('Quiet Keeper', 'agent')).toBe('Quiet Keeper');
    expect(resolveAgentName('ox-prime', 'agent')).toBe('ox-prime');
    expect(resolveAgentName('Bot2', 'agent')).toBe('Bot2');
    expect(resolveAgentName('R2 D2', 'agent')).toBe('R2 D2');
    expect(resolveAgentName('beeline-agent', 'agent')).toBe('Agent');
    expect(resolveAgentName('buzzy-agent', 'agent')).toBe('Agent');
    expect(resolveAgentName('Agent', 'agent')).toBe('Agent');
    expect(resolveAgentName('   ', 'agent')).toBe('Agent');
    expect(resolveAgentName(undefined, 'agent')).toBe('Agent');
    expect(resolveAgentName('x'.repeat(64), 'agent')).toBe('Agent');
  });
});
