import { MMKV } from 'react-native-mmkv';
import { webStringStorage } from '@/sync/browser-string-storage';
import { webRuntimeStorage } from '@/utils/web-storage';
import { composerBottomPadding } from './composer-keyboard';

export type ChatChromeHeightKeyInput = {
  os: string;
  windowWidth: number;
  fontScale: number;
  insetsBottom: number;
  hasTurnChrome: boolean;
  isReadOnlyFooter: boolean;
  draftLineCount: number;
  textSize?: string;
};

export type ChatChromeHeightStorage = {
  getString(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): void;
};

const STORAGE_NAMESPACE = 'beeline.chat-chrome.';
const STORAGE_KEY = 'resting-heights.v1';
const MAX_CACHE_ENTRIES = 64;
const MAX_DRAFT_BUCKET = 6;
const MAX_REASONABLE_NET_HEIGHT = 400;

function finiteNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function positiveFinite(value: number, defaultValue: number): number {
  return Number.isFinite(value) && value > 0 ? value : defaultValue;
}

function roundHeight(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Bucket composer draft height into a bounded line count so multi-line or wrapped
 * drafts never collide with the empty single-line resting chrome height.
 */
export function chatChromeDraftLineCount(
  inputText: string,
  composerHeight?: number,
  minComposerHeight?: number,
): number {
  const explicitLines = inputText.length === 0 ? 0 : inputText.split('\n').length;
  if (
    composerHeight !== undefined &&
    minComposerHeight !== undefined &&
    Number.isFinite(composerHeight) &&
    Number.isFinite(minComposerHeight) &&
    minComposerHeight > 0 &&
    composerHeight > minComposerHeight + 1
  ) {
    const measuredLines = Math.max(2, Math.ceil(composerHeight / minComposerHeight));
    return Math.min(MAX_DRAFT_BUCKET, Math.max(explicitLines, measuredLines));
  }
  return Math.min(MAX_DRAFT_BUCKET, explicitLines);
}

/**
 * Resting bottom inset included inside the native footer view when the keyboard
 * is closed. Subtracted before persisting net chrome height and added back once
 * on read so safe-area insets are never double-counted.
 */
export function restingFooterBottomInset(os: string, insetsBottom: number): number {
  return composerBottomPadding(os, finiteNonNegative(insetsBottom), 0);
}

/**
 * Strict layout-input cache key for resting chat footer height. Any change to
 * platform, width (rotation/split-screen), Dynamic Type scale, bottom safe-area
 * inset, turn chrome, read-only mode, draft line bucket, or in-app text size
 * yields a distinct key.
 */
export function chatChromeHeightCacheKey(input: ChatChromeHeightKeyInput): string {
  const width = Math.round(finiteNonNegative(input.windowWidth));
  const fontScale = Math.round(positiveFinite(input.fontScale, 1) * 100);
  const insetsBottom = Math.round(finiteNonNegative(input.insetsBottom));
  const draftBucket = Math.min(MAX_DRAFT_BUCKET, Math.round(finiteNonNegative(input.draftLineCount)));
  const textSize = input.textSize?.trim() || 'medium';
  return [
    'v1',
    input.os,
    width,
    fontScale,
    insetsBottom,
    input.hasTurnChrome ? 1 : 0,
    input.isReadOnlyFooter ? 1 : 0,
    draftBucket,
    textSize,
  ].join('|');
}

function resolveDefaultStorage(): ChatChromeHeightStorage | null {
  try {
    const web = webRuntimeStorage();
    if (web) return webStringStorage(web.storage, STORAGE_NAMESPACE);
    return new MMKV({ id: 'buzz-chat-chrome-height' });
  } catch {
    return null;
  }
}

type ChatChromeHeightCache = {
  read(input: ChatChromeHeightKeyInput): number | null;
  readNet(input: ChatChromeHeightKeyInput): number | null;
  record(input: ChatChromeHeightKeyInput, measuredTotalHeight: number, options?: { keyboardOpen?: boolean }): boolean;
  clear(): void;
};

export function createChatChromeHeightCache(
  storage?: ChatChromeHeightStorage | null,
): ChatChromeHeightCache {
  let backingStore = storage;
  let backingResolved = storage !== undefined;
  let hydrated = false;
  const netHeights = new Map<string, number>();

  const getStore = (): ChatChromeHeightStorage | null => {
    if (!backingResolved) {
      backingResolved = true;
      backingStore = resolveDefaultStorage();
    }
    return backingStore ?? null;
  };

  const hydrateOnce = () => {
    if (hydrated) return;
    hydrated = true;
    const store = getStore();
    if (!store) return;
    try {
      const raw = store.getString(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_REASONABLE_NET_HEIGHT) {
          netHeights.set(key, roundHeight(value));
          if (netHeights.size >= MAX_CACHE_ENTRIES) break;
        }
      }
    } catch {
      // Ignore malformed local cache; live measurement will repopulate it.
    }
  };

  const persist = () => {
    const store = getStore();
    if (!store) return;
    try {
      if (netHeights.size === 0) {
        store.delete(STORAGE_KEY);
        return;
      }
      store.set(STORAGE_KEY, JSON.stringify(Object.fromEntries(netHeights)));
    } catch {
      // Persistence is best-effort; memory still accelerates same-session opens.
    }
  };

  const readNet = (input: ChatChromeHeightKeyInput): number | null => {
    hydrateOnce();
    const key = chatChromeHeightCacheKey(input);
    const hit = netHeights.get(key);
    if (hit === undefined) return null;
    // Refresh recency for bounded LRU eviction.
    netHeights.delete(key);
    netHeights.set(key, hit);
    return hit;
  };

  return {
    readNet,
    read(input) {
      const net = readNet(input);
      if (net === null) return null;
      return roundHeight(net + restingFooterBottomInset(input.os, input.insetsBottom));
    },
    record(input, measuredTotalHeight, options) {
      if (options?.keyboardOpen) return false;
      if (!Number.isFinite(measuredTotalHeight) || measuredTotalHeight <= 0) return false;
      const bottomInset = restingFooterBottomInset(input.os, input.insetsBottom);
      const netHeight = roundHeight(measuredTotalHeight - bottomInset);
      if (netHeight <= 0 || netHeight > MAX_REASONABLE_NET_HEIGHT) return false;
      hydrateOnce();
      const key = chatChromeHeightCacheKey(input);
      const existing = netHeights.get(key);
      if (existing !== undefined && Math.abs(existing - netHeight) < 0.01) {
        return false;
      }
      netHeights.delete(key);
      netHeights.set(key, netHeight);
      while (netHeights.size > MAX_CACHE_ENTRIES) {
        const oldest = netHeights.keys().next().value;
        if (oldest === undefined) break;
        netHeights.delete(oldest);
      }
      persist();
      return true;
    },
    clear() {
      hydrated = true;
      netHeights.clear();
      persist();
    },
  };
}

const sharedCache = createChatChromeHeightCache();

export function readCachedChatChromeHeight(input: ChatChromeHeightKeyInput): number | null {
  return sharedCache.read(input);
}

export function recordCachedChatChromeHeight(
  input: ChatChromeHeightKeyInput,
  measuredTotalHeight: number,
  options?: { keyboardOpen?: boolean },
): boolean {
  return sharedCache.record(input, measuredTotalHeight, options);
}

export function clearCachedChatChromeHeights(): void {
  sharedCache.clear();
}
