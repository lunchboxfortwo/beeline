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
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { DaemonOperationMap } from '@beeline/api-contract/daemon';
import type { AgentCommand } from './agent-command.js';
import type { DaemonApiClient } from './daemon-api-client.js';
import { fetchAgentModelCatalog } from './model-catalog.js';
import { withEffectiveCurrentValues } from './model-config.js';
import type { AgentModelConfigOption } from './model-types.js';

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
  /**
   * Probe only when the program version differs from the saved one. A failed
   * version read keeps the saved catalog and posts nothing.
   */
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

const VERSION_TIMEOUT_MS = 10_000;

/** `<program> --version`, trimmed. Rejects on a missing binary or non-zero exit. */
export function readProgramVersion(program: string, env?: Record<string, string>): Promise<string> {
  return new Promise((resolveVersion, reject) => {
    execFile(
      program,
      ['--version'],
      { timeout: VERSION_TIMEOUT_MS, ...(env ? { env } : {}) },
      (error, stdout) => {
        const version = String(stdout).trim();
        if (error) reject(error);
        else if (!version) reject(new Error(`${program} --version printed nothing`));
        else resolveVersion(version);
      },
    );
  });
}

/** Probe the harness once and publish its catalog when it differs from the last post. */
export async function syncAgentModelCatalog(
  input: ModelCatalogSyncInput,
): Promise<ModelCatalogSyncResult> {
  const log = input.log ?? ((line: string) => console.log(line));
  const fetchCatalog = input.fetchCatalog ?? fetchAgentModelCatalog;
  const hashPath = resolve(input.runtimeDir, MODEL_CATALOG_HASH_FILE);
  const versionPath = resolve(input.runtimeDir, MODEL_CATALOG_VERSION_FILE);
  let programVersion: string | undefined;
  if (input.programVersion) {
    try {
      programVersion = await input.programVersion();
    } catch (error) {
      if (input.onlyIfProgramChanged) {
        log(
          `[body] model catalog check skipped: program version unreadable: ${error instanceof Error ? error.message : String(error)}`,
        );
        return 'failed';
      }
      // A harness without `--version` still gets its catalog probed.
    }
  }
  if (input.onlyIfProgramChanged) {
    const savedVersion = (await readFile(versionPath, 'utf8').catch(() => '')).trim();
    if (programVersion && savedVersion === programVersion) return 'unchanged';
  }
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
    if (!input.force && previous.trim() === hash) {
      if (programVersion) await writeFile(versionPath, `${programVersion}\n`, { mode: 0o600 });
      return 'unchanged';
    }
    await input.api.execute('postAgentModelCatalog', {
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      // `fetchAgentModelCatalog` already applied the category allow-list.
      options: effectiveCatalog as Input<'postAgentModelCatalog'>['options'],
      ...(selection ? { selection } : {}),
      ...(input.agent.kind ? { harness: input.agent.kind } : {}),
    });
    await writeFile(hashPath, `${hash}\n`, { mode: 0o600 });
    if (programVersion) await writeFile(versionPath, `${programVersion}\n`, { mode: 0o600 });
    log(
      `[body] model catalog posted: ${catalog.length} axis(es)` +
        (programVersion ? `, program ${programVersion}` : '') +
        (selection?.model ? `, model ${selection.model}` : '') +
        (selection?.effort ? `, effort ${selection.effort}` : ''),
    );
    return 'posted';
  } catch (error) {
    log(
      `[body] model catalog not posted this activation: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 'failed';
  }
}

export interface HarnessProgramWatch {
  close(): void;
}

/**
 * Call `onChange` once, after a quiet `debounceMs`, whenever the harness
 * program file is replaced. Package managers replace files instead of editing
 * them, so this watches the directory of the path and of its resolved target
 * (a symlink from a version manager or /usr/local/bin), and watches again after
 * each change because an update can remove the watched directory itself.
 */
export function watchHarnessProgram(
  program: string,
  onChange: () => void,
  options: { debounceMs?: number; log?: (line: string) => void } = {},
): HarnessProgramWatch {
  const debounceMs = options.debounceMs ?? 2_000;
  const log = options.log ?? ((line: string) => console.log(line));
  let watchers: FSWatcher[] = [];
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  const unwatch = () => {
    for (const watcher of watchers) watcher.close();
    watchers = [];
  };
  const changed = () => {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (closed) return;
      void arm().then(onChange);
    }, debounceMs);
    timer.unref?.();
  };
  const arm = async () => {
    const target = await realpath(program).catch(() => program);
    if (closed) return;
    unwatch();
    for (const directory of new Set([dirname(program), dirname(target)])) {
      try {
        const watcher = watch(directory, { persistent: false }, changed);
        watcher.on('error', changed);
        watchers.push(watcher);
      } catch (error) {
        log(
          `[body] harness program not watched in ${directory}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  };
  void arm();
  return {
    close() {
      closed = true;
      clearTimeout(timer);
      unwatch();
    },
  };
}
