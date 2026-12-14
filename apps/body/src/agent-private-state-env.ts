import {
  BEELINE_ONBOARDING_SKILL_NAME,
  BEELINE_REVIEW_SKILL_NAME,
  BEELINE_SPEC_SKILL_NAME,
  BEELINE_TRIAGE_SKILL_NAME,
  SITUATIONAL_SKILL_NAMES,
} from '@beeline/api-contract/beeline-guides';
import type { AgentKind } from './agent-command.js';
import { DRAW_AVATAR_SKILL_NAME } from './draw-avatar-skill.js';

export const AGENT_PRIVATE_STATE_ENV = 'BEELINE_AGENT_PRIVATE_DIR';

/**
 * Release-owned Beeline skill names. Operator skills with these names are
 * excluded so Beeline's own procedures always win.
 */
const BEELINE_DEFAULT_SKILL_NAMES = [
  BEELINE_REVIEW_SKILL_NAME,
  BEELINE_SPEC_SKILL_NAME,
  BEELINE_ONBOARDING_SKILL_NAME,
  BEELINE_TRIAGE_SKILL_NAME,
  DRAW_AVATAR_SKILL_NAME,
  ...SITUATIONAL_SKILL_NAMES,
] as const;

/**
 * Operator skill directories shared by default into an isolated harness
 * home's Beeline-managed skills directory. Every entry that passes the same
 * validation as an explicit share is provisioned; a runtime record may still
 * narrow this per agent by listing explicit `sharedSkills` names. A missing
 * source dir is skipped, not fatal - not every host has every harness.
 */
export const OPERATOR_SKILL_SOURCE_DIRS = [
  '.agents/skills',
  '.claude/skills',
  '.codex/skills',
  '.pi/agent/skills',
  '.config/opencode/skills',
  '.config/goose/skills',
  '.cursor/skills',
  '.grok/skills',
  '.gemini/config/skills',
  '.gemini/antigravity/skills',
  '.gemini/antigravity-cli/skills',
] as const;

/**
 * The harness parent directories under `agent-home` whose `skills/` subtree
 * each harness actually discovers at process start.
 *
 * A session runs ONE harness, so only that harness's tree is provisioned
 * (C104): materializing every harness's tree on every activation wastes copies
 * nobody reads. `agentSkillDir` is the single mapping from the selected
 * harness to its tree, and the read-only MCP surface resolves the skill root
 * through the same function so a session can never be pointed at a tree that
 * was not provisioned.
 */
export const AGENT_SKILL_DIRS = [
  'claude',
  'codex',
  'goose/config',
  'grok',
  'pi',
  'user/.cursor',
  'opencode',
  'user/.gemini/config',
] as const;

export type AgentSkillDir = (typeof AGENT_SKILL_DIRS)[number];

const HARNESS_SKILL_DIRS: Partial<Record<AgentKind, AgentSkillDir>> = {
  claude: 'claude',
  codex: 'codex',
  goose: 'goose/config',
  grok: 'grok',
  pi: 'pi',
  cursor: 'user/.cursor',
  opencode: 'opencode',
  antigravity: 'user/.gemini/config',
};

/** The parent directory whose `skills/` tree the selected harness reads. Anything else lands on codex's. */
export function agentSkillDir(kind: AgentKind | undefined): AgentSkillDir {
  return (kind && HARNESS_SKILL_DIRS[kind]) || 'codex';
}

const SHARED_SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function isSharedSkillName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    SHARED_SKILL_NAME_PATTERN.test(value) &&
    !(BEELINE_DEFAULT_SKILL_NAMES as readonly string[]).includes(value)
  );
}
