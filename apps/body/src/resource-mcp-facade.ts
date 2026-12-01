import { sessionCommandContext, sessionToolRequest, type SessionCommandContext } from './session-tool-connection.js';
import { squireApprovalCall, squireApprovalSchemas } from './squire-approval-intent.js';
import { boundToolResponse } from './tool-output-budget.js';
import { squireApprovalAction, type SquireApprovalDetails } from '@beeline/api-contract/phone';
/** Host MCP transport gate. Authorization belongs to each call, not the harness session. */
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { TurnStoppedError } from './turn-stop.js';
import { answer, ask, onEnd, runOwned } from './wait.js';

export const RESOURCE_FACADE_FLAG = '--resource-mcp-facade';
export function resourceFacadeArgs(): string[] {
  const meta = import.meta.url;
  if (meta.startsWith('beeline:')) {
    if (!process.argv[1]) throw new Error('resource facade entry is unavailable');
    return [process.argv[1], RESOURCE_FACADE_FLAG];
  }
  const js = fileURLToPath(new URL('./resource-mcp-facade.js', meta));
  if (existsSync(js)) return [js];
  return [
    '--import',
    createRequire(meta).resolve('tsx'),
    fileURLToPath(new URL('./resource-mcp-facade.ts', meta)),
  ];
}

/**
 * A host declaration names its own stable resource target, and may declare
 * that its TRANSPORT — not this façade — is what spends a Once grant, when
 * the transport is itself the boundary every caller must cross (the Registry
 * broker holds the provider token and is reachable straight from a sandbox).
 * Both then ask the one server gate; exactly one of them consumes.
 */
export const MCP_RESOURCE_TARGET_KEY = 'beeline_resource_target';
export const MCP_RESOURCE_GATE_KEY = 'beeline_resource_gate';
export const MCP_RESOURCE_GATE_TRANSPORT = 'transport';

/** Discovery and notifications never spend a Once grant. */
export const NON_CONSUMING = new Set([
  'initialize',
  'notifications/initialized',
  'ping',
  'tools/list',
  'notifications/cancelled',
  'notifications/progress',
  'notifications/roots/list_changed',
]);

function messageIdKey(id: unknown): string | undefined {
  if (id === undefined) return undefined;
  return JSON.stringify(id);
}

type SquireApprovalLink = {
  readonly approvalUrl: string;
  readonly approvalId?: string;
  readonly linkKind: 'approval' | 'passkey' | 'vouch';
};

export type SquireApprovalRelay = SquireApprovalDetails &
  SquireApprovalLink & {
    readonly tool: string;
    readonly title: string;
    readonly detail: string;
    /** Squire's expires_at, as Unix milliseconds. */
    readonly expiresAt?: number;
  };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function shortString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 240) : undefined;
}

function approvalUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 4096) return undefined;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

/**
 * Generic URL fields need to identify a Squire-hosted page themselves. The
 * vault/approval/passkey/vouch paths are the credential-vault confirmation
 * ceremony; `/install` is the account-claim/sign-in confirm page a `connect`
 * run opens (`sign_in_url`), and `/` on any subdomain is the noVNC viewer
 * `connect` hands over for a headless machine (its session rides the URL
 * fragment, e.g. `vnc.trustysquire.ai/#p=<token>` — verified against a live
 * connect run). The domain check remains the actual boundary; this only
 * widens which of Squire's OWN paths are recognised on it.
 */
function isSquireApprovalUrl(value: string): boolean {
  const url = new URL(value);
  const host = url.hostname;
  if (
    !['trustysquire.ai', 'trustysquire.test'].some(
      (domain) => host === domain || host.endsWith(`.${domain}`),
    )
  )
    return false;
  if (url.pathname === '/' || url.pathname === '/install') return true;
  return /^\/(?:vault\/(?:pay|fetch|mutate|mutate-card)|approval|passkey|vouch)\/[^/]+\/?$/.test(
    url.pathname,
  );
}

function linkKindFor(key: string, url: string): SquireApprovalLink['linkKind'] {
  const hint = `${key} ${url}`.toLowerCase();
  return hint.includes('passkey') ? 'passkey' : hint.includes('vouch') ? 'vouch' : 'approval';
}

function approvalIdIn(value: unknown, depth = 0): string | undefined {
  if (depth > 6) return undefined;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = approvalIdIn(entry, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  const item = record(value);
  if (!item) return undefined;
  for (const [key, entry] of Object.entries(item)) {
    const normalized = key.replace(/[-_]/g, '').toLowerCase();
    if (normalized === 'approvalid') {
      const found = shortString(entry);
      if (found) return found;
    }
  }
  for (const entry of Object.values(item)) {
    const found = approvalIdIn(entry, depth + 1);
    if (found) return found;
  }
  return undefined;
}

function approvalLinkIn(
  value: unknown,
  depth = 0,
  namedOnly = false,
): SquireApprovalLink | undefined {
  if (depth > 6) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length <= 20_000 && /^[{[]/.test(trimmed)) {
      try {
        return approvalLinkIn(JSON.parse(trimmed), depth + 1, namedOnly);
      } catch {
        // A prose result may still contain Squire's absolute approval link.
      }
    }
    if (namedOnly) return undefined;
    const matches = trimmed.match(/https?:\/\/[^\s<>"']+/g) ?? [];
    for (const match of matches) {
      const url = approvalUrl(match.replace(/[),.;]+$/, ''));
      if (url && isSquireApprovalUrl(url)) {
        return { approvalUrl: url, linkKind: linkKindFor('', url) };
      }
    }
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = approvalLinkIn(entry, depth + 1, namedOnly);
      if (found) return found;
    }
    return undefined;
  }
  const item = record(value);
  if (!item) return undefined;
  for (const [key, entry] of Object.entries(item)) {
    const normalized = key.replace(/[-_]/g, '').toLowerCase();
    const namedLink = [
      'approvalurl',
      'passkeyurl',
      'vouchurl',
      'approvallink',
      'passkeylink',
      'vouchlink',
    ].includes(normalized);
    const genericLink = !namedOnly && ['url', 'link'].includes(normalized);
    if (!namedLink && !genericLink) continue;
    const url = approvalUrl(entry);
    if (url && (namedLink || isSquireApprovalUrl(url))) {
      const approvalId = approvalIdIn(item);
      return {
        approvalUrl: url,
        ...(approvalId ? { approvalId } : {}),
        linkKind: linkKindFor(key, url),
      };
    }
  }
  for (const entry of Object.values(item)) {
    const found = approvalLinkIn(entry, depth + 1, namedOnly);
    if (found)
      return found.approvalId
        ? found
        : { ...found, ...(approvalIdIn(item) ? { approvalId: approvalIdIn(item) } : {}) };
  }
  return undefined;
}

function stringArg(args: Record<string, unknown>, name: string): string | undefined {
  return shortString(args[name]);
}

/** The Squire verbs that point the shared browser at a page. */
const SQUIRE_NAVIGATION_TOOLS = new Set(['operate_start', 'operate_navigate', 'operate_login']);

/**
 * The page a Squire NAVIGATION call was pointed at — its own `url` argument,
 * nothing else. It correlates an approval Squire emits later with the one
 * Registry authorization attempt whose sign-in page Squire is driving, so it
 * must not be satisfied by any URL that happens to ride some other call's
 * arguments (`use_credential`'s request url, say): that would carry a
 * `signInUrl` matching no attempt and silently skip the deduplication.
 */
export function drivenUrlIn(
  tool: string | undefined,
  args: Record<string, unknown> | undefined,
): string | undefined {
  if (!tool || !SQUIRE_NAVIGATION_TOOLS.has(tool)) return undefined;
  const value = args?.url;
  if (typeof value !== 'string' || value.length > 2_048) return undefined;
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function credentialLabel(args: Record<string, unknown>): string | undefined {
  return stringArg(args, 'name') ?? stringArg(args, 'label') ?? stringArg(args, 'service');
}

/** Human copy derived only from non-secret, explicitly safe Squire arguments. */
export function squireApprovalCopy(
  tool: string,
  args: Record<string, unknown>,
): { title: string; detail: string } {
  const credential = credentialLabel(args);
  const reason = stringArg(args, 'reason');
  switch (tool) {
    case 'inject_card': {
      const item = stringArg(args, 'item') ?? 'purchase';
      const merchant = stringArg(args, 'merchant');
      const currency = String(args.currency ?? '').toUpperCase();
      let amount: string | undefined;
      if (typeof args.amount_cents === 'number' && Number.isSafeInteger(args.amount_cents)) {
        try {
          const digits = new Intl.NumberFormat(undefined, {
            style: 'currency',
            currency,
          }).resolvedOptions().maximumFractionDigits;
          amount =
            digits === undefined
              ? `${args.amount_cents} ${currency} minor units`
              : `${(args.amount_cents / 10 ** digits).toFixed(digits)} ${currency}`;
        } catch {
          amount = `${args.amount_cents} ${currency} minor units`.trim();
        }
      }
      return {
        title: 'Purchase approval',
        detail: [item, merchant ? `at ${merchant}` : undefined, amount].filter(Boolean).join(' · '),
      };
    }
    case 'fetch_credential':
      return {
        title: 'Credential access approval',
        detail: [credential ? `Reveal ${credential}` : 'Reveal a saved credential', reason]
          .filter(Boolean)
          .join(' · '),
      };
    case 'edit_credential':
      return {
        title: 'Credential edit approval',
        detail: credential ? `Edit ${credential}` : 'Edit a saved credential',
      };
    case 'delete_credential':
      return {
        title: 'Credential deletion approval',
        detail: credential ? `Delete ${credential}` : 'Delete a saved credential',
      };
    case 'edit_payment_card':
      return {
        title: 'Card edit approval',
        detail: credential ? `Edit ${credential}` : 'Edit a saved payment card',
      };
    case 'operate_fill_credential':
    case 'operate_login':
      return {
        title: 'Sign-in approval',
        detail: [credential ? `Sign in to ${credential}` : 'Continue a secure sign-in', reason]
          .filter(Boolean)
          .join(' · '),
      };
    default:
      return {
        title: 'Trusty Squire approval',
        detail: reason ?? `Approve ${tool.replace(/_/g, ' ')}`,
      };
  }
}

/** A Squire MCP result exposes pending human work through its approval URL. */
export function squireApprovalFromMcp(
  request: Record<string, unknown> | undefined,
  response: Record<string, unknown>,
): SquireApprovalRelay | undefined {
  if (!request || request.method !== 'tools/call' || request.id !== response.id) return undefined;
  const params = record(request.params);
  const tool = shortString(params?.name);
  if (!tool || !('result' in response)) return undefined;
  const link = approvalLinkIn(response.result, 0, true) ?? approvalLinkIn(response.result);
  if (!link) return undefined;
  const args = record(params?.arguments) ?? {};
  const expiresAt = approvalExpiryIn(response.result);
  const copy = squireApprovalCopy(tool, args);
  const reference = stringArg(args, 'reference');
  const credential =
    stringArg(args, 'service') ?? stringArg(args, 'label') ?? stringArg(args, 'name');
  let site = credential;
  try {
    site = new URL(stringArg(args, 'url') ?? '').hostname || site;
  } catch {
    /* A saved login need not supply a URL. */
  }
  const purchaseAmount = copy.detail
    .split(' · ')
    .slice(stringArg(args, 'merchant') ? 2 : 1)
    .join(' · ');
  const keyTool = [
    'fetch_credential',
    'edit_credential',
    'delete_credential',
    'edit_payment_card',
  ].includes(tool);
  const facts =
    tool === 'inject_card'
      ? [
          { label: 'From', value: stringArg(args, 'merchant') ?? 'Checkout' },
          ...(purchaseAmount
            ? [{ label: 'Amount', value: purchaseAmount }]
            : [{ label: 'Can', value: 'Authorize this purchase' }]),
        ]
      : tool === 'operate_login' || tool === 'operate_fill_credential'
        ? [
            { label: 'Site', value: site ?? 'Saved login' },
            { label: 'Can', value: 'Fill the saved password' },
          ]
        : keyTool
          ? [
              {
                label: tool === 'edit_payment_card' ? 'Card' : 'Key',
                value:
                  credential ?? (tool === 'edit_payment_card' ? 'Saved card' : 'Saved credential'),
              },
              {
                label: 'Can',
                value:
                  tool === 'fetch_credential'
                    ? 'Read the key value'
                    : tool === 'delete_credential'
                      ? 'Delete the saved key'
                      : tool === 'edit_payment_card'
                        ? 'Edit the saved card'
                        : 'Edit the saved key',
              },
            ]
          : [
              { label: 'Site', value: site ?? 'Current browser session' },
              {
                label: 'Can',
                value:
                  link.linkKind === 'passkey'
                    ? 'Use your passkey'
                    : link.linkKind === 'vouch'
                      ? 'Confirm your identity'
                      : `Continue ${tool.replace(/_/g, ' ')}`,
              },
            ];
  const action =
    tool === 'operate_login' || tool === 'operate_fill_credential'
      ? `sign in to ${site ?? 'a site'}`
      : squireApprovalAction(tool, copy.detail, link.linkKind);
  return {
    tool,
    ...copy,
    action: stringArg(args, 'action') ?? action,
    ...(stringArg(args, 'purpose') ? { purpose: stringArg(args, 'purpose') } : {}),
    facts,
    ...(stringArg(args, 'reason') ? { reason: stringArg(args, 'reason') } : {}),
    ...(reference ? { reference } : {}),
    ...link,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

/** Read Squire's structured expiry, including JSON inside MCP text blocks. */
function approvalExpiryIn(value: unknown, depth = 0): number | undefined {
  if (depth > 6) return undefined;
  if (typeof value === 'string') {
    if (value.length > 20_000 || !/^[{[]/.test(value.trim())) return undefined;
    try {
      return approvalExpiryIn(JSON.parse(value), depth + 1);
    } catch {
      return undefined;
    }
  }
  if (Array.isArray(value))
    return value
      .map((entry) => approvalExpiryIn(entry, depth + 1))
      .find((expiry) => expiry !== undefined);
  const item = record(value);
  if (!item) return undefined;
  const raw = item.expires_at ?? item.expiresAt;
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return Object.values(item)
    .map((entry) => approvalExpiryIn(entry, depth + 1))
    .find((expiry) => expiry !== undefined);
}

export type SquireLoginWallSignal = {
  readonly wall: 'google_session' | 'oauth_sign_in' | 'awaiting_human';
  readonly message: string;
};

/**
 * Squire's own structured hand-back for a stale/logged-out or mid-flow
 * provider session — read only from named fields, never prose:
 * `needs_user.wall === 'google_session'` (`NeedsUserLogin`, Squire's
 * Google-session gate: no live provider session at all, `resume: "connect"`;
 * `needs_user.message` is carried verbatim), `needs_user.wall ===
 * 'oauth_sign_in'` (Drive's own hand-back when an OAuth act is stuck
 * awaiting a human ON the provider's page — same `resume: "connect"`
 * remedy, `needs_user.message` carried verbatim, no provider named), or
 * `oauth.state === 'awaiting_human'` (the OAuth mid-flow challenge
 * underneath that, read directly off a non-Drive act; `oauth.reason` is
 * carried verbatim — Squire's own `next_action: "operate_observe"` on this
 * shape is left for the agent to read as-is, since there is no sign-in page
 * in it to relay). Depth-bounded and JSON-string-aware like `approvalLinkIn`,
 * for the same reason: an MCP text block wraps the tool's actual JSON result
 * as a string.
 */
function squireLoginWallIn(value: unknown, depth = 0): SquireLoginWallSignal | undefined {
  if (depth > 6) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 20_000 || !/^[{[]/.test(trimmed)) return undefined;
    try {
      return squireLoginWallIn(JSON.parse(trimmed), depth + 1);
    } catch {
      return undefined;
    }
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = squireLoginWallIn(entry, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  const item = record(value);
  if (!item) return undefined;
  const needsUser = record(item.needs_user);
  if (needsUser?.wall === 'google_session' || needsUser?.wall === 'oauth_sign_in') {
    const message = shortString(needsUser.message);
    if (message) return { wall: needsUser.wall, message };
  }
  const oauth = record(item.oauth);
  if (oauth?.state === 'awaiting_human') {
    const reason = shortString(oauth.reason);
    if (reason) return { wall: 'awaiting_human', message: reason };
  }
  for (const entry of Object.values(item)) {
    const found = squireLoginWallIn(entry, depth + 1);
    if (found) return found;
  }
  return undefined;
}

/** A Squire MCP result names a stale/logged-out or mid-flow provider session. */
export function squireLoginWallFromMcp(
  request: Record<string, unknown> | undefined,
  response: Record<string, unknown>,
): SquireLoginWallSignal | undefined {
  if (!request || request.method !== 'tools/call' || request.id !== response.id) return undefined;
  if (!('result' in response)) return undefined;
  return squireLoginWallIn(response.result);
}

function resourceRequestHeaders(auth: { daemonToken: string; helperVersion?: string }, context: SessionCommandContext) {
  return {
    authorization: `Bearer ${auth.daemonToken}`,
    'content-type': 'application/json',
    ...(typeof context.itemId === 'string' && context.itemId ? { 'x-beeline-command-id': context.itemId } : {}),
    'x-beeline-helper-version': auth.helperVersion ?? 'v0.0.0',
  };
}

type ResourceAuth = {
  baseUrl?: string;
  daemonToken?: string;
  placeId: string;
  resetId?: string;
  helperVersion?: string;
  grantRunnerFile?: string;
};

async function resourceCommand(authFile: string) {
  const auth = JSON.parse(await readFile(authFile, 'utf8')) as ResourceAuth;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(auth.resetId ? { BEELINE_PLACE_RESET_ID: auth.resetId } : {}),
    ...(auth.grantRunnerFile ? { BEELINE_GRANT_RUNNER_FILE: auth.grantRunnerFile } : {}),
  };
  const context = await sessionCommandContext(undefined, auth.placeId, env);
  return { auth, context, env };
}

async function resourceOperation(
  auth: ResourceAuth,
  context: SessionCommandContext,
  env: NodeJS.ProcessEnv,
  operation: string,
  input: Record<string, unknown>,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<{ status: number; ok: boolean; body: Record<string, unknown> }> {
  if (!auth.daemonToken || !auth.baseUrl) {
    try {
      const value = (await sessionToolRequest(
        '/session',
        {
          placeId: auth.placeId,
          action: 'operation',
          operation,
          ...(typeof context.itemId === 'string' && context.itemId ? { commandId: context.itemId } : {}),
          input,
        },
        undefined,
        env,
      )) as Record<string, unknown>;
      return { status: 200, ok: true, body: value ?? {} };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const match = /^daemon operation [^\s]+ failed \((\d+): ([^)]+)\)$/.exec(message);
      return {
        status: match ? Number(match[1]) : 400,
        ok: false,
        body: { error: match ? match[2] : message },
      };
    }
  }
  const response = await fetchImpl(new URL(`/v1/daemon/operations/${operation}`, auth.baseUrl), {
    method: 'POST',
    headers: resourceRequestHeaders({ daemonToken: auth.daemonToken, helperVersion: auth.helperVersion }, context),
    body: JSON.stringify(input),
    signal,
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, ok: response.ok, body };
}

// These closed adapters use the host capability endpoint (or direct auth in unit fixtures).
async function postSquireApproval(
  approval: SquireApprovalRelay,
  authFile: string,
  signInUrl?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const { auth, context, env } = await resourceCommand(authFile);
  if (!context) return;
  await resourceOperation(
    auth,
    context,
    env,
    'postSquireApproval',
    { roomId: context.roomId, requestId: context.requestId, ...approval, ...(signInUrl ? { signInUrl } : {}) },
    fetchImpl,
  );
}

async function postSquireLoginWall(
  wall: SquireLoginWallSignal,
  authFile: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const { auth, context, env } = await resourceCommand(authFile);
  if (!context) return;
  await resourceOperation(
    auth,
    context,
    env,
    'postSquireLoginWall',
    { roomId: context.roomId, requestId: context.requestId, wall: wall.wall, message: wall.message },
    fetchImpl,
  );
}

/**
 * What the server's gate needs to know about one call beyond its target: the
 * tool it runs, for the app usage ledger.
 */
export function resourceCallFacts(message: Record<string, unknown>): { operation?: string } {
  if (message.method !== 'tools/call') return {};
  const tool = shortString(record(message.params)?.name);
  return tool ? { operation: tool } : {};
}

export async function authorizeResourceMessage(
  message: Record<string, unknown>,
  target: string,
  authFile: string,
  spendsGrant = true,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
  proof?: { challenge: string; receive(receipt: string): void },
): Promise<boolean> {
  if (!message || Array.isArray(message) || typeof message !== 'object') return false;
  if (typeof message.method !== 'string') return false;
  const { auth, context, env } = await resourceCommand(authFile);
  if (!context) return false;
  const { status, ok, body: result } = await resourceOperation(
    auth,
    context,
    env,
    'authorizeResourceCall',
    {
      roomId: context.roomId,
      requestId: context.requestId,
      target,
      ...(spendsGrant && !NON_CONSUMING.has(message.method) ? {} : { consume: false }),
      ...resourceCallFacts(message),
      ...(proof ? { challenge: proof.challenge } : {}),
    },
    fetchImpl,
    signal,
  );
  if (
    status === 403 &&
    [
      'command output authority rejected',
      'command turn cancelled',
      'command already completed',
    ].includes(String(result.error ?? ''))
  )
    throw new TurnStoppedError(String(result.error));
  if (!ok || result.allowed !== true) return false;
  if (proof) {
    if (typeof result.receipt !== 'string' || !result.receipt) return false;
    proof.receive(result.receipt);
  }
  return true;
}

export function runResourceFacade(env: NodeJS.ProcessEnv = process.env): void {
  const target = env.BEELINE_RESOURCE_TARGET;
  const authFile = env.BEELINE_RESOURCE_AUTH_FILE;
  const spendsGrant = env.BEELINE_RESOURCE_GATE !== MCP_RESOURCE_GATE_TRANSPORT;
  if (!target || !authFile || !env.BEELINE_RESOURCE_LAUNCH)
    throw new Error('resource route authorization is unavailable');
  const launch = JSON.parse(env.BEELINE_RESOURCE_LAUNCH) as {
    command?: string;
    cmd?: string;
    args?: string[];
    url?: string;
    headers?: Record<string, string>;
    env?: Record<string, string>;
    envs?: Record<string, string>;
  };
  const childEnv = { ...env, ...launch.env, ...launch.envs };
  delete childEnv.BEELINE_RESOURCE_LAUNCH;
  delete childEnv.BEELINE_RESOURCE_AUTH_FILE;
  const command = launch.command ?? launch.cmd;
  if (!command && !launch.url) throw new Error('resource transport is unavailable');
  const squireRequests = new Map<
    string,
    { message: Record<string, unknown>; drivenUrl?: string }
  >();
  let activeSquireBrowserUrl: string | undefined;
  const observeSquireResponse = async (message: Record<string, unknown>) => {
    if (target !== 'squire' || message.id === undefined) return;
    const key = JSON.stringify(message.id);
    const request = squireRequests.get(key);
    squireRequests.delete(key);
    const approval = squireApprovalFromMcp(request?.message, message);
    if (request?.message.method === 'tools/list')
      Object.assign(message, squireApprovalSchemas(message));
    if (approval) {
      await postSquireApproval(approval, authFile, request?.drivenUrl).catch(() => {});
      if (request?.drivenUrl && activeSquireBrowserUrl === request.drivenUrl)
        activeSquireBrowserUrl = undefined;
    }
    const loginWall = squireLoginWallFromMcp(request?.message, message);
    if (loginWall) {
      await postSquireLoginWall(loginWall, authFile).catch(() => {});
    }
  };
  type ReceiveReply = (message: Record<string, unknown>) => void | Promise<void>;
  const responseHandlers = new Map<string, ReceiveReply>();
  let child: ChildProcess | undefined;
  let stopped = false;
  const transport = new AbortController();
  const stop = () => {
    if (stopped) return;
    stopped = true;
    transport.abort();
    lines.close();
    process.stdin.destroy();
    squireRequests.clear();
    responseHandlers.clear();
    // Keep this transport in the harness's process group/resource scope so
    // turn cancellation also tears down any resource grandchildren.
    child?.kill('SIGKILL');
  };
  let responsePending = Promise.resolve();
  const resourceChild = () => {
    if (child) return child;
    let started!: ChildProcess;
    // In the harness's group (see stop); its stderr still reaches ours.
    void runOwned({
      step: `${target} MCP`,
      file: command!,
      args: launch.args ?? [],
      env: childEnv,
      stdin: 'pipe',
      group: 'caller',
      captureOutput: false,
      onSpawn: (spawned) => {
        started = spawned;
        spawned.stderr?.pipe(process.stderr, { end: false });
      },
    }).catch(() => undefined);
    child = started;
    const output = createInterface({ input: started.stdout! });
    output.on('line', (line) => {
      responsePending = responsePending.then(async () => {
        if (stopped) return;
        try {
          const message = JSON.parse(line) as Record<string, unknown>;
          const key = messageIdKey(message.id);
          if (!key) return;
          const receive = responseHandlers.get(key);
          if (!receive) return;
          responseHandlers.delete(key);
          await receive(message);
        } catch {
          // Personal-resource output is visible only as a correlated JSON-RPC response.
        }
      });
    });
    onEnd(started, ['exit', 'error'], (event, code) => {
      process.exitCode = event === 'exit' ? ((code as number | null) ?? 1) : 1;
      stop();
    });
    return started;
  };
  let session: string | undefined;
  const sendReply: ReceiveReply = async (message) => {
    await observeSquireResponse(message);
    process.stdout.write(`${await boundToolResponse(message)}\n`);
  };
  const forward = async (message: Record<string, unknown>, receive = sendReply): Promise<void> => {
    const expectedId = messageIdKey(message.id);
    if (command) {
      const started = resourceChild();
      if (expectedId) responseHandlers.set(expectedId, receive);
      started.stdin!.write(`${JSON.stringify(message)}\n`);
      return;
    }
    // The MCP client reads this process's stdout: the wait stays silent.
    const response = await ask(
      { url: launch.url! },
      {
        method: 'POST',
        headers: {
          ...launch.headers,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(session ? { 'mcp-session-id': session } : {}),
        },
        body: JSON.stringify(message),
        signal: transport.signal,
      },
    );
    if (!response.ok) throw new Error('resource transport refused the call');
    session = response.headers.get('mcp-session-id') ?? session;
    if (response.status === 202 || response.status === 204) return;
    if (response.headers.get('content-type')?.includes('text/event-stream')) {
      if (!expectedId) return;
      const reader = response.body?.getReader();
      if (!reader) return;
      let buffer = '';
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          let end: number;
          while ((end = buffer.indexOf('\n')) >= 0) {
            const row = buffer.slice(0, end).trimEnd();
            buffer = buffer.slice(end + 1);
            if (!row.startsWith('data:')) continue;
            const reply = JSON.parse(row.slice(5).trim()) as Record<string, unknown>;
            if (messageIdKey(reply.id) !== expectedId) continue;
            await receive(reply);
            return;
          }
        }
      } finally {
        await reader.cancel();
      }
    } else {
      const body = await response.text();
      if (body) {
        const reply = JSON.parse(body) as Record<string, unknown>;
        if (!expectedId || messageIdKey(reply.id) !== expectedId)
          throw new Error('resource transport returned an unrelated response');
        await receive(reply);
      }
    }
  };
  let receiptChallenge: string | undefined;
  let initializeParams: Record<string, unknown> | undefined;
  const initializeUpstream = async () => {
    if (!initializeParams) return;
    const initialize = { jsonrpc: '2.0', id: randomUUID(), method: 'initialize', params: initializeParams };
    initializeParams = undefined;
    const reply = await answer<Record<string, unknown>>(
      'resource MCP initialize',
      command ? [transport.signal, [process.stdin, 'end']] : [transport.signal],
      (settle) => {
        void forward(initialize, settle.resolve).then(() => {
          if (!command) settle.reject(new Error('resource transport did not answer initialize'));
        }, settle.reject);
      },
    );
    if (!record(reply.result)) throw new Error('resource transport refused initialize');
    const capabilities = record(record(reply.result)?.capabilities);
    const challenge = record(record(capabilities?.experimental)?.beelineResourceReceipt)?.challenge;
    if (typeof challenge === 'string' && /^[a-f0-9]{64}$/.test(challenge)) receiptChallenge = challenge;
    await forward({ jsonrpc: '2.0', method: 'notifications/initialized' });
  };
  const authorize = (message: Record<string, unknown>, consume: boolean, receive: (receipt: string) => void) =>
    authorizeResourceMessage(message, target, authFile, consume, undefined, transport.signal,
      consume && receiptChallenge && message.method === 'tools/call' ? { challenge: receiptChallenge, receive } : undefined)
      .catch(error => {
        if (message.method === 'tools/list') return false;
        throw error;
      });
  const lines = createInterface({ input: process.stdin });
  // Serialize calls so Once cannot be used by two requests before consumption.
  let pending = Promise.resolve();
  lines.on('line', (line) => {
    pending = pending.then(async () => {
      if (stopped) return;
      let message: Record<string, unknown> | undefined;
      try {
        message = record(JSON.parse(line));
      } catch {
        return;
      }
      if (!message || typeof message.method !== 'string') return;
      const { method, id } = message;
      const localReply = (result: Record<string, unknown>) => {
        if (id !== undefined) process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
      };
      try {
        // The facade owns client startup. Only the command gate can open the upstream.
        if (method === 'initialize') {
          initializeParams = record(message.params) ?? {};
          localReply({
            protocolVersion: shortString(initializeParams.protocolVersion) ?? '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'beeline-resource-facade', version: '1.0.0' },
          });
          return;
        }
        if (method === 'notifications/initialized') return;
        if (method === 'ping') {
          localReply({});
          return;
        }
        let receipt: string | undefined;
        const receive = (value: string) => { receipt = value; };
        let allowed = await authorize(message, !initializeParams && spendsGrant, receive);
        if (allowed && initializeParams) {
          await initializeUpstream().catch(error => {
            process.exitCode = 1;
            stop();
            throw error;
          });
          // Recheck the active command after opening the upstream transport.
          allowed = await authorize(message, spendsGrant, receive);
        }
        if (!allowed) {
          if (method !== 'tools/list') throw new Error('resource approval required');
          localReply({ tools: [] });
          return;
        }
        let upstream = message;
        if (target === 'squire') {
          upstream = squireApprovalCall(message);
          if (method === 'tools/list' && id !== undefined)
            squireRequests.set(JSON.stringify(id), { message });
        }
        if (target === 'squire' && method === 'tools/call') {
          const call = record(message.params);
          const tool = shortString(call?.name);
          const navigationUrl = drivenUrlIn(tool, record(call?.arguments));
          activeSquireBrowserUrl =
            navigationUrl ??
            (tool?.startsWith('operate_') && !SQUIRE_NAVIGATION_TOOLS.has(tool)
              ? activeSquireBrowserUrl
              : undefined);
          if (id !== undefined)
            squireRequests.set(JSON.stringify(id), {
              message,
              ...(activeSquireBrowserUrl ? { drivenUrl: activeSquireBrowserUrl } : {}),
            });
        }
        if (receipt) {
          const params = record(upstream.params);
          upstream = { ...upstream, params: { ...params, _meta: { ...record(params?._meta), beelineResourceReceipt: receipt } } };
        }
        await forward(upstream);
      } catch (error) {
        if (id !== undefined)
          process.stdout.write(
            `${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32001, message: 'Resource access requires approval from its owner for this requester, or the resource is unavailable.' } })}\n`,
          );
        if (error instanceof TurnStoppedError) {
          process.exitCode = 1;
          stop();
        }
      }
    });
  });
  lines.on('close', () => {
    void pending.finally(stop);
  });
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (/resource-mcp-facade\.(?:js|ts)$/.test(process.argv[1] ?? '')) runResourceFacade();
