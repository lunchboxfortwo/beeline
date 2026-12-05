import type { MonolithSecureStorage } from './monolith-secure-storage';

export const ACCESS_KEY = 'buzzy.monolith.access.v1';
export const IDENTITY_KEY = 'buzzy.monolith.identity.v1';

export type MonolithSavedAccess = {
  token: string;
  expiresAt: number;
  identityId: string;
};

export async function readSavedMonolithAccess(storage: Promise<MonolithSecureStorage>): Promise<MonolithSavedAccess | null> {
  const store = await storage;
  const [raw, expectedIdentityId] = await Promise.all([
    store.getItemAsync(ACCESS_KEY),
    store.getItemAsync(IDENTITY_KEY),
  ]);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<MonolithSavedAccess> | null;
    if (!value || typeof value !== 'object') return null;
    const { token, expiresAt, identityId } = value;
    if (typeof token !== 'string' || typeof expiresAt !== 'number' || typeof identityId !== 'string') return null;
    if (identityId !== expectedIdentityId) return null;
    return { token, expiresAt, identityId };
  } catch {
    // An old or partial secure-store value takes the ordinary refresh path.
    return null;
  }
}
