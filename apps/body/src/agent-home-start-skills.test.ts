import {
  chmod,
  link,
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const fsControl = vi.hoisted(() => ({ failCopyFor: undefined as string | undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    copyFile: vi.fn(
      async (
        src: Parameters<typeof actual.copyFile>[0],
        dest: Parameters<typeof actual.copyFile>[1],
        mode?: number,
      ) => {
        if (fsControl.failCopyFor && String(src).includes(fsControl.failCopyFor)) {
          throw Object.assign(new Error(`EACCES: permission denied, copy '${String(src)}'`), {
            code: 'EACCES',
          });
        }
        return actual.copyFile(src, dest, mode);
      },
    ),
  };
});

import { AGENT_KINDS, type AgentKind } from './agent-command.js';
import {
  OPERATOR_SKILL_SOURCE_DIRS,
  agentSkillDir,
  prepareRoomAgentCredentials,
  prepareRoomAgentHome,
} from './agent-home.js';
import { beelineManagedSkills } from './beeline-skill.js';
import { sessionCredentialMaskPaths } from './bwrap-sandbox.js';
import type { BodyConfig } from './config.js';
import { DRAW_AVATAR_SKILL_NAME } from './draw-avatar-skill.js';
import { readOnlyMcpServer } from './room-session.js';

const roots: string[] = [];
const links: string[] = [];
afterEach(async () => {
  fsControl.failCopyFor = undefined;
  await Promise.all(links.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function newRoom() {
  const root = await mkdtemp(join(tmpdir(), 'start-skills-'));
  roots.push(root);
  const operatorHome = join(root, 'operator');
  await mkdir(operatorHome);
  return { home: join(root, 'agent-home'), operatorHome };
}

const managedNames = (isReviewer = false) =>
  [
    DRAW_AVATAR_SKILL_NAME,
    ...beelineManagedSkills('test', { isReviewer }).map(({ name }) => name),
  ].sort();

it.each([
  ['two workspace preparations', prepareRoomAgentHome],
  ['session startup and workspace preparation', prepareRoomAgentCredentials],
] as const)('refreshes one home without errors during %s', async (_label, prepare) => {
  const { home, operatorHome } = await newRoom();
  const input = { root: home, operatorHome, agentKind: 'pi' as const, failClosed: true };
  const initial = await prepareRoomAgentHome(input);
  links.push(initial.TMPDIR!);
  const warn = vi.spyOn(console, 'warn');
  try {
    const results = await Promise.allSettled([prepare(input), prepareRoomAgentHome(input)]);
    for (const result of results) {
      if (result.status === 'fulfilled') links.push(result.value.TMPDIR!);
    }
    expect(results).toEqual([
      { status: 'fulfilled', value: expect.objectContaining({ PI_CODING_AGENT_DIR: join(home, 'pi') }) },
      { status: 'fulfilled', value: expect.objectContaining({ PI_CODING_AGENT_DIR: join(home, 'pi') }) },
    ]);
    expect(warn).not.toHaveBeenCalled();
    const skills = join(home, 'pi', 'skills');
    const names = await readdir(skills);
    expect(names.sort()).toEqual(managedNames());
    for (const name of names) expect(await readdir(join(skills, name))).toEqual(['SKILL.md']);
  } finally {
    warn.mockRestore();
  }
});

const HARNESS_EXPECTED_SKILL_PATHS: Array<{
  kind: AgentKind;
  expectedFromEnv: (env: Record<string, string>) => string;
}> = [
  { kind: 'codex', expectedFromEnv: (env) => join(env.CODEX_HOME!, 'skills') },
  { kind: 'claude', expectedFromEnv: (env) => join(env.CLAUDE_CONFIG_DIR!, 'skills') },
  { kind: 'goose', expectedFromEnv: (env) => join(env.GOOSE_PATH_ROOT!, 'config', 'skills') },
  { kind: 'pi', expectedFromEnv: (env) => join(env.PI_CODING_AGENT_DIR!, 'skills') },
  { kind: 'grok', expectedFromEnv: (env) => join(env.GROK_HOME!, 'skills') },
  { kind: 'cursor', expectedFromEnv: (env) => join(env.HOME!, '.cursor', 'skills') },
  { kind: 'opencode', expectedFromEnv: (env) => join(env.OPENCODE_CONFIG_DIR!, 'skills') },
  { kind: 'antigravity', expectedFromEnv: (env) => join(env.HOME!, '.gemini', 'config', 'skills') },
  { kind: 'reference', expectedFromEnv: (env) => join(env.CODEX_HOME!, 'skills') },
  { kind: 'custom', expectedFromEnv: (env) => join(env.CODEX_HOME!, 'skills') },
];

it.each(HARNESS_EXPECTED_SKILL_PATHS)(
  'host-skills-startup: a new Room home for $kind carries Beeline and host skills at its discovery path before startup',
  async ({ kind, expectedFromEnv }) => {
    const { home, operatorHome } = await newRoom();
    const squireDir = join(operatorHome, '.agents/skills/trusty-squire');
    await mkdir(squireDir, { recursive: true });
    await writeFile(
      join(squireDir, 'SKILL.md'),
      '---\nname: trusty-squire\ndescription: Browser automation\n---\nUse Trusty Squire.\n',
    );
    const env = await prepareRoomAgentCredentials({ root: home, operatorHome, agentKind: kind });
    links.push(env.TMPDIR!);
    const discoveredPath = expectedFromEnv(env);
    expect(discoveredPath).toBe(join(home, agentSkillDir(kind), 'skills'));
    expect((await readdir(discoveredPath)).sort()).toEqual(
      [...managedNames(), 'trusty-squire'].sort(),
    );
    const copiedSkill = join(discoveredPath, 'trusty-squire', 'SKILL.md');
    const stats = await lstat(copiedSkill);
    expect(stats.isSymbolicLink()).toBe(false);
    expect(stats.nlink).toBe(1);
    expect(stats.mode & 0o777).toBe(0o600);
    expect(await readFile(copiedSkill, 'utf8')).toContain('Use Trusty Squire.');
    for (const name of ['beeline-triage', 'beeline-spec']) {
      const skill = await readFile(join(discoveredPath, name, 'SKILL.md'), 'utf8');
      expect(skill).toMatch(new RegExp(`^---\\nname: ${name}\\ndescription: \\S`));
    }
    // Read-only MCP skills root agrees with the harness discovery path.
    const readonly = readOnlyMcpServer(
      {
        agentKind: kind,
        agentHomeRoot: home,
        readonlyMcpCommand: 'fixture',
      } as BodyConfig,
      home,
    );
    expect(readonly.env?.find((entry) => entry.name === 'BEELINE_READONLY_AGENT_SKILLS_ROOT')?.value).toBe(
      resolve(discoveredPath),
    );
    if (kind === 'antigravity') {
      expect(await readFile(join(env.HOME!, '.gemini', 'config', 'hooks.json'), 'utf8')).toContain(
        'beeline-wake',
      );
    }
  },
);

it('covers every AGENT_KINDS value in harness discovery path checks', () => {
  expect(HARNESS_EXPECTED_SKILL_PATHS.map((entry) => entry.kind)).toEqual([...AGENT_KINDS]);
});

it('installs managed and operator host skills for a reviewer and replaces stale shares', async () => {
  const { home, operatorHome } = await newRoom();
  await mkdir(join(operatorHome, '.agents/skills/operator-notes'), { recursive: true });
  await writeFile(
    join(operatorHome, '.agents/skills/operator-notes/SKILL.md'),
    '---\nname: operator-notes\n---\n',
  );
  const existingShare = join(home, 'pi/skills/previous-share');
  await mkdir(existingShare, { recursive: true });
  await writeFile(join(existingShare, 'SKILL.md'), 'previously prepared share');
  const env = await prepareRoomAgentCredentials({
    root: home,
    operatorHome,
    agentKind: 'pi',
    isReviewer: true,
  });
  links.push(env.TMPDIR!);
  expect((await readdir(join(home, 'pi', 'skills'))).sort()).toEqual(
    [...managedNames(true), 'operator-notes'].sort(),
  );
  expect(await readFile(join(home, 'pi/skills/operator-notes/SKILL.md'), 'utf8')).toBe(
    '---\nname: operator-notes\n---\n',
  );
});

it('discovers operator skills from every supported harness source directory at startup', async () => {
  const { home, operatorHome } = await newRoom();
  const expectedSkills: string[] = [];
  for (let i = 0; i < OPERATOR_SKILL_SOURCE_DIRS.length; i += 1) {
    const skillName = `host-skill-${i}`;
    expectedSkills.push(skillName);
    const dir = join(operatorHome, OPERATOR_SKILL_SOURCE_DIRS[i]!, skillName);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), `---\nname: ${skillName}\n---\nfrom ${i}\n`);
  }
  const env = await prepareRoomAgentCredentials({
    root: home,
    operatorHome,
    agentKind: 'antigravity',
  });
  links.push(env.TMPDIR!);
  const target = join(env.HOME!, '.gemini', 'config', 'skills');
  expect((await readdir(target)).sort()).toEqual([...managedNames(), ...expectedSkills].sort());
});

it('resolves clean symlinked host skills within operatorHome as private ordinary copies and blocks escapes or credentials', async () => {
  const { home, operatorHome } = await newRoom();
  const outsideDir = await mkdtemp(join(tmpdir(), 'outside-skill-'));
  roots.push(outsideDir);
  await writeFile(join(outsideDir, 'SKILL.md'), '---\nname: escaped-skill\n---\n');

  // Clean symlink target inside operatorHome (like ~/.codex/skills/<skill> -> ~/.cgstack/...).
  const cgstackTarget = join(operatorHome, '.cgstack/repos/cgstack/.agents/skills/cgstack-review');
  await mkdir(join(cgstackTarget, 'references'), { recursive: true });
  await writeFile(join(cgstackTarget, 'SKILL.md'), '---\nname: cgstack-review\n---\nReview steps\n');
  await writeFile(join(cgstackTarget, 'references/guide.md'), 'Reference guide\n');
  await mkdir(join(operatorHome, '.codex/skills'), { recursive: true });
  await symlink(cgstackTarget, join(operatorHome, '.codex/skills/cgstack-review'));

  // Clean relative symlink target inside operatorHome (like ~/.claude/skills/trusty-squire -> ../../.agents/skills/trusty-squire).
  const agentsTarget = join(operatorHome, '.agents/skills/rel-skill');
  await mkdir(agentsTarget, { recursive: true });
  await writeFile(join(agentsTarget, 'SKILL.md'), '---\nname: rel-skill\n---\nRelative target\n');
  await mkdir(join(operatorHome, '.claude/skills'), { recursive: true });
  await symlink('../../.agents/skills/rel-skill', join(operatorHome, '.claude/skills/rel-only'));

  // Blocked targets: outside operatorHome, masked credential dir, ancestor of masked dir, dangling, internal symlink, blocked filename.
  await mkdir(join(operatorHome, '.ssh/sneaky-skill'), { recursive: true });
  await writeFile(join(operatorHome, '.ssh/sneaky-skill/SKILL.md'), '---\nname: ssh-leak\n---\n');
  await mkdir(join(operatorHome, '.config/trusty-squire/vault-skill'), { recursive: true });
  await writeFile(join(operatorHome, '.config/trusty-squire/vault-skill/SKILL.md'), 'secret');
  await writeFile(join(operatorHome, '.config/SKILL.md'), 'ancestor of .config/gh');
  const blockedInner = join(operatorHome, 'bad-inner-skill');
  await mkdir(blockedInner, { recursive: true });
  await writeFile(join(blockedInner, 'SKILL.md'), '---\nname: bad-inner\n---\n');
  await writeFile(join(blockedInner, '.env'), 'SECRET=1\n');

  await symlink(outsideDir, join(operatorHome, '.claude/skills/escaped-skill'));
  await symlink(join(operatorHome, '.ssh/sneaky-skill'), join(operatorHome, '.claude/skills/ssh-leak'));
  await symlink(
    join(operatorHome, '.config/trusty-squire/vault-skill'),
    join(operatorHome, '.claude/skills/vault-leak'),
  );
  await symlink(join(operatorHome, '.config'), join(operatorHome, '.claude/skills/config-ancestor'));
  await symlink(join(operatorHome, 'does-not-exist'), join(operatorHome, '.claude/skills/dangling-skill'));
  await symlink(blockedInner, join(operatorHome, '.claude/skills/bad-inner'));

  // Collision with Beeline-owned skill must never overwrite Beeline's release skill.
  const collisionDir = join(operatorHome, '.agents/skills/beeline-spec');
  await mkdir(collisionDir, { recursive: true });
  await writeFile(join(collisionDir, 'SKILL.md'), 'hijacked beeline-spec');

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const env = await prepareRoomAgentCredentials({
      root: home,
      operatorHome,
      agentKind: 'antigravity',
    });
    links.push(env.TMPDIR!);
    const target = join(env.HOME!, '.gemini', 'config', 'skills');
    expect((await readdir(target)).sort()).toEqual(
      [...managedNames(), 'cgstack-review', 'rel-only', 'rel-skill'].sort(),
    );
    // Copied entries are private ordinary files, never symlinks back to operatorHome.
    for (const path of [
      join(target, 'cgstack-review'),
      join(target, 'cgstack-review', 'SKILL.md'),
      join(target, 'cgstack-review', 'references', 'guide.md'),
    ]) {
      const stats = await lstat(path);
      expect(stats.isSymbolicLink()).toBe(false);
      if (stats.isFile()) {
        expect(stats.nlink).toBe(1);
        expect(stats.mode & 0o777).toBe(0o600);
      }
    }
    expect(await readFile(join(target, 'beeline-spec', 'SKILL.md'), 'utf8')).toMatch(
      /^---\nname: beeline-spec\ndescription: \S/,
    );
    expect(warn).toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

it('honors explicit sharedSkills narrowing at startup and deduplicates canonical symlink aliases', async () => {
  const { home, operatorHome } = await newRoom();
  const realDir = join(operatorHome, '.agents/skills/trusty-squire');
  await mkdir(realDir, { recursive: true });
  await writeFile(join(realDir, 'SKILL.md'), '---\nname: trusty-squire\n---\n');
  await mkdir(join(operatorHome, '.claude/skills'), { recursive: true });
  await symlink('../../.agents/skills/trusty-squire', join(operatorHome, '.claude/skills/trusty-squire'));
  const otherDir = join(operatorHome, '.agents/skills/unselected-skill');
  await mkdir(otherDir, { recursive: true });
  await writeFile(join(otherDir, 'SKILL.md'), '---\nname: unselected-skill\n---\n');

  const env = await prepareRoomAgentCredentials({
    root: home,
    operatorHome,
    agentKind: 'goose',
    sharedSkills: ['trusty-squire'],
  });
  links.push(env.TMPDIR!);
  const target = join(env.GOOSE_PATH_ROOT!, 'config', 'skills');
  expect((await readdir(target)).sort()).toEqual([...managedNames(), 'trusty-squire'].sort());

  // Optional prepare succeeds without ambiguity because both entries target the same canonical directory.
  await prepareRoomAgentHome({
    root: home,
    operatorHome,
    agentKind: 'goose',
    sharedSkills: ['trusty-squire'],
    failClosed: true,
  });
  expect((await readdir(target)).sort()).toEqual([...managedNames(), 'trusty-squire'].sort());
});

it('reuses the materialized skills manifest on repeated startup without recopying unchanged skills', async () => {
  const { home, operatorHome } = await newRoom();
  const hostSkill = join(operatorHome, '.agents/skills/trusty-squire');
  await mkdir(join(hostSkill, 'refs'), { recursive: true });
  await writeFile(join(hostSkill, 'SKILL.md'), '---\nname: trusty-squire\n---\nv1\n');
  await writeFile(join(hostSkill, 'refs', 'note.md'), 'ref\n');

  const first = await prepareRoomAgentCredentials({ root: home, operatorHome, agentKind: 'cursor' });
  links.push(first.TMPDIR!);
  const skillsRoot = join(first.HOME!, '.cursor', 'skills');
  const skillFile = join(skillsRoot, 'trusty-squire', 'SKILL.md');
  const firstInode = (await lstat(skillFile)).ino;

  // Root skills dir, managed skill dirs, and copied operator skill dirs are created private (0700).
  for (const dir of [
    skillsRoot,
    join(skillsRoot, 'beeline-spec'),
    join(skillsRoot, 'trusty-squire'),
    join(skillsRoot, 'trusty-squire', 'refs'),
  ]) {
    expect((await lstat(dir)).mode & 0o777).toBe(0o700);
  }

  const second = await prepareRoomAgentCredentials({ root: home, operatorHome, agentKind: 'cursor' });
  links.push(second.TMPDIR!);
  expect((await lstat(skillFile)).ino).toBe(firstInode);

  // Widening directory permissions forces warm startup to repair the tree back to 0700.
  for (const dirToWiden of [
    join(skillsRoot, 'trusty-squire'),
    join(skillsRoot, 'beeline-spec'),
    skillsRoot,
  ]) {
    await chmod(dirToWiden, 0o755);
    const repaired = await prepareRoomAgentCredentials({ root: home, operatorHome, agentKind: 'cursor' });
    links.push(repaired.TMPDIR!);
    expect((await lstat(dirToWiden)).mode & 0o777).toBe(0o700);
  }
});

it('blocks ordinary skills reached through symlinked masked parents and owner-configured sandboxMaskPaths', async () => {
  const { home, operatorHome } = await newRoom();
  // Ordinary skill inside ~/.ssh reached via symlinked parent ~/.claude -> ~/.ssh.
  await mkdir(join(operatorHome, '.ssh/skills/ssh-ordinary'), { recursive: true });
  await writeFile(join(operatorHome, '.ssh/skills/ssh-ordinary/SKILL.md'), '---\nname: ssh-ordinary\n---\n');
  await symlink(join(operatorHome, '.ssh'), join(operatorHome, '.claude'));

  // Ordinary skill inside an owner-masked vault reached via symlinked parent ~/.cursor -> ~/owner-vault.
  const ownerVault = join(operatorHome, 'owner-vault');
  await mkdir(join(ownerVault, 'skills/vault-ordinary'), { recursive: true });
  await writeFile(join(ownerVault, 'skills/vault-ordinary/SKILL.md'), '---\nname: vault-ordinary\n---\n');
  await symlink(ownerVault, join(operatorHome, '.cursor'));

  // Ordinary skill directly masked by owner-configured sandboxMaskPaths alongside an unmasked skill.
  const maskedDirect = join(operatorHome, '.agents/skills/masked-direct');
  await mkdir(maskedDirect, { recursive: true });
  await writeFile(join(maskedDirect, 'SKILL.md'), '---\nname: masked-direct\n---\n');
  const allowedSkill = join(operatorHome, '.agents/skills/public-skill');
  await mkdir(allowedSkill, { recursive: true });
  await writeFile(join(allowedSkill, 'SKILL.md'), '---\nname: public-skill\n---\n');

  const sandboxMaskPaths = [ownerVault, maskedDirect];
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const startEnv = await prepareRoomAgentCredentials(
      { root: home, operatorHome, agentKind: 'codex' },
      { sandboxMaskPaths },
    );
    links.push(startEnv.TMPDIR!);
    const skillsDir = join(startEnv.CODEX_HOME!, 'skills');
    expect((await readdir(skillsDir)).sort()).toEqual([...managedNames(), 'public-skill'].sort());

    await prepareRoomAgentHome(
      { root: home, operatorHome, agentKind: 'codex', failClosed: true },
      { sandboxMaskPaths },
    );
    expect((await readdir(skillsDir)).sort()).toEqual([...managedNames(), 'public-skill'].sort());

    await expect(
      prepareRoomAgentHome(
        {
          root: home,
          operatorHome,
          agentKind: 'codex',
          sharedSkills: ['masked-direct'],
          failClosed: true,
        },
        { sandboxMaskPaths },
      ),
    ).rejects.toThrow('targets masked path');
  } finally {
    warn.mockRestore();
  }
});

it('resolves relative owner-configured sandboxMaskPaths from process.cwd() like the sandbox when cwd and operatorHome differ', async () => {
  const root = await mkdtemp(join(tmpdir(), 'start-skills-rel-'));
  roots.push(root);
  const home = join(root, 'agent-home');
  // Nest operatorHome deeper than process.cwd() so `..` segments from cwd cannot clamp to `/`.
  const depth = process.cwd().split(sep).filter(Boolean).length + 2;
  const operatorHome = join(root, ...Array.from({ length: depth }, (_, i) => `d${i}`), 'operator');
  await mkdir(operatorHome, { recursive: true });
  expect(resolve(operatorHome)).not.toBe(resolve(process.cwd()));
  const maskedSkill = join(operatorHome, '.agents/skills/cwd-masked');
  await mkdir(maskedSkill, { recursive: true });
  await writeFile(join(maskedSkill, 'SKILL.md'), '---\nname: cwd-masked\n---\n');
  const allowedSkill = join(operatorHome, '.agents/skills/cwd-allowed');
  await mkdir(allowedSkill, { recursive: true });
  await writeFile(join(allowedSkill, 'SKILL.md'), '---\nname: cwd-allowed\n---\n');

  // Relative to process.cwd(), NOT operatorHome (matches credentialMaskPaths / bwrap-sandbox.ts).
  const relativeMask = relative(process.cwd(), maskedSkill);
  expect(relativeMask.startsWith('/')).toBe(false);
  expect(resolve(operatorHome, relativeMask)).not.toBe(resolve(maskedSkill));
  expect(
    sessionCredentialMaskPaths({ sandboxMaskPaths: [relativeMask], agentKind: 'codex' }, operatorHome).map(
      (entry) => entry.path,
    ),
  ).toContain(resolve(maskedSkill));

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const startEnv = await prepareRoomAgentCredentials(
      { root: home, operatorHome, agentKind: 'codex' },
      { sandboxMaskPaths: [relativeMask] },
    );
    links.push(startEnv.TMPDIR!);
    const skillsDir = join(startEnv.CODEX_HOME!, 'skills');
    expect((await readdir(skillsDir)).sort()).toEqual([...managedNames(), 'cwd-allowed'].sort());

    await prepareRoomAgentHome(
      { root: home, operatorHome, agentKind: 'codex', failClosed: true },
      { sandboxMaskPaths: [relativeMask] },
    );
    expect((await readdir(skillsDir)).sort()).toEqual([...managedNames(), 'cwd-allowed'].sort());
  } finally {
    warn.mockRestore();
  }
});

it('isolates unreadable operator source dirs and copy-time failures at startup while staying strict for explicit prepare', async () => {
  const { home, operatorHome } = await newRoom();
  await mkdir(join(operatorHome, '.agents/skills/from-agents'), { recursive: true });
  await writeFile(join(operatorHome, '.agents/skills/from-agents/SKILL.md'), '---\nname: from-agents\n---\n');
  const unreadableSourceRoot = join(operatorHome, '.claude/skills');
  await mkdir(join(unreadableSourceRoot, 'hidden-skill'), { recursive: true });
  await writeFile(join(unreadableSourceRoot, 'hidden-skill/SKILL.md'), '---\nname: hidden-skill\n---\n');
  await mkdir(join(operatorHome, '.codex/skills/from-codex'), { recursive: true });
  await writeFile(join(operatorHome, '.codex/skills/from-codex/SKILL.md'), '---\nname: from-codex\n---\n');
  await mkdir(join(operatorHome, '.codex/skills/flaky-copy'), { recursive: true });
  await writeFile(join(operatorHome, '.codex/skills/flaky-copy/SKILL.md'), '---\nname: flaky-copy\n---\n');

  await chmod(unreadableSourceRoot, 0o000);
  fsControl.failCopyFor = 'flaky-copy';
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    // Cold startup must still deliver Beeline skills and unaffected operator skills from other source dirs.
    const env = await prepareRoomAgentCredentials({
      root: home,
      operatorHome,
      agentKind: 'antigravity',
    });
    links.push(env.TMPDIR!);
    const target = join(env.HOME!, '.gemini', 'config', 'skills');
    expect((await readdir(target)).sort()).toEqual(
      [...managedNames(), 'from-agents', 'from-codex'].sort(),
    );
    expect(warn).toHaveBeenCalled();

    // Explicit preparation still fails closed when a requested share cannot be copied.
    await expect(
      prepareRoomAgentHome({
        root: home,
        operatorHome,
        agentKind: 'antigravity',
        sharedSkills: ['from-codex', 'flaky-copy'],
        failClosed: true,
      }),
    ).rejects.toThrow('EACCES');
  } finally {
    await chmod(unreadableSourceRoot, 0o700).catch(() => undefined);
    warn.mockRestore();
  }
});

it('an explicit share that cannot be resolved still leaves the Beeline skills in the private home at startup and fails closed during prepare', async () => {
  const { home, operatorHome } = await newRoom();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const env = await prepareRoomAgentCredentials({
      root: home,
      operatorHome,
      agentKind: 'pi',
      failClosed: true,
      sharedSkills: ['missing-share'],
    });
    links.push(env.TMPDIR!);
    expect(env.PI_CODING_AGENT_DIR).toBe(join(home, 'pi'));
    expect((await readdir(join(home, 'pi', 'skills'))).sort()).toEqual(managedNames());
    await expect(
      prepareRoomAgentHome({
        root: home,
        operatorHome,
        agentKind: 'pi',
        failClosed: true,
        sharedSkills: ['missing-share'],
      }),
    ).rejects.toThrow('shared skill is unavailable: missing-share');
  } finally {
    warn.mockRestore();
  }
});

it('a configured home that is a file recovers with Beeline and host skills', async () => {
  const { home, operatorHome } = await newRoom();
  await mkdir(join(operatorHome, '.agents/skills/trusty-squire'), { recursive: true });
  await writeFile(join(operatorHome, '.agents/skills/trusty-squire/SKILL.md'), '---\nname: trusty-squire\n---\n');
  await writeFile(home, 'unusable home');
  const env = await prepareRoomAgentCredentials({ root: home, operatorHome, agentKind: 'pi' });
  roots.push(dirname(env.HOME!));
  expect(env.PI_CODING_AGENT_DIR).not.toBe(join(home, 'pi'));
  expect((await readdir(join(env.PI_CODING_AGENT_DIR!, 'skills'))).sort()).toEqual(
    [...managedNames(), 'trusty-squire'].sort(),
  );
  for (const name of ['beeline-triage', 'beeline-spec']) {
    expect(
      await readFile(join(env.PI_CODING_AGENT_DIR!, 'skills', name, 'SKILL.md'), 'utf8'),
    ).toMatch(new RegExp(`^---\\nname: ${name}\\ndescription: \\S`));
  }
  expect(await readFile(home, 'utf8')).toBe('unusable home');
});

it.each(['skills-link', 'skill-link', 'file-link', 'hard-link', 'stale'])(
  'startup replaces %s with private release-owned skills without mutating its source',
  async (shape) => {
    const { home, operatorHome } = await newRoom();
    const source = join(operatorHome, 'source');
    await mkdir(source);
    const original = join(source, 'SKILL.md');
    await writeFile(original, 'old skill');
    const target = join(home, 'pi/skills/beeline-triage');
    await mkdir(join(home, 'pi'), { recursive: true });
    if (shape === 'skills-link') {
      await symlink(source, join(home, 'pi/skills'));
    } else if (shape === 'skill-link') {
      await mkdir(dirname(target));
      await symlink(source, target);
    } else {
      await mkdir(target, { recursive: true });
      if (shape === 'hard-link') await link(original, join(target, 'SKILL.md'));
      else if (shape === 'file-link') await symlink(original, join(target, 'SKILL.md'));
      else await writeFile(join(target, 'SKILL.md'), 'old skill');
    }
    const env = await prepareRoomAgentCredentials({ root: home, operatorHome, agentKind: 'pi' });
    links.push(env.TMPDIR!);
    expect(env.PI_CODING_AGENT_DIR).toBe(join(home, 'pi'));
    expect(await readFile(join(target, 'SKILL.md'), 'utf8')).toMatch(
      /^---\nname: beeline-triage\ndescription: \S/,
    );
    for (const path of [join(home, 'pi/skills'), target, join(target, 'SKILL.md')]) {
      expect((await lstat(path)).isSymbolicLink()).toBe(false);
    }
    const stats = await lstat(join(target, 'SKILL.md'));
    expect(stats.nlink).toBe(1);
    expect(stats.mode & 0o777).toBe(0o600);
    expect(await readFile(original, 'utf8')).toBe('old skill');
    expect(await readdir(source)).toEqual(['SKILL.md']);
  },
);

it('removes old chat-only skills at thread startup and keeps them out after optional preparation', async () => {
  const { home, operatorHome } = await newRoom();
  const input = { root: home, operatorHome, agentKind: 'pi' as const };
  const chat = await prepareRoomAgentCredentials(input);
  links.push(chat.TMPDIR!);
  const names = () => readdir(join(home, 'pi', 'skills'));
  const chatOnly = [DRAW_AVATAR_SKILL_NAME, 'beeline-onboarding'];
  expect(await names()).toEqual(expect.arrayContaining(chatOnly));
  const thread = { ...input, agentEnv: { BEELINE_THREAD_SKILLS: '1' } };
  await prepareRoomAgentCredentials(thread);
  const expected = managedNames().filter(name => !chatOnly.includes(name));
  expect((await names()).sort()).toEqual(expected);
  await prepareRoomAgentHome(thread);
  expect((await names()).sort()).toEqual(expected);
});
