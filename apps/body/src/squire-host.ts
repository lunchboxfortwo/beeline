/**
 * Trusty Squire's host rewrite: one Chrome, one broker socket, many façades.
 *
 * Each granted sandbox bind-mounts the host's ~/.trusty-squire read-write.
 * The façade connects to mcp.sock there. Squire runs the broker outside
 * those sandboxes through its own user service.
 */
import { accessSync, constants as fsConstants, existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSquireBrokerLink } from './squire-broker-link.js';
import { connect } from './wait.js';

export const SQUIRE_BROKER_UNAVAILABLE = 'broker unavailable';
export const TRUSTY_SQUIRE_BROKER_UNIT_NAME = 'trusty-squire-broker.service';
/** Hidden CLI flag so a bundled `beeline` process can be the façade child. */
export const SQUIRE_FACADE_FLAG = '--squire-facade';

export type SquireHostPaths = {
  readonly dir: string;
  readonly profileDir: string;
  readonly configHome: string;
  readonly brokerSocket: string;
  /**
   * Squire's own shared MCP listener socket (`bot/broker/mcp-socket-path.js`
   * `sharedMcpSocketPath()`): `<dir>/mcp.sock` for the canonical profile dir
   * Beeline always configures. This is what `runSquireBrokerLink` connects
   * to — a different socket from `brokerSocket`, the broker's own wire
   * control protocol.
   */
  readonly mcpSocket: string;
};

/** Host paths derived from the operator home, never from a sandbox $HOME. */
export function squireHostPaths(home: string): SquireHostPaths {
  const dir = join(resolve(home), '.trusty-squire');
  return {
    dir,
    profileDir: join(dir, 'chrome-profile'),
    configHome: join(resolve(home), '.config'),
    brokerSocket: join(dir, 'broker.sock'),
    mcpSocket: join(dir, 'mcp.sock'),
  };
}

export function squireHostRewriteEnv(home: string): Record<string, string> {
  const paths = squireHostPaths(home);
  return {
    TRUSTY_SQUIRE_PROFILE_DIR: paths.profileDir,
    XDG_CONFIG_HOME: paths.configHome,
    TRUSTY_SQUIRE_BROKER_SOCKET: paths.brokerSocket,
  };
}

export function ensureSquireHostDir(home: string): SquireHostPaths {
  const paths = squireHostPaths(home);
  mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  mkdirSync(paths.profileDir, { recursive: true, mode: 0o700 });
  return paths;
}

/** Squire's managed-broker marker file (`dist/bot/broker/managed-marker.js`). */
export const SQUIRE_BROKER_UNIT_MARKER_FILE = '.trusty-squire-broker-unit.json';

/**
 * Whether this process can write into the broker's own directory — the bind
 * `squireHostBindPaths` grants only to a façade whose Squire route was
 * actually rewritten. A read-only bind mount does not stop a process from
 * `connect()`ing a Unix socket underneath it (connecting is not a
 * filesystem write), so socket reachability alone cannot tell a granted
 * façade from an unrelated one — only this can. Required alongside
 * `squireBrokerSocketReady`: without it, an unrelated `mcp` grant's façade
 * would reach the real broker over its shared MCP socket just as
 * successfully as a Squire-granted one.
 */
export function squireHostDirWritable(socketPath: string): boolean {
  try {
    accessSync(dirname(socketPath), fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Probe the MCP listener itself so a stale socket file never reports ready. */
export async function squireBrokerSocketReady(socketPath: string): Promise<boolean> {
  const probe = await connect(socketPath, { peer: 'Trusty Squire broker' }).catch(() => undefined);
  probe?.destroy();
  return probe !== undefined;
}

/**
 * The per-client façade entry: the compiled module beside this one, its source
 * through tsx in a source checkout, or the bundled CLI plus its hidden flag —
 * the single-file release bundle has no sibling module to spawn.
 */
export type SquireAgentScope = {
  readonly agentId: string;
  readonly roomId: string;
  readonly relay?: { readonly url: string; readonly token: string };
};

export function squireFacadeLaunch(
  home: string,
  scope: SquireAgentScope,
): {
  command: string;
  args: string[];
  env: Record<string, string>;
} {
  if (!scope.agentId || !scope.roomId) throw new Error('Squire agent and chat IDs are required');
  const env = scope.relay
    ? {
        BEELINE_SQUIRE_RELAY_URL: scope.relay.url,
        BEELINE_SQUIRE_RELAY_TOKEN: scope.relay.token,
      }
    : squireHostRewriteEnv(home);
  const meta = import.meta.url;
  if (meta.startsWith('beeline:')) {
    const entry = process.argv[1];
    if (!entry) throw new Error('Squire façade cannot resolve the Beeline CLI entry');
    return { command: process.execPath, args: [entry, SQUIRE_FACADE_FLAG], env };
  }
  const js = fileURLToPath(new URL('./squire-facade.js', meta));
  if (existsSync(js)) return { command: process.execPath, args: [js], env };
  const ts = fileURLToPath(new URL('./squire-facade.ts', meta));
  if (existsSync(ts)) {
    const tsx = createRequire(meta).resolve('tsx');
    return { command: process.execPath, args: ['--import', tsx, ts], env };
  }
  throw new Error('Squire façade entry not found next to the Beeline helper');
}

/**
 * The façade's whole session, connect-only. `squireHostDirWritable` +
 * `squireBrokerSocketReady` are the fast pre-check (near-instant refusal
 * when this façade has no Squire grant, or the broker is plainly absent);
 * `runSquireBrokerLink` (`squire-broker-link.ts`) is the actual MCP
 * transport for the rest of the process's life, including every later
 * reconnect — it never delegates to Squire's own `server` subcommand, so
 * there is nothing left that can fall through to an on-demand broker launch.
 */
export async function runSquireFacade(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  // The route carries the host directory even when the sandbox has its own HOME.
  // Squire can put its control socket elsewhere, but its canonical MCP listener
  // is always in this directory.
  const mcpSocket = env.TRUSTY_SQUIRE_BROKER_SOCKET
    ? join(dirname(env.TRUSTY_SQUIRE_BROKER_SOCKET), 'mcp.sock')
    : squireHostPaths(env.HOME?.trim() || homedir()).mcpSocket;
  if (!squireHostDirWritable(mcpSocket) || !(await squireBrokerSocketReady(mcpSocket))) {
    process.stderr.write(
      `${SQUIRE_BROKER_UNAVAILABLE}: ${TRUSTY_SQUIRE_BROKER_UNIT_NAME} is not reachable at ${mcpSocket}\n`,
    );
    process.exitCode = 1;
    return;
  }
  // The broker's wire protocol requires an identity line (`listenSharedMcp`),
  // but #1790's per-agent value never affected a session (browser sessions
  // are owned by the MCP connection, not this string) and its generator is
  // already gone (#1797) — every façade is this one helper process.
  const { ok } = await runSquireBrokerLink({
    agentId: 'beeline-helper',
    socketPath: mcpSocket,
  });
  // Squire's own `bin.js` force-exits after its relay resolves for the same
  // reason: once stdin has been read in flowing mode there is no natural
  // "idle" for Node to exit on, so a process relying on that alone would
  // hang forever after a clean stop/give-up instead of returning control to
  // whatever spawned it.
  process.exit(ok ? 0 : 1);
}
