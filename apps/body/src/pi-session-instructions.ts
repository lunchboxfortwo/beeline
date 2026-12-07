import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { writePrivateFileAtomically } from './atomic-private-file.js';
import { piSessionFilePath } from './pi-turn-record.js';

export async function piCompactionMarker(session: string, env: Record<string, string>): Promise<string | undefined> {
  const file = await piSessionFilePath(env, session);
  if (!file) return undefined;
  try {
    let marker = '';
    for (const line of (await readFile(file, 'utf8')).split(/\r?\n/)) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      if (entry.type === 'compaction') marker = entry.id ?? entry.timestamp;
    }
    return marker;
  } catch { return undefined; }
}

/** Pi ignores ACP systemPrompt but replaces its own system prompt with
 * `<agent-dir>/SYSTEM.md`, read when its process starts. Write the session
 * rules there before session/new so they sit in Pi's system slot, once, and
 * survive compaction. Without a private agent dir the session cannot start. */
export async function installPiSystemPrompt(
  env: Record<string, string>,
  instructions: string,
): Promise<void> {
  const agentDir = env.PI_CODING_AGENT_DIR;
  if (!agentDir) throw new Error('Pi session has no PI_CODING_AGENT_DIR for its rules');
  await writePrivateFileAtomically(resolve(agentDir, 'SYSTEM.md'), instructions);
}

/** Update only generated prompts in this helper agent's own saved Pi homes. */
export async function retireStoredPiProfileLabels(runtimeDir: string): Promise<void> {
  const rooms = resolve(await realpath(runtimeDir), 'rooms');
  if (!(await lstat(rooms).catch(() => null))?.isDirectory()) return;
  for (const entry of await readdir(rooms, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const home of ['agent-home', 'scratch/agent-home']) {
      const file = resolve(rooms, entry.name, home, 'pi', 'SYSTEM.md');
      const actual = await realpath(file).catch(() => null);
      if (!actual || actual !== file || !actual.startsWith(rooms + sep)) continue;
      const stat = await lstat(actual).catch(() => null);
      if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024) continue;
      const instructions = await readFile(actual, 'utf8');
      const identity = instructions.replace(/^You are .+ in Beeline\. Stay .+ in every reply, including when a tool or permission blocks you\.$/m,
          'Use your current Beeline identity when you speak. If you need your name or handle, read the current member list.');
      if (identity === instructions) continue;
      const updated = identity.replace(/^Soul \([^\r\n]+\): /m, 'Soul: ');
      await writePrivateFileAtomically(actual, updated);
    }
  }
}
