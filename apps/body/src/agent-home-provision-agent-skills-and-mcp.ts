import { piRoomSettings } from './pi-retry-settings.js';
/**
 * Per-room-instance harness state directories.
 *
 * Beeline isolates every Room and corner at its own layer — separate `Body`,
 * durable inbox, relay socket, presence record, ACP session and worktree — but
 * the ACP *child processes* all shared one `$HOME`, so an external harness
 * (`claude`, `codex`, `pi`, …) that keeps per-project state under its own home
 * directory could still remember another Room. That is below Beeline's
 * per-channel isolation and is the one plausible mechanism for real cross-room
 * context bleed.
 *
 * Room harnesses receive a Beeline-owned `$HOME` as well as their harness
 * state roots, without inheriting `$HOME/.agents`, plugins, configuration, or
 * personal memory. Credential isolation follows `agent-home.ts` and
 * `cliproxy.ts`. Pi's credential-bearing custom
 * provider catalog is copied as a private ordinary file into only its config
 * directory and regenerated on activation; operator UI/default settings stay
 * isolated.
 *
 * Skill startup and optional preparation follow `docs/agent-body.md`.
 * Ordinary operator MCP server
 * declarations are COPIED into the harness home so every Room/corner session
 * has the tools the host offers — without them a harness boots with a login but
 * nothing to advertise over ACP. Codex-acp
 * MERGES session MCP servers into `$CODEX_HOME/config.toml`, so a symlink
 * there would let a session write into the operator's real config. Only MCP
 * declarations pass through: model/sandbox/approval settings stay out because
 * they fight the daemon's own agent-mode flags. Codex's native web search is
 * enabled explicitly (`[features] standalone_web_search`); Claude Code gets a
 * generated `settings.json` allowing its native `WebSearch` tool. Pi's
 * harness MCP inventory is `$PI_CODING_AGENT_DIR/mcp.json` (operator
 * `~/.pi/agent/mcp.json`); local servers are copied and granted host routes
 * are rewritten there like Claude's `.claude.json`. The Pi installer chooses
 * that native inventory only when the executable proves it can load it;
 * otherwise `pi-mcp-bridge.ts` republishes the filtered stdio inventory.
 * Isolated homes exclude operator `settings.json`; Pi receives generated
 * stream-liveness settings. This does NOT touch the #376
 * credential armor: masked stores (`~/.ssh`, `~/.netrc`, `~/.config/gh`,
 * `~/.config/trusty-squire`, `~/.git-credentials`) are never linked. Imported
 * MCP declarations are classified `local` (copied as-is) or `host` (rewritten
 * into a route only after an owner grant; otherwise kept out). Squire is
 * code-owned as host.
 *
 * Pi uses `PI_CODING_AGENT_DIR` and the isolated `$HOME`, preventing its
 * otherwise-implicit reads from the operator's `~/.pi` and `~/.agents` trees.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  AGENT_BEHAVIORS,
  IMPORTED_MCP_KINDS,
  agentBehavior,
  type AgentKind,
} from './agent-command.js';
import {
  assertRealContainedDirectory,
  copySafeSkillTree,
  materializedSkillManifest,
  planManagedSkills,
  resolveSharedSkillSources,
  writeIsolatedHarnessFile,
} from './agent-home-plan-managed-skills.js';
import {
  AgentHomeSecurityError,
  AgentSkillDir,
  CODEX_ROOM_AGENT_LOCKDOWN_TOML,
  CODEX_ROOM_WEB_SEARCH_TOML,
  HARNESS_MCP_CONFIGS,
  PI_CUSTOM_MODEL_CONFIG,
  PI_MCP_CONFIG,
  RoomAgentHomeInput,
} from './agent-home.js';
import { BEELINE_ONBOARDING_SKILL_NAME, beelineManagedSkills } from './beeline-skill.js';
import { piCliProxyProviders } from './cliproxy.js';
import { PI_MCP_BRIDGE_FILENAME } from './pi-mcp-bridge.js';
import { CODEGRAPH_MCP_SERVER_NAME } from './codegraph.js';
import { DRAW_AVATAR_SKILL_NAME, drawAvatarSkillMarkdown } from './draw-avatar-skill.js';
import {
  grantedSquireHostRoute,
  mergeGooseHostRoutes,
  mergeJsonHostRoutes,
  mergeTomlHostRoutes,
  rewriteGrantedHostRoutes,
} from './host-mcp-route.js';
import { classifyImportedMcpServer } from './mcp-route-class.js';
import {
  NATIVE_SHELL_OUTPUT_SCRIPT,
  nativeShellHookCommand,
  nativeShellHookConfig,
} from './native-shell-output.js';
import {
  OPENROUTER_MAX_OUTPUT_TOKENS,
  resolveOpenRouterRouting,
  withOpenRouterModelRouting,
  type OpenRouterRoutingDecision,
} from './openrouter-routing.js';
import { ROOM_MOUNTED_MCP_SERVERS } from './read-only-policy.js';
import { ensureSquireHostDir } from './squire-host.js';
import { extractTomlSections, tomlChildTableNames } from './toml-section.js';

// These identities belong to the bundled wires even in sessions that omit one.
const RESERVED_MCP_NAMES = new Set<string>([...ROOM_MOUNTED_MCP_SERVERS, CODEGRAPH_MCP_SERVER_NAME]);

const chatOnlySkills = new Set<string>([DRAW_AVATAR_SKILL_NAME, BEELINE_ONBOARDING_SKILL_NAME]);

function releaseSkills(skillReleaseId: string, isReviewer: boolean, isCorner: boolean) {
  return [
    { name: DRAW_AVATAR_SKILL_NAME, content: drawAvatarSkillMarkdown(skillReleaseId) },
    ...beelineManagedSkills(skillReleaseId, { isReviewer }),
  ].filter(skill => !isCorner || !chatOnlySkills.has(skill.name));
}

export async function provisionAgentSkills(
  root: string,
  skillReleaseId: string,
  skillDir: AgentSkillDir,
  isReviewer: boolean,
  isCorner: boolean,
): Promise<void> {
  const parent = resolve(root, skillDir);
  await assertRealContainedDirectory(parent, root);
  const target = resolve(parent, 'skills');
  const existing = await lstat(target).catch(() => undefined);
  if (existing && !existing.isDirectory()) await rm(target, { force: true });
  await mkdir(target, { recursive: true, mode: 0o700 });
  await assertRealContainedDirectory(target, parent);
  if (isCorner) {
    for (const name of chatOnlySkills) await rm(resolve(target, name), { recursive: true, force: true });
  }
  for (const skill of releaseSkills(skillReleaseId, isReviewer, isCorner)) {
    const entry = resolve(target, skill.name);
    await rm(entry, { recursive: true, force: true });
    await mkdir(entry, { mode: 0o700 });
    await writeIsolatedHarnessFile(resolve(entry, 'SKILL.md'), skill.content);
  }
}

/**
 * Optional skill and MCP preparation follows `docs/agent-body.md`.
 * Operator skill trees and MCP declarations must remain private ordinary
 * copies so harness writes cannot mutate the operator's originals.
 */
export async function provisionAgentSkillsAndMcp(
  root: string,
  operatorHome: string,
  skillReleaseId: string,
  failClosed: boolean,
  sharedSkills: string[],
  skillDir: AgentSkillDir,
  openRouterRouting: RoomAgentHomeInput['openRouterRouting'],
  isReviewer: boolean,
  grantedHostRoutes: readonly string[],
  extraHostRoutes: Record<string, Record<string, unknown>>,
  agentKind: AgentKind | undefined,
  resourceAuthFile?: string,
  squireScope?: RoomAgentHomeInput['squireScope'],
  cliProxy?: RoomAgentHomeInput['cliProxy'],
  agentEnv: Record<string, string> = {},
  selectedModel?: string,
): Promise<void> {
  const shared = await resolveSharedSkillSources(operatorHome, sharedSkills);
  await provisionManagedSkillsDir(
    resolve(root, skillDir, 'skills'),
    releaseSkills(skillReleaseId, isReviewer, agentEnv.BEELINE_THREAD_SKILLS === '1'),
    shared,
    sharedSkills.length === 0,
  );

  for (const config of HARNESS_MCP_CONFIGS) {
    try {
      const source = resolve(operatorHome, config.toml);
      const target = resolve(root, config.dir, 'config.toml');
      const mcpSection = existsSync(source)
        ? localHarnessMcpToml(readFileSync(source, 'utf8'))
        : undefined;
      // A Codex Room needs this config even when the operator shares no MCP
      // servers: Codex otherwise enables internal collaboration by default.
      const section = config.roomDefaults
        ? [CODEX_ROOM_AGENT_LOCKDOWN_TOML, CODEX_ROOM_WEB_SEARCH_TOML, mcpSection]
            .filter(Boolean)
            .join('\n')
        : mcpSection;
      // Regeneration is also deletion: if the operator removes the config or
      // its last MCP table, do not leave stale servers active in a Room. Codex
      // retains its required delegation lockdown without shared MCP config.
      if (!section) {
        await unlink(target).catch(() => undefined);
        continue;
      }
      await writeIsolatedHarnessFile(target, section);
    } catch (error) {
      if (failClosed) throw error;
      console.warn(`[body] operator MCP passthrough failed for ${config.dir}:`, error);
    }
  }

  try {
    const claudeJson = resolve(operatorHome, '.claude.json');
    const claudeTarget = resolve(root, 'claude', '.claude.json');
    const mcpServers = existsSync(claudeJson)
      ? readClaudeUserScopeMcpServers(claudeJson)
      : undefined;
    if (mcpServers && Object.keys(mcpServers).length > 0) {
      await writeIsolatedHarnessFile(claudeTarget, `${JSON.stringify({ mcpServers }, null, 2)}\n`);
    } else {
      await unlink(claudeTarget).catch(() => undefined);
    }
  } catch (error) {
    if (failClosed) throw error;
    console.warn('[body] operator MCP passthrough failed for claude:', error);
  }

  try {
    const piJson = resolve(operatorHome, PI_MCP_CONFIG.source);
    const piTarget = resolve(root, 'pi', PI_MCP_CONFIG.target);
    const mcpServers = existsSync(piJson)
      ? localMcpServers(recordValue(readJsonObject(piJson)?.mcpServers) ?? {})
      : undefined;
    if (mcpServers && Object.keys(mcpServers).length > 0) {
      await writeIsolatedHarnessFile(piTarget, `${JSON.stringify({ mcpServers }, null, 2)}\n`);
    } else {
      await unlink(piTarget).catch(() => undefined);
    }
  } catch (error) {
    if (failClosed) throw error;
    console.warn('[body] operator MCP passthrough failed for pi:', error);
  }

  // Native web reads for Claude Code: both discovery (`WebSearch`) and direct
  // URL retrieval (`WebFetch`) are permission-gated, so the generated isolated
  // settings allow them explicitly. Regenerated on every activation like every
  // other Beeline-owned file in the harness home. Filesystem and command tools
  // remain absent and continue through the Room's fail-closed permission path.
  try {
    const shellHook = resolve(root, 'claude', 'beeline-shell-output.cjs');
    if (process.platform !== 'win32')
      await writeIsolatedHarnessFile(shellHook, NATIVE_SHELL_OUTPUT_SCRIPT);
    const settings = {
      permissions: { allow: ['WebSearch', 'WebFetch'] },
      ...(process.platform !== 'win32'
        ? nativeShellHookConfig(nativeShellHookCommand(shellHook, 'claude'))
        : {}),
    };
    await writeIsolatedHarnessFile(
      resolve(root, 'claude', 'settings.json'),
      `${JSON.stringify(settings, null, 2)}\n`,
    );
  } catch (error) {
    if (failClosed) throw error;
    console.warn('[body] claude web-search settings provisioning failed:', error);
  }

  if (
    agentBehavior(agentKind).nativeShellHook?.config === 'hooks-file' &&
    process.platform !== 'win32'
  ) {
    const shellHook = resolve(root, 'cursor', 'beeline-shell-output.cjs');
    await writeIsolatedHarnessFile(shellHook, NATIVE_SHELL_OUTPUT_SCRIPT);
    const config = resolve(root, 'user', '.cursor');
    await mkdir(config, { recursive: true, mode: 0o700 });
    await assertRealContainedDirectory(config, root);
    await writeIsolatedHarnessFile(
      resolve(config, 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: {
          preToolUse: [
            { matcher: '^Shell$', command: nativeShellHookCommand(shellHook, 'cursor') },
          ],
        },
      }),
    );
  }

  await applyGrantedHostRoutes(
    root,
    operatorHome,
    grantedHostRoutes,
    agentKind,
    failClosed,
    resourceAuthFile,
    extraHostRoutes,
    squireScope,
  );
  await provisionPiCustomModelConfig(
    root,
    operatorHome,
    failClosed,
    openRouterRouting,
    cliProxy,
    agentEnv,
  );
  // Keep the transport deadline, compaction override for Grunt, and retry policy.
  // Generate isolated settings rather than inheriting operator retry defaults.
  if (appliesToHarness(agentKind, 'pi')) {
    await provisionPiSettings(root, selectedModel);
  }
}

async function provisionPiSettings(root: string, selectedModel?: string): Promise<void> {
  const settings = piRoomSettings({ model: selectedModel });
  await writeIsolatedHarnessFile(
    resolve(root, 'pi', 'settings.json'),
    `${JSON.stringify(settings, null, 2)}\n`,
  );
}

/**
 * Provision the Pi files that `pi-acp` reads at startup (`models.json`,
 * `settings.json`, and user `extensions/`). Shared by cold start and warm wake
 * refreshes so both paths produce identical on-disk state.
 */
export async function provisionPiRuntimeFiles(input: {
  root: string;
  operatorHome: string;
  failClosed?: boolean;
  selectedModel?: string;
  cliProxy?: RoomAgentHomeInput['cliProxy'];
  agentEnv?: Record<string, string>;
}): Promise<void> {
  await provisionPiCustomModelConfig(
    input.root,
    input.operatorHome,
    input.failClosed ?? true,
    undefined,
    input.cliProxy,
    input.agentEnv ?? {},
  );
  await provisionPiSettings(input.root, input.selectedModel);
  // Pi loads extensions when it starts, so they must be in place before ACP.
  await provisionPiUserExtensions(input.root, input.operatorHome, false);
}

/**
 * Deterministic SHA-256 digest of the provisioned Pi files that `pi-acp` loads
 * only at startup (`models.json`, `settings.json`, and `extensions/`).
 */
export async function digestPiProvisionedState(root: string): Promise<string> {
  const hash = createHash('sha256');
  const piDir = resolve(root, 'pi');
  const hashFile = async (label: string, path: string) => {
    const stats = await lstat(path).catch(() => undefined);
    if (!stats) {
      hash.update(`missing:${label}\0`);
      return;
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
      hash.update(`other:${label}\0`);
      return;
    }
    const bytes = await readFile(path);
    hash.update(`file:${label}:${bytes.length}\0`);
    hash.update(bytes);
    hash.update('\0');
  };
  await hashFile('models.json', resolve(piDir, PI_CUSTOM_MODEL_CONFIG.target));
  await hashFile('settings.json', resolve(piDir, 'settings.json'));

  const walk = async (dir: string, prefix: string) => {
    const stats = await lstat(dir).catch(() => undefined);
    if (!stats || !stats.isDirectory() || stats.isSymbolicLink()) return;
    const names = (await readdir(dir)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      const full = resolve(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const entryStats = await lstat(full).catch(() => undefined);
      if (!entryStats || entryStats.isSymbolicLink()) {
        hash.update(`other:extensions/${rel}\0`);
        continue;
      }
      if (entryStats.isDirectory()) {
        hash.update(`dir:extensions/${rel}\0`);
        await walk(full, rel);
      } else if (entryStats.isFile()) {
        const bytes = await readFile(full);
        hash.update(`file:extensions/${rel}:${bytes.length}\0`);
        hash.update(bytes);
        hash.update('\0');
      }
    }
  };
  await walk(resolve(piDir, 'extensions'), '');
  return hash.digest('hex');
}

/** Extension files Beeline writes itself; a user entry with one of these names is skipped. */
// A function, not a module-level set: pi-mcp-bridge imports this module back.
const beelinePiExtensionNames = () =>
  new Set([PI_MCP_BRIDGE_FILENAME, 'beeline-owned-model.js', 'beeline-turn-budget.js']);
/** Names this provisioner copied last time, kept outside the extensions folder. */
const PI_USER_EXTENSION_MANIFEST = 'beeline-user-extensions.json';
const GRUNT_MANAGED_EXTENSION_NAME = 'grunt-session.js';
const GRUNT_MANAGED_EXTENSION_HEADER = '// Managed by Grunt:';

async function isManagedGruntExtensionFile(path: string): Promise<boolean> {
  const stats = await lstat(path).catch(() => undefined);
  if (!stats || !stats.isFile() || stats.isSymbolicLink()) return false;
  const body = await readFile(path, 'utf8').catch(() => '');
  return body.startsWith(GRUNT_MANAGED_EXTENSION_HEADER);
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

/**
 * Copy the user's own Pi extensions (~/.pi/agent/extensions) into the isolated
 * Pi home so their tools load in Beeline chats. Beeline's own extension files
 * win on a name clash, and so does any extension already in the room that this
 * provisioner did not copy. Copies from an earlier activation are removed
 * first, so a deleted user extension stops loading.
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
    // An unmanifested Grunt-managed `grunt-session.js` in a room must still
    // receive operator updates instead of staying pinned as room-local forever.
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
    // Claim every name before copying, so a copy that fails or is cut short
    // is still pruned and retried on the next start instead of looking room-local.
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

export function appliesToHarness(selected: AgentKind | undefined, harness: AgentKind): boolean {
  return !selected || selected === harness;
}

export async function applyGrantedHostRoutes(
  root: string,
  operatorHome: string,
  granted: readonly string[],
  agentKind: AgentKind | undefined,
  failClosed: boolean,
  resourceAuthFile?: string,
  extraHostRoutes: Record<string, Record<string, unknown>> = {},
  squireScope?: RoomAgentHomeInput['squireScope'],
): Promise<void> {
  if (granted.length === 0) return;
  try {
    if (grantedSquireHostRoute(granted, hostImportedMcpDeclarations({ operatorHome, agentKind })))
      ensureSquireHostDir(operatorHome);
    const routesFor = (kind: AgentKind) =>
      rewriteGrantedHostRoutes(
        { ...hostImportedMcpDeclarations({ operatorHome, agentKind: kind }), ...extraHostRoutes },
        granted,
        operatorHome,
        resourceAuthFile,
        squireScope,
      );
    for (const config of HARNESS_MCP_CONFIGS) {
      if (!appliesToHarness(agentKind, config.dir)) continue;
      const routes = routesFor(config.dir);
      if (Object.keys(routes).length === 0) continue;
      const target = resolve(root, config.dir, 'config.toml');
      const existing = existsSync(target) ? readFileSync(target, 'utf8') : undefined;
      const merged = mergeTomlHostRoutes(existing, routes);
      if (merged) await writeIsolatedHarnessFile(target, merged);
    }
    if (appliesToHarness(agentKind, 'goose')) {
      const routes = routesFor('goose');
      if (Object.keys(routes).length > 0) {
        const gooseConfigDir = resolve(root, 'goose', 'config');
        await mkdir(gooseConfigDir, { recursive: true, mode: 0o700 });
        const target = resolve(gooseConfigDir, 'config.yaml');
        const existing = existsSync(target) ? readFileSync(target, 'utf8') : undefined;
        const merged = mergeGooseHostRoutes(existing, routes);
        if (merged) await writeIsolatedHarnessFile(target, merged);
      }
    }
    if (appliesToHarness(agentKind, 'claude')) {
      const routes = routesFor('claude');
      if (Object.keys(routes).length > 0) {
        const target = resolve(root, 'claude', '.claude.json');
        const parsed = existsSync(target) ? readJsonObject(target) : undefined;
        const merged = mergeJsonHostRoutes(recordValue(parsed?.mcpServers), routes);
        if (merged && Object.keys(merged).length > 0) {
          await writeIsolatedHarnessFile(
            target,
            `${JSON.stringify({ mcpServers: merged }, null, 2)}\n`,
          );
        }
      }
    }
    if (appliesToHarness(agentKind, 'pi')) {
      const routes = routesFor('pi');
      if (Object.keys(routes).length > 0) {
        const target = resolve(root, 'pi', PI_MCP_CONFIG.target);
        const parsed = existsSync(target) ? readJsonObject(target) : undefined;
        const merged = mergeJsonHostRoutes(recordValue(parsed?.mcpServers), routes);
        if (merged && Object.keys(merged).length > 0) {
          await writeIsolatedHarnessFile(
            target,
            `${JSON.stringify({ mcpServers: merged }, null, 2)}\n`,
          );
        }
      }
    }
  } catch (error) {
    if (failClosed) throw error;
    console.warn('[body] granted host MCP route passthrough failed:', error);
  }
}

async function provisionPiCustomModelConfig(
  root: string,
  operatorHome: string,
  failClosed: boolean,
  openRouterRouting: RoomAgentHomeInput['openRouterRouting'],
  cliProxy?: RoomAgentHomeInput['cliProxy'],
  agentEnv: Record<string, string> = {},
): Promise<void> {
  const source = resolve(operatorHome, PI_CUSTOM_MODEL_CONFIG.source);
  // Subscription providers this session holds no key for reach the proxy.
  const withProxy = async (value: unknown) => {
    const models = recordValue(value) ?? {};
    const providers = recordValue(models.providers) ?? {};
    const routed = await piCliProxyProviders(cliProxy, agentEnv, operatorHome, providers);
    return Object.keys(routed).length
      ? { ...models, providers: { ...providers, ...routed } }
      : value;
  };
  const target = resolve(root, 'pi', PI_CUSTOM_MODEL_CONFIG.target);
  // One decision per activation, one log line; never a failed activation.
  let decision: OpenRouterRoutingDecision | undefined;
  if (openRouterRouting) {
    decision = await resolveOpenRouterRouting(openRouterRouting);
    console.log(decision.line);
    openRouterRouting.onDecision?.(decision);
    // The answer probe never blocks an activation; its own line lands when the
    // probe does, and the pin it produces is read by the NEXT activation.
    void decision.refresh
      ?.then((next) => {
        if (next) console.log(next.line);
      })
      .catch(() => undefined);
  }
  const pin = decision
    ? {
        model: decision.model,
        routing: decision.routing,
        // The model's live input modalities ride with the routing pin: a
        // custom-model entry replaces pi's catalog record and defaults it to
        // text, which strips every image from the prompt (C87).
        ...(decision.input ? { input: decision.input } : {}),
        // The routed endpoints' window and output cap replace pi's catalog
        // values, which can ask for more output than the window leaves. With
        // no listing to read, the output cap alone still applies.
        limits: decision.limits ?? { maxTokens: OPENROUTER_MAX_OUTPUT_TOKENS },
      }
    : undefined;
  try {
    const sourceStats = await lstat(source).catch(() => undefined);
    if (!sourceStats) {
      await writeIsolatedHarnessFile(
        target,
        `${JSON.stringify(await withProxy(withOpenRouterModelRouting({}, pin)), null, 2)}\n`,
      );
      return;
    }
    if (!sourceStats.isFile() || sourceStats.isSymbolicLink() || sourceStats.nlink !== 1) {
      throw new AgentHomeSecurityError(
        `Pi custom model config is not an ordinary private source file: ${source}`,
      );
    }
    const resolvedSource = await realpath(source);
    if (resolvedSource !== source) {
      throw new AgentHomeSecurityError(`Pi custom model config resolves through a link: ${source}`);
    }
    const sourceValue = JSON.parse(readFileSync(resolvedSource, 'utf8')) as unknown;
    await writeIsolatedHarnessFile(
      target,
      `${JSON.stringify(await withProxy(withOpenRouterModelRouting(sourceValue, pin)), null, 2)}\n`,
    );
  } catch (error) {
    // Never retain a stale credential-bearing copy when its current source is
    // unsafe or unreadable. A governed activation may choose to fail closed;
    // ordinary Rooms continue without the custom provider and log the cause.
    await unlink(target).catch(() => undefined);
    if (failClosed) throw error;
    console.warn('[body] operator Pi custom model passthrough failed:', error);
  }
}

export function readClaudeUserScopeMcpServers(path: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const servers = recordValue(parsed.mcpServers);
    if (servers) return localMcpServers(servers);
  } catch {
    // Malformed operator config: skip rather than fail the Room.
  }
  return undefined;
}

export function localHarnessMcpToml(source: string): string | undefined {
  let servers: Record<string, unknown> | undefined;
  try {
    servers = recordValue(parseToml(source).mcp_servers);
  } catch {
    return undefined;
  }
  if (!servers) return undefined;
  const hostNames = hostMcpServerNames(servers);
  const childTables = tomlChildTableNames(source, ['mcp_servers']);
  if (hostNames.every((name) => childTables.includes(name))) {
    return extractTomlSections(source, ['mcp_servers'], hostNames);
  }
  const bareLocal = Object.fromEntries(
    Object.entries(servers).filter(
      ([name]) => !childTables.includes(name) && !hostNames.includes(name),
    ),
  );
  const sections = [
    Object.keys(bareLocal).length > 0 ? stringifyToml({ mcp_servers: bareLocal }) : undefined,
    ...childTables
      .filter((name) => !hostNames.includes(name))
      .map((name) => extractTomlSections(source, ['mcp_servers', name])),
  ]
    .filter((section): section is string => section !== undefined)
    .map((section) => (section.endsWith('\n') ? section : `${section}\n`));
  return sections.length > 0 ? sections.join('\n') : undefined;
}

export function localGooseConfig(source: string): string {
  let parsed: unknown;
  try {
    parsed = parseYaml(source);
  } catch {
    return source;
  }
  const document = recordValue(parsed);
  const extensions = recordValue(document?.extensions);
  if (!document || !extensions) return source;
  const local = localMcpServers(extensions);
  if (Object.keys(local).length === Object.keys(extensions).length) return source;
  return stringifyYaml({ ...document, extensions: local });
}

export function isHostMcpDeclaration(name: string, value: unknown): boolean {
  return classifyImportedMcpServer({ name, declaration: recordValue(value) ?? {} }) === 'host';
}

export function hostMcpServerNames(servers: Record<string, unknown>): string[] {
  return Object.entries(servers)
    .filter(([name, value]) => isHostMcpDeclaration(name, value))
    .map(([name]) => name);
}

export function localMcpServers(servers: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(servers).filter(([name, value]) => !isHostMcpDeclaration(name, value)),
  );
}

export function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Host-classified imported servers, read from the operator's own configs.
 * Ungranted ones stay out of the isolated home; granted ones are rewritten in
 * as routes. This is also the Room permission matcher's host-gated list,
 * minus live mcp grants.
 */
export function hostImportedMcpDeclarations(
  input: {
    operatorHome?: string;
    agentKind?: AgentKind;
  } = {},
): Record<string, Record<string, unknown>> {
  const operatorHome = input.operatorHome ?? homedir();
  const declarations: Record<string, Record<string, unknown>> = {};
  const add = (servers: Record<string, unknown> | undefined) => {
    if (!servers) return;
    for (const [name, value] of Object.entries(servers)) {
      if (!RESERVED_MCP_NAMES.has(name) && isHostMcpDeclaration(name, value))
        declarations[name] = recordValue(value) ?? {};
    }
  };
  add(readImportedMcpServers('json', resolve(operatorHome, '.config/beeline/host-mcp.json')));
  for (const config of importedMcpConfigs(input.agentKind)) {
    add(readImportedMcpServers(config.format, resolve(operatorHome, config.source)));
  }
  return declarations;
}

export function importedMcpConfigs(kind?: AgentKind) {
  const behaviors = kind
    ? [agentBehavior(kind)]
    : IMPORTED_MCP_KINDS.map((kind) => AGENT_BEHAVIORS[kind]);
  return behaviors.flatMap((behavior) => (behavior.importedMcp ? [behavior.importedMcp] : []));
}

export function readImportedMcpServers(
  format: 'toml' | 'json' | 'extensions',
  path: string,
): Record<string, unknown> | undefined {
  if (format === 'toml') return readTomlMcpServers(path);
  if (format === 'extensions') return readGooseExtensions(path);
  return recordValue(readJsonObject(path)?.mcpServers);
}

export function readTomlMcpServers(path: string): Record<string, unknown> | undefined {
  const source = readExistingText(path);
  if (source === undefined) return undefined;
  try {
    return recordValue(parseToml(source).mcp_servers);
  } catch {
    return undefined;
  }
}

export function readGooseExtensions(path: string): Record<string, unknown> | undefined {
  const source = readExistingText(path);
  if (source === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = parseYaml(source);
  } catch {
    return undefined;
  }
  return recordValue(recordValue(parsed)?.extensions);
}

export function readExistingText(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

export function readJsonObject(path: string): Record<string, unknown> | undefined {
  const source = readExistingText(path);
  if (source === undefined) return undefined;
  try {
    const parsed = JSON.parse(source) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Atomically rebuild `target` with the exact release-owned defaults plus the
 * already-validated per-agent shares. No pre-existing destination entry is
 * followed or retained.
 */
export async function provisionManagedSkillsDir(
  target: string,
  managedSkills: Array<{ name: string; content: string }>,
  sharedSkills: Array<{ name: string; source: string }>,
  optionalShares: boolean,
): Promise<void> {
  const parent = dirname(target);
  await assertRealContainedDirectory(parent, dirname(parent));
  const plan = await planManagedSkills(managedSkills, sharedSkills, optionalShares);
  // The reuse test is content and file mode, on BOTH sides. The destination is agent-writable,
  // so its own existence, mtime or a receipt file it could have written are all
  // worthless as proof: the only evidence that matters is that every byte and
  // file mode matches this plan, and that nothing there is a
  // link or a shared inode a session could mutate underneath the harness.
  if ((await materializedSkillManifest(target)) === plan.manifest) return;
  const staged = resolve(parent, `.skills.${process.pid}.${randomUUID()}.tmp`);
  await mkdir(staged, { mode: 0o700 });
  try {
    for (const entry of plan.entries) {
      if (entry.kind === 'managed') {
        const skillDir = resolve(staged, entry.name);
        await mkdir(skillDir, { recursive: true });
        await writeIsolatedHarnessFile(resolve(skillDir, 'SKILL.md'), entry.content);
      } else {
        await copySafeSkillTree(entry.source, resolve(staged, entry.name), entry.source);
      }
    }
    const existing = await lstat(target).catch(() => undefined);
    if (existing) await rm(target, { recursive: existing.isDirectory(), force: true });
    await rename(staged, target);
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}

export type PlannedSkill =
  | { kind: 'managed'; name: string; content: string }
  | { kind: 'shared'; name: string; source: string };
