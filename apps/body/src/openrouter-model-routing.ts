import { constants } from 'node:fs';
import { lstat, open, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { OpenRouterRouting } from './openrouter-routing.js';

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export interface OpenRouterModelPin {
  model: string;
  routing: OpenRouterRouting;
  input?: Array<'text' | 'image'>;
  /** `contextWindow` is absent when the listing named no window. */
  limits?: { contextWindow?: number; maxTokens: number };
}

/**
 * Pin ONE model inside pi's `models.json` without touching operator custom
 * providers or any other model: the routing lands on
 * `providers.openrouter.modelOverrides[<model>].compat.openRouterRouting`,
 * pi's topmost per-model layer, and the model's live input modalities land
 * beside it on the same override as `input` (C87 — without it a custom-model
 * entry defaults the model to text and pi strips every image from the prompt),
 * and the routed endpoints' `contextWindow` and `maxTokens` land there too.
 * With no model to pin, the object form still gains an empty `providers` map
 * (pi's schema requires the key).
 */
export function withOpenRouterModelRouting(
  value: unknown,
  pin: OpenRouterModelPin | undefined,
): Record<string, unknown> {
  const root = { ...asRecord(value) };
  const applyOverride = (provider: Record<string, unknown>): Record<string, unknown> => {
    if (!pin) return provider;
    const overrides = { ...asRecord(provider.modelOverrides) };
    const override = { ...asRecord(overrides[pin.model]) };
    override.compat = { ...asRecord(override.compat), openRouterRouting: pin.routing };
    if (pin.input) override.input = pin.input;
    if (pin.limits?.contextWindow) override.contextWindow = pin.limits.contextWindow;
    if (pin.limits) override.maxTokens = pin.limits.maxTokens;
    overrides[pin.model] = override;
    return { ...provider, modelOverrides: overrides };
  };
  if (Array.isArray(root.providers)) {
    if (!pin) return root;
    const providers = root.providers.map((provider) =>
      provider && typeof provider === 'object' ? { ...(provider as Record<string, unknown>) } : provider,
    );
    const index = providers.findIndex(
      (provider) => provider && typeof provider === 'object' && provider.name === 'openrouter',
    );
    const current = applyOverride(
      index >= 0 ? (providers[index] as Record<string, unknown>) : { name: 'openrouter' },
    );
    if (index >= 0) providers[index] = current;
    else providers.push(current);
    root.providers = providers;
    return root;
  }
  const providers = { ...asRecord(root.providers) };
  if (pin) providers.openrouter = applyOverride({ ...asRecord(providers.openrouter) });
  root.providers = providers;
  return root;
}

/**
 * The OpenRouter model id behind a catalog selection: `openrouter/<id>` from
 * pi's namespaced catalog, or a bare `<vendor>/<model>` id when the runtime's
 * only provider credential is an OpenRouter key (the connect wizard stores the
 * bare id). Anything else is not an OpenRouter model.
 */
export function openRouterModelId(
  model: string | undefined,
  env: Record<string, string | undefined> = {},
): string | undefined {
  const trimmed = model?.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('openrouter/')) {
    const id = trimmed.slice('openrouter/'.length);
    return id.includes('/') ? id : undefined;
  }
  if (env.OPENROUTER_API_KEY?.trim() && /^[^/\s]+\/[^/\s][^\s]*$/.test(trimmed)) return trimmed;
  return undefined;
}

function pinInputModalities(value: unknown): Array<'text' | 'image'> | undefined {
  if (!Array.isArray(value)) return undefined;
  const filtered = value.filter((item): item is 'text' | 'image' => item === 'text' || item === 'image');
  return filtered.length ? filtered : undefined;
}

function pinLimits(
  value: unknown,
  defaultMaxTokens: number,
): { contextWindow?: number; maxTokens: number } {
  const record = asRecord(value);
  if (
    record &&
    typeof record.contextWindow === 'number' &&
    record.contextWindow > 0 &&
    typeof record.maxTokens === 'number' &&
    record.maxTokens > 0
  ) {
    return { contextWindow: record.contextWindow, maxTokens: record.maxTokens };
  }
  return { maxTokens: defaultMaxTokens };
}

function stringProviders(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || !value.length) return undefined;
  return value.every((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    ? [...value]
    : undefined;
}

/**
 * Read a cached OpenRouter routing pin from disk without making any network
 * calls (accepts both fresh and stale daily/uptime caches). Used on the
 * required startup and warm-wake paths so prompt delivery never blocks on live
 * OpenRouter lookups.
 */
export async function readCachedOpenRouterPin(
  cacheDir: string,
  model: string,
  defaultMaxTokens: number,
): Promise<OpenRouterModelPin | undefined> {
  const slug = model.replace(/[^A-Za-z0-9._-]+/g, '_');
  const readJson = async (path: string) => {
    try {
      return asRecord(JSON.parse(await readFile(path, 'utf8')));
    } catch {
      return undefined;
    }
  };
  for (const [suffix, requiredPolicy] of [
    ['.daily.json', 'cost-daily-v1'],
    ['.json', undefined],
  ] as const) {
    const row = await readJson(resolve(cacheDir, `${slug}${suffix}`));
    if (!row || row.model !== model) continue;
    if (requiredPolicy && row.policy !== requiredPolicy) continue;
    const providers = stringProviders(row.providers);
    if (!providers) continue;
    const input = pinInputModalities(row.input);
    return {
      model,
      routing: { only: providers, allow_fallbacks: true, require_parameters: false },
      ...(input ? { input } : {}),
      limits: pinLimits(row.limits, defaultMaxTokens),
    };
  }
  return undefined;
}

const MAX_EXISTING_MODELS_BYTES = 1024 * 1024;

function isContainedPath(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel);
}

/**
 * Safely read an already-generated OpenRouter pin from a writable room's
 * existing `models.json` without following symlinks, opening non-regular files
 * (such as FIFOs that could stall the prompt path), or trusting hard links.
 */
export async function readExistingOpenRouterPin(
  root: string,
  target: string,
  model: string,
  defaultMaxTokens: number,
): Promise<OpenRouterModelPin | undefined> {
  try {
    const resolvedRoot = resolve(root);
    const resolvedTarget = resolve(target);
    const parent = dirname(resolvedTarget);
    if (!isContainedPath(resolvedRoot, parent) || !isContainedPath(resolvedRoot, resolvedTarget)) {
      return undefined;
    }
    const [rootStats, parentStats, targetStats] = await Promise.all([
      lstat(resolvedRoot),
      lstat(parent),
      lstat(resolvedTarget),
    ]);
    if (
      !rootStats.isDirectory() ||
      rootStats.isSymbolicLink() ||
      !parentStats.isDirectory() ||
      parentStats.isSymbolicLink() ||
      !targetStats.isFile() ||
      targetStats.isSymbolicLink() ||
      targetStats.nlink !== 1
    ) {
      return undefined;
    }
    const [realRoot, realParent] = await Promise.all([realpath(resolvedRoot), realpath(parent)]);
    if (!isContainedPath(realRoot, realParent)) return undefined;
    const flags =
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const handle = await open(resolvedTarget, flags);
    try {
      const fdStats = await handle.stat();
      if (!fdStats.isFile() || fdStats.nlink !== 1 || fdStats.size > MAX_EXISTING_MODELS_BYTES) {
        return undefined;
      }
      const parsed = JSON.parse(await handle.readFile({ encoding: 'utf8' })) as unknown;
      return extractExistingOpenRouterPin(parsed, model, defaultMaxTokens);
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

function extractExistingOpenRouterPin(
  value: unknown,
  model: string,
  defaultMaxTokens: number,
): OpenRouterModelPin | undefined {
  const providers = asRecord(value)?.providers;
  const provider = asRecord(
    Array.isArray(providers)
      ? providers.find((entry) => asRecord(entry)?.name === 'openrouter')
      : asRecord(providers)?.openrouter,
  );
  const record = asRecord(asRecord(provider?.modelOverrides)?.[model]);
  const r = asRecord(asRecord(record?.compat)?.openRouterRouting);
  if (!record || !r) return undefined;
  const only = stringProviders(r.only);
  if (!only) return undefined;
  const order = stringProviders(r.order);
  const input = pinInputModalities(record.input);
  const contextWindow =
    typeof record.contextWindow === 'number' && record.contextWindow > 0
      ? record.contextWindow
      : undefined;
  const maxTokens =
    typeof record.maxTokens === 'number' && record.maxTokens > 0
      ? record.maxTokens
      : defaultMaxTokens;
  return {
    model,
    routing: {
      only,
      ...(order ? { order } : {}),
      allow_fallbacks: r.allow_fallbacks === true,
      require_parameters: r.require_parameters === true,
    },
    ...(input ? { input } : {}),
    limits: contextWindow ? { contextWindow, maxTokens } : { maxTokens },
  };
}
