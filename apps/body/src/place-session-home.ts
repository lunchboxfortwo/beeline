import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { McpServerWire } from './acp.js';
import { hostImportedMcpDeclarations, prepareRoomAgentHome } from './agent-home.js';
import { writePrivateFileAtomically } from './atomic-private-file.js';
import { machineCliProxyEndpoint } from './cliproxy.js';
import type { BodyConfig } from './config.js';
import { syncCornerBranch } from './corner-branch-sync.js';
import { installCornerGitHubWrappers } from './corner-github-auth.js';
import type { DaemonApiClient } from './daemon-api-client.js';
import { grantedHostRouteWires, grantedSquireHostRouteNames } from './host-mcp-route.js';
import { openRouterRoutingInput } from './openrouter-routing.js';
import { resourceCallFacts } from './resource-mcp-facade.js';
import type { SessionResources } from './session-resources.js';
import { SquireTaskRelay } from './squire-task-relay.js';
import { runOwnedFile } from './wait.js';
import { githubGitEnv } from './workspace-checkout.js';

/** Default feature branch for a corner when restore state has not named one yet. */
export function cornerFeatureBranch(placeId: string, featureBranch?: string): string {
  return featureBranch ?? `feature/corner-${placeId.replaceAll('-', '').slice(0, 12)}`;
}

/** Operator-imported host MCP routes excluding Squire's dedicated route. */
export function placeHostRouteWires(
  operatorHome: string,
  agentKind: BodyConfig['agentKind'],
  resourceAuthPath: string,
  auth: { placeId: string; resetId?: string; grantRunnerFile?: string },
): McpServerWire[] {
  const declarations = hostImportedMcpDeclarations({ operatorHome, agentKind });
  const squireRoutes = grantedSquireHostRouteNames(Object.keys(declarations), declarations);
  const hostRoutes = Object.keys(declarations).filter((name) => !squireRoutes.includes(name));
  if (!hostRoutes.length) return [];
  void writePrivateFileAtomically(resourceAuthPath, JSON.stringify(auth))
    .catch((error) => console.warn('[body] resource authorization file could not be written:', error));
  return grantedHostRouteWires(hostRoutes, operatorHome, declarations, resourceAuthPath);
}

/** Build a place's Squire relay bound to its daemon API and operator home. */
export function createPlaceSquireRelay(
  api: DaemonApiClient,
  agentId: string,
  roomId: string,
  operatorHome?: string,
): SquireTaskRelay {
  const logged = (label: string) => (error: unknown) => console.error(`[body] ${label}:`, error);
  return new SquireTaskRelay(
    agentId,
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
    operatorHome ?? homedir(),
    undefined,
    (decision) => void api.execute('postSquireApprovalDecision', { roomId, ...decision }).catch(logged('Squire approval decision not published')),
    (sessionId) => void api.execute('endComputerSession', { roomId, sessionId }).catch(logged('Squire session end not published')),
    (url, siteUrl) => void api.execute('forgetSquireSignIn', { url, ...(siteUrl ? { siteUrl } : {}) }).catch(logged('Squire sign-in removal failed')),
    async (service) =>
      (await api.execute('readAgentWorkbench', { roomId })).apps?.find(
        (app) => app.appKey === service.trim().toLowerCase() && app.transport === 'squire-api' && app.status === 'connected',
      )?.connectionReference,
    () => api.refreshMachineVault(),
  );
}

/** What a place session hands the home and branch helpers. */
export interface PlaceHomeInput {
  readonly config: BodyConfig;
  readonly placeId: string;
  readonly parentRoomId?: string;
  /** Authoritative corner reviewer state from the latest queue item, when known. */
  readonly isReviewer?: boolean;
  readonly roomStorage: { runtimeDir: string; placeId: string };
  /** The session's private home now, when it has one; else the configured agent home is used. */
  readonly homeRoot: () => string | undefined;
  readonly resources: SessionResources;
}

export function placeHomeOptions(input: PlaceHomeInput, root: string) {
  const { config } = input;
  return {
    root,
    roomStorage: input.roomStorage,
    failClosed: true,
    operatorHome: config.operatorHome,
    agentKind: config.agentKind,
    sharedSkills: config.sharedSkills,
    agentEnv: config.agentEnv,
    cliProxy: machineCliProxyEndpoint(),
    isReviewer: input.isReviewer ?? input.resources.context.configuration?.isReviewer === true,
  };
}

export function placeHomeMaskOptions(
  config: Pick<BodyConfig, 'sandboxMaskPaths'>,
): { sandboxMaskPaths: readonly string[] } | undefined {
  return config.sandboxMaskPaths?.length ? { sandboxMaskPaths: config.sandboxMaskPaths } : undefined;
}

/** Prepare the agent home once optional configuration has loaded. */
export async function prepareOptionalHome(input: PlaceHomeInput): Promise<void> {
  const { config } = input;
  const homeRoot = input.homeRoot();
  const configuration = input.resources.context.configuration;
  if (homeRoot) {
    const homeInput = {
      ...placeHomeOptions(input, homeRoot),
      ...openRouterRoutingInput(
        config,
        { model: configuration?.model ?? config.modelSelection?.model },
        undefined,
        {},
      ),
    };
    const maskOptions = placeHomeMaskOptions(config);
    if (maskOptions) await prepareRoomAgentHome(homeInput, maskOptions);
    else await prepareRoomAgentHome(homeInput);
  }
  await prepareGitHubLaunchers(input);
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
  const homeRoot = input.homeRoot();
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
      featureBranch: cornerFeatureBranch(placeId, input.resources.context.restore?.featureBranch),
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
  const branch = cornerFeatureBranch(placeId, input.resources.context.restore?.featureBranch);
  try {
    await syncCornerBranch({
      worktreePath: folder,
      featureBranch: branch,
      observedHeadSha: input.observedHeadSha,
      requiresAuthoritativeFetch: input.requiresAuthoritativeFetch,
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
