/**
 * Daemon-side model catalog publication. On each activation the daemon
 * probes its harness once (`fetchAgentModelCatalog`, the same allow-list +
 * credential filtered view the connect wizard offers) and posts the result
 * through `postAgentModelCatalog` together with the selection sessions will
 * actually use — per axis, the server's human selection when one exists,
 * otherwise the runtime record's. The phone's MODEL / EFFORT rows read that row verbatim.
 *
 * One probe per activation, independent of command intake, and a persisted
 * hash so an unchanged catalog is never re-posted, and every failure is one
 * logged line — never a thrown error into the Room loop.
 *
 * The harness program's `--version` is saved with the hash. When the program
 * file changes on disk, or the owner opens the model picker, a check compares
 * that version with the saved one and probes again only when it differs, so a
 * CLI update shows its new models without a helper restart.
 */
import { createHash } from 'node:crypto';
import { readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { DaemonOperationMap } from '@beeline/api-contract/daemon';
import { AGENT_BEHAVIORS, installedAgentProgramEnvironment, type AgentCommand, type AgentKind } from './agent-command.js';
import type { DaemonApiClient } from './daemon-api-client.js';
import { fetchAgentModelCatalog } from './model-catalog.js';
import { withEffectiveCurrentValues } from './model-config.js';
import type { AgentModelConfigOption } from './model-types.js';
import { runOwned, watchChanges } from './wait.js';

type Input<Name extends keyof DaemonOperationMap> = DaemonOperationMap[Name]['input'];

export const MODEL_CATALOG_HASH_FILE = 'model-catalog.sha256';
/** The harness program version the saved hash was probed with. */
export const MODEL_CATALOG_VERSION_FILE = 'model-catalog.version';

type Selection = { model?: string; effort?: string };
type CatalogFetcher = (
  agent: Pick<AgentCommand, 'command' | 'args'> & Partial<Pick<AgentCommand, 'kind'>>,
  agentEnv: Record<string, string>,
  selection?: Selection,
) => Promise<{ catalog: AgentModelConfigOption[] }>;

export interface ModelCatalogSyncInput {
  api: Pick<DaemonApiClient, 'execute'>;
  agent: Pick<AgentCommand, 'command' | 'args'> & Partial<Pick<AgentCommand, 'kind'>>;
  agentEnv: Record<string, string>;
  agentId: string;
  workspaceId: string;
  runtimeDir: string;
  runtimeSelection?: Selection;
  /** Re-post even when the local snapshot hash matches (a phone refresh clears the server copy first). */
  force?: boolean;
  /** Reads the harness program version (`<program> --version`). */
  programVersion?: () => Promise<string>;
  /** Probe only when the program version differs from the saved one. */
  onlyIfProgramChanged?: boolean;
  fetchCatalog?: CatalogFetcher;
  log?: (line: string) => void;
}

export type ModelCatalogSyncResult = 'posted' | 'unchanged' | 'failed';

export function modelCatalogHash(
  options: readonly AgentModelConfigOption[],
  selection: Selection | undefined,
  programVersion?: string,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        options,
        selection: selection ?? null,
        ...(programVersion ? { programVersion } : {}),
      }),
    )
    .digest('hex');
}

/** `<program> --version`, trimmed. Rejects on a missing binary or a failed run. */
export async function readProgramVersion(program: string, env?: Record<string, string>): Promise<string> {
  const run = await runOwned({ step: `${program} --version`, file: program, args: ['--version'],
    ...(env ? { env } : {}), captureOutput: true, machineRead: true });
  const version = run.stdout.trim();
  if (run.code !== 0 || !version) throw new Error(`${program} --version failed`);
  return version;
}

/** Probe the harness once and publish its catalog when it differs from the last post. */
export async function syncAgentModelCatalog(
  input: ModelCatalogSyncInput,
): Promise<ModelCatalogSyncResult> {
  const log = input.log ?? ((line: string) => console.log(line));
  const fetchCatalog = input.fetchCatalog ?? fetchAgentModelCatalog;
  const hashPath = resolve(input.runtimeDir, MODEL_CATALOG_HASH_FILE);
  const versionPath = resolve(input.runtimeDir, MODEL_CATALOG_VERSION_FILE);
  // A harness with no tracked program has nothing for a check to compare.
  if (input.onlyIfProgramChanged && !input.programVersion) return 'unchanged';
  const programVersion = await input.programVersion?.().catch(() => undefined);
  // A known program that is missing or unreadable (mid-update) keeps the saved
  // catalog and version; the next change or picker open checks again.
  if (input.programVersion && !programVersion && !input.force) {
    log('[body] model catalog not checked: harness program version unreadable');
    return 'failed';
  }
  if (input.onlyIfProgramChanged && (await readFile(versionPath, 'utf8').catch(() => '')).trim() === programVersion)
    return 'unchanged';
  try {
    // The server scopes this read to the authenticated agent; no Room is
    // needed and naming one the agent has left would fail the access check.
    const configuration = await input.api.execute('getAgentConfiguration', {
      agentId: input.agentId,
    });
    // Per axis, as sessions resolve it (`place-session.ts` `selectionFrom`):
    // an axis the owner left unset keeps the runtime record's value.
    const model = configuration.model || input.runtimeSelection?.model;
    const effort = configuration.effort || input.runtimeSelection?.effort;
    const selection: Selection | undefined =
      model || effort ? { ...(model ? { model } : {}), ...(effort ? { effort } : {}) } : undefined;
    const { catalog } = await fetchCatalog(input.agent, input.agentEnv, selection);
    const effectiveCatalog = withEffectiveCurrentValues(catalog, selection);
    const hash = modelCatalogHash(effectiveCatalog, selection, programVersion);
    const previous = await readFile(hashPath, 'utf8').catch(() => '');
    const changed = input.force || previous.trim() !== hash;
    if (changed) {
      await input.api.execute('postAgentModelCatalog', {
        agentId: input.agentId,
        workspaceId: input.workspaceId,
        // `fetchAgentModelCatalog` already applied the category allow-list.
        options: effectiveCatalog as Input<'postAgentModelCatalog'>['options'],
        // A background check leaves the server's selection alone: the owner may
        // have changed it while the harness was probed.
        ...(selection && !input.onlyIfProgramChanged ? { selection } : {}),
        ...(input.agent.kind ? { harness: input.agent.kind } : {}),
      });
      await writeFile(hashPath, `${hash}\n`, { mode: 0o600 });
      log(
        `[body] model catalog posted: ${catalog.length} axis(es)` +
          (programVersion ? `, program ${programVersion}` : '') +
          (selection?.model ? `, model ${selection.model}` : '') +
          (selection?.effort ? `, effort ${selection.effort}` : ''),
      );
    }
    if (programVersion) await writeFile(versionPath, `${programVersion}\n`, { mode: 0o600 });
    return changed ? 'posted' : 'unchanged';
  } catch (error) {
    log(
      `[body] model catalog not posted this activation: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 'failed';
  }
}

async function nearestDirectory(directory: string): Promise<string> {
  while (!(await stat(directory).then(() => true, () => false)) && dirname(directory) !== directory)
    directory = dirname(directory);
  return directory;
}

export type CatalogRefreshMode = 'force' | 'probe' | 'check';

/**
 * One catalog sync at a time. A force or check asked for during a run runs
 * once after it (a force wins), so the last program change is always checked.
 */
export function catalogRefresher(
  sync: (mode: CatalogRefreshMode) => Promise<unknown>,
): (mode: CatalogRefreshMode) => Promise<void> {
  let running: Promise<void> | undefined;
  let next: CatalogRefreshMode | undefined;
  const refresh = (mode: CatalogRefreshMode): Promise<void> => {
    if (running) {
      if (mode !== 'probe' && next !== 'force') next = mode;
      return running;
    }
    running = sync(mode).then(() => undefined, () => undefined).finally(() => {
      running = undefined;
      const queued = next;
      next = undefined;
      if (queued) void refresh(queued);
    });
    return running;
  };
  return refresh;
}

/**
 * Call `onChange` whenever the harness program file may have been replaced.
 * Package managers replace files instead of editing them, so this watches the
 * directory of the path and of its resolved target (a symlink from a version
 * manager or /usr/local/bin), and watches again after each change because an
 * update can remove the watched directory itself. Returns the stop.
 */
export function watchHarnessProgram(
  program: string,
  onChange: () => void,
): () => void {
  const stops: Array<() => void> = [];
  let closed = false;
  let armed = 0;
  let target = program;
  const unwatch = () => stops.splice(0).forEach((stop) => stop());
  const arm = async () => {
    const generation = ++armed;
    // Mid-update the target's directory may be gone: watch its nearest parent until it returns.
    target = await realpath(program).catch(() => target);
    const targetDirectory = await nearestDirectory(dirname(target));
    // Only the newest arm watches; an older one saw an older tree.
    if (closed || generation !== armed) return;
    unwatch();
    for (const directory of new Set([dirname(program), targetDirectory])) {
      try {
        stops.push(watchChanges(directory, changed, { onError: changed }));
      } catch {
        // Removed since the walk above: the parent's change arms again.
      }
    }
    // A directory made before its parent's watch began sent no event.
    if ((await nearestDirectory(dirname(target))) !== targetDirectory) changed();
  };
  const changed = () => {
    if (!closed) void arm().then(onChange);
  };
  void arm();
  return () => {
    closed = true;
    unwatch();
  };
}

/**
 * The harness program as resolved now (Codex, Claude and Pi adapters run the
 * operator's program), with the adapter environment that names it, so the
 * version check, the probe and the watch all use the same file. `program` is
 * '' while a tracked program is missing (mid-update).
 */
export function currentHarnessProgram(
  kind: AgentKind,
  env: NodeJS.ProcessEnv,
  agentEnv: Record<string, string>,
): { program?: string; agentEnv: Record<string, string> } {
  const variable = AGENT_BEHAVIORS[kind].programVariable;
  if (!variable) return { agentEnv };
  const resolved = installedAgentProgramEnvironment(kind, env);
  return { program: resolved[variable] ?? '', agentEnv: { ...agentEnv, ...resolved } };
}

/** Keeps one program watch on the path last resolved, moving it when the path changes. */
export function followHarnessProgram(onChange: () => void): {
  follow(program: string | undefined): void;
  stop(): void;
} {
  let path: string | undefined;
  let stopWatch: (() => void) | undefined;
  let stopped = false;
  return {
    follow(program) {
      if (stopped || !program || program === path) return;
      stopWatch?.();
      path = program;
      stopWatch = watchHarnessProgram(program, onChange);
    },
    stop() {
      stopped = true;
      stopWatch?.();
    },
  };
}
