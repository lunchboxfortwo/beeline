import { type AcpClient } from './acp.js';
import { answer } from './wait.js';

/**
 * All production ACP process starts and stops pass through this module. A
 * caller with a signal owns its own abort-to-stop for the client's lifetime.
 */
export async function startAgentProcess(client: AcpClient, signal?: AbortSignal): Promise<void> {
  try {
    await client.startProcess(signal);
  } catch (error) {
    await client.stopProcess().catch(() => undefined);
    throw error;
  }
}
export async function stopAgentProcess(client: AcpClient): Promise<void> {
  await client.stopProcess();
}

export const DEFAULT_SESSION_IDLE_MS = 30 * 60_000;
export function resolveSessionIdleMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.BEELINE_BODY_SESSION_IDLE_MS);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_SESSION_IDLE_MS;
}

/**
 * Places with a live session, across every agent this helper hosts. Storage
 * sweeps skip them and try again on their next pass; a session never waits
 * for a sweep.
 */
export class HostPlaces {
  private static readonly live = new Map<string, number>();
  private static readonly maintained = new Map<string, Promise<void>>();
  private static hostSweep = false;

  static enter(key: string): void {
    this.live.set(key, (this.live.get(key) ?? 0) + 1);
  }
  static leave(key: string): void {
    const count = (this.live.get(key) ?? 0) - 1;
    if (count > 0) this.live.set(key, count);
    else this.live.delete(key);
  }
  static get hostStoragePaused(): boolean {
    return this.hostSweep;
  }

  /** Run `task` only while no session serves `key`. */
  static async withIdleHostRoom(
    key: string,
    task: () => Promise<void>,
    { waitForMaintenance = false } = {},
  ): Promise<boolean> {
    let pending: Promise<void> | undefined;
    while ((pending = this.maintained.get(key))) {
      if (!waitForMaintenance || this.live.has(key)) return false;
      await pending;
    }
    if (this.live.has(key)) return false;
    let release!: () => void;
    this.maintained.set(key, answer<void>('room storage maintenance', [], ({ resolve }) => {
      release = resolve;
    }));
    try {
      await task();
      return true;
    } finally {
      this.maintained.delete(key);
      release();
    }
  }

  /** One whole-host sweep at a time; live sessions keep running beside it. */
  static async withIdleHostStorage(task: () => Promise<void>): Promise<boolean> {
    if (this.hostSweep) return false;
    this.hostSweep = true;
    try {
      await task();
      return true;
    } finally {
      this.hostSweep = false;
    }
  }
}
