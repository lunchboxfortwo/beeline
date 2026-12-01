import * as Clipboard from 'expo-clipboard';
import * as Sharing from 'expo-sharing';
import { Platform } from 'react-native';
import { MMKV } from 'react-native-mmkv';
import type { AttachmentReference } from '@beeline/buzz-client';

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

export type DownloadOptions = Readonly<{
  /** Bytes received so far while the file is fetched. */
  onProgress?: (receivedBytes: number) => void;
}>;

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

/**
 * Android: write the bytes under the file's real name into the folder the
 * person chose. Android will not hand out Download itself, so the first save
 * asks for a folder (for example a new Download/Beeline); later saves go
 * straight there. If that folder stops working the picker asks again.
 * Returns undefined when no picker exists, so the caller can fall back to
 * the share sheet.
 */
async function saveToChosenFolder(source: import('expo-file-system').File, name: string, mimeType: string): Promise<'saved' | 'cancelled' | undefined> {
  const { Directory } = await import('expo-file-system');
  const prefs = downloadFolderPrefs();
  const remembered = prefs.getString(DOWNLOAD_FOLDER_KEY);
  if (remembered) {
    try {
      new Directory(remembered).createFile(name, mimeType).write(await source.bytes());
      return 'saved';
    } catch {
      prefs.delete(DOWNLOAD_FOLDER_KEY);
    }
  }
  if (typeof Directory?.pickDirectoryAsync !== 'function') return undefined;
  let folder: import('expo-file-system').Directory;
  try {
    folder = await Directory.pickDirectoryAsync(remembered);
  } catch (error) {
    if (isPickerCancel(error)) return 'cancelled';
    return undefined;
  }
  folder.createFile(name, mimeType).write(await source.bytes());
  prefs.set(DOWNLOAD_FOLDER_KEY, folder.uri);
  return 'saved';
}

/**
 * Download from a viewer header. A desktop browser saves the file under its
 * own name. Android saves into the folder the person chose; iOS, and Android
 * when no picker is available, get the system share and save sheet. Phones
 * always hand out a copy named after the file, never the byte cache's own
 * `<key>.<fmt>` file.
 */
export async function downloadArtifact(attachment: AttachmentReference, options: DownloadOptions = {}): Promise<DownloadOutcome> {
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
      return 'saved';
    }
    const cached = await artifactLocalUri(attachment, options.onProgress ? { onProgress: options.onProgress, stream: true } : {});
    const { Directory, File, Paths } = await import('expo-file-system');
    const name = downloadFileName(attachment);
    const mimeType = attachment.mimeType || 'application/octet-stream';
    const source = new File(cached);
    if (Platform.OS === 'android') {
      const saved = await saveToChosenFolder(source, name, mimeType);
      if (saved) return saved;
    }
    if (!(await Sharing.isAvailableAsync())) {
      Modal.alert('Download unavailable', 'This device cannot save files from the app.');
      return 'unavailable';
    }
    // A private folder per download, so two files with one name never collide
    // and the whole copy is removed once the sheet closes.
    const folder = new Directory(Paths.cache, 'downloads', `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
    try {
      folder.create({ intermediates: true });
      const copy = new File(folder, name);
      source.copy(copy);
      await Sharing.shareAsync(copy.uri, {
        dialogTitle: `Save ${attachment.title ?? attachment.name}`,
        mimeType,
      });
    } finally {
      try { folder.delete(); } catch { /* already gone */ }
    }
    return 'shared';
  } catch {
    Modal.alert('Could not download file', 'The file could not be downloaded. Try again.');
    return 'failed';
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
