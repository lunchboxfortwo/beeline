import { createPublicKey, randomBytes, verify } from 'node:crypto';

export function connectionAuthority(publicKey, agents) {
  const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), type: 'spki', format: 'der' });
  if (key.asymmetricKeyType !== 'ed25519' || !agents.length || agents.some(id => !/^[a-f0-9]{64}$/.test(id)))
    throw new Error('Configure a trusted signing public key and agent identities');
  const challenge = randomBytes(32).toString('hex');
  const spent = new Map();
  return {
    challenge,
    allows(operation, receipt) {
      if (typeof receipt !== 'string' || receipt.length > 4096) return false;
      const parts = receipt.split('.');
      if (parts.length !== 2) return false;
      const [payload, signature] = parts;
      if (!verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64url'))) return false;
      const claim = JSON.parse(Buffer.from(payload, 'base64url').toString());
      const now = Date.now();
      if (claim.protocol !== 'beeline-resource-call-v1' || claim.challenge !== challenge ||
          !agents.includes(claim.agentId) || claim.target !== 'android-emulator' ||
          claim.operation !== operation || !Number.isSafeInteger(claim.expires) ||
          claim.expires <= now || claim.expires > now + 35000 || typeof claim.id !== 'string') return false;
      for (const [id, expiry] of spent) if (expiry <= now) spent.delete(id);
      if (spent.has(claim.id)) return false;
      spent.set(claim.id, claim.expires);
      return true;
    },
  };
}
