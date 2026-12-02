import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const files = new Map<string, Uint8Array>();
  const deleted: string[] = [];
  const prefs = new Map<string, string>();
  const join = (parts: unknown[]) => parts.map((part) => typeof part === 'string' ? part : (part as { uri: string }).uri)
    .map((part, index) => index === 0 ? part.replace(/\/$/, '') : part.replace(/^\/|\/$/g, '')).join('/');
  class File {
    uri: string;
    constructor(...parts: unknown[]) { this.uri = join(parts); }
    async bytes() {
      if (failures.read) throw new Error('read failed');
      return files.get(this.uri) ?? new Uint8Array();
    }
    copy(target: File) { files.set(target.uri, files.get(this.uri)!); }
    write(bytes: Uint8Array) {
      if (failures.write) throw new Error('disk full');
      files.set(this.uri, bytes);
    }
    delete() { files.delete(this.uri); }
  }
  class Directory {
    uri: string;
    constructor(...parts: unknown[]) { this.uri = join(parts); }
    create() {}
    delete() {
      deleted.push(this.uri);
      for (const key of [...files.keys()]) if (key.startsWith(`${this.uri}/`)) files.delete(key);
    }
    createFile(name: string, mimeType: string) {
      if (revoked.has(this.uri)) throw new Error('permission denied');
      created.push({ name, mimeType });
      // A document provider renames on a clash, as Android does.
      const taken = this.info().files;
      let unique = name;
      for (let n = 1; taken.includes(unique); n += 1) unique = name.replace(/(\.[^.]+)?$/, ` (${n})$1`);
      // Some providers use opaque document ids, not names, in the URI.
      const file = provider.opaqueIds ? new File(this, 'document', String(provider.nextId++)) : new File(this, unique);
      displayNames.set(file.uri, unique);
      files.set(file.uri, new Uint8Array());
      return file;
    }
    info() {
      const names = [...files.keys()].filter((key) => key.startsWith(`${this.uri}/`)).map((key) => displayNames.get(key) ?? key.split('/').pop()!);
      return { exists: true, files: names };
    }
    static pickDirectoryAsync = vi.fn(async (_initial?: string) => new Directory('content://tree/Download'));
  }
  const created: { name: string; mimeType: string }[] = [];
  const revoked = new Set<string>();
  const failures = { read: false, write: false };
  const displayNames = new Map<string, string>();
  const provider = { opaqueIds: false, nextId: 40 };
  return {
    files, deleted, prefs, created, revoked, failures, displayNames, provider, File, Directory,
    platformOS: { value: 'android' as string },
    artifactLocalUri: vi.fn(),
    shareAsync: vi.fn(async (_uri: string, _options?: unknown) => {}),
    sharingAvailable: { value: true },
    alert: vi.fn(),
  };
});

vi.mock('react-native', () => ({ Platform: { get OS() { return mocks.platformOS.value; } } }));
vi.mock('react-native-mmkv', () => ({
  MMKV: class {
    getString(key: string) { return mocks.prefs.get(key); }
    set(key: string, value: string) { mocks.prefs.set(key, value); }
    delete(key: string) { mocks.prefs.delete(key); }
  },
}));
vi.mock('expo-clipboard', () => ({}));
vi.mock('expo-sharing', () => ({ isAvailableAsync: async () => mocks.sharingAvailable.value, shareAsync: mocks.shareAsync }));
vi.mock('expo-file-system', () => ({
  File: mocks.File,
  Directory: mocks.Directory,
  Paths: { cache: { uri: 'file:///cache/' } },
}));
vi.mock('@/buzz/artifact-link', () => ({
  artifactBase64: vi.fn(),
  artifactLocalUri: mocks.artifactLocalUri,
  fetchArtifactBytes: vi.fn(),
  openArtifactInBrowserOrExplain: vi.fn(),
}));
vi.mock('@/modal', () => ({ Modal: { alert: mocks.alert, actionSheet: vi.fn() } }));
vi.mock('./artifact', () => ({ mediaIdFromUrl: () => 'object' }));

import { downloadArtifact } from './picture-actions';
import { downloadFileName } from './artifact-download';

const BYTES = new TextEncoder().encode('<p>report</p>');
const CACHE_FILE = 'file:///cache/artifact-bytes/4f2a9c.bin';

function attachment(overrides: Record<string, unknown> = {}) {
  return {
    url: 'https://usebeeline.app/v1/media/9f0f6a50-1111-4222-8333-444455556666',
    name: 'report.html',
    mimeType: 'text/html',
    size: BYTES.byteLength,
    ...overrides,
  } as never;
}

beforeEach(() => {
  mocks.files.clear();
  mocks.prefs.clear();
  mocks.deleted.length = 0;
  mocks.created.length = 0;
  mocks.revoked.clear();
  mocks.failures.read = false;
  mocks.failures.write = false;
  mocks.displayNames.clear();
  mocks.provider.opaqueIds = false;
  mocks.provider.nextId = 40;
  mocks.platformOS.value = 'android';
  mocks.files.set(CACHE_FILE, BYTES);
  mocks.artifactLocalUri.mockReset().mockResolvedValue(CACHE_FILE);
  mocks.shareAsync.mockClear();
  mocks.alert.mockClear();
  mocks.Directory.pickDirectoryAsync.mockReset().mockResolvedValue(new mocks.Directory('content://tree/Download'));
});

describe('downloadArtifact on a phone', () => {
  it.each([
    ['android', 'report.html', 'text/html'],
    ['android', 'build.zip', 'application/zip'],
    ['ios', 'report.html', 'text/html'],
    ['ios', 'build.zip', 'application/zip'],
  ])('%s never hands out the cache file for %s', async (os, name, mimeType) => {
    mocks.platformOS.value = os;
    // Android without a folder picker falls back to the share sheet too.
    mocks.Directory.pickDirectoryAsync.mockRejectedValue(new Error('No activity found'));
    await expect(downloadArtifact(attachment({ name, mimeType }))).resolves.toEqual({ outcome: 'shared' });
    const shared = mocks.shareAsync.mock.calls[0]![0];
    expect(shared).not.toMatch(/\.bin$/);
    expect(shared.endsWith(`/${name}`)).toBe(true);
    expect(mocks.shareAsync.mock.calls[0]![1]).toMatchObject({ mimeType });
    // The per-download copy is removed after the sheet closes.
    expect(mocks.deleted).toHaveLength(1);
    expect(shared.startsWith(`${mocks.deleted[0]}/`)).toBe(true);
    expect(mocks.files.has(shared)).toBe(false);
  });

  it('saves into the folder the person picks under the real name, then saves there without asking', async () => {
    await expect(downloadArtifact(attachment())).resolves.toEqual({ outcome: 'saved', savedName: 'report.html' });
    expect(mocks.created).toEqual([{ name: 'report.html', mimeType: 'text/html' }]);
    expect(mocks.files.get('content://tree/Download/report.html')).toEqual(BYTES);
    expect(mocks.shareAsync).not.toHaveBeenCalled();
    await expect(downloadArtifact(attachment({ name: 'build', mimeType: 'application/zip' }))).resolves.toEqual({ outcome: 'saved', savedName: 'build.zip' });
    expect(mocks.Directory.pickDirectoryAsync).toHaveBeenCalledTimes(1);
    expect(mocks.files.has('content://tree/Download/build.zip')).toBe(true);
  });

  it('asks for a folder again when the remembered one stops working', async () => {
    mocks.prefs.set('download.folder', 'content://tree/Gone');
    mocks.revoked.add('content://tree/Gone');
    await expect(downloadArtifact(attachment())).resolves.toEqual({ outcome: 'saved', savedName: 'report.html' });
    expect(mocks.Directory.pickDirectoryAsync).toHaveBeenCalledWith('content://tree/Gone');
    expect(mocks.files.get('content://tree/Download/report.html')).toEqual(BYTES);
    expect(mocks.prefs.get('download.folder')).toBe('content://tree/Download');
  });

  it('does nothing more when the person cancels the folder picker', async () => {
    mocks.Directory.pickDirectoryAsync.mockRejectedValue(Object.assign(new Error('The file picker was cancelled by the user'), { code: 'ERR_PICKER_CANCELLED' }));
    await expect(downloadArtifact(attachment())).resolves.toEqual({ outcome: 'cancelled' });
    expect(mocks.shareAsync).not.toHaveBeenCalled();
    expect(mocks.alert).not.toHaveBeenCalled();
  });

  it('names the file Android actually wrote when the name was taken', async () => {
    await downloadArtifact(attachment());
    await expect(downloadArtifact(attachment())).resolves.toEqual({ outcome: 'saved', savedName: 'report (1).html' });
    expect(mocks.files.get('content://tree/Download/report (1).html')).toEqual(BYTES);
  });

  it.each([
    ['report', 'text/plain', 'report.txt', 'report (1).txt'],
    ['report', 'application/x-unknown', 'report', 'report (1)'],
  ])('reads the saved name from the provider when its document ids are opaque (%s, %s)', async (name, mimeType, first, second) => {
    mocks.provider.opaqueIds = true;
    await expect(downloadArtifact(attachment({ name, mimeType }))).resolves.toEqual({ outcome: 'saved', savedName: first });
    await expect(downloadArtifact(attachment({ name, mimeType }))).resolves.toEqual({ outcome: 'saved', savedName: second });
    expect([...mocks.files.keys()].filter((key) => key.startsWith('content://'))).toEqual([
      'content://tree/Download/document/40',
      'content://tree/Download/document/41',
    ]);
  });

  it.each([
    ['the cached bytes cannot be read', 'read'],
    ['the write fails', 'write'],
  ] as const)('leaves no file behind when %s', async (_case, failure) => {
    mocks.failures[failure] = true;
    await expect(downloadArtifact(attachment())).resolves.toEqual({ outcome: 'failed' });
    expect([...mocks.files.keys()].filter((key) => key.startsWith('content://'))).toEqual([]);
    expect(mocks.alert).toHaveBeenCalledTimes(1);
    mocks.failures[failure] = false;
    await expect(downloadArtifact(attachment())).resolves.toEqual({ outcome: 'saved', savedName: 'report.html' });
  });

  it.each([
    [true, 'Share report.html', 'Sharing unavailable', 'This device cannot share files from the app.'],
    [false, 'Save report.html', 'Download unavailable', 'This device cannot save files from the app.'],
  ])('with share %s, names the sheet and the unavailable alert for that action', async (share, title, unavailable, reason) => {
    mocks.platformOS.value = 'android';
    mocks.Directory.pickDirectoryAsync.mockRejectedValue(new Error('No activity found'));
    await expect(downloadArtifact(attachment(), share)).resolves.toEqual({ outcome: 'shared' });
    // Share never asks for a download folder.
    expect(mocks.Directory.pickDirectoryAsync).toHaveBeenCalledTimes(share ? 0 : 1);
    expect(mocks.shareAsync.mock.calls.at(-1)![1]).toMatchObject({ dialogTitle: title });
    mocks.sharingAvailable.value = false;
    try {
      await expect(downloadArtifact(attachment(), share)).resolves.toEqual({ outcome: 'unavailable' });
      expect(mocks.alert).toHaveBeenLastCalledWith(unavailable, reason);
    } finally {
      mocks.sharingAvailable.value = true;
    }
  });

  it('reports a failed fetch once', async () => {
    mocks.artifactLocalUri.mockRejectedValue(new Error('offline'));
    await expect(downloadArtifact(attachment())).resolves.toEqual({ outcome: 'failed' });
    expect(mocks.alert).toHaveBeenCalledTimes(1);
  });
});

describe('downloadFileName', () => {
  it.each([
    [{ name: 'report.html', mimeType: 'text/html' }, 'report.html'],
    [{ name: 'notes', mimeType: 'text/markdown' }, 'notes.md'],
    [{ name: 'build', mimeType: 'application/zip' }, 'build.zip'],
    [{ name: 'blob', mimeType: 'application/x-unknown' }, 'blob'],
    [{ name: '../../etc/passwd', mimeType: 'text/plain' }, 'passwd.txt'],
    [{ name: 'a\\b\u0000c\u0007.csv', mimeType: 'text/csv' }, 'bc.csv'],
    [{ name: '...', mimeType: 'application/pdf' }, 'download.pdf'],
    [{ name: '.hidden.html', mimeType: 'text/html' }, 'hidden.html'],
  ])('%j becomes %s', (input, expected) => {
    expect(downloadFileName(input as never)).toBe(expected);
  });
});
