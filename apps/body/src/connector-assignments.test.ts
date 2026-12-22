import { describe, expect, it, vi } from 'vitest';
import { ConnectorAssignmentLoop } from './connector-assignments.js';
import type { InstallSquireOptions } from './connector-squire.js';

describe('connector assignment vault ownership', () => {
  it('never reads or reports a vault on per-agent startup and reconnect drains', async () => {
    const execute = vi.fn(async () => ({ assignments: [] }));
    const refreshVault = vi.fn(async () => {});
    const loop = new ConnectorAssignmentLoop({ agentId: 'agent', api: { execute: execute as never }, refreshVault });
    await loop.runOnce();
    await loop.runOnce();
    expect(execute.mock.calls).toEqual([
      ['getConnectorAssignments', { agentId: 'agent' }],
      ['getConnectorAssignments', { agentId: 'agent' }],
    ]);
    expect(refreshVault).not.toHaveBeenCalled();
    loop.stop();
  });

  it('asks the machine owner to refresh for an explicit sync assignment', async () => {
    const execute = vi.fn(async () => ({ assignments: [{ kind: 'sync', connectorId: 'squire:machine', connectorType: 'trusty-squire' }] }));
    const refreshVault = vi.fn(async () => {});
    const loop = new ConnectorAssignmentLoop({ agentId: 'agent', api: { execute: execute as never }, refreshVault });
    await loop.runOnce();
    expect(refreshVault).toHaveBeenCalledOnce();
    expect(execute.mock.calls).toEqual([['getConnectorAssignments', { agentId: 'agent' }]]);
    loop.stop();
  });
});

describe('connector install progress', () => {
  const pairing = { pairingGeneration: 7 };

  it.each([
    { kind: 'install', connectorType: 'trusty-squire', generation: pairing, rejectProgress: false },
    { kind: 'install', connectorType: 'tailscale', generation: pairing, rejectProgress: false },
    { kind: 'sync', connectorType: 'tailscale', generation: {}, rejectProgress: true },
  ] as const)(
    'publishes progress and completion for $connectorType $kind',
    async ({ kind, connectorType, generation, rejectProgress }) => {
      const agentId = 'progress-test-agent';
      const connectorId = `${connectorType}:machine`;
      const assignment = { kind, connectorId, connectorType, ...generation };
      const tailscale = connectorType === 'tailscale';
      const steps = [{ label: 'Install connector', status: 'running' }] as const;
      const signedInAs = 'owner@example.test';
      const log = vi.fn();
      const execute = vi.fn(async (operation: string) => {
        switch (operation) {
          case 'getConnectorAssignments':
            return { assignments: [assignment] };
          case 'getConnectorStatus':
            return { connectorId, status: 'installing', steps: [] };
          case 'postConnectorStatus':
            if (rejectProgress) throw new Error('progress unavailable');
            return { ok: true };
          case 'installConnector':
            return { ok: true };
          default:
            throw new Error(`Unexpected connector operation: ${operation}`);
        }
      });
      const finishInstall = async ({ onProgress }: Pick<InstallSquireOptions, 'onProgress'>) => {
        onProgress?.(steps);
        return { status: 'connected' as const, steps: [], signedInAs };
      };
      const install = vi.fn(finishInstall);
      const installTailscale = vi.fn(finishInstall);
      const loop = new ConnectorAssignmentLoop({
        agentId,
        api: { execute: execute as never },
        log,
        mcp: { call: vi.fn() },
        install,
        installTailscale,
        watchTailscaleSignIn: () => () => {},
      });

      await loop.runOnce();

      // runOnce dispatches work without waiting for the installer to finish.
      await vi.waitFor(() => {
        expect(execute.mock.calls).toStrictEqual([
          ['getConnectorAssignments', { agentId }],
          ...(tailscale ? [['getConnectorStatus', { agentId, connectorId }]] : []),
          ['postConnectorStatus', { agentId, connectorId, steps, ...generation }],
          ['installConnector', { agentId, connectorId, signedInAs, ...generation }],
        ]);
      });
      expect(install).toHaveBeenCalledTimes(tailscale ? 0 : 1);
      expect(installTailscale).toHaveBeenCalledTimes(tailscale ? 1 : 0);
      expect(log.mock.calls).toStrictEqual(
        rejectProgress ? [['step report failed: progress unavailable']] : [],
      );
      loop.stop();
    },
  );
});
