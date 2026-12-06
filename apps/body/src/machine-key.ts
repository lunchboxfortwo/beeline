import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

/** What a helper proves about its machine on each live socket. */
export const MACHINE_PROOF_CONTEXT = 'beeline-machine-proof-v1';

export interface MachineKey {
  /** Ed25519 SPKI DER, base64: registered once at pairing. */
  readonly publicKey: string;
  /** Signs the server's per-socket challenge. */
  prove(challenge: string): string;
}

/**
 * This machine's own key, beside `machine-id` in the Beeline config
 * directory and created once (0600). Pairing registers its public half; the
 * live socket proves the private half, so a copied daemon token alone cannot
 * claim this machine. Undefined when the key cannot be read or created.
 */
export async function readMachineKey(env: NodeJS.ProcessEnv = process.env): Promise<MachineKey | undefined> {
  const configDir = resolve(env.XDG_CONFIG_HOME ?? resolve(homedir(), '.config'), 'beeline');
  const path = resolve(configDir, 'machine-key');
  let pem: string;
  try {
    pem = await readFile(path, 'utf8');
  } catch {
    try {
      pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      await mkdir(configDir, { recursive: true, mode: 0o700 });
      await writeFile(path, pem, { mode: 0o600, flag: 'wx' }).catch(async () => { pem = await readFile(path, 'utf8'); });
      await chmod(path, 0o600);
    } catch {
      return undefined;
    }
  }
  try {
    const privateKey = createPrivateKey(pem);
    const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64');
    return {
      publicKey,
      prove: (challenge) => sign(null, Buffer.from(`${MACHINE_PROOF_CONTEXT}\n${challenge}`), privateKey).toString('base64'),
    };
  } catch {
    return undefined;
  }
}
