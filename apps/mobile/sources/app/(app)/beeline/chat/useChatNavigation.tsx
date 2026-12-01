import { appErrorCopy } from '@/buzz/app-error-copy';
import React, { useEffect, useRef, useCallback } from 'react';
import { BackHandler, Platform } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { router } from 'expo-router';
import { Modal } from '@/modal';
import { type DesktopWorkPaneEvent } from '@/buzz/desktop-workbench-state';
import { MAX_MESSAGE_ATTACHMENTS,  } from '@/buzz/chat-attachment';
import { chatBackAction, cornerOpenAction, cornerHref, roomHref, type ChatStackRoute } from '@/buzz/corner-navigation';
import type { useChatRoomSession } from './useChatRoomSession';
import type { useChatRoute } from './useChatRoute';
import type { useChatDesktopLayout } from './useChatDesktopLayout';
import type { useChatRoomPresentation } from './useChatRoomPresentation';
import type { useChatHeader } from './useChatHeader';
import type { useChatComposerDraft } from './useChatComposerDraft';

type Props = Pick<ReturnType<typeof useChatRoomSession>, 'liveDraftStore' | 'transport' | 'readRoom'> &
  Pick<ReturnType<typeof useChatRoute>, 'navigation' | 'cornerReturnTarget' | 'decodedId' | 'desktopExperience'> &
  Pick<ReturnType<typeof useChatDesktopLayout>, 'parentChannelId' | 'inspectorRoomId'> &
  Pick<ReturnType<typeof useChatRoomPresentation>, 'openDesktopCorner'> &
  Pick<ReturnType<typeof useChatHeader>, 'focusComposer'> &
  Pick<ReturnType<typeof useChatComposerDraft>, 'sending' | 'pendingAttachments' | 'replacePendingAttachments'> &
  {
  commitDesktopWorkPane: (event: DesktopWorkPaneEvent) => import("@/buzz/desktop-workbench-state").DesktopWorkPaneTransition;
};

export function useChatNavigation({
  liveDraftStore, navigation, parentChannelId, cornerReturnTarget, transport, decodedId, readRoom, desktopExperience, openDesktopCorner, commitDesktopWorkPane, focusComposer, inspectorRoomId, sending, pendingAttachments, replacePendingAttachments,
}: Props) {


  /** Leave a thread for its parent chat, or a Room for its opening surface. */
  const handleBack = useCallback(() => {
    // Stop the live-draft drain before the stack moves. The scheduler otherwise
    // keeps ticking on a still-mounted Room (native-stack does not unmount on
    // blur) and a back press waits until the turn's text is ready to paint.
    liveDraftStore.setActive(false);
    const routes = (navigation.getState()?.routes ?? []) as ChatStackRoute[];
    const action = chatBackAction(routes, parentChannelId, cornerReturnTarget);
    if (action.type === 'pop') router.dismiss(action.count);
    // A lone corner (for example, an older link without an origin hint) has
    // nothing to pop to, so open its parent Room.
    else if (action.type === 'open-room') router.replace(roomHref(action.channelId));
    else if (action.type === 'back') router.back();
    else router.replace('/beeline/channels');
  }, [cornerReturnTarget, liveDraftStore, navigation, parentChannelId]);


  useFocusEffect(useCallback(() => {
    if (Platform.OS !== 'android' || !parentChannelId) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      handleBack();
      return true;
    });
    return () => subscription.remove();
  }, [handleBack, parentChannelId]));


  const closeCornerPending = useRef(false);

  const handleCloseCorner = useCallback(async () => {
    if (closeCornerPending.current) return;
    closeCornerPending.current = true;
    try {
      if (!transport) throw new Error('Still connecting. Try again in a moment.');
      await transport.closeCorner(decodedId);
      handleBack();
    } catch (error) {
      readRoom();
      Modal.alert('Could not close thread', appErrorCopy(error));
    } finally {
      closeCornerPending.current = false;
    }
  }, [decodedId, handleBack, transport, readRoom]);


  const handleCommunitySelect = useCallback((communityId: string | null) => {
    if (!communityId) return;
    router.replace({
      pathname: '/beeline/channels',
      params: { communityId },
    });
  }, []);


  const openCorner = useCallback(
    (subchannelId: string | undefined) => {
      const action = cornerOpenAction(subchannelId, decodedId);
      if (action.type === 'explain') {
        Modal.alert('Thread unavailable', action.message);
        return;
      }
      if (desktopExperience) openDesktopCorner(decodedId, action.cornerId);
      else router.push(cornerHref(action.cornerId, decodedId));
    },
    [decodedId, desktopExperience, openDesktopCorner],
  );


  const closeDesktopWorkPane = useCallback(() => {
    commitDesktopWorkPane({ type: 'close' });
  }, [commitDesktopWorkPane]);


  useEffect(() => {
    if (!desktopExperience || Platform.OS !== 'web' || typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === 'm'
      ) {
        event.preventDefault();
        focusComposer();
      } else if (event.key === 'Escape' && inspectorRoomId) {
        event.preventDefault();
        closeDesktopWorkPane();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    closeDesktopWorkPane,
    desktopExperience,
    inspectorRoomId,
    focusComposer,
  ]);


  const handleDesktopDrop = useCallback(
    (event: React.DragEvent<HTMLElement>) => {
      if (!desktopExperience || sending) return;
      event.preventDefault();
      const files = Array.from(event.dataTransfer.files).slice(
        0,
        MAX_MESSAGE_ATTACHMENTS - pendingAttachments.length,
      );
      if (!files.length) return;
      replacePendingAttachments((current) => [
        ...current,
        ...files.map((file) => ({
          uri: URL.createObjectURL(file),
          name: file.name || `file-${Date.now()}`,
          mimeType: file.type || 'application/octet-stream',
          size: file.size,
          source: 'file' as const,
        })),
      ]);
    },
    [desktopExperience, pendingAttachments.length, replacePendingAttachments, sending],
  );


  const handleDesktopPaste = useCallback(
    (event: ClipboardEvent) => {
      if (!desktopExperience || sending) return;
      const files = Array.from(event.clipboardData?.files ?? []).slice(
        0,
        MAX_MESSAGE_ATTACHMENTS - pendingAttachments.length,
      );
      if (!files.length) return;
      event.preventDefault();
      replacePendingAttachments((current) => [
        ...current,
        ...files.map((file) => ({
          uri: URL.createObjectURL(file),
          name: file.name || `clipboard-${Date.now()}`,
          mimeType: file.type || 'application/octet-stream',
          size: file.size,
          source: 'file' as const,
        })),
      ]);
    },
    [desktopExperience, pendingAttachments.length, replacePendingAttachments, sending],
  );
  return {
    handleCloseCorner, openCorner, handleBack, handleCommunitySelect, handleDesktopDrop, handleDesktopPaste, closeDesktopWorkPane,
  };
}
