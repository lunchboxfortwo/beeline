import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import {
  assertRealContainedDirectory,
  copySafeSkillTree,
  writeIsolatedHarnessFile,
} from './agent-home-plan-managed-skills.js';
import { provisionPiCustomModelConfig } from './agent-home-provision-agent-skills-and-mcp.js';
import { PI_CUSTOM_MODEL_CONFIG, type RoomAgentHomeInput } from './agent-home.js';
import { PI_MCP_BRIDGE_FILENAME } from './pi-mcp-bridge.js';

const GRUNT_PI_COMPACTION_OVERRIDE = {
  reserveTokens: 6144,
  keepRecentTokens: 12000,
} as const;

const PI_USER_EXTENSION_MANIFEST = 'beeline-user-extensions.json';
const GRUNT_MANAGED_EXTENSION_NAME = 'grunt-session.js';
const GRUNT_MANAGED_EXTENSION_HEADER = '// Managed by Grunt:';

const beelinePiExtensionNames = () =>
  new Set([PI_MCP_BRIDGE_FILENAME, 'beeline-owned-model.js', 'beeline-turn-budget.js']);

function isGruntPiModel(model: string | undefined): boolean {
  const trimmed = model?.trim().toLowerCase();
  return trimmed === 'grunt' || Boolean(trimmed?.startsWith('grunt/'));
}

/**
 * Let ordinary Pi providers retry a model request that fails with a temporary
 * error (a dropped stream, a 5xx, overload) at most twice. Grunt already
 * handles failover and retries in its router, so client-side Pi retries are
 * disabled when the room selects a Grunt model.
 */
export function piRetrySettings(options?: { model?: string }) {
  if (isGruntPiModel(options?.model)) {
    return { retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } } } as const;
  }
  return { retry: { enabled: true, maxRetries: 2, provider: { maxRetries: 2 } } } as const;
}

/** Generated isolated Pi `settings.json` for a room or thread. */
export function piRoomSettings(options?: { model?: string }) {
  return {
    httpIdleTimeoutMs: 300_000,
    ...piRetrySettings(options),
    compaction: {
      modelOverrides: {
        'grunt/grunt': { ...GRUNT_PI_COMPACTION_OVERRIDE },
      },
    },
  };
}

export async function provisionPiSettings(root: string, selectedModel?: string): Promise<void> {
  await writeIsolatedHarnessFile(
    resolve(root, 'pi', 'settings.json'),
    `${JSON.stringify(piRoomSettings({ model: selectedModel }), null, 2)}\n`,
  );
}

function plainEntryName(name: unknown): name is string {
  return typeof name === 'string' && name !== '' && name !== '.' && name !== '..' && basename(name) === name;
}

async function readCopiedPiExtensions(path: string): Promise<string[]> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return Array.isArray(parsed) ? parsed.filter(plainEntryName) : [];
  } catch {
    return [];
  }
}

async function isManagedGruntExtensionFile(path: string): Promise<boolean> {
  const stats = await lstat(path).catch(() => undefined);
  if (!stats || !stats.isFile() || stats.isSymbolicLink()) return false;
  const body = await readFile(path, 'utf8').catch(() => '');
  return body.startsWith(GRUNT_MANAGED_EXTENSION_HEADER);
}

/**
 * Copy the user's own Pi extensions (~/.pi/agent/extensions) into the isolated
 * Pi home so their tools load in Beeline chats. Beeline's own extension files
 * win on a name clash, and so does any custom extension already in the room
 * that this provisioner did not copy; an unmanifested Grunt-managed
 * `grunt-session.js` is replaced so operator updates always propagate.
 */
async function provisionPiUserExtensions(
  root: string,
  operatorHome: string,
  failClosed: boolean,
): Promise<void> {
  const source = resolve(operatorHome, '.pi', 'agent', 'extensions');
  const target = resolve(root, 'pi', 'extensions');
  const manifest = resolve(root, 'pi', PI_USER_EXTENSION_MANIFEST);
  try {
    await mkdir(target, { recursive: true, mode: 0o700 });
    await assertRealContainedDirectory(target, root);
    for (const name of await readCopiedPiExtensions(manifest))
      await rm(resolve(target, name), { recursive: true, force: true });
    const sourceStats = await lstat(source).catch(() => undefined);
    const entries =
      sourceStats?.isDirectory() && !sourceStats.isSymbolicLink()
        ? await readdir(source, { withFileTypes: true })
        : [];
    const roomLocal = new Set(await readdir(target));
    if (
      roomLocal.has(GRUNT_MANAGED_EXTENSION_NAME) &&
      entries.some((entry) => entry.name === GRUNT_MANAGED_EXTENSION_NAME && entry.isFile()) &&
      (await isManagedGruntExtensionFile(resolve(target, GRUNT_MANAGED_EXTENSION_NAME)))
    ) {
      roomLocal.delete(GRUNT_MANAGED_EXTENSION_NAME);
    }
    const reserved = beelinePiExtensionNames();
    const candidates = entries.filter(
      (entry) =>
        (entry.isFile() || entry.isDirectory()) &&
        !entry.name.startsWith('.') &&
        !reserved.has(entry.name) &&
        !roomLocal.has(entry.name),
    );
    await writeIsolatedHarnessFile(
      manifest,
      `${JSON.stringify(candidates.map((entry) => entry.name))}\n`,
    );
    const failures: unknown[] = [];
    for (const entry of candidates) {
      const from = resolve(source, entry.name);
      const to = resolve(target, entry.name);
      try {
        if (entry.isFile()) await writeIsolatedHarnessFile(to, await readFile(from, 'utf8'));
        else await copySafeSkillTree(from, to, from);
      } catch (error) {
        await rm(to, { recursive: true, force: true });
        failures.push(error);
        console.warn(`[body] pi user extension ${entry.name} was not copied:`, error);
      }
    }
    if (failures.length && failClosed) throw failures[0];
  } catch (error) {
    if (failClosed) throw error;
    console.warn('[body] pi user extension provisioning failed:', error);
  }
}

/** Provision Pi startup files (`models.json`, `settings.json`, and user `extensions/`). */
export async function provisionPiRuntimeFiles(input: {
  root: string;
  operatorHome: string;
  failClosed?: boolean;
  selectedModel?: string;
  openRouterRouting?: RoomAgentHomeInput['openRouterRouting'];
  cliProxy?: RoomAgentHomeInput['cliProxy'];
  agentEnv?: Record<string, string>;
}): Promise<void> {
  await provisionPiCustomModelConfig(
    input.root,
    input.operatorHome,
    input.failClosed ?? true,
    input.openRouterRouting,
    input.cliProxy,
    input.agentEnv ?? {},
    true,
  );
  await provisionPiSettings(input.root, input.selectedModel);
  await provisionPiUserExtensions(input.root, input.operatorHome, false);
}

/** Deterministic SHA-256 digest of provisioned Pi startup files (`models.json`, `settings.json`, `extensions/`). */
export function digestPiProvisionedStateSync(root: string): string {
  const hash = createHash('sha256');
  const piDir = resolve(root, 'pi');
  const hashFile = (label: string, path: string) => {
    let stats;
    try {
      stats = lstatSync(path);
    } catch {
      hash.update(`missing:${label}\0`);
      return;
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
      hash.update(`other:${label}\0`);
      return;
    }
    const bytes = readFileSync(path);
    hash.update(`file:${label}:${bytes.length}\0`).update(bytes).update('\0');
  };
  hashFile('models.json', resolve(piDir, PI_CUSTOM_MODEL_CONFIG.target));
  hashFile('settings.json', resolve(piDir, 'settings.json'));
  const walk = (dir: string, prefix: string) => {
    let stats;
    try {
      stats = lstatSync(dir);
    } catch {
      return;
    }
    if (!stats.isDirectory() || stats.isSymbolicLink()) return;
    for (const name of readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      const full = resolve(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      let entryStats;
      try {
        entryStats = lstatSync(full);
      } catch {
        continue;
      }
      if (entryStats.isSymbolicLink()) {
        hash.update(`other:extensions/${rel}\0`);
      } else if (entryStats.isDirectory()) {
        hash.update(`dir:extensions/${rel}\0`);
        walk(full, rel);
      } else if (entryStats.isFile()) {
        const bytes = readFileSync(full);
        hash.update(`file:extensions/${rel}:${bytes.length}\0`).update(bytes).update('\0');
      }
    }
  };
  walk(resolve(piDir, 'extensions'), '');
  return hash.digest('hex');
}
