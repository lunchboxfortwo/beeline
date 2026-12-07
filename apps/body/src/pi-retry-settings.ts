import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { writeIsolatedHarnessFile } from './agent-home-plan-managed-skills.js';
import { readJsonObject, recordValue } from './agent-home-provision-agent-skills-and-mcp.js';

/** Pi's settings file. Isolated homes generate Beeline defaults and carry only validated `compaction` settings. */
const PI_SETTINGS_CONFIG = {
  source: '.pi/agent/settings.json',
  target: 'settings.json',
} as const;

const FORBIDDEN_COMPACTION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

interface PiCompactionOverride {
  enabled?: boolean;
  reserveTokens?: number;
  keepRecentTokens?: number;
}

interface PiCompactionSettings extends PiCompactionOverride {
  modelOverrides?: Record<string, PiCompactionOverride>;
}

/** Let Pi retry a model request that fails with a temporary error (a dropped stream, a 5xx, overload) at most twice. */
export function piRetrySettings() {
  return { retry: { enabled: true, maxRetries: 2, provider: { maxRetries: 2 } } } as const;
}

function positiveSafeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function sanitizePiCompactionOverride(raw: unknown): PiCompactionOverride | undefined {
  const record = recordValue(raw);
  if (!record) return undefined;
  const sanitized: PiCompactionOverride = {};
  if (Object.hasOwn(record, 'enabled') && typeof record.enabled === 'boolean') {
    sanitized.enabled = record.enabled;
  }
  const reserveTokens = Object.hasOwn(record, 'reserveTokens')
    ? positiveSafeInteger(record.reserveTokens)
    : undefined;
  if (reserveTokens !== undefined) sanitized.reserveTokens = reserveTokens;
  const keepRecentTokens = Object.hasOwn(record, 'keepRecentTokens')
    ? positiveSafeInteger(record.keepRecentTokens)
    : undefined;
  if (keepRecentTokens !== undefined) sanitized.keepRecentTokens = keepRecentTokens;
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

/**
 * Extract only safe, validated Pi compaction settings from an operator's
 * `settings.json` `compaction` block. Unknown fields, invalid values, and
 * prototype-pollution keys are discarded; returns `undefined` if nothing valid
 * remains.
 */
export function sanitizePiCompactionSettings(raw: unknown): PiCompactionSettings | undefined {
  const record = recordValue(raw);
  if (!record) return undefined;
  const sanitized: PiCompactionSettings = { ...(sanitizePiCompactionOverride(record) ?? {}) };
  const rawOverrides = Object.hasOwn(record, 'modelOverrides')
    ? recordValue(record.modelOverrides)
    : undefined;
  if (rawOverrides) {
    const modelOverrides: Record<string, PiCompactionOverride> = {};
    for (const [key, value] of Object.entries(rawOverrides)) {
      if (key.trim().length === 0 || FORBIDDEN_COMPACTION_KEYS.has(key)) continue;
      const override = sanitizePiCompactionOverride(value);
      if (override) modelOverrides[key] = override;
    }
    if (Object.keys(modelOverrides).length > 0) sanitized.modelOverrides = modelOverrides;
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

/**
 * Generate isolated Pi `settings.json` with Beeline's transport deadline and
 * retry settings, carrying only validated `compaction` settings from the
 * operator's `~/.pi/agent/settings.json`.
 */
export async function provisionPiSettings(
  root: string,
  operatorHome: string,
  failClosed: boolean,
): Promise<void> {
  const source = resolve(operatorHome, PI_SETTINGS_CONFIG.source);
  let compaction: PiCompactionSettings | undefined;
  try {
    if (existsSync(source)) {
      const parsed = readJsonObject(source);
      if (!parsed) {
        throw new Error(`operator Pi settings.json is unreadable or not a JSON object: ${source}`);
      }
      compaction = sanitizePiCompactionSettings(parsed.compaction);
    }
  } catch (error) {
    if (failClosed) throw error;
    console.warn('[body] operator Pi settings.json ignored:', error);
  }
  try {
    const settings = {
      httpIdleTimeoutMs: 300_000,
      ...piRetrySettings(),
      ...(compaction ? { compaction } : {}),
    };
    await writeIsolatedHarnessFile(
      resolve(root, 'pi', PI_SETTINGS_CONFIG.target),
      `${JSON.stringify(settings, null, 2)}\n`,
    );
  } catch (error) {
    if (failClosed) throw error;
    console.warn('[body] pi settings provisioning failed:', error);
  }
}
