import type { AttachmentReference } from '@beeline/api-contract/phone';

/** Extensions for the types a person is likely to download without one in the name. */
const EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/json': 'json',
  'application/gzip': 'gz',
  'application/x-tar': 'tar',
  'application/vnd.beeline.game+html': 'html',
  'text/html': 'html',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'text/plain': 'txt',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
};

const FALLBACK_NAME = 'download';
const MAX_NAME_LENGTH = 120;

/**
 * The name a downloaded file carries: the attachment's own name with path
 * separators and control characters removed, plus an extension from the
 * MIME type when the name has none. The name comes from the sender, so it
 * never reaches the file system unsanitised.
 */
export function downloadFileName(attachment: Pick<AttachmentReference, 'name' | 'mimeType'>): string {
  const lastSegment = (attachment.name ?? '').split(/[\\/]/).pop() ?? '';
  let name = lastSegment
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '')
    .trim()
    .replace(/^\.+/, '');
  if (!name) name = FALLBACK_NAME;
  const hasExtension = /\.[A-Za-z0-9]{1,10}$/.test(name);
  const mime = (attachment.mimeType ?? '').split(';')[0]!.trim().toLowerCase();
  const extension = hasExtension ? '' : EXTENSION_BY_MIME[mime];
  if (extension) name = `${name}.${extension}`;
  if (name.length > MAX_NAME_LENGTH) {
    const dot = name.lastIndexOf('.');
    const tail = dot > 0 && name.length - dot <= 11 ? name.slice(dot) : '';
    name = name.slice(0, MAX_NAME_LENGTH - tail.length) + tail;
  }
  return name;
}
