import { useCallback, useState } from 'react';
import { loadAppConfig } from '@/sync/appConfig';
import { isDesktopShell } from '@/utils/isDesktopShell';

export function useSettingsVersion() {
  const { releaseVersion, releaseSha, appVersion } = loadAppConfig();
  const stable = isDesktopShell() && releaseSha
    ? /^(v\d+\.\d+\.\d+)-rc\.[1-9]\d*$/.exec(releaseVersion ?? '')?.[1] : undefined;
  const key = `desktop-promotion/${releaseVersion}/${releaseSha}`;
  const [confirmed, setConfirmed] = useState(() => {
    try { return Boolean(stable && globalThis.localStorage?.getItem(key) === stable); }
    catch { return false; }
  });
  const confirmPromotion = useCallback((sha?: string) => {
    if (!stable || !sha || sha !== releaseSha) return;
    setConfirmed(true);
    try { globalThis.localStorage?.setItem(key, stable); }
    catch { /* Storage can be unavailable in a webview. */ }
  }, [key, stable, releaseSha]);
  const label = (confirmed && stable) || releaseVersion || appVersion || 'development';
  return { version: `${label}${releaseSha ? ` · ${releaseSha.slice(0, 12)}` : ''}`,
    desktopCandidate: stable ? releaseVersion : undefined, confirmPromotion };
}
