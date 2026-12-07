import { IndexRow } from '@/components/buzz/IndexRow';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Image as ExpoImage } from 'expo-image';
import { thumbHashToDataURL } from 'thumbhash';
import { useArtifactRecoveryGeneration } from '@/buzz/use-artifact-recovery';
import { appReadErrorCopy } from '@/buzz/app-error-copy';
import { ArtifactByteError, ArtifactPreviewUnavailable } from '@/buzz/artifact-byte-error';
import { base64ToBytes } from '@/buzz/byte-base64';
import { getBuzzRuntimeConfig } from '@/buzz/runtime-config';
import { Platform } from 'react-native';
import { ScrollView, YStack } from 'tamagui';
import { Image as ImageGlyph } from 'lucide-react-native';
import { FillView, Glyph, T } from '@/ui/grammar';
import type { AttachmentReference } from '@beeline/api-contract/phone';

import { artifactTextPreview, mediaIdFromUrl } from '@/buzz/artifact';
import { fetchArtifactText, subscribeArtifactBytesPurge } from '@/buzz/artifact-link';

const MAX_THUMBHASH_CACHE = 128;
const thumbhashDataUrlCache = new Map<string, string | null>();

function decodeThumbhashDataUrl(thumbhash: string | undefined): string | null {
  if (!thumbhash) return null;
  const cached = thumbhashDataUrlCache.get(thumbhash);
  if (cached !== undefined) return cached;
  let decoded: string | null = null;
  try {
    decoded = thumbHashToDataURL(base64ToBytes(thumbhash));
  } catch {
    decoded = null;
  }
  if (thumbhashDataUrlCache.size >= MAX_THUMBHASH_CACHE) {
    const oldest = thumbhashDataUrlCache.keys().next().value;
    if (oldest !== undefined) thumbhashDataUrlCache.delete(oldest);
  }
  thumbhashDataUrlCache.set(thumbhash, decoded);
  return decoded;
}

export type DirectArtifactMediaResolution =
  | Readonly<{ kind: 'ready'; targetId: string; uri: string }>
  | Readonly<{ kind: 'no-thumbnail' }>
  | Readonly<{ kind: 'invalid' }>;

/**
 * Synchronously derive the canonical `/v1/media/<id>` URL for raster and
 * snapshot previews against the configured monolith origin.
 */
export function resolveDirectArtifactMedia(
  attachment: AttachmentReference,
  options: Readonly<{ preview?: boolean; thumbnailOnly?: boolean }> = {},
): DirectArtifactMediaResolution {
  if (attachment.expired) return { kind: 'invalid' };
  const objectId = mediaIdFromUrl(attachment.url);
  if (!objectId) return { kind: 'invalid' };
  const rawThumbnailId = attachment.thumbnailUrl ? mediaIdFromUrl(attachment.thumbnailUrl) : null;
  const thumbnailId = rawThumbnailId && rawThumbnailId !== objectId ? rawThumbnailId : null;
  const origin = getBuzzRuntimeConfig().monolithUrl;
  if (options.thumbnailOnly) {
    if (!thumbnailId) return { kind: 'no-thumbnail' };
    return { kind: 'ready', targetId: thumbnailId, uri: `${origin}/v1/media/${thumbnailId}` };
  }
  const targetId = options.preview && thumbnailId ? thumbnailId : objectId;
  return { kind: 'ready', targetId, uri: `${origin}/v1/media/${targetId}` };
}

/**
 * Track image load failure per target and allow one retry bump on confirmed
 * connection recovery without interrupting healthy loads or recycling stale errors.
 */
export function useDirectImageErrorRecovery(targetKey: string) {
  const recovery = useArtifactRecoveryGeneration();
  const [state, setState] = useState<{
    targetKey: string;
    failed: boolean;
    attempt: number;
    retried: boolean;
  }>({ targetKey, failed: false, attempt: 0, retried: false });
  const prevRecoveryRef = useRef(recovery);

  useEffect(() => {
    if (recovery === prevRecoveryRef.current) return;
    prevRecoveryRef.current = recovery;
    setState((current) => {
      if (current.targetKey !== targetKey || !current.failed || current.retried) return current;
      return { targetKey, failed: false, attempt: current.attempt + 1, retried: true };
    });
  }, [recovery, targetKey]);

  const matching = state.targetKey === targetKey;
  const failed = matching ? state.failed : false;
  const attempt = matching ? state.attempt : 0;
  const onError = useCallback(() => {
    setState((current) => {
      if (current.targetKey === targetKey) {
        return current.failed ? current : { ...current, failed: true };
      }
      return { targetKey, failed: true, attempt: 0, retried: false };
    });
  }, [targetKey]);

  return { failed, attempt, onError };
}

export function ArtifactRaster({
  uri,
  targetId,
  fit,
  thumbhash,
  label,
  onLoadImageSize,
  onError,
  testID,
}: {
  uri: string;
  targetId: string;
  fit: 'cover' | 'contain';
  thumbhash?: string;
  label?: string;
  onLoadImageSize?: (width: number, height: number) => void;
  onError: () => void;
  testID?: string;
}) {
  const [loadedUri, setLoadedUri] = useState<string | null>(null);
  const webPlaceholder = useMemo(
    () => (Platform.OS === 'web' ? decodeThumbhashDataUrl(thumbhash) : null),
    [thumbhash],
  );
  const nativePlaceholder = useMemo(
    () => (thumbhash ? { thumbhash } : undefined),
    [thumbhash],
  );
  const nativeSource = useMemo(() => ({ uri }), [uri]);

  if (Platform.OS === 'web') {
    const showPlaceholder = loadedUri !== uri && Boolean(webPlaceholder);
    return (
      <YStack width="100%" height="100%" position="relative">
        {showPlaceholder ? (
          <img
            alt=""
            aria-hidden
            src={webPlaceholder!}
            className={`artifact-raster artifact-raster-placeholder artifact-raster-${fit}`}
            data-testid={testID ? `${testID}-placeholder` : undefined}
          />
        ) : null}
        <img
          alt={label ?? ''}
          src={uri}
          className={`artifact-raster artifact-raster-${fit}`}
          onLoad={({ currentTarget }) => {
            setLoadedUri(uri);
            const { naturalWidth, naturalHeight } = currentTarget;
            if (naturalWidth > 0 && naturalHeight > 0) {
              onLoadImageSize?.(naturalWidth, naturalHeight);
            }
          }}
          onError={onError}
          data-testid={testID}
        />
      </YStack>
    );
  }
  return (
    <FillView
      view={ExpoImage}
      accessibilityIgnoresInvertColors
      accessibilityLabel={label}
      source={nativeSource}
      cachePolicy="memory-disk"
      recyclingKey={targetId}
      placeholder={nativePlaceholder}
      placeholderContentFit={fit}
      contentFit={fit}
      transition={100}
      onLoad={(event: any) => {
        const source = event?.source ?? event?.nativeEvent?.source;
        const width = source?.width ?? event?.nativeEvent?.target?.naturalWidth ?? event?.target?.naturalWidth ?? 0;
        const height = source?.height ?? event?.nativeEvent?.target?.naturalHeight ?? event?.target?.naturalHeight ?? 0;
        if (width > 0 && height > 0) {
          onLoadImageSize?.(width, height);
        }
      }}
      onError={onError}
      testID={testID}
    />
  );
}

/** A failed read can hand one reread to confirmed connection recovery.
 * Recovery never interrupts an in-progress read or reloads a displayed file. */
function useArtifactRecoveryRead() {
  const recovery = useArtifactRecoveryGeneration();
  const reread = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    const read = reread.current;
    reread.current = undefined;
    read?.();
  }, [recovery]);
  return reread;
}

/**
 * A raster artifact — PNG, JPEG, GIF, WebP — rendered directly from its
 * canonical `/v1/media/<id>` URL through native `expo-image` (`memory-disk`)
 * or web `<img>`, with an inline ThumbHash placeholder plate while cold bytes load.
 */
export function ArtifactImage({
  attachment,
  fit,
  onLoadImageSize,
  testID,
}: {
  attachment: AttachmentReference;
  fit: 'cover' | 'contain';
  onLoadImageSize?: (width: number, height: number) => void;
  testID: string;
}) {
  const preview = fit === 'cover';
  const resolved = resolveDirectArtifactMedia(attachment, { preview });
  const targetKey = resolved.kind === 'ready'
    ? `${resolved.uri}\0${fit}`
    : `invalid\0${attachment.url}\0${attachment.expired ? '1' : '0'}\0${fit}`;
  const { failed, attempt, onError } = useDirectImageErrorRecovery(targetKey);

  if (resolved.kind !== 'ready' || failed) {
    return (
      <YStack width="100%" height="100%" alignItems="center" justifyContent="center" gap="2" padding="4" testID="artifact-image-failed">
        <Glyph icon={ImageGlyph} />
        <T v="meta" color="secondary">Image unavailable</T>
      </YStack>
    );
  }
  return (
    <ArtifactRaster
      key={`${resolved.targetId}:${attempt}`}
      uri={resolved.uri}
      targetId={resolved.targetId}
      thumbhash={attachment.thumbhash}
      label={attachment.title ?? attachment.name}
      onLoadImageSize={onLoadImageSize}
      onError={onError}
      fit={fit}
      testID={testID}
    />
  );
}

/**
 * Plain text, JSON and CSV read in the app rather than in a browser tab: the
 * file's own characters in the machine face, cropped on the card and whole in
 * the viewer. No reformatting and no highlighting — a JSON artifact reads as
 * the author wrote it, and a CSV's columns stay the columns in the file.
 */
export function ArtifactText({
  attachment,
  crop,
  testID,
}: {
  attachment: AttachmentReference;
  crop: boolean;
  testID: string;
}) {
  const reread = useArtifactRecoveryRead();
  const [text, setText] = useState<string | null>(null);
  const [failed, setFailed] = useState<'file' | 'preview' | false>(false);
  useEffect(() => {
    let live = true;
    const controller = new AbortController();
    reread.current = undefined;
    const stopPurge = subscribeArtifactBytesPurge(attachment, () => {
      reread.current = undefined;
      controller.abort(); setText(null); setFailed('file');
    });
    const read = (afterRecovery = false) => {
      setText(null); setFailed(false);
      void fetchArtifactText(attachment, { signal: controller.signal, preview: crop })
        .then((next) => {
          if (live && !controller.signal.aborted) setText(next);
        })
        .catch((cause) => {
          if (!live || controller.signal.aborted) return;
          if (cause instanceof ArtifactPreviewUnavailable) {
            setFailed('preview');
            return;
          }
          if (cause instanceof ArtifactByteError || Boolean(appReadErrorCopy(cause))) {
            setFailed('file');
          }
          if (!afterRecovery) reread.current = () => read(true);
        });
    };
    read();
    return () => {
      reread.current = undefined;
      live = false; controller.abort(); stopPurge();
    };
  }, [attachment.url, attachment.mimeType, attachment.size, attachment.sha256, attachment.expired, crop]);
  if (failed) {
    return (
      <YStack paddingHorizontal="5" testID="artifact-text-failed">
        <IndexRow inset="flush" title={failed === 'preview' ? 'Preview unavailable' : 'File unavailable'} />
      </YStack>
    );
  }
  if (text == null) {
    return (
      <YStack flex={1} alignItems="center" justifyContent="center" padding="4" testID="artifact-text-loading">
        <T v="meta" color="secondary" textAlign="center">Loading…</T>
      </YStack>
    );
  }
  if (crop) {
    return (
      <YStack pointerEvents="none" flex={1} overflow="hidden" padding="2" testID={testID}>
        <T v="code">{artifactTextPreview(text)}</T>
      </YStack>
    );
  }
  return (
    <ScrollView testID={testID}>
      <YStack padding="4">
        <T v="code" userSelect="text">
          {text}
        </T>
      </YStack>
    </ScrollView>
  );
}
