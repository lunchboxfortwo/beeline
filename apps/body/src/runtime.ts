import { writePrivateFileAtomically } from './atomic-private-file.js';
import { runOwnedFile } from './wait.js';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, glob, mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { decodeNsec, getPublicKey } from '@beeline/nostr';
import {
  DEFAULT_ACCESS_POLICY,
  LEGACY_ACCESS_POLICY,
  type AgentAccessPolicy,
} from './access-policy.js';
import {
  agentBehavior,
  resolveAgentCommand,
  type AgentCommand,
  type AgentKind,
} from './agent-command.js';
import { activeAdapterCommand } from './adapter-store.js';
import type { ExternalMcpCapability } from './external-mcp-capabilities.js';
import type { SandboxPolicy } from './bwrap-sandbox.js';

export const DEFAULT_DAEMON_MONOLITH_BASE_URL = 'https://server.usebeeline.app';

export interface PublicAgentIdentity {
  publicKey: string;
}

export interface Identity extends PublicAgentIdentity {
  name: string;
  secretKey: Uint8Array;
}

interface StoredIdentity extends PublicAgentIdentity {
  name?: string;
  secretKeyHex?: string;
}

export interface RoomRuntimeRecord {
  channelId: string;
  root?: string;
  membershipSince?: number;
  discoveredAt?: string;
  repo: {
    root: string;
    gitCommonDir?: string;
    targetBranch?: string;
    repository?: { key?: string; name?: string; remote?: string; localOnly?: boolean };
  };
}

export interface AgentRuntimeRecord {
  version: 2;
  communityId: string;
  pairedBy: string;
  agent: StoredIdentity;
  body: StoredIdentity;
  rooms: RoomRuntimeRecord[];
  supervisorRoot: string;
  transport?:
    | { kind: 'monolith'; baseUrl: string; exchangeToken: string; daemonToken?: never }
    | { kind: 'monolith'; baseUrl: string; daemonToken: string; exchangeToken?: never };
  llmEnvFile?: string;
  accessPolicy?: AgentAccessPolicy;
  accessAllowlist?: string[];
  accessAutoResponse?: string;
  externalMcpCapabilities?: ExternalMcpCapability[];
  modelSelection?: { model?: string; effort?: string };
  agentKind?: AgentKind;
  agentCommand?: string;
  agentArgs?: string[];
  agentBinary: string;
  mcpBinary: string;
  sharedSkills?: string[];
  sandbox?: SandboxPolicy;
  sandboxMaskPaths?: string[];
}

export function defaultSupervisorRoot(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.XDG_STATE_HOME ?? resolve(homedir(), '.local', 'state'));
}

export function runtimeDirectory(supervisorRoot: string, publicKey: string): string {
  if (!/^[0-9a-f]{64}$/i.test(publicKey)) throw new Error('invalid agent public key');
  return resolve(supervisorRoot, 'beeline', 'agents', publicKey.toLowerCase());
}

export function runtimeConfigPath(supervisorRoot: string, publicKey: string): string {
  return resolve(runtimeDirectory(supervisorRoot, publicKey), 'runtime.json');
}

export function identityFromKey(value: string | undefined, name: string): Identity {
  const secretKey = value
    ? value.startsWith('nsec1')
      ? decodeNsec(value)
      : Uint8Array.from(Buffer.from(value, 'hex'))
    : randomBytes(32);
  if (secretKey.length !== 32) throw new Error('identity secret key must be 32 bytes');
  return { name, secretKey, publicKey: getPublicKey(secretKey) };
}

export function isIdentityKey(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function pairingIdentity(
  secretKeyHex: string | undefined,
  publicKey: string | undefined,
): StoredIdentity {
  if (secretKeyHex !== undefined) {
    if (!/^[0-9a-f]{64}$/i.test(secretKeyHex)) throw new Error('invalid pairing secret key');
    const derived = getPublicKey(Buffer.from(secretKeyHex, 'hex'));
    if (publicKey !== undefined && publicKey !== derived) throw new Error('pairing public key mismatch');
    return { publicKey: derived, secretKeyHex };
  }
  if (!isIdentityKey(publicKey)) throw new Error('invalid pairing public key');
  return { publicKey };
}

export function runtimeIdentity(identity: StoredIdentity): Identity {
  if (!identity.secretKeyHex) throw new Error('missing stored identity secret key');
  const restored = identityFromKey(identity.secretKeyHex, identity.name ?? 'Beeline agent');
  if (restored.publicKey !== identity.publicKey)
    throw new Error('stored identity public key mismatch');
  return restored;
}

export function runtimeAgentCommand(
  runtime: AgentRuntimeRecord,
  env: NodeJS.ProcessEnv = process.env,
): AgentCommand {
  if (agentBehavior(runtime.agentKind).resolveCommandOnStart) {
    try {
      return resolveAgentCommand({ kind: runtime.agentKind, env });
    } catch {
      // cursor-agent missing on this host: keep the stored spawn so start still
      // fails with the same binary-not-found path it already had.
    }
  }
  return {
    kind: runtime.agentKind ?? 'reference',
    command:
      activeAdapterCommand(runtime.agentKind ?? '', env) ??
      runtime.agentCommand ??
      runtime.agentBinary,
    args: runtime.agentArgs ?? [],
  };
}

export async function writeRuntimeRecord(runtime: AgentRuntimeRecord): Promise<string> {
  const path = runtimeConfigPath(runtime.supervisorRoot, runtime.agent.publicKey);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const staged = `${path}.${process.pid}.tmp`;
  await writeFile(staged, `${JSON.stringify(runtime, null, 2)}\n`, { mode: 0o600 });
  await rename(staged, path);
  return path;
}

export async function readRuntimeRecord(path: string): Promise<AgentRuntimeRecord> {
  const parsed = JSON.parse(await readFile(path, 'utf8')) as AgentRuntimeRecord;
  if (parsed.version !== 2 || !parsed.agent || !parsed.body || !parsed.communityId) {
    throw new Error(`invalid agent runtime record: ${path}`);
  }
  parsed.rooms ??= [];
  const token = parsed.transport?.daemonToken || parsed.transport?.exchangeToken;
  for (const identity of [parsed.agent, parsed.body]) {
    if (!token || identity.secretKeyHex !== undefined) runtimeIdentity(identity);
    else if (!isIdentityKey(identity.publicKey))
      throw new Error('invalid stored identity public key');
  }
  return parsed;
}

/**
 * One-time, idempotent convergence: an agent's own `runtime.json` and its
 * containing directory get the private modes {@link writeRuntimeRecord}
 * writes into a fresh record, even when this record predates that
 * protection and nothing else has triggered a rewrite since. File modes
 * alone cannot isolate agents that share one Unix account (the sandbox mask
 * in `bwrap-sandbox.ts` does that); this only closes the same-machine,
 * different-account or misconfigured-umask case defense-in-depth asks for.
 * Each agent runs this only against its OWN directory, never a sibling's.
 */
export async function convergeRuntimeRecordFileModes(path: string): Promise<void> {
  const directory = dirname(path);
  await Promise.allSettled([chmod(directory, 0o700), chmod(path, 0o600), retireStoredPiProfileLabels(directory)]);
}

export async function migrateRuntimeRecordAccessPolicy(
  path: string,
): Promise<{ runtime: AgentRuntimeRecord; migrated: boolean }> {
  const runtime = await readRuntimeRecord(path);
  if (runtime.accessPolicy && !runtime.agent.name) return { runtime, migrated: false };
  runtime.accessPolicy ??= LEGACY_ACCESS_POLICY;
  delete runtime.agent.name;
  await writeRuntimeRecord(runtime);
  return { runtime, migrated: true };
}

export async function stageMonolithAgentRuntime(input: {
  workspaceId: string;
  pairedBy: string;
  monolithBaseUrl?: string;
  daemonExchangeToken: string;
  llmEnvFile?: string;
  agentBinary: string;
  agentKind: AgentKind;
  agentCommand: string;
  agentArgs: string[];
  modelSelection?: { model?: string; effort?: string };
  mcpBinary: string;
  agentIdentity: StoredIdentity;
  bodyIdentity: StoredIdentity;
  supervisorRoot?: string;
  /** Who may drive this agent. Defaults to the safe `creator`. */
  accessPolicy?: AgentAccessPolicy;
}): Promise<{ runtime: AgentRuntimeRecord; configPath: string }> {
  const supervisorRoot = input.supervisorRoot
    ? resolve(input.supervisorRoot)
    : defaultSupervisorRoot();
  const configPath = runtimeConfigPath(supervisorRoot, input.agentIdentity.publicKey);
  const configuredBaseUrl = input.monolithBaseUrl ?? DEFAULT_DAEMON_MONOLITH_BASE_URL;
  const baseUrl = new URL(configuredBaseUrl).origin;
  if (baseUrl !== configuredBaseUrl || !/^https?:\/\//.test(baseUrl)) {
    throw new Error('monolith base URL must be an HTTP or HTTPS origin');
  }
  if (!/^bde_[A-Za-z0-9_-]{43}$/.test(input.daemonExchangeToken)) {
    throw new Error('daemon exchange token is invalid');
  }
  try {
    const existing = await readRuntimeRecord(configPath);
    const transport = existing.transport;
    const sameRuntime =
      existing.communityId === input.workspaceId &&
      existing.pairedBy === input.pairedBy &&
      existing.agent.publicKey === input.agentIdentity.publicKey &&
      existing.body.publicKey === input.bodyIdentity.publicKey &&
      transport?.kind === 'monolith' &&
      transport.baseUrl === baseUrl &&
      ('daemonToken' in transport || transport.exchangeToken === input.daemonExchangeToken);
    if (!sameRuntime) {
      throw new Error(
        `agent identity ${input.agentIdentity.publicKey} already has another runtime`,
      );
    }
    return { runtime: existing, configPath };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const runtime: AgentRuntimeRecord = {
    version: 2,
    communityId: input.workspaceId,
    pairedBy: input.pairedBy,
    agent: input.agentIdentity,
    body: input.bodyIdentity,
    rooms: [],
    supervisorRoot,
    transport: { kind: 'monolith', baseUrl, exchangeToken: input.daemonExchangeToken },
    ...(input.llmEnvFile ? { llmEnvFile: input.llmEnvFile } : {}),
    accessPolicy: input.accessPolicy ?? DEFAULT_ACCESS_POLICY,
    agentBinary: input.agentBinary,
    agentKind: input.agentKind,
    agentCommand: input.agentCommand,
    agentArgs: [...input.agentArgs],
    ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
    mcpBinary: input.mcpBinary,
  };
  await writeRuntimeRecord(runtime);
  return { runtime, configPath };
}

/** A paired agent is its runtime record. A directory without one is residue
 * (retirement keeps Squire-owned ancestors), never an agent to host or list. */
async function runtimePaths(root: string): Promise<string[]> {
  const agents = resolve(root, 'beeline', 'agents');
  const entries = await readdir(agents, { withFileTypes: true }).catch(() => []);
  const paths = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => resolve(agents, entry.name, 'runtime.json'));
  const present = await Promise.all(
    paths.map((path) =>
      stat(path).then(
        () => true,
        (error: NodeJS.ErrnoException) => error.code !== 'ENOENT',
      ),
    ),
  );
  return paths.filter((_, index) => present[index]);
}

export async function findAgentRuntimeConfigPaths(
  env: NodeJS.ProcessEnv = process.env,
  _cwd = process.cwd(),
): Promise<string[]> {
  return runtimePaths(defaultSupervisorRoot(env));
}

export async function findRuntimeConfigPaths(
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  return findAgentRuntimeConfigPaths(env, cwd);
}

export async function selectRuntimeConfigPaths(options: {
  cwd: string;
  all: boolean;
  requestedPubkey?: string;
  findHostRuntimes: (cwd: string) => Promise<string[]>;
  findRepositoryRuntimes: (cwd: string) => Promise<string[]>;
  noRuntimeMessage: (hostScope: boolean) => string;
  multipleRuntimeMessage: string;
}): Promise<{ paths: string[]; hostScope: boolean }> {
  const hostScope = true;
  const configs = await options.findHostRuntimes(options.cwd);
  const requestedPubkey = options.requestedPubkey;
  const paths = requestedPubkey
    ? configs.filter((path) => dirname(path).endsWith(requestedPubkey))
    : [...new Set(configs)];
  if (!paths.length) throw new Error(options.noRuntimeMessage(hostScope));
  if (options.requestedPubkey && paths.length > 1) throw new Error(options.multipleRuntimeMessage);
  return { paths, hostScope };
}

export function daemonPidPath(configPath: string): string {
  return resolve(dirname(configPath), 'daemon.pid');
}

export function daemonBirthPath(configPath: string): string {
  return resolve(dirname(configPath), 'daemon.birth');
}

/** Linux process start ticks; callers needing cross-boot identity must add the boot id. */
export function processBirthIdentity(pid: number): string | undefined {
  try {
    const statText = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = statText.lastIndexOf(')');
    return close < 0 ? undefined : statText.slice(close + 2).split(' ')[19];
  } catch {
    return undefined;
  }
}

/** Start ticks can repeat after reboot on a persistent filesystem. */
function runtimeOwnerIdentity(pid: number): string | undefined {
  try {
    const birth = processBirthIdentity(pid);
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return birth && boot ? `${boot}:${birth}` : undefined;
  } catch {
    return undefined;
  }
}

export async function writeDaemonPidRecord(configPath: string, pid: number): Promise<void> {
  const directory = dirname(configPath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(daemonPidPath(configPath), `${pid}\n`, { mode: 0o600 });
  const birth = runtimeOwnerIdentity(pid);
  if (birth) await writeFile(daemonBirthPath(configPath), `${birth}\n`, { mode: 0o600 });
}

export async function clearDaemonPidRecordIfPid(configPath: string, pid: number): Promise<void> {
  const recorded = Number(
    (await readFile(daemonPidPath(configPath), 'utf8').catch(() => '')).trim().split(/\s+/)[0],
  );
  if (recorded !== pid) return;
  await unlink(daemonPidPath(configPath)).catch(() => undefined);
  await unlink(daemonBirthPath(configPath)).catch(() => undefined);
}

async function reclaimStaleDaemonRecord(configPath: string): Promise<void> {
  await unlink(daemonPidPath(configPath)).catch(() => undefined);
  await unlink(daemonBirthPath(configPath)).catch(() => undefined);
}

/** The machine helper hosts every runtime; `daemon --config` hosts exactly one. */
async function daemonIsThisRuntime(pid: number, configPath: string): Promise<boolean> {
  try {
    const argv = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0').filter(Boolean);
    if (isMachineHelperArgv(argv)) return true;
    const flag = argv.lastIndexOf('--config');
    return (
      flag > 0 && argv[flag - 1] === 'daemon' && resolve(argv[flag + 1]!) === resolve(configPath)
    );
  } catch {
    try {
      const { stdout } = await runOwnedFile('ps', ['-p', String(pid), '-o', 'command=']);
      return (
        stdout.includes(' daemon ') &&
        (stdout.includes(' --machine') || stdout.includes(resolve(configPath)))
      );
    } catch {
      return false;
    }
  }
}

function isMachineHelperArgv(argv: readonly string[]): boolean {
  const flag = argv.lastIndexOf('--machine');
  return flag > 0 && argv[flag - 1] === 'daemon';
}

/** Where the one machine helper keeps its pid and its per-agent status. */
export function helperStateDirectory(supervisorRoot: string): string {
  return resolve(supervisorRoot, 'beeline', 'helper');
}

export function helperPidPath(supervisorRoot: string): string {
  return resolve(helperStateDirectory(supervisorRoot), 'helper.pid');
}

function helperBirthPath(supervisorRoot: string): string {
  return resolve(helperStateDirectory(supervisorRoot), 'helper.birth');
}

export async function writeHelperPidRecord(supervisorRoot: string, pid: number): Promise<void> {
  await mkdir(helperStateDirectory(supervisorRoot), { recursive: true, mode: 0o700 });
  await writeFile(helperPidPath(supervisorRoot), `${pid}\n`, { mode: 0o600 });
  const birth = processBirthIdentity(pid);
  if (birth) await writeFile(helperBirthPath(supervisorRoot), `${birth}\n`, { mode: 0o600 });
}

export async function clearHelperPidRecordIfPid(
  supervisorRoot: string,
  pid: number,
): Promise<void> {
  const recorded = Number(
    (await readFile(helperPidPath(supervisorRoot), 'utf8').catch(() => '')).trim(),
  );
  if (recorded !== pid) return;
  await unlink(helperPidPath(supervisorRoot)).catch(() => undefined);
  await unlink(helperBirthPath(supervisorRoot)).catch(() => undefined);
}

/** The live machine helper's pid, or null; a recycled pid is never mistaken for it. */
export async function runningHelperPid(supervisorRoot: string): Promise<number | null> {
  const pid = Number(
    (await readFile(helperPidPath(supervisorRoot), 'utf8').catch(() => '')).trim(),
  );
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
  } catch {
    return null;
  }
  const recordedBirth = (
    await readFile(helperBirthPath(supervisorRoot), 'utf8').catch(() => '')
  ).trim();
  const liveBirth = processBirthIdentity(pid);
  if (recordedBirth && liveBirth) return recordedBirth === liveBirth ? pid : null;
  try {
    const { stdout } = await runOwnedFile('ps', ['-p', String(pid), '-o', 'command=']);
    return stdout.includes(' daemon ') && stdout.includes(' --machine') ? pid : null;
  } catch {
    return null;
  }
}

/** `beeline stop` leaves this marker; the machine helper does not host a stopped agent. */
export function agentStoppedPath(configPath: string): string {
  return resolve(dirname(configPath), 'stopped');
}

export async function isAgentStopped(configPath: string): Promise<boolean> {
  return stat(agentStoppedPath(configPath)).then(
    () => true,
    () => false,
  );
}

export async function setAgentStopped(configPath: string, stopped: boolean): Promise<void> {
  if (stopped)
    await writeFile(agentStoppedPath(configPath), `${new Date().toISOString()}\n`, { mode: 0o600 });
  else await unlink(agentStoppedPath(configPath)).catch(() => undefined);
}

/**
 * Live daemon pid for this runtime, or null. A gone pid and a recycled pid
 * (birth mismatch, or a live process that is not this daemon) both reclaim
 * the stale record instead of looking "already running".
 */
export async function runtimeDaemonPid(configPath: string): Promise<number | null> {
  try {
    const raw = (await readFile(daemonPidPath(configPath), 'utf8')).trim();
    const pid = Number(raw.split(/\s+/)[0]);
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      await reclaimStaleDaemonRecord(configPath);
      return null;
    }
    try {
      process.kill(pid, 0);
    } catch {
      await reclaimStaleDaemonRecord(configPath);
      return null;
    }
    const recordedBirth = (
      await readFile(daemonBirthPath(configPath), 'utf8').catch(() => '')
    ).trim();
    const liveBirth = runtimeOwnerIdentity(pid);
    // Legacy records contain only ticks since boot. They cannot prove identity
    // across reboots, so require command-line ownership for their migration.
    const legacyBirth = recordedBirth && !recordedBirth.includes(':');
    const comparableBirth = legacyBirth ? processBirthIdentity(pid) : liveBirth;
    if (recordedBirth && comparableBirth && recordedBirth !== comparableBirth) {
      await reclaimStaleDaemonRecord(configPath);
      return null;
    }
    if (await daemonIsThisRuntime(pid, configPath)) return pid;
    if (!legacyBirth && recordedBirth && liveBirth && recordedBirth === liveBirth) return pid;
    await reclaimStaleDaemonRecord(configPath);
    return null;
  } catch {
    return null;
  }
}

/** Update only generated prompts in this helper agent's own saved Pi homes. */
export async function retireStoredPiProfileLabels(runtimeDir: string): Promise<void> {
  for await (const relative of glob('rooms/*/{agent-home,scratch/agent-home}/pi/SYSTEM.md', { cwd: runtimeDir })) {
    const file = resolve(runtimeDir, relative);
    if (await realpath(file) !== file || !(await stat(file)).isFile()) continue;
    const source = await readFile(file, 'utf8');
    const label = /^You are .+ in Beeline\. Stay .+ in every reply, including when a tool or permission blocks you\.\r?\n?/m;
    if (label.test(source)) await writePrivateFileAtomically(file, source.replace(label, '').replace(/^Soul \([^\r\n]+\): /m, 'Soul: '));
  }
}
