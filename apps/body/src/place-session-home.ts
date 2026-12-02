import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { McpServerWire } from './acp.js';
import { agentBehavior } from './agent-command.js';
import { hostImportedMcpDeclarations, prepareRoomAgentHome } from './agent-home.js';
import { writePrivateFileAtomically } from './atomic-private-file.js';
import { machineCliProxyEndpoint } from './cliproxy.js';
import type { BodyConfig } from './config.js';
import { syncCornerBranch } from './corner-branch-sync.js';
import { installCornerGitHubWrappers } from './corner-github-auth.js';
import type { DaemonApiClient } from './daemon-api-client.js';
import { grantedHostRouteWires, grantedSquireHostRouteNames } from './host-mcp-route.js';
import { openRouterRoutingInput } from './openrouter-routing.js';
import { digestPiProvisionedStateSync, provisionPiRuntimeFiles } from './pi-retry-settings.js';
import { resourceCallFacts } from './resource-mcp-facade.js';
import type { SessionResources } from './session-resources.js';
import { SquireTaskRelay } from './squire-task-relay.js';
import { runOwnedFile } from './wait.js';
import { githubGitEnv } from './workspace-checkout.js';

/** What a place session hands the home and branch helpers. */
export interface PlaceHomeInput {
  readonly config: BodyConfig;
  readonly placeId: string;
  readonly parentRoomId?: string;
  /** The session's private home now, when it has one; else the configured agent home is used. */
  readonly privateHomeRoot: () => string | undefined;
  readonly resources: SessionResources;
  readonly selectedModel?: () => string | undefined;
}

/** Build the consistent OpenRouter routing input shared by runtime and optional Pi provisioning. */
export function placeOpenRouterRouting(config: BodyConfig, model?: string) {
  return openRouterRoutingInput(config, { model }, undefined, {});
}

/** Prepare the agent home once optional configuration has loaded. */
export async function prepareOptionalHome(input: PlaceHomeInput): Promise<void> {
  const { config } = input;
  const homeRoot = input.privateHomeRoot() ?? config.agentHomeRoot;
  const configuration = input.resources.context.configuration;
  const selectedModel = input.selectedModel?.() ?? configuration?.model ?? config.modelSelection?.model;
  if (homeRoot)
    await prepareRoomAgentHome({
      root: homeRoot,
      failClosed: true,
      operatorHome: config.operatorHome,
      agentKind: config.agentKind,
      sharedSkills: config.sharedSkills,
      agentEnv: config.agentEnv,
      cliProxy: machineCliProxyEndpoint(),
      isReviewer: configuration?.isReviewer === true,
      selectedModel,
      ...placeOpenRouterRouting(config, selectedModel),
    });
  await prepareGitHubLaunchers(input);
}

/** SHA-256 digest of the provisioned Pi startup files (`models.json`, `settings.json`, `extensions/`). */
export function piProvisionedDigestSync(input: PlaceHomeInput): string | undefined {
  const homeRoot = input.privateHomeRoot();
  if (!homeRoot || agentBehavior(input.config.agentKind).hostedModelConfig !== 'model-file') {
    return undefined;
  }
  return digestPiProvisionedStateSync(homeRoot);
}

/**
 * Refresh Pi's `models.json`, `settings.json`, and user `extensions/` from
 * `operatorHome` before a wake on a warm idle Pi session. Returns true when
 * the provisioned bytes changed so the caller can recycle the idle `pi-acp`
 * process and resume the warm conversation.
 */
export async function refreshPiRuntimeOnWake(
  input: PlaceHomeInput,
  previousDigest: string | undefined,
  queuedModel?: string,
): Promise<boolean> {
  const homeRoot = input.privateHomeRoot();
  if (!homeRoot || agentBehavior(input.config.agentKind).hostedModelConfig !== 'model-file') {
    return false;
  }
  const configuration = input.resources.context.configuration;
  const selectedModel =
    queuedModel ?? input.selectedModel?.() ?? configuration?.model ?? input.config.modelSelection?.model;
  await provisionPiRuntimeFiles({
    root: homeRoot,
    operatorHome: input.config.operatorHome ?? homedir(),
    failClosed: true,
    selectedModel,
    ...placeOpenRouterRouting(input.config, selectedModel),
    cliProxy: machineCliProxyEndpoint(),
    agentEnv: input.config.agentEnv,
  });
  const nextDigest = digestPiProvisionedStateSync(homeRoot);
  return previousDigest !== undefined && nextDigest !== previousDigest;
}

/** Build operator-imported host MCP route wires and persist their resource auth record. */
export function placeHostRouteWires(input: {
  operatorHome: string;
  agentKind: BodyConfig['agentKind'];
  placeId: string;
  resetId?: string;
  grantRunnerFile?: string;
  resourceAuthPath: string;
}): McpServerWire[] {
  const hostDeclarations = hostImportedMcpDeclarations({
    operatorHome: input.operatorHome,
    agentKind: input.agentKind,
  });
  const squireRoutes = grantedSquireHostRouteNames(Object.keys(hostDeclarations), hostDeclarations);
  const hostRoutes = Object.keys(hostDeclarations).filter((name) => !squireRoutes.includes(name));
  if (!hostRoutes.length) return [];
  const resourceAuth = {
    placeId: input.placeId,
    ...(input.resetId ? { resetId: input.resetId } : {}),
    ...(input.grantRunnerFile ? { grantRunnerFile: input.grantRunnerFile } : {}),
  };
  void writePrivateFileAtomically(input.resourceAuthPath, JSON.stringify(resourceAuth)).catch(
    (error) => console.warn('[body] resource authorization file could not be written:', error),
  );
  return grantedHostRouteWires(
    hostRoutes,
    input.operatorHome,
    hostDeclarations,
    input.resourceAuthPath,
  );
}

/** Wire Squire approval, session lifecycle, and vault lookups for one place. */
export function createPlaceSquireRelay(input: {
  agentPublicKey: string;
  roomId: string;
  api: DaemonApiClient;
  operatorHome?: string;
}): SquireTaskRelay {
  const { api, roomId } = input;
  const logged = (label: string) => (error: unknown) => console.error(`[body] ${label}:`, error);
  return new SquireTaskRelay(
    input.agentPublicKey,
    roomId,
    async (call) =>
      (
        await api.execute('authorizeResourceCall', {
          roomId: call.roomId,
          requestId: call.requestId,
          target: 'squire',
          ...resourceCallFacts({ method: 'tools/call', params: { name: call.tool } }),
        })
      ).allowed === true,
    input.operatorHome ?? homedir(),
    undefined,
    (decision) => {
      void api
        .execute('postSquireApprovalDecision', { roomId, ...decision })
        .catch(logged('Squire approval decision not published'));
    },
    (sessionId) => {
      void api
        .execute('endComputerSession', { roomId, sessionId })
        .catch(logged('Squire session end not published'));
    },
    async (lease) => (await api.execute('refreshComputerSession', { roomId, ...lease })).live,
    (url, siteUrl) => {
      void api
        .execute('forgetSquireSignIn', { url, ...(siteUrl ? { siteUrl } : {}) })
        .catch(logged('Squire sign-in removal failed'));
    },
    async (service) =>
      (await api.execute('readAgentWorkbench', { roomId })).apps?.find(
        (app) =>
          app.appKey === service.trim().toLowerCase() &&
          app.transport === 'squire-api' &&
          app.status === 'connected',
      )?.connectionReference,
    () => api.refreshMachineVault(),
  );
}

const cachedBinaryPaths = new Map<string, Promise<string | undefined>>();

/** Resolve a host binary once per daemon boot (keyed by PATH), avoiding per-turn `which` spawns. */
export function resolveHostBinary(name: string, pathEnv = process.env.PATH ?? ''): Promise<string | undefined> {
  const key = `${name}\0${pathEnv}`;
  const cached = cachedBinaryPaths.get(key);
  if (cached) return cached;
  const lookup = runOwnedFile('which', [name])
    .then((result) => String(result.stdout).trim() || undefined)
    .catch(() => undefined);
  cachedBinaryPaths.set(key, lookup);
  return lookup;
}

/** Install the corner's git and gh wrappers in its agent home. */
export async function prepareGitHubLaunchers(input: PlaceHomeInput): Promise<void> {
  const { config, parentRoomId, placeId } = input;
  const homeRoot = input.privateHomeRoot() ?? config.agentHomeRoot;
  if (parentRoomId && config.runtimeConfigPath && homeRoot) {
    const [gitBinary, ghBinary] = await Promise.all([
      resolveHostBinary('git'),
      resolveHostBinary('gh'),
    ]);
    if (!gitBinary) throw new Error('git is not installed');
    await installCornerGitHubWrappers({
      root: homeRoot,
      runtimeConfigPath: config.runtimeConfigPath,
      roomId: parentRoomId,
      cornerId: placeId,
      cliEntrypoint: process.argv[1]!,
      gitBinary,
      ghBinary,
      featureBranch:
        input.resources.context.restore?.featureBranch ??
        `feature/corner-${placeId.replaceAll('-', '').slice(0, 12)}`,
      targetBranch: input.resources.context.repository?.targetBranch || 'main',
      inheritedPath: config.agentEnv.PATH ?? process.env.PATH,
    });
  }
}

/** Another agent may have pushed this thread's branch; bring an existing
 * checkout onto it. A failure returns one line for the next prompt. */
export async function refreshFeatureBranch(input: {
  readonly api: DaemonApiClient;
  readonly folder: string;
  readonly placeId: string;
  readonly parentRoomId?: string;
  readonly resources: SessionResources;
  readonly observedHeadSha?: string;
  readonly requiresAuthoritativeFetch?: boolean;
}): Promise<string | undefined> {
  const { parentRoomId, placeId, api, folder } = input;
  if (!parentRoomId || !existsSync(resolve(folder, '.git'))) return undefined;
  const branch =
    input.resources.context.restore?.featureBranch ??
    `feature/corner-${placeId.replaceAll('-', '').slice(0, 12)}`;
  try {
    await syncCornerBranch({
      worktreePath: folder,
      featureBranch: branch,
      ...(input.observedHeadSha ? { observedHeadSha: input.observedHeadSha } : {}),
      ...(input.requiresAuthoritativeFetch ? { requiresAuthoritativeFetch: true } : {}),
      resolveEnv: async () => {
        const remote = (await runOwnedFile('git', ['-C', folder, 'remote', 'get-url', 'origin']))
          .stdout
          .toString()
          .trim();
        return remote.startsWith('file://')
          ? undefined
          : githubGitEnv((await api.execute('getRoomGitHubToken', { roomId: parentRoomId })).token);
      },
    });
    return undefined;
  } catch (error) {
    return `Your branch ${branch} could not be refreshed from origin (${error instanceof Error ? error.message.split('\n')[0] : String(error)}); fetch and sync it yourself before relying on it.`;
  }
}
