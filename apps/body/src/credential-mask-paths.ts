/**
 * Home-relative paths whose contents must stay hidden from sandboxed sessions
 * and never be traversed by operator skill symlinks.
 */
export const REQUIRED_CREDENTIAL_MASK_PATHS = [
  '.config/beeline',
  '.claude/.credentials.json',
  '.codex/auth.json',
  '.grok/auth.json',
  '.pi/agent/auth.json',
  '.local/share/opencode/auth.json',
] as const;

export const KNOWN_CREDENTIAL_MASK_PATHS = [
  '.config/gh',
  '.ssh',
  '.netrc',
  '.git-credentials',
  '.secrets.env',
  '.beeline/registry-mcp',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.gcloud',
  '.docker',
  '.config/gcloud',
  '.config/trusty-squire',
  '.local/share/keyrings',
  ...REQUIRED_CREDENTIAL_MASK_PATHS,
] as const;
