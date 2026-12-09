import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  revoke: vi.fn(),
  setSelectedAgent: vi.fn(),
  setProfileRetryGeneration: vi.fn(),
  detail: null as any,
}));
vi.mock('@/sync/transport/monolith-operation', () => ({ monolithPhoneOperation: (...args: unknown[]) => state.revoke(...args) }));
vi.mock('@/sync/transport/room-view-client', () => ({ RoomViewClient: class {} }));
vi.mock('./usage-cell', () => ({ USAGE_REFRESH_CLIENT_TIMEOUT_MS: 1 }));
vi.mock('@/app/(app)/beeline/members', () => ({ agentSoulCopy: () => '', first: (value: unknown) => value }));
vi.mock('@/app/(app)/beeline/useMembersMembership', () => ({ useAgentProfileMessage: () => vi.fn() }));
vi.mock('@/app/(app)/beeline/useMembersReads', () => ({ useMembersReads: () => [vi.fn(), vi.fn()] }));
vi.mock('@/app/(app)/beeline/useMembersSoul', () => ({ useMembersSoul: () => [vi.fn(), vi.fn(), vi.fn(), vi.fn(), vi.fn()] }));
vi.mock('@/app/(app)/beeline/useMembersConfiguration', () => ({ useMembersConfiguration: () => Array.from({ length: 6 }, () => vi.fn()) }));
vi.mock('@/app/(app)/beeline/useMembersPresentation', () => ({ useMembersPresentation: () => [[], null, false] }));
vi.mock('@/app/(app)/beeline/useMembersRouteState', () => ({
  // The route state's tuple, with the slots Revoke and the hook's setup read filled in.
  useMembersRouteState: () => {
    const tuple: unknown[] = Array.from({ length: 50 }, () => undefined);
    tuple[11] = state.setSelectedAgent;
    tuple[21] = state.detail;
    tuple[41] = state.setProfileRetryGeneration;
    tuple[44] = {};
    return tuple;
  },
}));

import { useAgentProfile, type AgentProfile } from './useAgentProfile';

describe('useAgentProfile revoke', () => {
  let profile: AgentProfile;
  const Harness = () => { profile = useAgentProfile('agent', 'workspace', () => undefined); return null; };

  beforeEach(() => {
    state.revoke.mockReset();
    state.setSelectedAgent.mockReset();
    state.setProfileRetryGeneration.mockReset();
    state.detail = { grants: [{ grantId: 'machine-a', status: 'approved' }, { grantId: 'machine-b', status: 'approved' }] };
    act(() => { create(<Harness />); });
  });

  // One Revoke can end every machine row for the same requester and machine,
  // so the profile re-reads the server's list rather than trusting the tapped row.
  it('re-reads the profile after a Revoke', async () => {
    state.revoke.mockResolvedValue({ grantId: 'machine-a', status: 'revoked' });
    await act(async () => { await profile.revokeGrant('machine-a'); });
    expect(state.revoke).toHaveBeenCalledWith('revokeAgentGrant', { grantId: 'machine-a' });
    expect(state.setProfileRetryGeneration).toHaveBeenCalledTimes(1);
  });

  it('re-reads the profile when a stale Revoke is refused', async () => {
    state.revoke.mockRejectedValue(new Error('grant revoke conflict: grant is not active'));
    await act(async () => { await expect(profile.revokeGrant('machine-a')).rejects.toThrow('not active'); });
    expect(state.setSelectedAgent).not.toHaveBeenCalled();
    expect(state.setProfileRetryGeneration).toHaveBeenCalledTimes(1);
  });
});
