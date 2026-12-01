import AsyncStorage from '@react-native-async-storage/async-storage';

/** Stable friendly fallback names for human identities. Presentation only; never authority. */
const FIRST_NAMES = [
  'Ada', 'Alden', 'Alice', 'Alma', 'Amos', 'Ansel', 'Arlo', 'Aster', 'Bea', 'Bram',
  'Cato', 'Celia', 'Charles', 'Clara', 'Cleo', 'Cora', 'Dara', 'Della', 'Eli', 'Elio',
  'Elsa', 'Emil', 'Esme', 'Ezra', 'Felix', 'Flora', 'Freya', 'Galen', 'Gemma', 'Greta',
  'Hana', 'Hazel', 'Hugo', 'Ida', 'Inez', 'Iris', 'Ivan', 'Jasper', 'Juno', 'Kai',
  'Kit', 'Lena', 'Leo', 'Lina', 'Luca', 'Mara', 'Milo', 'Mira', 'Nico', 'Nina',
  'Noa', 'Nora', 'Oren', 'Orla', 'Otis', 'Pia', 'Quinn', 'Remy', 'Rhea', 'Romy',
  'Sage', 'Silas', 'Tess', 'Theo', 'Una', 'Vera', 'Willa', 'Xanthe', 'Yara', 'Zane',
  'Zara', 'Zora',
] as const;

const PERSON_NAME_MAX_LENGTH = 60;

function stableHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function defaultPersonName(pubkey: string): string {
  return FIRST_NAMES[stableHash(pubkey.toLowerCase()) % FIRST_NAMES.length]!;
}
export { defaultPersonName as fallbackPersonName };

export function normalizePersonName(value: string): string | null {
  const normalized = value.trim().replace(/\s+/g, ' ');
  if (
    !normalized ||
    normalized.length > PERSON_NAME_MAX_LENGTH ||
    /[\u0000-\u001f\u007f]/u.test(normalized)
  ) {
    return null;
  }
  return normalized;
}

export function personHandle(name: string, pubkey: string): string {
  const handle = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  return handle || defaultPersonName(pubkey).toLowerCase();
}

export interface PersonProfile {
  pubkey: string;
  name?: string;
  handle?: string;
  avatar?: string;
  updatedAt: number;
}

const PREFERRED_PERSON_NAME_PREFIX = '@beeline/person-name/preferred/';
const PERSON_NAME_ONBOARDING_PENDING_KEY = '@beeline/person-name/onboarding-pending';

type PersonNameClient = {
  getGlobalPersonProfile(pubkey?: string): Promise<PersonProfile | null>;
  setGlobalPersonProfile(profile: { name?: string; handle?: string; avatar?: string }): Promise<unknown>;
};

function preferredPersonNameKey(pubkey: string): string {
  return `${PREFERRED_PERSON_NAME_PREFIX}${pubkey}`;
}

/** Device copy of the name: a cold-start hint only; a server profile name always replaces it. */
export async function loadPreferredPersonName(pubkey: string): Promise<string | null> {
  try {
    const stored = await AsyncStorage.getItem(preferredPersonNameKey(pubkey));
    return stored ? normalizePersonName(stored) : null;
  } catch {
    return null;
  }
}

async function rememberPreferredPersonName(pubkey: string, name: string): Promise<void> {
  try {
    await savePreferredPersonName(pubkey, name);
  } catch {
    // Device-local hints are optional; relay-backed identity remains authoritative.
  }
}

export async function savePreferredPersonName(pubkey: string, name: string): Promise<string> {
  const normalized = normalizePersonName(name);
  if (!normalized) throw new Error('Choose a name between 1 and 60 characters.');
  await AsyncStorage.setItem(preferredPersonNameKey(pubkey), normalized);
  return normalized;
}

export async function markPersonNameOnboardingPending(): Promise<void> {
  await AsyncStorage.setItem(PERSON_NAME_ONBOARDING_PENDING_KEY, '1');
}

export async function clearPersonNameOnboardingPending(): Promise<void> {
  await AsyncStorage.removeItem(PERSON_NAME_ONBOARDING_PENDING_KEY);
}

export async function isPersonNameOnboardingPending(): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(PERSON_NAME_ONBOARDING_PENDING_KEY)) === '1';
  } catch {
    return false;
  }
}

type OnboardingPersonName = {
  name: string;
  profile?: PersonProfile;
  needsPrompt: boolean;
};

/** Resolve whether this identity already completed naming on this device or server. */
export async function resolveOnboardingPersonName(
  client: PersonNameClient,
  pubkey: string,
): Promise<OnboardingPersonName> {
  const stored = await loadPreferredPersonName(pubkey);
  let globalProfile: PersonProfile | null;
  try {
    globalProfile = await client.getGlobalPersonProfile(pubkey);
  } catch {
    if (stored) return { name: stored, needsPrompt: false };
    globalProfile = null;
  }
  if (globalProfile?.name) {
    const name = globalProfile.name;
    if (stored !== name) await rememberPreferredPersonName(pubkey, name);
    return { name, profile: globalProfile, needsPrompt: false };
  }

  if (stored) {
    await client
      .setGlobalPersonProfile({
        name: stored,
        handle: personHandle(stored, pubkey),
      })
      .catch(() => undefined);
    return { name: stored, needsPrompt: false };
  }

  return {
    name: defaultPersonName(pubkey),
    needsPrompt: true,
  };
}
