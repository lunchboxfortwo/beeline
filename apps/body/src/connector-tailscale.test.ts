import { userInfo } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  describeTailscaleReach,
  formatToolReachLine,
  installTailscale,
  watchTailscaleSignIn,
  type InstallTailscaleResult,
  type TailscaleCommandResult,
  type TailscaleCommandRunner,
} from './connector-tailscale.js';

function runner(results: readonly TailscaleCommandResult[]) {
  const calls: { command: string; args: readonly string[] }[] = [];
  let index = 0;
  const run: TailscaleCommandRunner = async (command, args) => {
    calls.push({ command, args });
    return results[index++] ?? { code: 1, stdout: '', stderr: 'unexpected command' };
  };
  return { calls, run };
}

describe('describeTailscaleReach', () => {
  const version = { code: 0, stdout: '1.90.6', stderr: '' };
  const versionCall = { command: 'tailscale', args: ['version'] };
  const statusCall = { command: 'tailscale', args: ['status', '--json'] };
  const url = 'https://login.tailscale.com/a/synthetic-login';
  const connected =
    'I can reach Tailscale on this machine because this node is connected as sol@example.test; to fix it, use the tailscale CLI for tailnet resources.';
  const pending = `I can't reach Tailscale on this machine because this node needs sign-in; to fix it, the owner should open ${url}.`;

  it.each([
    {
      name: 'running even with a login URL',
      status: { BackendState: 'Running', AuthURL: url, CurrentTailnet: { Name: 'sol@example.test' } },
      expected: connected,
    },
    {
      name: 'running without an account name',
      status: { BackendState: 'Running' },
      expected:
        'I can reach Tailscale on this machine because this node is connected; to fix it, use the tailscale CLI for tailnet resources.',
    },
    {
      name: 'already waiting for sign-in',
      status: { BackendState: 'NeedsLogin', AuthURL: url },
      expected: pending,
    },
  ])('skips installation when the daemon is $name', async ({ status, expected }) => {
    const command = runner([version, { code: 0, stdout: JSON.stringify(status), stderr: '' }]);
    const install = vi.fn<typeof installTailscale>();

    expect(await describeTailscaleReach({ run: command.run, install, installIfMissing: true })).toBe(
      expected,
    );
    expect(command.calls).toEqual([versionCall, statusCall]);
    expect(install).not.toHaveBeenCalled();
  });

  describe.each([
    {
      name: 'missing CLI',
      results: [{ code: null, stdout: '', stderr: 'not found' }],
      calls: [versionCall],
      reason: 'the CLI is not installed',
      instruction: 'the connector will install it and send the owner a login link',
    },
    {
      name: 'idle daemon',
      results: [
        version,
        {
          code: 1,
          stdout: '',
          stderr: JSON.stringify({ BackendState: 'Stopped', AuthURL: 'https://example.test/login' }),
        },
      ],
      calls: [versionCall, statusCall],
      reason: 'the daemon is Stopped',
      instruction: 'the connector will start Tailscale and send the owner a login link',
    },
  ])('$name', ({ results, calls, reason, instruction }) => {
    const fallback = `I can't reach Tailscale on this machine because ${reason}; to fix it, `;

    it.each<{
      name: string;
      enabled: boolean;
      result?: InstallTailscaleResult;
      expected: string;
    }>([
      {
        name: 'disabled',
        enabled: false,
        expected: `${fallback}call connect for Tailscale so it can be installed.`,
      },
      { name: 'enabled without installation', enabled: true, expected: `${fallback}${instruction}.` },
      {
        name: 'installer returns an error',
        enabled: true,
        result: { status: 'error', steps: [], errorMessage: 'Synthetic installation failure' },
        expected: `${fallback}${instruction}.`,
      },
      {
        name: 'installer connects',
        enabled: false,
        result: { status: 'connected', steps: [], signedInAs: 'sol@example.test' },
        expected: connected,
      },
      {
        name: 'installer waits for sign-in',
        enabled: true,
        result: { status: 'installing', steps: [], signIn: { method: 'oauth', url } },
        expected: pending,
      },
    ])('reports reachability when $name', async ({ enabled, result, expected }) => {
      const command = runner(results);
      const install = vi.fn<typeof installTailscale>(async () => {
        expect(command.calls).toEqual(calls);
        if (!result) throw new Error('Unexpected installation');
        return result;
      });

      expect(
        await describeTailscaleReach({
          enabled,
          installIfMissing: result !== undefined,
          run: command.run,
          install,
        }),
      ).toBe(expected);
      expect(command.calls).toEqual(calls);
      expect(install.mock.calls).toEqual(result ? [[{ run: command.run }]] : []);
    });
  });

  it('propagates a rejected installer call', async () => {
    const { run } = runner([{ code: null, stdout: '', stderr: 'not found' }]);
    const failure = new Error('Unexpected installer failure');
    const install = vi.fn<typeof installTailscale>().mockRejectedValue(failure);

    await expect(describeTailscaleReach({ run, install, installIfMissing: true })).rejects.toBe(
      failure,
    );
  });
});

describe('installTailscale', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

  it('wakes once when the local tailnet connects without reading the server', async () => {
    vi.useFakeTimers();
    let state = 'NeedsLogin';
    const run = vi.fn(async () => ({ code: 0, stdout: JSON.stringify({ BackendState: state }), stderr: '' }));
    const connected = vi.fn();
    let changed!:()=>void;
    const stop=watchTailscaleSignIn(connected,{run,watch:listener=>{changed=listener;return ()=>{};}});
    await vi.advanceTimersByTimeAsync(100);
    expect(run).toHaveBeenCalledWith('tailscale', ['status', '--json']);
    expect(connected).not.toHaveBeenCalled();
    state = 'Running';changed();
    await vi.advanceTimersByTimeAsync(100);
    expect(connected).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).toHaveBeenCalledTimes(2);
    stop();
  });

  it('accepts an already connected helper and reports its account', async () => {
    const command = runner([
      { code: 0, stdout: '1.90.6', stderr: '' },
      {
        code: 0,
        stdout: JSON.stringify({
          BackendState: 'Running',
          Self: { UserID: 42 },
          User: { '42': { LoginName: 'sol@example.test' } },
        }),
        stderr: '',
      },
    ]);

    const result = await installTailscale({ run: command.run });

    expect(result.status).toBe('connected');
    expect(result.status === 'connected' && result.signedInAs).toBe('sol@example.test');
    expect(command.calls).toEqual([
      { command: 'tailscale', args: ['version'] },
      { command: 'tailscale', args: ['status', '--json'] },
    ]);
  });

  it('returns Tailscale’s browser URL while authentication is pending', async () => {
    const needsLogin = JSON.stringify({ BackendState: 'NeedsLogin' });
    const command = runner([
      { code: 0, stdout: '1.90.6', stderr: '' },
      { code: 1, stdout: needsLogin, stderr: '' },
      {
        code: 1,
        stdout: 'To authenticate, visit:\n\nhttps://login.tailscale.com/a/abc_DEF-123\n',
        stderr: '',
      },
      { code: 1, stdout: needsLogin, stderr: '' },
    ]);

    const result = await installTailscale({
      run: command.run,
      operator: 'beeline',
      platform: 'linux',
      getuid: () => 1000,
    });

    expect(result).toMatchObject({
      status: 'installing',
      signIn: {
        method: 'oauth',
        url: 'https://login.tailscale.com/a/abc_DEF-123',
        browserLocation: { kind: 'none' },
      },
    });
    expect(command.calls[2]).toEqual({
      command: 'sudo',
      args: ['-n', 'tailscale', 'up', '--timeout=10s', '--operator=beeline'],
    });
  });

  it('reports a bounded Linux install failure instead of claiming a connection', async () => {
    const command = runner([
      { code: null, stdout: '', stderr: 'not found' },
      { code: 0, stdout: '', stderr: '' },
      { code: 1, stdout: '', stderr: 'sudo: a password is required' },
    ]);

    const result = await installTailscale({ run: command.run, platform: 'linux' });

    expect(result).toMatchObject({
      status: 'error',
      errorMessage: 'sudo: a password is required',
      steps: [{ label: 'Tailscale installed', status: 'failed' }],
    });
    expect(command.calls[1]?.command).toBe('curl');
    expect(command.calls[2]?.command).toBe('sh');
  });

  it('resolves the non-root operator from the account when USER is unset', async () => {
    vi.stubEnv('USER', '');
    const needsLogin = JSON.stringify({ BackendState: 'NeedsLogin' });
    const command = runner([
      { code: 0, stdout: '1.90.6', stderr: '' },
      { code: 1, stdout: needsLogin, stderr: '' },
      {
        code: 1,
        stdout: 'https://login.tailscale.com/a/root-helper',
        stderr: '',
      },
      { code: 1, stdout: needsLogin, stderr: '' },
    ]);

    const result = await installTailscale({
      run: command.run,
      platform: 'linux',
      getuid: () => 1000,
    });

    expect(result.status).toBe('installing');
    expect(command.calls[2]).toEqual({
      command: 'sudo',
      args: ['-n', 'tailscale', 'up', '--timeout=10s', `--operator=${userInfo().username}`],
    });
  });

  it('runs tailscale directly as root when sudo is unavailable', async () => {
    const needsLogin = JSON.stringify({ BackendState: 'NeedsLogin' });
    const command = runner([
      { code: 0, stdout: '1.90.6', stderr: '' },
      { code: 1, stdout: needsLogin, stderr: '' },
      {
        code: 1,
        stdout: 'https://login.tailscale.com/a/root-helper',
        stderr: '',
      },
      { code: 1, stdout: needsLogin, stderr: '' },
    ]);

    const result = await installTailscale({
      run: command.run,
      operator: 'root',
      platform: 'linux',
      getuid: () => 0,
    });

    expect(result.status).toBe('installing');
    expect(command.calls[2]).toEqual({
      command: 'tailscale',
      args: ['up', '--timeout=10s', '--operator=root'],
    });
  });

  it('serves AuthURL from status when up fails without a printed login link', async () => {
    const needsLogin = JSON.stringify({
      BackendState: 'NeedsLogin',
      AuthURL: 'https://login.tailscale.com/a/from-status',
    });
    const command = runner([
      { code: 0, stdout: '1.90.6', stderr: '' },
      { code: 1, stdout: needsLogin, stderr: '' },
      { code: 1, stdout: '', stderr: 'sudo: a password is required' },
      { code: 1, stdout: needsLogin, stderr: '' },
    ]);

    const result = await installTailscale({
      run: command.run,
      operator: 'beeline',
      platform: 'linux',
      getuid: () => 1000,
    });

    expect(result).toMatchObject({
      status: 'installing',
      signIn: {
        method: 'oauth',
        url: 'https://login.tailscale.com/a/from-status',
      },
    });
  });

  it('phrases reachability in one can/cannot sentence', () => {
    expect(
      formatToolReachLine({
        can: false,
        thing: 'Tailscale',
        because: 'the CLI is not installed',
        fix: 'the connector will install it and send the owner a login link',
      }),
    ).toBe(
      "I can't reach Tailscale on this machine because the CLI is not installed; to fix it, the connector will install it and send the owner a login link.",
    );
    expect(
      formatToolReachLine({
        can: true,
        thing: 'Tailscale',
        because: 'this node is connected as sol@example.test',
        fix: 'use the tailscale CLI for tailnet resources',
      }),
    ).toBe(
      'I can reach Tailscale on this machine because this node is connected as sol@example.test; to fix it, use the tailscale CLI for tailnet resources.',
    );
  });

  it('reuses an open login ceremony while polling instead of running up again', async () => {
    const signIn = {
      method: 'oauth' as const,
      url: 'https://login.tailscale.com/a/still-open',
    };
    const command = runner([
      { code: 0, stdout: '1.90.6', stderr: '' },
      { code: 1, stdout: JSON.stringify({ BackendState: 'NeedsLogin' }), stderr: '' },
    ]);

    const result = await installTailscale({ run: command.run, signIn });

    expect(result).toMatchObject({ status: 'installing', signIn });
    expect(command.calls).toHaveLength(2);
  });
});
