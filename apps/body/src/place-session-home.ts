import { removeRetiredStarterTurnRule } from '@beeline/api-contract/beeline-guides';
import { existsSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import type { McpServerWire } from './acp.js';
import { agentBehavior } from './agent-command.js';
import { hostImportedMcpDeclarations, prepareRoomAgentHome } from './agent-home.js';
import { writePrivateFileAtomically } from './atomic-private-file.js';
import type { sandboxMountPlan } from './bwrap-sandbox.js';
import { codegraphMcpServer } from './codegraph.js';
import { machineCliProxyEndpoint } from './cliproxy.js';
import type { BodyConfig } from './config.js';
import { syncCornerBranch } from './corner-branch-sync.js';
import { installCornerGitHubWrappers } from './corner-github-auth.js';
import type { DaemonApiClient } from './daemon-api-client.js';
import type { RoomShellCapability } from './harness-capabilities.js';
import { grantedHostRouteWires, grantedSquireHostRouteNames } from './host-mcp-route.js';
import { openRouterRoutingInput } from './openrouter-routing.js';
import { digestPiProvisionedStateSync, provisionPiRuntimeFiles } from './pi-retry-settings.js';
import type { PromptSurface } from './prompt-assembly.js';
import { resourceCallFacts } from './resource-mcp-facade.js';
import { roomPermissionDecision, unsandboxedPermissionDecision } from './room-permissions.js';
import { SessionRules } from './session-rules.js';
import type { SessionResources } from './session-resources.js';
import { SquireTaskRelay } from './squire-task-relay.js';
import { runOwnedFile } from './wait.js';
import { githubGitEnv, roomCheckoutPath } from './workspace-checkout.js';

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
    async (lease) => (await api.execute('refreshComputerSession', { roomId, ...lease })).live,
    (url, siteUrl) => void api.execute('forgetSquireSignIn', { url, ...(siteUrl ? { siteUrl } : {}) }).catch(logged('Squire sign-in removal failed')),
    async (service) =>
      (await api.execute('readAgentWorkbench', { roomId })).apps?.find(
        (app) => app.appKey === service.trim().toLowerCase() && app.transport === 'squire-api' && app.status === 'connected',
      )?.connectionReference,
    () => api.refreshMachineVault(),
  );
}

/** Build the codegraph MCP wire for a place when available. */
export function placeCodegraphServer(
  config: BodyConfig,
  supervisorRoot: string,
  placeId: string,
  folder: string,
  corner: boolean,
  repository: SessionResources['context']['repository'],
) {
  const codegraphFolder =
    !corner && repository?.resolution === 'repository' && repository.remote
      ? roomCheckoutPath({ roomId: placeId, supervisorRoot, remote: repository.remote, targetBranch: repository.targetBranch || 'main' })
      : folder;
  const server = codegraphMcpServer(config, codegraphFolder, { readonly: !corner });
  return server ? [server] : [];
}

/** Build the ACP permission handler for a place session's sandbox and edit mode. */
export function placePermissionHandler(
  editing: boolean,
  sandboxed: boolean,
  folder: string,
  mountedServers: string[],
  hostServers: string[],
  attachScratchRoot?: string,
  plan?: ReturnType<typeof sandboxMountPlan>,
  sandboxHome?: string,
) {
  if (editing) return async () => 'allow' as const;
  if (sandboxed) {
    return async (request: Parameters<typeof roomPermissionDecision>[0]) =>
      roomPermissionDecision(request, {
        mountedServers,
        hostServers,
        shellSandboxed: true,
        ...(attachScratchRoot ? { attachmentsDir: join(attachScratchRoot, 'attachments') } : {}),
        ...(plan ? { sandboxPlan: plan } : {}),
        ...(sandboxHome ? { sandboxHome } : {}),
      });
  }
  return async (request: Parameters<typeof unsandboxedPermissionDecision>[0]) =>
    unsandboxedPermissionDecision(request, folder, { mountedServers, hostServers });
}

/** Derive surface, soul, and SessionRules for a started place session. */
export function placeSessionRules(
  corner: boolean,
  sandboxed: boolean,
  config: BodyConfig,
  context: SessionResources['context'],
  agent: { publicKey: string; name: string },
  command: string,
  agentEnv: Record<string, string>,
  featureBranch: string,
  targetBranch: string,
  isReviewer: boolean,
  reviewerHandle: string | undefined,
  shellCapability: RoomShellCapability,
  writableHome?: string,
) {
  const { configuration, roster, repository, restore } = context;
  const self = roster?.members.find((member) => member.identityId === agent.publicKey);
  const repositoryBacked = repository?.resolution === 'repository';
  const surface: PromptSurface = corner
    ? repository?.resolution === 'none' ? 'repo-less-corner' : 'code-corner'
    : repository?.directParticipants?.length === 2 ? 'dm' : 'room';
  const storedSoul = configuration?.soul ?? self?.soul;
  const soul = storedSoul && (agentEnv.BEELINE_FREE_AGENT_ID || agentEnv.BEELINE_FREE_AGENT_MODEL_TOKEN)
    ? { ...storedSoul, instructions: removeRetiredStarterTurnRule(storedSoul.instructions) }
    : storedSoul;
  const sessionRules = new SessionRules(
    {
      squireAvailable: true,
      surface,
      repositoryPending: !repository || repository.resolution === 'unverified',
      agentName: self?.name ?? agent.name,
      machineHost: { hostname: hostname() },
      ...(soul ? { soul } : {}),
      agentCommand: command,
      ...(corner && repositoryBacked ? { worktree: { featureBranch, targetBranch } } : {}),
      ...(!corner && repositoryBacked && repository?.key ? { repository: { name: repository.key, branch: targetBranch } } : {}),
      ...(reviewerHandle ? { reviewerHandle } : {}),
      reviewer: isReviewer,
      ...(sandboxed && !corner && writableHome ? { writableHome } : {}),
      ...(shellCapability === 'runs'
        ? { shell: { available: true } as const }
        : shellCapability === 'refused'
          ? { shell: { available: false, ...(config.shellUnavailableDetail ? { detail: config.shellUnavailableDetail } : {}) } as const }
          : {}),
    },
    corner && repositoryBacked,
    restore?.brief,
  );
  return { surface, soul, sessionRules };
}

/** What a place session hands the home and branch helpers. */
export interface PlaceHomeInput {
  readonly config: BodyConfig;
  readonly placeId: string;
  readonly parentRoomId?: string;
  /** Authoritative corner reviewer state from the latest queue item, when known. */
  readonly isReviewer?: boolean;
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
      isReviewer: input.isReviewer ?? configuration?.isReviewer === true,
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
  const selectedModel =
    queuedModel ?? input.selectedModel?.() ?? input.resources.context.configuration?.model ?? input.config.modelSelection?.model;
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
