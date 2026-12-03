import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';

interface LegacyWatermark {
  readonly v: 1;
  readonly seq: number;
  readonly visibleCount: number;
  readonly tailId: string | null;
  readonly msgSeqSum: string;
  readonly turnCount: number;
  readonly turnSeqSum: string;
}

type RoomWatermarkPayload = LegacyWatermark | { readonly v: 2; readonly seq: number; readonly admission: string };

const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const MAX_WATERMARK_LENGTH = 512;
const DECIMAL_DIGITS = /^\d+$/;

let fallbackSecret: string | undefined;

function watermarkKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const configured =
    env.LIVE_WATERMARK_SECRET ?? env.MEDIA_LINK_SECRET ?? env.AWS_SECRET_ACCESS_KEY;
  const secret = configured && configured.length > 0
    ? configured
    : (fallbackSecret ??= randomBytes(32).toString('hex'));
  return createHash('sha256').update(`beeline-room-watermark-v1:${secret}`).digest();
}

function aad(roomId: string, viewerId: string): Buffer {
  return Buffer.from(`${roomId}:${viewerId}`, 'utf8');
}

/** Seal a viewer-and-room-scoped coverage watermark with AES-256-GCM (deterministic SIV). */
export function sealRoomWatermark(
  payload: RoomWatermarkPayload,
  roomId: string,
  viewerId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const key = watermarkKey(env);
  const associatedData = aad(roomId, viewerId);
  const plaintext = Buffer.from(
    JSON.stringify(payload),
    'utf8',
  );
  // Derive a synthetic IV from key + AAD + plaintext so identical snapshots
  // seal to the same opaque token while distinct states get unique 96-bit IVs.
  const iv = createHmac('sha256', key)
    .update('beeline-room-watermark-siv-v1:')
    .update(associatedData)
    .update('\0')
    .update(plaintext)
    .digest()
    .subarray(0, IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(associatedData);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString('base64url');
}

/** Open and verify a viewer-and-room-scoped coverage watermark; null on any tamper or mismatch. */
export function openRoomWatermark(
  token: string,
  roomId: string,
  viewerId: string,
  env: NodeJS.ProcessEnv = process.env,
): RoomWatermarkPayload | null {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_WATERMARK_LENGTH) {
    return null;
  }
  if (!/^[A-Za-z0-9_-]+$/.test(token)) return null;
  let raw: Buffer;
  try {
    raw = Buffer.from(token, 'base64url');
  } catch {
    return null;
  }
  if (raw.length < IV_BYTES + AUTH_TAG_BYTES + 2) return null;
  const iv = raw.subarray(0, IV_BYTES);
  const tag = raw.subarray(IV_BYTES, IV_BYTES + AUTH_TAG_BYTES);
  const ciphertext = raw.subarray(IV_BYTES + AUTH_TAG_BYTES);
  try {
    const decipher = createDecipheriv('aes-256-gcm', watermarkKey(env), iv);
    decipher.setAAD(aad(roomId, viewerId));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed: unknown = JSON.parse(plaintext);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const item = parsed as Record<string, unknown>;
    if (item.v === 2 && typeof item.admission === 'string' && typeof item.seq === 'number' && Number.isSafeInteger(item.seq) && item.seq >= 0)
      return { v: 2, seq: item.seq, admission: item.admission };
    if (
      item.v !== 1 ||
      typeof item.seq !== 'number' ||
      !Number.isSafeInteger(item.seq) ||
      item.seq < 0 ||
      typeof item.visibleCount !== 'number' ||
      !Number.isSafeInteger(item.visibleCount) ||
      item.visibleCount < 0 ||
      (item.tailId !== null && typeof item.tailId !== 'string') ||
      typeof item.msgSeqSum !== 'string' ||
      !DECIMAL_DIGITS.test(item.msgSeqSum) ||
      typeof item.turnCount !== 'number' ||
      !Number.isSafeInteger(item.turnCount) ||
      item.turnCount < 0 ||
      typeof item.turnSeqSum !== 'string' ||
      !DECIMAL_DIGITS.test(item.turnSeqSum)
    ) {
      return null;
    }
    return {
      v: 1,
      seq: item.seq,
      visibleCount: item.visibleCount,
      tailId: item.tailId,
      msgSeqSum: item.msgSeqSum,
      turnCount: item.turnCount,
      turnSeqSum: item.turnSeqSum,
    };
  } catch {
    return null;
  }
}
