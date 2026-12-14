import { assertLifecycleTestIsolation } from './lifecycle-test-guard.js';
import { convergeNativeHelper } from './native-helper.js';
import { execFile } from 'node:child_process';
import { rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { isCanonicalInstalledLauncher } from './systemd.js';

const execFileAsync = promisify(execFile);

/** Pre-machine per-agent jobs; migration still names them. */
export const LAUNCHD_AGENT_LABEL_PREFIX = 'app.usebeeline.agent.';
/** One helper job per machine hosts every paired agent. */
export const LAUNCHD_HELPER_LABEL = 'app.usebeeline.helper';
export const LAUNCHD_COMMAND_TIMEOUT_MS = 15_000;

export interface LaunchdRunner {
  (args: string[], options?: { timeoutMs?: number }): Promise<{ stdout: string }>;
}

function launchdHome(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || homedir();
}

export function launchdUserDomain(uid = process.getuid?.()): string {
  if (!Number.isSafeInteger(uid) || (uid ?? -1) < 0) {
    throw new Error('launchd user supervision requires a numeric uid');
  }
  return `gui/${uid}`;
}

export function launchdAgentLabel(publicKey: string): string {
  if (!/^[0-9a-f]{64}$/i.test(publicKey)) throw new Error('agent public key must be 64 hex');
  return `${LAUNCHD_AGENT_LABEL_PREFIX}${publicKey.toLowerCase()}`;
}

export function launchdAgentPlistPath(
  publicKey: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolve(
    launchdHome(env),
    'Library',
    'LaunchAgents',
    `${launchdAgentLabel(publicKey)}.plist`,
  );
}

function assertCanonicalInstalledLauncher(env: NodeJS.ProcessEnv, invocationPath?: string): void {
  if (isCanonicalInstalledLauncher(env, invocationPath)) return;
  throw new Error(
    'refusing to modify shared Beeline launchd jobs outside the canonical ~/.local/bin/beeline launcher',
  );
}

const runLaunchctl: LaunchdRunner = async (args, options) => {
  const result = await execFileAsync('launchctl', args, {
    timeout: options?.timeoutMs ?? LAUNCHD_COMMAND_TIMEOUT_MS,
    encoding: 'utf8',
  });
  return { stdout: result.stdout };
};

async function launchdStatus(
  run: LaunchdRunner,
  target: string,
): Promise<{ pid: number; state: string; lastExitStatus?: number }> {
  try {
    const result = await run(['print', target]);
    const pid = Number(result.stdout.match(/^\s*pid\s*=\s*(\d+)\s*$/m)?.[1] ?? '0');
    const state = result.stdout.match(/^\s*state\s*=\s*([^\n]+)$/m)?.[1]?.trim() ?? '';
    // launchd prints `(never exited)` until the job has exited once, so only a
    // numeric status is a recorded exit.
    const exited = Number(
      result.stdout.match(/^\s*last exit (?:status|code)\s*=\s*(-?\d+)\s*$/m)?.[1] ?? 'x',
    );
    return {
      pid: Number.isSafeInteger(pid) && pid > 0 ? pid : 0,
      state,
      ...(Number.isSafeInteger(exited) ? { lastExitStatus: exited } : {}),
    };
  } catch {
    return { pid: 0, state: 'unloaded' };
  }
}

/**
 * Install the machine helper job and make it host the current set of paired
 * agents. A running helper is sent SIGHUP to rescan: agents already serving
 * are not restarted. A job that is not loaded is bootstrapped. Every per-agent
 * job left from before the machine helper is retired first.
 */
export async function installLaunchdHelperService(
  options: {
    env?: NodeJS.ProcessEnv;
    run?: LaunchdRunner;
    waitTimeoutMs?: number;
    invocationPath?: string;
    /** The calling process's own legacy job, so retiring it comes last. */
    selfLabel?: string;
  } = {},
): Promise<number> {
  const env = options.env ?? process.env;
  assertLifecycleTestIsolation(env, Boolean(options.run));
  assertCanonicalInstalledLauncher(env, options.invocationPath);
  return convergeNativeHelper({
    env,
    platform: 'launchd',
    ...(options.run ? { run: options.run } : {}),
    ...(options.selfLabel ? { legacyCaller: options.selfLabel } : {}),
  });
}

/** Ask a running machine helper to rescan paired agents. */
export async function reloadLaunchdHelperService(
  options: { run?: LaunchdRunner } = {},
): Promise<boolean> {
  assertLifecycleTestIsolation(process.env, Boolean(options.run));
  const run = options.run ?? runLaunchctl;
  const status = await launchdStatus(run, `${launchdUserDomain()}/${LAUNCHD_HELPER_LABEL}`);
  if (status.pid === 0) return false;
  process.kill(status.pid, 'SIGHUP');
  return true;
}

/** A retired agent's per-agent job, if one is still installed, must not resurrect it. */
export async function cleanupLaunchdAgentService(
  publicKey: string,
  options: { env?: NodeJS.ProcessEnv; run?: LaunchdRunner } = {},
): Promise<boolean> {
  const env = options.env ?? process.env;
  assertLifecycleTestIsolation(env, Boolean(options.run));
  const path = launchdAgentPlistPath(publicKey, env);
  try {
    await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  const run = options.run ?? runLaunchctl;
  await run(['disable', `${launchdUserDomain()}/${launchdAgentLabel(publicKey)}`]);
  await rm(path, { force: true });
  return true;
}
