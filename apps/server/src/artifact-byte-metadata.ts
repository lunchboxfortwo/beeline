import { ARTIFACT_EXTENSIONS_BY_MIME } from '@beeline/api-contract/daemon';

/** Only binary signatures: never promote unknown bytes into executable markup. */
export function artifactByteMime(bytes: Uint8Array):
  'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' | 'application/pdf' | undefined {
  const starts = (signature: readonly number[], offset = 0) =>
    signature.every((byte, index) => bytes[offset + index] === byte);
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (starts([0x47, 0x49, 0x46, 0x38]) &&
      (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif';
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  if (starts([0x25, 0x50, 0x44, 0x46, 0x2d])) return 'application/pdf';
  return undefined;
}

export function artifactByteMetadata(bytes: Uint8Array, mimeType: string, title: string): {
  mimeType: string; title: string;
} {
  const detected = mimeType === 'application/octet-stream' ? artifactByteMime(bytes) : undefined;
  if (!detected) return { mimeType, title: title.slice(0, 200) };
  const [stem, suffix] = splitTitle(title.trim(), ARTIFACT_EXTENSIONS_BY_MIME[detected]);
  return { mimeType: detected, title: `${stem.slice(0, 200 - suffix.length)}${suffix}` };
}

/** `[stem, extension]`: the title's own extension when it fits the type, else the type's first one. */
export function splitTitle(name: string, extensions: readonly string[]): [string, string] {
  const existing = extensions.find((extension) => name.toLowerCase().endsWith(extension));
  const stem = name.slice(0, name.length - (existing?.length ?? 0));
  return [stem, name.slice(stem.length) || (extensions[0] ?? '')];
}

export type ReadyObjectRow = { id: string; kind: string; mime: string; title: string | null; size: string };

/** SQL SET assignments for object dedupe: preserve active artifact MIMEs on
 *  inert `text/plain` re-uploads and clear stale preview columns on MIME change. */
export const OBJECT_DEDUPE_UPDATE_SQL = `mime=CASE WHEN kind='artifact' AND mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml') AND $4='text/plain' THEN mime ELSE $4 END,
  kind=CASE WHEN kind='artifact' AND mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml') AND $4='text/plain' THEN kind ELSE $5 END,
  preview_object_id=CASE WHEN mime IS DISTINCT FROM $4 AND NOT (kind='artifact' AND mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml') AND $4='text/plain') THEN NULL ELSE preview_object_id END,
  thumbhash=CASE WHEN mime IS DISTINCT FROM $4 AND NOT (kind='artifact' AND mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml') AND $4='text/plain') THEN NULL ELSE thumbhash END,
  width=CASE WHEN mime IS DISTINCT FROM $4 AND NOT (kind='artifact' AND mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml') AND $4='text/plain') THEN NULL ELSE width END,
  height=CASE WHEN mime IS DISTINCT FROM $4 AND NOT (kind='artifact' AND mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml') AND $4='text/plain') THEN NULL ELSE height END,
  preview_failed_at=CASE WHEN mime IS DISTINCT FROM $4 AND NOT (kind='artifact' AND mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml') AND $4='text/plain') THEN NULL ELSE preview_failed_at END`;

export const OBJECT_DEDUPE_CONFLICT_SQL = `mime=CASE WHEN objects.kind='artifact' AND objects.mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml') AND EXCLUDED.mime='text/plain' THEN objects.mime ELSE EXCLUDED.mime END,
  kind=CASE WHEN objects.kind='artifact' AND objects.mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml') AND EXCLUDED.mime='text/plain' THEN objects.kind ELSE EXCLUDED.kind END,
  preview_object_id=CASE WHEN objects.mime IS DISTINCT FROM EXCLUDED.mime AND NOT (objects.kind='artifact' AND objects.mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml') AND EXCLUDED.mime='text/plain') THEN NULL ELSE objects.preview_object_id END,
  thumbhash=CASE WHEN objects.mime IS DISTINCT FROM EXCLUDED.mime AND NOT (objects.kind='artifact' AND objects.mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml') AND EXCLUDED.mime='text/plain') THEN NULL ELSE objects.thumbhash END,
  width=CASE WHEN objects.mime IS DISTINCT FROM EXCLUDED.mime AND NOT (objects.kind='artifact' AND objects.mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml') AND EXCLUDED.mime='text/plain') THEN NULL ELSE objects.width END,
  height=CASE WHEN objects.mime IS DISTINCT FROM EXCLUDED.mime AND NOT (objects.kind='artifact' AND objects.mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml') AND EXCLUDED.mime='text/plain') THEN NULL ELSE objects.height END,
  preview_failed_at=CASE WHEN objects.mime IS DISTINCT FROM EXCLUDED.mime AND NOT (objects.kind='artifact' AND objects.mime IN ('text/html','application/vnd.beeline.game+html','image/svg+xml') AND EXCLUDED.mime='text/plain') THEN NULL ELSE objects.preview_failed_at END`;
