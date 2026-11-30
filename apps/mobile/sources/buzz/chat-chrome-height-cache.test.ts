import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native-mmkv', () => ({
  MMKV: class {
    private readonly map = new Map<string, string>();
    getString(key: string) { return this.map.get(key); }
    set(key: string, value: string) { this.map.set(key, value); }
    delete(key: string) { this.map.delete(key); }
  },
}));

import {
  chatChromeDraftLineCount,
  chatChromeHeightCacheKey,
  clearCachedChatChromeHeights,
  createChatChromeHeightCache,
  readCachedChatChromeHeight,
  recordCachedChatChromeHeight,
  restingFooterBottomInset,
  type ChatChromeHeightKeyInput,
  type ChatChromeHeightStorage,
} from './chat-chrome-height-cache';

function memoryStorage(initial?: Record<string, string>): ChatChromeHeightStorage & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    data,
    getString(key) { return data.get(key); },
    set(key, value) { data.set(key, value); },
    delete(key) { data.delete(key); },
  };
}

const iphonePortrait: ChatChromeHeightKeyInput = {
  os: 'ios',
  windowWidth: 390,
  fontScale: 1,
  insetsBottom: 34,
  hasTurnChrome: false,
  isReadOnlyFooter: false,
  draftLineCount: 0,
  textSize: 'medium',
};

describe('chat-chrome-height-cache', () => {
  it('returns the exact cached resting height on identical layout inputs and persists across cold cache instances', () => {
    const store = memoryStorage();
    const firstSession = createChatChromeHeightCache(store);
    expect(firstSession.read(iphonePortrait)).toBeNull();

    expect(firstSession.record(iphonePortrait, 87)).toBe(true);
    expect(firstSession.read(iphonePortrait)).toBe(87);
    // Recording the same height again is a no-op.
    expect(firstSession.record(iphonePortrait, 87)).toBe(false);

    // A fresh cache instance backed by the same synchronous storage seeds Frame 1 immediately.
    const nextSession = createChatChromeHeightCache(store);
    expect(nextSession.read(iphonePortrait)).toBe(87);
  });

  it('misses when rotation, Dynamic Type, safe-area inset, turn chrome, read-only footer, draft lines, text size, or OS change', () => {
    const cache = createChatChromeHeightCache(memoryStorage());
    cache.record(iphonePortrait, 87);

    const variants: Array<[string, Partial<ChatChromeHeightKeyInput>]> = [
      ['landscape width rotation', { windowWidth: 844 }],
      ['fontScale change (Dynamic Type)', { fontScale: 1.35 }],
      ['insetsBottom change', { insetsBottom: 21 }],
      ['active turn chrome visible', { hasTurnChrome: true }],
      ['read-only archived/DM footer', { isReadOnlyFooter: true }],
      ['multi-line draft', { draftLineCount: 2 }],
      ['in-app textSize change', { textSize: 'large' }],
      ['platform change', { os: 'android' }],
    ];

    for (const [label, patch] of variants) {
      const candidate = { ...iphonePortrait, ...patch };
      expect(chatChromeHeightCacheKey(candidate), label).not.toBe(chatChromeHeightCacheKey(iphonePortrait));
      expect(cache.read(candidate), label).toBeNull();
    }
  });

  it('stores net chrome height cleanly so safe-area bottom insets are never double-counted', () => {
    const cache = createChatChromeHeightCache(memoryStorage());

    // iOS with home indicator (insetsBottom = 34 -> resting inset = 34).
    expect(restingFooterBottomInset('ios', 34)).toBe(34);
    expect(cache.record(iphonePortrait, 87)).toBe(true);
    expect(cache.readNet(iphonePortrait)).toBe(53);
    expect(cache.read(iphonePortrait)).toBe(87);

    // iOS without home indicator (insetsBottom = 0 -> resting inset = 8).
    const iphoneSe: ChatChromeHeightKeyInput = { ...iphonePortrait, insetsBottom: 0 };
    expect(restingFooterBottomInset('ios', 0)).toBe(8);
    expect(cache.record(iphoneSe, 61)).toBe(true);
    expect(cache.readNet(iphoneSe)).toBe(53);
    expect(cache.read(iphoneSe)).toBe(61);

    // Android gesture bar (insetsBottom = 24 -> resting inset = 24 + 8 = 32).
    const androidPhone: ChatChromeHeightKeyInput = { ...iphonePortrait, os: 'android', insetsBottom: 24 };
    expect(restingFooterBottomInset('android', 24)).toBe(32);
    expect(cache.record(androidPhone, 85)).toBe(true);
    expect(cache.readNet(androidPhone)).toBe(53);
    expect(cache.read(androidPhone)).toBe(85);
  });

  it('suppresses writes while the keyboard is open and rejects invalid measurements', () => {
    const cache = createChatChromeHeightCache(memoryStorage());
    expect(cache.record(iphonePortrait, 87)).toBe(true);

    // Keyboard-open measurement must never overwrite the resting value or seed a new key.
    expect(cache.record(iphonePortrait, 140, { keyboardOpen: true })).toBe(false);
    expect(cache.read(iphonePortrait)).toBe(87);

    const otherKey: ChatChromeHeightKeyInput = { ...iphonePortrait, hasTurnChrome: true };
    expect(cache.record(otherKey, 92, { keyboardOpen: true })).toBe(false);
    expect(cache.read(otherKey)).toBeNull();

    // Measurements at or below the bottom inset, non-finite, or absurdly tall are rejected.
    expect(cache.record(otherKey, 0)).toBe(false);
    expect(cache.record(otherKey, 34)).toBe(false);
    expect(cache.record(otherKey, Number.NaN)).toBe(false);
    expect(cache.record(otherKey, 900)).toBe(false);
    expect(cache.read(otherKey)).toBeNull();
  });

  it('buckets empty, single-line, newline, and wrapped multi-line drafts consistently', () => {
    expect(chatChromeDraftLineCount('', 44, 44)).toBe(0);
    expect(chatChromeDraftLineCount('hello', 44, 44)).toBe(1);
    expect(chatChromeDraftLineCount('line 1\nline 2', 44, 44)).toBe(2);
    expect(chatChromeDraftLineCount('wrapped single line', 88, 44)).toBe(2);
    expect(chatChromeDraftLineCount('a\nb\nc\nd\ne\nf\ng\nh', 120, 44)).toBe(6);
  });

  it('recovers cleanly from malformed persisted storage and bounds entry count', () => {
    const corrupt = memoryStorage({ 'resting-heights.v1': '{not-json' });
    const cache = createChatChromeHeightCache(corrupt);
    expect(cache.read(iphonePortrait)).toBeNull();
    expect(cache.record(iphonePortrait, 87)).toBe(true);
    expect(cache.read(iphonePortrait)).toBe(87);

    for (let width = 300; width < 380; width += 1) {
      cache.record({ ...iphonePortrait, windowWidth: width }, 87);
    }
    const persisted = JSON.parse(corrupt.getString('resting-heights.v1') ?? '{}') as Record<string, number>;
    expect(Object.keys(persisted).length).toBeLessThanOrEqual(64);
  });

  it('supports synchronous read/record/clear on the shared singleton cache', () => {
    clearCachedChatChromeHeights();
    expect(readCachedChatChromeHeight(iphonePortrait)).toBeNull();
    expect(recordCachedChatChromeHeight(iphonePortrait, 87)).toBe(true);
    expect(readCachedChatChromeHeight(iphonePortrait)).toBe(87);
    clearCachedChatChromeHeights();
    expect(readCachedChatChromeHeight(iphonePortrait)).toBeNull();
  });
});
