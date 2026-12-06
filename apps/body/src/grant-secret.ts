import { COMMAND_SECRET_NAME } from '@beeline/api-contract/agent-grants';
import type { DaemonOperationMap } from '@beeline/api-contract/daemon';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { withKernelLockWhenFree } from './kernel-lock.js';
import {
  PROVIDER_KEY_ENV_VARS,
  providerKeyStorePath,
  readProviderKeyStore,
  type ProviderKeyProvider,
} from './provider-key-store.js';
import { sessionToolRequest } from './session-tool-connection.js';

/** Secret grants and operator secret store: storage, presence checks, and live grant matching. */

type LiveGrant = DaemonOperationMap['listAgentGrants']['output']['grants'][number];

const MAX_REQUESTED_SECRETS = 8;

export type SecretResolver = (name: string) => Promise<string | undefined>;

export function validateSecretName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || !COMMAND_SECRET_NAME.test(name)) {
    throw new Error('name must be one UPPER_CASE secret name (A-Z, 0-9, underscore, max 64 chars)');
  }
  return name;
}

export function validateSecretValue(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('value must be a non-empty string');
  if (value.length > 8192) throw new Error('value is too long: secrets are capped at 8192 characters');
  return value;
}

/** The saved-secrets file beside the operator key store: `{ NAME: value }`. */
function operatorSecretsPath(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(dirname(providerKeyStorePath(env)), 'secrets.json');
}

/** The store's current `{ NAME: value }` map, never the file's history. */
async function readOperatorSecrets(env: NodeJS.ProcessEnv = process.env): Promise<Record<string, string>> {
  const raw = await readFile(operatorSecretsPath(env), 'utf8').catch(() => undefined);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0,
      ),
    );
  } catch {
    return {};
  }
}

const joinDirSafe = (dir: string, name: string) =>
  /^[A-Za-z0-9:._-]+$/.test(name) ? `${dir}/${name}` : dir;

const operatorSecretsLockRefused = (lockDir: string) =>
  new Error(
    `operator secret store is locked by another Beeline process at ${lockDir}; if no Beeline process is running, remove that directory`,
  );

/**
 * Remove a marker whose owner is demonstrably gone: its `<pid>:<token>` names a
 * pid that is no longer alive. A live, empty or unreadable marker is never
 * taken over, however old.
 */
async function removeDeadOperatorSecretsLock(lockDir: string): Promise<boolean> {
  const entries = await readdir(lockDir).catch(() => undefined);
  const owner = entries?.find((entry) => !entry.endsWith('/'));
  const pid = Number(owner?.split(':')[0]);
  if (!owner || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false;
  }
  await rm(joinDirSafe(lockDir, owner), { force: true });
  return rmdir(lockDir).then(() => true, () => false);
}

/** Take the `secrets.json.lock` marker older releases exclude each other with. */
async function takeOperatorSecretsMarker(lockDir: string, owner: string): Promise<void> {
  try {
    await mkdir(lockDir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (!(await removeDeadOperatorSecretsLock(lockDir))) throw operatorSecretsLockRefused(lockDir);
    try {
      await mkdir(lockDir, { mode: 0o700 });
    } catch (again) {
      if ((again as NodeJS.ErrnoException).code === 'EEXIST') throw operatorSecretsLockRefused(lockDir);
      throw again;
    }
  }
  try {
    await writeFile(`${lockDir}/${owner}`, `${process.pid}\n`, { mode: 0o600 });
  } catch (error) {
    await rmdir(lockDir).catch(() => {});
    throw error;
  }
}

/**
 * Store one operator secret by name so a command grant's `--with NAME` resolves
 * at run time. Written to secrets.json beside the operator key store, mode
 * 0600, value never echoed.
 */
export async function storeOperatorSecret(
  name: string,
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const path = operatorSecretsPath(env);
  const lockDir = `${path}.lock`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await withKernelLockWhenFree(
    `beeline-operator-secrets:${resolve(path)}`,
    async () => {
      const owner = `${process.pid}:${randomUUID()}`;
      await takeOperatorSecretsMarker(lockDir, owner);
      try {
        const store = { ...(await readOperatorSecrets(env)), [name]: value };
        const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
        await writeFile(tmp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
        await rename(tmp, path);
        await chmod(path, 0o600);
      } finally {
        await rm(joinDirSafe(lockDir, owner), { force: true }).catch(() => {});
        await rmdir(lockDir).catch(() => {});
      }
    },
    { step: 'operator secret store' },
  );
}

/**
 * Resolve one named secret from the operator key store, then the daemon
 * environment, never echoing it.
 */
export function operatorSecretResolver(env: NodeJS.ProcessEnv = process.env): SecretResolver {
  const providerByEnvVar = new Map(
    (Object.entries(PROVIDER_KEY_ENV_VARS) as [ProviderKeyProvider, string][]).map(
      ([provider, envVar]) => [envVar, provider],
    ),
  );
  return async (name) => {
    const provider = providerByEnvVar.get(name);
    if (provider) {
      const saved = (await readProviderKeyStore(env))[provider];
      if (saved) return saved;
    }
    const saved = (await readOperatorSecrets(env))[name];
    return saved || env[name]?.trim() || undefined;
  };
}

export function secretPresenceChecker(deps: {
  hasSecret?: (name: string) => Promise<boolean>;
  resolveSecret?: SecretResolver;
}): (name: string) => Promise<boolean> {
  return deps.hasSecret ?? (async (name) => Boolean(await (deps.resolveSecret ?? operatorSecretResolver(process.env))(name)));
}

/**
 * Secret access for agent MCP tools: bridged sessions talk to the daemon's
 * GrantRunnerServer over loopback so writes hit the real operator key store and
 * presence checks never return secret values into the sandbox.
 */
export function agentSecretAccess(roomId: string, env: NodeJS.ProcessEnv = process.env) {
  if (!env.BEELINE_GRANT_RUNNER_FILE && !env.BEELINE_GRANT_RUNNER_URL) {
    return {
      resolveSecret: operatorSecretResolver(env),
      storeSecret: (name: string, value: string) => storeOperatorSecret(name, value, env),
    };
  }
  const send = (body: Record<string, unknown>) => sessionToolRequest('/secrets', { roomId, ...body });
  return {
    hasSecret: async (name: string) =>
      ((await send({ action: 'has', name })) as { present?: unknown }).present === true,
    storeSecret: async (name: string, value: string) => {
      await send({ action: 'store', name, value });
    },
  };
}

/** The `secrets` a run_granted_command call asks for: distinct UPPER_CASE names. */
export function validateRequestedSecrets(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_REQUESTED_SECRETS)
    throw new Error(`secrets must be an array of at most ${MAX_REQUESTED_SECRETS} names`);
  const names = value.map((name) => {
    if (typeof name !== 'string' || !COMMAND_SECRET_NAME.test(name))
      throw new Error('secrets must be UPPER_CASE names such as FLY_TOKEN');
    return name;
  });
  if (new Set(names).size !== names.length) throw new Error('secrets must not repeat a name');
  return names;
}

/** A live, unexpired secret grant for exactly this name in this workspace. */
export function liveSecretGrant(
  grants: readonly LiveGrant[],
  workspaceId: string,
  name: string,
): LiveGrant | undefined {
  return grants.find(
    (grant) =>
      grant.kind === 'secret' &&
      grant.workspaceId === workspaceId &&
      grant.target.trim() === name &&
      (grant.status === 'approved' || grant.status === 'once') &&
      !(grant.expiresAt && grant.expiresAt <= Date.now() / 1000),
  );
}

/** The live grant for each requested secret, or a refusal naming the first one missing. */
export function requireSecretGrants(
  grants: readonly LiveGrant[],
  workspaceId: string,
  names: readonly string[],
): LiveGrant[] {
  return names.map((name) => {
    const found = liveSecretGrant(grants, workspaceId, name);
    if (!found)
      throw new Error(
        `no approved secret grant for ${name} in this session; ask with request_grant kind=secret target=${name}, or name it in the command grant with --with ${name}.`,
      );
    return found;
  });
}
