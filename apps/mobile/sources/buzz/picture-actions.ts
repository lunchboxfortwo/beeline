import * as Clipboard from 'expo-clipboard';
import * as Sharing from 'expo-sharing';
import { Platform, Share } from 'react-native';
import { MMKV } from 'react-native-mmkv';
import type { AttachmentReference } from '@beeline/api-contract/phone';

import {
  artifactBase64,
  artifactLocalUri,
  fetchArtifactBytes,
  openArtifactInBrowserOrExplain,
} from '@/buzz/artifact-link';
import { Modal } from '@/modal';
import { mediaIdFromUrl } from './artifact';
import { downloadFileName } from './artifact-download';

/** Copies the picture; true once it is on the clipboard. The caller reports the outcome. */
export async function copyPicture(attachment: AttachmentReference): Promise<boolean> {
  try {
    const objectId = mediaIdFromUrl(attachment.url);
    await Clipboard.setImageAsync(await artifactBase64(attachment));
    return true;
  } catch {
    return false;
  }
}

export async function sharePicture(attachment: AttachmentReference): Promise<void> {
  try {
    const objectId = mediaIdFromUrl(attachment.url);
    if (Platform.OS === 'web') {
      const file = new File([await fetchArtifactBytes(attachment) as unknown as BlobPart], attachment.name, {
        type: attachment.mimeType,
      });
      if (!navigator.share || (navigator.canShare && !navigator.canShare({ files: [file] }))) {
        Modal.alert('Sharing unavailable', 'This browser cannot share image files.');
        return;
      }
      await navigator.share({ files: [file], title: attachment.title ?? attachment.name });
      return;
    }
    if (!(await Sharing.isAvailableAsync())) {
      Modal.alert('Sharing unavailable', 'This device cannot share image files.');
      return;
    }
    const path = await artifactLocalUri(attachment);
    await Sharing.shareAsync(path, {
      dialogTitle: `Share ${attachment.title ?? attachment.name}`,
      mimeType: attachment.mimeType,
    });
  } catch {
    Modal.alert('Could not share image', 'The image could not be shared. Try again.');
  }
}

/** How a download ended, so the viewer can speak it once. */
export type DownloadOutcome = 'saved' | 'shared' | 'cancelled' | 'unavailable' | 'failed';
/** A finished download; `savedName` is the name the file actually got. */
export type DownloadResult = Readonly<{ outcome: DownloadOutcome; savedName?: string }>;

const DOWNLOAD_FOLDER_KEY = 'download.folder';
let downloadPrefs: MMKV | undefined;
function downloadFolderPrefs(): MMKV {
  // Opened on first native download; the web path never reaches it.
  downloadPrefs ??= new MMKV({ id: 'buzz-artifact-download' });
  return downloadPrefs;
}

function isPickerCancel(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return code === 'ERR_PICKER_CANCELLED' || (typeof message === 'string' && /cancel/i.test(message));
}

/** The display names in a folder, from the provider's own metadata; undefined when it cannot be listed. */
function folderNames(folder: import('expo-file-system').Directory): readonly string[] | undefined {
  try {
    return folder.info().files;
  } catch {
    return undefined;
  }
}

/**
 * The name the provider gave the new file. A provider renames on a clash
 * (`build (1).zip`) and its document ids need not be names, so the folder's
 * display names before and after the save tell. When that cannot be told,
 * the asked-for name stands.
 */
export function savedFileName(before: readonly string[] | undefined, after: readonly string[] | undefined, asked: string): string {
  if (!before || !after) return asked;
  const added = after.filter((name) => !before.includes(name));
  if (added.includes(asked)) return asked;
  return added.length === 1 ? added[0]! : asked;
}

/**
 * Writes the bytes as a new file in the folder. A file the write could not
 * finish is removed, so a failed save never leaves an empty or partial file.
 */
function writeNewFile(folder: import('expo-file-system').Directory, name: string, mimeType: string, bytes: Uint8Array): string {
  const before = folderNames(folder);
  const target = folder.createFile(name, mimeType);
  try {
    target.write(bytes);
  } catch (error) {
    try { target.delete(); } catch { /* nothing to remove */ }
    throw error;
  }
  return savedFileName(before, folderNames(folder), name);
}

/**
 * Android: write the bytes under the file's real name into the folder the
 * person chose. Android will not hand out Download itself, so the first save
 * asks for a folder (for example a new Download/Beeline); later saves go
 * straight there. If that folder stops working the picker asks again.
 * Returns undefined when no picker exists, so the caller can fall back to
 * the share sheet.
 */
async function saveToChosenFolder(source: import('expo-file-system').File, name: string, mimeType: string): Promise<DownloadResult | undefined> {
  const { Directory } = await import('expo-file-system');
  // Read first: a failed read must not leave a file behind.
  const bytes = await source.bytes();
  const prefs = downloadFolderPrefs();
  const remembered = prefs.getString(DOWNLOAD_FOLDER_KEY);
  if (remembered) {
    try {
      return { outcome: 'saved', savedName: writeNewFile(new Directory(remembered), name, mimeType, bytes) };
    } catch {
      prefs.delete(DOWNLOAD_FOLDER_KEY);
    }
  }
  if (typeof Directory?.pickDirectoryAsync !== 'function') return undefined;
  let folder: import('expo-file-system').Directory;
  try {
    folder = await Directory.pickDirectoryAsync(remembered);
  } catch (error) {
    if (isPickerCancel(error)) return { outcome: 'cancelled' };
    return undefined;
  }
  const savedName = writeNewFile(folder, name, mimeType, bytes);
  prefs.set(DOWNLOAD_FOLDER_KEY, folder.uri);
  return { outcome: 'saved', savedName };
}

/**
 * Download from a viewer header. A desktop browser saves the file under its
 * own name. Android saves into the folder the person chose; iOS, and Android
 * when no picker is available, get the system share and save sheet. Phones
 * always hand out a copy named after the file, never the byte cache's own
 * `<key>.<fmt>` file.
 */
export async function downloadArtifact(attachment: AttachmentReference): Promise<DownloadResult> {
  try {
    if (Platform.OS === 'web') {
      const blob = new Blob([await fetchArtifactBytes(attachment) as unknown as BlobPart], { type: attachment.mimeType });
      const url = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = url;
        link.download = attachment.name;
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        link.remove();
      } finally {
        // The click starts the save synchronously; the next task may free the URL.
        setTimeout(() => URL.revokeObjectURL(url), 0);
      }
      return { outcome: 'saved' };
    }
    const cached = await artifactLocalUri(attachment);
    const { File } = await import('expo-file-system');
    const name = downloadFileName(attachment);
    const mimeType = attachment.mimeType || 'application/octet-stream';
    const source = new File(cached);
    if (Platform.OS === 'android') {
      const saved = await saveToChosenFolder(source, name, mimeType);
      if (saved) return saved;
    }
    if (!(await Sharing.isAvailableAsync())) {
      Modal.alert('Download unavailable', 'This device cannot save files from the app.');
      return { outcome: 'unavailable' };
    }
    await shareNamedCopy(source, attachment, `Save ${attachment.title ?? attachment.name}`);
    return { outcome: 'shared' };
  } catch {
    Modal.alert('Could not download file', 'The file could not be downloaded. Try again.');
    return { outcome: 'failed' };
  }
}

/**
 * Hands the system share sheet a copy named after the file, never the byte
 * cache's own `<key>.<fmt>` file. A private folder per share keeps two files
 * with one name apart, and the whole copy is removed once the sheet closes.
 */
async function shareNamedCopy(
  source: import('expo-file-system').File,
  attachment: AttachmentReference,
  dialogTitle: string,
): Promise<void> {
  const { Directory, File, Paths } = await import('expo-file-system');
  const folder = new Directory(Paths.cache, 'downloads', `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    folder.create({ intermediates: true });
    const copy = new File(folder, downloadFileName(attachment));
    source.copy(copy);
    await Sharing.shareAsync(copy.uri, {
      dialogTitle,
      mimeType: attachment.mimeType || 'application/octet-stream',
    });
  } finally {
    try { folder.delete(); } catch { /* already gone */ }
  }
}

/**
 * Phone viewer Share for a file (image, PDF, SVG, page, no-preview file): the
 * system share sheet with the file itself, so Files, Drive or a chat app can
 * take it.
 */
export async function shareArtifactFile(attachment: AttachmentReference): Promise<void> {
  try {
    if (!(await Sharing.isAvailableAsync())) {
      Modal.alert('Sharing unavailable', 'This device cannot share files from the app.');
      return;
    }
    const { File } = await import('expo-file-system');
    const source = new File(await artifactLocalUri(attachment));
    await shareNamedCopy(source, attachment, `Share ${attachment.title ?? attachment.name}`);
  } catch {
    Modal.alert('Could not share file', 'The file could not be shared. Try again.');
  }
}

/**
 * Phone viewer Share for code and text: the system share sheet with the
 * content as text, so the sheet offers Copy alongside apps that take text.
 */
export async function shareArtifactText(title: string, read: () => Promise<string>): Promise<void> {
  try {
    await Share.share({ message: await read(), title });
  } catch {
    Modal.alert('Could not share text', 'The text could not be shared. Try again.');
  }
}

export function showPictureActions(attachment: AttachmentReference): void {
  Modal.actionSheet(attachment.title ?? attachment.name, [
    {
      text: 'Copy image',
      // The action sheet has no toast host, so a failure here still speaks
      // through the alert rather than failing silently.
      onPress: () =>
        void copyPicture(attachment).then((copied) => {
          if (!copied) Modal.alert('Could not copy image', 'The image could not be copied. Try again.');
        }),
    },
    { text: 'Share image', onPress: () => void sharePicture(attachment) },
    {
      text: 'Open in browser',
      onPress: () => void openArtifactInBrowserOrExplain(attachment),
    },
  ], { cancelText: 'Cancel' });
}
