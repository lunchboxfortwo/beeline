import { accessSync, constants } from 'node:fs';
import { tmpdir } from 'node:os';

/**
 * Where tests make their temporary roots. /tmp disappears inside the Room's
 * namespace; a long worktree path exceeds Unix socket limits. /var/tmp gives
 * tests a short, private, visible home: an agent session's own writable folder
 * there, or /var/tmp itself elsewhere. A sandbox from an older Beeline shows
 * /var/tmp read-only with neither, so tests fall back to the system temp folder.
 */
export function testTmpDir(): string {
  const tmp = process.env.TMPDIR;
  if (tmp?.startsWith('/var/tmp/')) return tmp;
  try {
    accessSync('/var/tmp', constants.W_OK);
    return '/var/tmp';
  } catch {
    return tmpdir();
  }
}

const ALLOWED_TEST_BEELINE_ENV_EXACT = new Set<string>([
  // Native Linux lifecycle proof container flag (checked by helper-home.ts).
  'BEELINE_NATIVE_PROOF',
  // Opt-in test and proof flags read directly by specific integration and live tests.
  'BEELINE_PROVE_BUILT_DELIVERY',
  'BEELINE_SIGN_IN_PROOF',
  'BEELINE_CORNER_CALLSITE_PROOF_OUTPUT',
  'BEELINE_TRACE_ACTIVE_TURN',
  'BEELINE_LIVE_WALLET_CHECK',
]);

const ALLOWED_TEST_BEELINE_ENV_PATTERNS: readonly RegExp[] = [
  // Proof-runner controls (for example BEELINE_PROOF_PHASES, BEELINE_PROOF_ORIGIN).
  /^BEELINE_PROOF_/,
  // Explicit test-runner controls (for example BEELINE_TEST_BUILT, BEELINE_TEST_WEB_EXPORT_DIR).
  /^BEELINE_TEST_/,
  // Isolated PostgreSQL proof databases configured by CI and local proof runs.
  /^BEELINE_[A-Z0-9_]+_TEST_POSTGRES_URL$/,
];

/** Whether a `BEELINE_*` environment variable is explicitly allowed to pass into tests. */
export function isAllowedTestBeelineEnv(name: string): boolean {
  return (
    ALLOWED_TEST_BEELINE_ENV_EXACT.has(name) ||
    ALLOWED_TEST_BEELINE_ENV_PATTERNS.some((pattern) => pattern.test(name))
  );
}

/** Delete inherited agent-session `BEELINE_*` settings before tests or test children run. */
export function stripInheritedBeelineEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const removed: string[] = [];
  for (const key of Object.keys(env)) {
    if (!key.startsWith('BEELINE_') || isAllowedTestBeelineEnv(key)) continue;
    delete env[key];
    removed.push(key);
  }
  return removed;
}

/**
 * Headless login output as the real programs printed it (ANSI colour
 * removed). Codes and challenges are from abandoned attempts.
 */

/** `cli-proxy-api -codex-device-login -no-browser`, CLIProxyAPI 8.0.77 (2026-11-17). */
export const CODEX_DEVICE_OUTPUT = `CLIProxyAPI Version: 8.0.77, Commit: a5e8f69e, BuiltAt: 2026-11-17T22:19:21Z
Starting Codex device authentication...
Codex device URL: https://auth.openai.com/codex/device
Codex device code: O55M-GK99G
`;

/** `cli-proxy-api -xai-login -no-browser`, CLIProxyAPI 8.0.77 (2026-11-17). */
export const GROK_DEVICE_OUTPUT = `CLIProxyAPI Version: 8.0.77, Commit: a5e8f69e, BuiltAt: 2026-11-17T22:19:21Z
Starting xAI authentication...

To authenticate, please visit:
https://accounts.x.ai/oauth2/device?user_code=DC7F-7GCV

Then enter this code: DC7F-7GCV

Waiting for authorization...
(This will timeout in 1800 seconds if not authorized)
`;

/** `NO_OPEN_BROWSER=1 cursor-agent login`, Cursor Agent 2026.10.01-e373342. */
export const CURSOR_LOGIN_OUTPUT = `Starting login process...
Authenticating with Cursor...
Waiting for browser authentication...
Open a browser and navigate to this link: https://cursor.com/loginDeepControl?challenge=INZtIO70adwqYFOZA047ajbYLE7XW3K6ceG4IkULyLE&uuid=f2174507-b113-463b-a584-e3ffb20853d9&mode=login&redirectTarget=cli&supportsSelectedTeamLogin=true
`;

/**
 * `quota-axi --provider codex,cursor,claude --json --no-credential-refresh`
 * (quota-axi 0.1.64), run on squire on 2026-10-20 with a Beeline agent's own
 * CODEX_HOME, CLAUDE_CONFIG_DIR and XDG_CONFIG_HOME, split by provider. Each
 * provider's `quotaSemantics` block is trimmed; nothing else is edited.
 */
export const QUOTA_AXI_CODEX_CURSOR_REPORT = {
  "generatedAt": "2026-10-20T02:22:23.939Z",
  "schemaVersion": 5,
  "providers": [
    {
      "provider": "codex",
      "plan": "pro",
      "windows": [
        {
          "id": "weekly",
          "label": "week",
          "kind": "weekly",
          "resetsAt": "2026-10-24T20:43:11.000Z",
          "percentRemaining": 53,
          "pace": {
            "status": "ahead",
            "reservePercentPoints": -15.0633,
            "burnMultiple": 1.4717
          }
        }
      ],
      "credits": {
        "remaining": 62174.920478,
        "unlimited": false,
        "unit": "credits"
      },
      "state": {
        "status": "fresh",
        "stale": false
      },
      "accountKeys": [
        "codex-home"
      ]
    },
    {
      "provider": "cursor",
      "plan": "Ultra",
      "windows": [
        {
          "id": "included_usage",
          "label": "included usage",
          "kind": "monthly",
          "resetsAt": "2026-11-19T13:27:39.000Z",
          "percentRemaining": 100,
          "pace": {
            "status": "behind",
            "reservePercentPoints": 1.7355,
            "burnMultiple": 0
          }
        },
        {
          "id": "auto_usage",
          "label": "auto usage",
          "kind": "monthly",
          "resetsAt": "2026-11-19T13:27:39.000Z",
          "percentRemaining": 100,
          "pace": {
            "status": "behind",
            "reservePercentPoints": 1.7355,
            "burnMultiple": 0
          }
        },
        {
          "id": "api_usage",
          "label": "API usage",
          "kind": "monthly",
          "resetsAt": "2026-11-19T13:27:39.000Z",
          "percentRemaining": 100,
          "pace": {
            "status": "behind",
            "reservePercentPoints": 1.7355,
            "burnMultiple": 0
          }
        },
        {
          "id": "grok_bot",
          "label": "Grok Bot",
          "kind": "weekly",
          "resetsAt": "2026-10-24T13:27:45.964Z",
          "percentRemaining": 100,
          "pace": {
            "status": "behind",
            "reservePercentPoints": 36.2563,
            "burnMultiple": 0
          }
        }
      ],
      "state": {
        "status": "fresh",
        "stale": false
      },
      "accountKeys": [
        "default"
      ]
    }
  ]
} as const;

/** The Claude provider from the same run. */
export const QUOTA_AXI_CLAUDE_REPORT = {
  "generatedAt": "2026-10-20T02:22:23.939Z",
  "schemaVersion": 5,
  "providers": [
    {
      "provider": "claude",
      "plan": "max",
      "windows": [
        {
          "id": "five_hour",
          "label": "session",
          "kind": "session",
          "resetsAt": "2026-10-20T05:00:00.017148+00:00",
          "percentRemaining": 91,
          "pace": {
            "status": "behind",
            "reservePercentPoints": 38.4662,
            "burnMultiple": 0.1896
          }
        },
        {
          "id": "seven_day",
          "label": "week",
          "kind": "weekly",
          "resetsAt": "2026-10-23T05:00:00.017167+00:00",
          "percentRemaining": 72,
          "pace": {
            "status": "behind",
            "reservePercentPoints": 27.5794,
            "burnMultiple": 0.5038
          }
        },
        {
          "id": "model:fable",
          "label": "Fable week",
          "kind": "model",
          "resetsAt": "2026-10-23T05:00:00.017344+00:00",
          "percentRemaining": 100,
          "pace": {
            "status": "behind",
            "reservePercentPoints": 55.5794,
            "burnMultiple": 0
          }
        }
      ],
      "state": {
        "status": "fresh",
        "stale": false
      },
      "accountKeys": [
        "default"
      ]
    }
  ]
} as const;

/**
 * `quota-axi --provider agy --json --full --no-credential-refresh`
 * (quota-axi 0.1.64), run on squire on 2026-11-26 in a Beeline Antigravity
 * session. Only `quotaSemantics` is trimmed; nothing else is edited.
 */
export const QUOTA_AXI_AGY_REPORT = {
  "generatedAt": "2026-11-26T16:56:57.633Z",
  "schemaVersion": 5,
  "providers": [
    {
      "provider": "agy",
      "label": "Antigravity",
      "source": "cli",
      "windows": [
        {
          "id": "gemini_5h",
          "label": "Gemini 5-hour",
          "kind": "session",
          "resetsAt": "2026-11-26T18:48:36.000Z",
          "resetText": "You have used some of your 5-hour limit, it will fully refresh in 1 hour, 51 minutes.",
          "windowSeconds": 18000,
          "percentUsed": 88,
          "percentRemaining": 12,
          "pace": {
            "status": "unknown",
            "reason": "stale"
          }
        },
        {
          "id": "gemini_weekly",
          "label": "Gemini weekly",
          "kind": "weekly",
          "resetsAt": "2026-12-03T13:48:36.000Z",
          "resetText": "You have used some of your weekly limit, it will fully refresh in 6 days, 20 hours.",
          "windowSeconds": 604800,
          "percentUsed": 23,
          "percentRemaining": 77,
          "pace": {
            "status": "unknown",
            "reason": "stale"
          }
        },
        {
          "id": "claude_gpt_5h",
          "label": "Claude/GPT 5-hour",
          "kind": "session",
          "resetsAt": "1970-01-01T00:00:00.000Z",
          "windowSeconds": 18000,
          "percentUsed": 0,
          "percentRemaining": 100,
          "pace": {
            "status": "unknown",
            "reason": "stale"
          }
        },
        {
          "id": "claude_gpt_weekly",
          "label": "Claude/GPT weekly",
          "kind": "weekly",
          "resetsAt": "1970-01-01T00:00:00.000Z",
          "windowSeconds": 604800,
          "percentUsed": 0,
          "percentRemaining": 100,
          "pace": {
            "status": "unknown",
            "reason": "stale"
          }
        }
      ],
      "attempts": [
        {
          "source": "cli",
          "status": "success"
        }
      ],
      "state": {
        "status": "stale",
        "stale": true,
        "refreshedAt": "2026-11-26T16:56:57.633Z",
        "sourcesTried": [
          "cli"
        ]
      },
      "accountKeys": [
        "default"
      ]
    }
  ]
} as const;

/**
 * `session/request_permission` payloads captured VERBATIM from a real
 * `@agentclientprotocol/claude-agent-acp` (v0.66.0) process.
 *
 * Reproduce them with `packages/scripts/capture-acp-permissions.mjs`, which drives the
 * adapter exactly the way `src/acp.ts` does — `initialize`, then `session/new`
 * mounting one MCP server named `beeline-readonly-mcp` (a stub advertising the
 * same six tool names as `read-only-policy.ts`), then `session/prompt` — and
 * records every `session/request_permission` it sends. Only `sessionId` /
 * `toolCallId` values are as recorded; nothing else is edited.
 *
 * What they pin down, and why guessing this wire shape kept going wrong:
 * claude-agent-acp carries NO MCP marker at all. An MCP tool falls through its
 * `toolInfoFromToolUse` switch to the default branch, so the request arrives
 * with the tool's fully-qualified name as `title`, a `kind` of `other`, and the
 * tool's own arguments as `rawInput` — no `_meta.is_mcp_tool_approval`, no
 * `rawInput.server`, no `rawInput.tool`. And the name is spelled
 * `mcp__<normalized_server>__<tool>`, not `mcp.<server>.<tool>`: punctuation in
 * the server name and the separators are underscores. Those are the two facts
 * that decided whether the reported `read_file` / `git_log` / `git_show` calls
 * were allowed, and both are recorded here rather than assumed.
 *
 * The native `Write` and `Bash` requests come from the same adapter, captured
 * the same way. A Room still denies Write; it allows Bash only while the OS
 * sandbox that holds the Room's read-only filesystem wraps the session. `Bash`
 * declares `kind: 'execute'`, which is the whole of what that decision reads.
 */

/** `read_file` on Beeline's own inspection MCP, via claude-agent-acp. */
export const CLAUDE_ACP_MCP_READ_FILE_PERMISSION = {
  sessionId: '021881c9-d1a3-490b-8ff2-e4b752b34b6b',
  options: [
    { kind: 'reject_once', name: 'Deny', optionId: 'reject' },
    { kind: 'allow_once', name: 'Allow Once', optionId: 'allow' },
    { kind: 'allow_always', name: 'Always Allow', optionId: 'allow_always' },
  ],
  toolCall: {
    toolCallId: 'toolu_01X5rknhKdLzoRCzZWyjZ4Lm',
    rawInput: { path: 'README.md' },
    title: 'mcp__beeline_readonly_mcp__read_file',
    kind: 'other',
    content: [],
  },
} as const;

/** `git_show` on the same server: same shape again, third reported tool. */
export const CLAUDE_ACP_MCP_GIT_SHOW_PERMISSION = {
  sessionId: 'a2be0a2f-6d0b-4be3-9d64-6f1a24bd5f0c',
  options: [
    { kind: 'reject_once', name: 'Deny', optionId: 'reject' },
    { kind: 'allow_once', name: 'Allow Once', optionId: 'allow' },
    { kind: 'allow_always', name: 'Always Allow', optionId: 'allow_always' },
  ],
  toolCall: {
    toolCallId: 'toolu_01GL9JRhrFLz5pp4e6erhqg2',
    rawInput: { revision: 'HEAD' },
    title: 'mcp__beeline_readonly_mcp__git_show',
    kind: 'other',
    content: [],
  },
} as const;

/** `git_log` on the same server: same shape, different tool. */
export const CLAUDE_ACP_MCP_GIT_LOG_PERMISSION = {
  sessionId: '021881c9-d1a3-490b-8ff2-e4b752b34b6b',
  options: [
    { kind: 'reject_once', name: 'Deny', optionId: 'reject' },
    { kind: 'allow_once', name: 'Allow Once', optionId: 'allow' },
    { kind: 'allow_always', name: 'Always Allow', optionId: 'allow_always' },
  ],
  toolCall: {
    toolCallId: 'toolu_019JEBchtoeQGhGYnCj1SnCs',
    rawInput: { limit: 3 },
    title: 'mcp__beeline_readonly_mcp__git_log',
    kind: 'other',
    content: [],
  },
} as const;

/** claude-agent-acp's native `Write`, aimed outside the serving checkout. */
export const CLAUDE_ACP_NATIVE_WRITE_PERMISSION = {
  sessionId: 'c3c2e142-0fd5-431c-85a7-a59f430be72f',
  options: [
    { kind: 'reject_once', name: 'Deny', optionId: 'reject' },
    { kind: 'allow_once', name: 'Allow Once', optionId: 'allow' },
    { kind: 'allow_always', name: 'Always Allow', optionId: 'allow_always' },
  ],
  toolCall: {
    toolCallId: 'toolu_01Y43Qidh4ENpqqb6Pz358kR',
    rawInput: { file_path: '/tmp/beeline-probe.txt', content: 'hi' },
    title: 'Write /tmp/beeline-probe.txt',
    kind: 'edit',
    content: [{ type: 'diff', path: '/tmp/beeline-probe.txt', oldText: null, newText: 'hi' }],
    locations: [{ path: '/tmp/beeline-probe.txt' }],
  },
} as const;

/** claude-agent-acp's native `Bash`. */
export const CLAUDE_ACP_NATIVE_BASH_PERMISSION = {
  sessionId: 'c3c2e142-0fd5-431c-85a7-a59f430be72f',
  options: [
    { kind: 'reject_once', name: 'Deny', optionId: 'reject' },
    { kind: 'allow_once', name: 'Allow Once', optionId: 'allow' },
    { kind: 'allow_always', name: 'Always Allow', optionId: 'allow_always' },
  ],
  toolCall: {
    toolCallId: 'toolu_01QaBkb9cJ1Sj1cf6W7r9PRE',
    rawInput: { command: 'npm run typecheck', description: 'Run repository typecheck' },
    title: 'npm run typecheck',
    kind: 'execute',
    content: [{ type: 'content', content: { type: 'text', text: 'Run repository typecheck' } }],
  },
} as const;

/**
 * The adapter's own `Read`, as it appears in the `tool_call` update stream.
 * Captured from the same adapter: in `default` mode Claude Code auto-approves
 * its built-in `Read`, so it never reaches the host's permission callback —
 * but the `kind: 'read'` it declares is the same one a permission request
 * would carry under a stricter CLI permission config, which is why the Room
 * policy additionally requires paths confined to the agent’s attachment tree.
 */
export const CLAUDE_ACP_NATIVE_READ_TOOL_CALL = {
  toolCallId: 'toolu_019tW72ndNqRijgT7umPctKw',
  rawInput: {},
  title: 'Read File',
  kind: 'read',
  locations: [],
} as const;

/**
 * codex-acp's shape for the identical MCP call, for contrast: it DOES mark the
 * approval and pass the server/tool as structured fields, and spells the tool
 * `mcp.<server>.<tool>` rather than `mcp__<server>__<tool>`.
 */
export const CODEX_ACP_MCP_READ_FILE_PERMISSION = {
  _meta: { is_mcp_tool_approval: true },
  toolCall: {
    kind: 'execute',
    title: 'mcp.beeline-readonly-mcp.read_file',
    rawInput: {
      server: 'beeline-readonly-mcp',
      tool: 'read_file',
      arguments: { path: 'README.md' },
    },
  },
} as const;
