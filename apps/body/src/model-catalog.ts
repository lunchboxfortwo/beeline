import { startAgentProcess, stopAgentProcess } from './agent-process.js';
/**
 * Reads an ACP agent's own live model/effort catalog by briefly starting the
 * exact selected command and inspecting `session/new`'s advertised
 * `configOptions` or standard `models` state — the same data `Body.applyModelConfigForSession`
 * (`body.ts`) captures on every real session. Used both to validate
 * `--model`/`--effort` against reality (`cli.ts`'s `validateModelSelection`)
 * and to drive the interactive picker (`agent-settings-prompts.ts`), so a
 * flag and a picker pick can never disagree about what's valid.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { AgentModelConfigOption } from './model-types.js';
import { AcpClient } from './acp.js';
import { agentBehavior, type AgentCommand } from './agent-command.js';
import { prepareRoomAgentCredentials, roomSessionTmpDir } from './agent-home.js';
import { machineCliProxy } from './cliproxy.js';
import {
  applyAgentModelSelectionWithUpdatedCatalog,
  agentArgsWithModelSelection,
  filterAllowedModelConfigOptions,
  filterModelOptionsByCredentials,
  isGrokAgentCommand,
  ModelSelectionUnavailableError,
  parseAdvertisedConfigOptions,
} from './model-config.js';

type ModelCatalogAgent = Pick<AgentCommand, 'command' | 'args'> &
  Partial<Pick<AgentCommand, 'kind'>>;

/**
 * Goose's advertised `vendor/model` values are model identifiers routed by
 * the one selected provider (OpenRouter in the connect path), not evidence
 * that the operator holds a separate Anthropic/Google/etc. credential. The
 * generic credential filter is correct for Pi's multi-provider catalog but
 * made Goose reject at finish the exact model the wizard had just offered.
 */
export function filterAgentModelCatalog(
  agent: ModelCatalogAgent,
  raw: AgentModelConfigOption[],
  agentEnv: Record<string, string>,
): AgentModelConfigOption[] {
  const allowed = filterAllowedModelConfigOptions(raw).filter(
    (axis) => axis.id !== 'fast-mode' || agentBehavior(agent.kind).fastMode,
  );
  // OpenCode only advertises enabled models and keeps provider credentials in
  // its own auth store; the env-only Pi filter would erase every provider/model.
  return agentBehavior(agent.kind).modelCatalogOwnsCredentials
    ? allowed
    : filterModelOptionsByCredentials(allowed, agentEnv);
}

/** A disposable catalog session; helper readiness never waits for it. */
async function withAgentModelCatalog<T>(
  agent: ModelCatalogAgent,
  agentEnv: Record<string, string>,
  selection: { model?: string; effort?: string } | undefined,
  inspect: (input: {
    client: AcpClient;
    sessionId: string;
    raw: AgentModelConfigOption[];
    catalog: AgentModelConfigOption[];
  }) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const scratchCwd = await mkdtemp(resolve(tmpdir(), 'beeline-pair-model-check-'));
  const cliProxy = (await machineCliProxy())?.endpoint;
  const probeEnv = cliProxy
    ? {
        ...agentEnv,
        ...(await prepareRoomAgentCredentials({
          root: scratchCwd,
          operatorHome: agentEnv.HOME,
          agentKind: agent.kind,
          agentEnv,
          cliProxy,
        })),
      }
    : agentBehavior(agent.kind).probeProviderRootEnv && agentEnv.GOOSE_PROVIDER
      ? {
          ...agentEnv,
          [agentBehavior(agent.kind).probeProviderRootEnv!]: resolve(scratchCwd, 'goose'),
        }
      : agentEnv;
  const client = new AcpClient({
    agentCommand: agent.command,
    agentArgs: agentArgsWithModelSelection(agent, selection),
    agentEnv: probeEnv,
    agentCwd: scratchCwd,
    // The wizard probe runs on the human's own machine for a few seconds —
    // inherit the caller's environment so harness launchers resolve (`pi`,
    // `pi-acp`, `claude-agent-acp`'s `env node`) and fnm/homebrew toolchains
    // work. Daemon sessions keep the allowlisted-env boundary; only this
    // probe opts in.
    inheritProcessEnv: true,
  });
  const abort = () => {
    void stopAgentProcess(client).catch(() => undefined);
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await startAgentProcess(client, signal);
    signal?.throwIfAborted();
    const { sessionId, raw: sessionRaw } = await client.sessionNew({
      cwd: scratchCwd,
    });
    let raw = parseAdvertisedConfigOptions(sessionRaw, selection?.model, isGrokAgentCommand(agent));
    // Session defaults need not match the requested model. Select it before
    // filtering: custom Pi providers can authenticate outside the env filter.
    // A successful live setter is authoritative for this selected candidate.
    // A stored selection the harness no longer offers must not sink the probe:
    // the live list is still published so the owner can pick a model it runs.
    // `validateAgentModelSelection` re-applies below and still rejects it.
    if (selection?.model) {
      try {
        raw = (
          await applyAgentModelSelectionWithUpdatedCatalog(client, sessionId, raw, {
            model: selection.model,
          })
        ).options;
      } catch (error) {
        if (!(error instanceof ModelSelectionUnavailableError)) throw error;
      }
    }
    const catalog = filterAgentModelCatalog(agent, raw, probeEnv);
    if (selection?.model) {
      const selected = raw
        .find((axis) => axis.category === 'model')
        ?.options.find((choice) => choice.id === selection.model);
      const model = catalog.find((axis) => axis.category === 'model');
      if (selected && model && !model.options.some((choice) => choice.id === selected.id)) {
        model.options = [...model.options, selected];
      }
    }
    const inspected = inspect({ client, sessionId, raw, catalog });
    return await inspected;
  } finally {
    signal?.removeEventListener('abort', abort);
    await stopAgentProcess(client).catch(() => undefined);
    await rm(roomSessionTmpDir(scratchCwd), { force: true }).catch(() => undefined);
    await rm(scratchCwd, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * `raw` is the unfiltered ACP catalog retained for diagnostics; `catalog` is
 * the harness-aware safe view a human should actually be offered. Pi applies
 * #223's credential filter; Goose keeps its provider-routed model identifiers.
 */
export async function fetchAgentModelCatalog(
  agent: ModelCatalogAgent,
  agentEnv: Record<string, string>,
  selection?: { model?: string; effort?: string },
  signal?: AbortSignal,
): Promise<{ raw: AgentModelConfigOption[]; catalog: AgentModelConfigOption[] }> {
  return withAgentModelCatalog(
    agent,
    agentEnv,
    selection,
    async ({ client, sessionId, raw, catalog }) => ({
      raw,
      catalog: await filterModelChoicesByLiveValidation(
        client,
        sessionId,
        catalog,
        selection?.model,
      ),
    }),
    signal,
  );
}

/**
 * An advertised model is only a candidate. Exercise every candidate through
 * the same setter used by startup validation before it reaches a human picker.
 * Refused choices disappear. When the preferred model's setter refreshes
 * model-specific axes, retain those axes for publication.
 */
export async function filterModelChoicesByLiveValidation(
  client: Pick<AcpClient, 'setConfigOption' | 'setModel'>,
  sessionId: string,
  catalog: AgentModelConfigOption[],
  preferredModelId?: string,
): Promise<AgentModelConfigOption[]> {
  const modelAxis = catalog.find((axis) => axis.category === 'model');
  if (!modelAxis) return catalog;
  const available: AgentModelConfigOption['options'] = [];
  const preferred = preferredModelId ?? modelAxis.currentValue;
  let preferredCatalog: AgentModelConfigOption[] | undefined;
  for (const choice of modelAxis.options) {
    try {
      const updated = await applyAgentModelSelectionWithUpdatedCatalog(client, sessionId, catalog, {
        model: choice.id,
      });
      available.push(choice);
      if (choice.id === preferred) preferredCatalog = updated.options;
    } catch {
      // Fail closed: a picker choice must have completed the live setter.
    }
  }
  const effective = preferredCatalog ?? catalog;
  return effective.map((axis) =>
    axis.category === 'model' ? { ...axis, options: available } : axis,
  );
}

/**
 * Validate and exercise a selection against one live ACP session. Exact
 * catalog membership rejects unknown identifiers before the setter is called;
 * the setter then gets the final word on entries a provider has retired while
 * still advertising them, preserving its recovery guidance in the thrown
 * `ModelSelectionUnavailableError`.
 */
export async function validateAgentModelSelection(
  agent: ModelCatalogAgent,
  agentEnv: Record<string, string>,
  selection: { model?: string; effort?: string },
  signal?: AbortSignal,
): Promise<{ raw: AgentModelConfigOption[]; catalog: AgentModelConfigOption[] }> {
  return withAgentModelCatalog(
    agent,
    agentEnv,
    selection,
    async ({ client, sessionId, raw, catalog }) => {
      const applied = await applyAgentModelSelectionWithUpdatedCatalog(
        client,
        sessionId,
        catalog,
        selection,
      );
      return { raw, catalog: applied.options };
    },
    signal,
  );
}
