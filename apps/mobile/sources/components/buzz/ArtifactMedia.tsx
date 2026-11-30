import { IndexRow } from '@/components/buzz/IndexRow';
import React, { useEffect, useRef, useState } from 'react';
import { useArtifactRecoveryGeneration } from '@/buzz/use-artifact-recovery';
import { appReadErrorCopy } from '@/buzz/app-error-copy';
import { ArtifactByteError } from '@/buzz/artifact-byte-error';
import { Platform } from 'react-native';
import { Image, ScrollView, YStack } from 'tamagui';
import { Image as ImageGlyph } from 'lucide-react-native';
import { Glyph, T } from '@/ui/grammar';
import type { AttachmentReference } from '@beeline/buzz-client';

import { artifactTextPreview } from '@/buzz/artifact';
import {
  artifactImageSource,
  fetchArtifactText,
  releaseArtifactImageSource,
  subscribeArtifactBytesPurge,
} from '@/buzz/artifact-link';
import {
  invalidatePreparedArtifactImageUri,
  peekPreparedArtifactImage,
  reportPreparedArtifactImageSize,
  retainPreparedArtifactImage,
  type RetainedPreparedMedia,
} from '@/buzz/prepared-media-store';

type ImageSource = Awaited<ReturnType<typeof artifactImageSource>>;

function imageTargetKey(attachment: AttachmentReference, fit: 'cover' | 'contain'): string {
  return `${attachment.url}\0${attachment.thumbnailUrl ?? ''}\0${attachment.mimeType}\0${attachment.size}\0${attachment.sha256 ?? ''}\0${attachment.expired ? '1' : '0'}\0${fit}`;
}

export function ArtifactRaster({ source, fit, label, onLoadImageSize, onError, testID }: {
  source: ImageSource;
  fit: 'cover' | 'contain';
  label?: string;
  onLoadImageSize?: (width: number, height: number) => void;
  onError: () => void;
  testID?: string;
}) {
  // Tamagui's web Image renders an img without translating source.uri to src.
  if (Platform.OS === 'web') {
    return (
      <img
        alt={label ?? ''}
        src={source.uri}
        className={`artifact-raster artifact-raster-${fit}`}
        onLoad={({ currentTarget }) => {
          const { naturalWidth, naturalHeight } = currentTarget;
          if (naturalWidth > 0 && naturalHeight > 0) {
            reportPreparedArtifactImageSize(source.uri, naturalWidth, naturalHeight);
            onLoadImageSize?.(naturalWidth, naturalHeight);
          }
        }}
        onError={onError}
        data-testid={testID}
      />
    );
  }
  return (
    <Image
      accessibilityIgnoresInvertColors
      accessibilityLabel={label}
      onLoad={(event: any) => {
        const native = event?.nativeEvent;
        const width = native?.source?.width ?? native?.target?.naturalWidth ?? event?.target?.naturalWidth ?? 0;
        const height = native?.source?.height ?? native?.target?.naturalHeight ?? event?.target?.naturalHeight ?? 0;
        if (width > 0 && height > 0) {
          reportPreparedArtifactImageSize(source.uri, width, height);
          onLoadImageSize?.(width, height);
        }
      }}
      onError={onError}
      resizeMode={fit}
      source={source}
      width="100%"
      height="100%"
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
 * A raster artifact — PNG, JPEG, GIF, WebP — painted wherever the artifact
 * appears: cropped to the card as its own thumbnail, and fitted whole in the
 * viewer and the desktop pane. Warm handles paint synchronously on Frame 1 via
 * PreparedMediaStore.peekSync() without flashing `Loading…`; cold loads fill in
 * asynchronously through the app's session without blocking navigation.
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
  const reread = useArtifactRecoveryRead();
  const preview = fit === 'cover';
  const targetKey = imageTargetKey(attachment, fit);
  const attachmentRef = useRef(attachment);
  attachmentRef.current = attachment;
  const [viewState, setViewState] = useState<{
    targetKey: string;
    source: ImageSource | null;
    failed: boolean;
    fromWarmCache: boolean;
  }>(() => {
    const peeked = peekPreparedArtifactImage(attachment, { preview });
    return {
      targetKey,
      source: peeked,
      failed: false,
      fromWarmCache: Boolean(peeked),
    };
  });
  const warmErrorRecoveryRef = useRef<(() => void) | undefined>(undefined);

  // A fresh Room DTO is not new byte demand. Only fields used by the byte
  // owner can replace this read; recovery only consumes a failed read's handoff.
  useEffect(() => {
    let live = true;
    let loaded: ImageSource | null = null;
    let retained: RetainedPreparedMedia | null = null;
    const controller = new AbortController();
    const currentAttachment = attachmentRef.current;
    reread.current = undefined;
    warmErrorRecoveryRef.current = undefined;
    const stopPurge = subscribeArtifactBytesPurge(currentAttachment, () => {
      reread.current = undefined;
      warmErrorRecoveryRef.current = undefined;
      controller.abort();
      retained?.release();
      retained = null;
      releaseArtifactImageSource(loaded);
      loaded = null;
      setViewState({ targetKey, source: null, failed: true, fromWarmCache: false });
    });
    const read = (afterRecovery = false) => {
      warmErrorRecoveryRef.current = undefined;
      setViewState({ targetKey, source: null, failed: false, fromWarmCache: false });
      void artifactImageSource(currentAttachment, { signal: controller.signal, preview })
        .then((next) => {
          loaded = next;
          if (live && !controller.signal.aborted) {
            setViewState({ targetKey, source: next, failed: false, fromWarmCache: false });
          } else {
            releaseArtifactImageSource(next);
          }
        })
        .catch((cause) => {
          if (!live || controller.signal.aborted) return;
          setViewState({
            targetKey,
            source: null,
            failed: cause instanceof ArtifactByteError || Boolean(appReadErrorCopy(cause)),
            fromWarmCache: false,
          });
          if (!afterRecovery) reread.current = () => read(true);
        });
    };
    const warm = retainPreparedArtifactImage(currentAttachment, { preview });
    if (warm) {
      retained = warm;
      warmErrorRecoveryRef.current = () => {
        if (!live || controller.signal.aborted) return;
        warmErrorRecoveryRef.current = undefined;
        invalidatePreparedArtifactImageUri(warm.uri);
        retained?.release();
        retained = null;
        read();
      };
      setViewState((previous) =>
        previous.targetKey === targetKey && previous.source?.uri === warm.uri && !previous.failed && previous.fromWarmCache
          ? previous
          : { targetKey, source: { uri: warm.uri }, failed: false, fromWarmCache: true },
      );
    } else {
      read();
    }
    return () => {
      reread.current = undefined;
      warmErrorRecoveryRef.current = undefined;
      live = false;
      controller.abort();
      stopPurge();
      retained?.release();
      releaseArtifactImageSource(loaded);
    };
  }, [targetKey, preview, reread]);

  // Synchronous render projection prevents recycled FlashList cells from
  // flashing the previous row's URI for a frame before the effect runs.
  const matching = viewState.targetKey === targetKey;
  const source = matching ? viewState.source : peekPreparedArtifactImage(attachment, { preview });
  const failed = matching ? viewState.failed : false;

  if (failed) {
    return (
      <YStack width="100%" height="100%" alignItems="center" justifyContent="center" gap="2" padding="4" testID="artifact-image-failed">
        <Glyph icon={ImageGlyph} />
        <T v="meta" color="secondary">Image unavailable</T>
      </YStack>
    );
  }
  if (!source) {
    return (
      <YStack width="100%" height="100%" alignItems="center" justifyContent="center" overflow="hidden" testID="artifact-image-loading">
        <T v="meta" color="secondary" textAlign="center" maxWidth="100%" numberOfLines={1}>Loading…</T>
      </YStack>
    );
  }
  return (
    <ArtifactRaster
      label={attachment.title ?? attachment.name}
      onLoadImageSize={onLoadImageSize}
      onError={() => {
        if (warmErrorRecoveryRef.current) {
          warmErrorRecoveryRef.current();
          return;
        }
        setViewState({ targetKey, source: null, failed: true, fromWarmCache: false });
      }}
      fit={fit}
      source={source}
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
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    const controller = new AbortController();
    reread.current = undefined;
    const stopPurge = subscribeArtifactBytesPurge(attachment, () => {
      reread.current = undefined;
      controller.abort(); setText(null); setFailed(true);
    });
    const read = (afterRecovery = false) => {
      setText(null); setFailed(false);
      void fetchArtifactText(attachment, { signal: controller.signal, preview: crop })
        .then((next) => {
          if (live && !controller.signal.aborted) setText(next);
        })
        .catch((cause) => {
          if (!live || controller.signal.aborted) return;
          setFailed(cause instanceof ArtifactByteError || Boolean(appReadErrorCopy(cause)));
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
        <IndexRow inset="flush" title="File unavailable" />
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
