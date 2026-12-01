import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { prefetchRoomOpen } from '@/push/push-room-prefetch';
import { router } from 'expo-router';
vi.mock('react-native', () => ({ View: 'View', Platform: { OS: 'web' } }));
vi.mock('expo-haptics', () => ({ notificationAsync: vi.fn(), selectionAsync: vi.fn(), NotificationFeedbackType: {} }));
vi.mock('expo-router', () => ({ router: { push: vi.fn(), back: vi.fn(), canGoBack: () => true, replace: vi.fn() } }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/sync/transport', () => ({ BuzzRigTransport: class {} }));
vi.mock('@/buzz/use-text-draft', () => ({ useTextDraft: () => ['', vi.fn(), {}] }));
vi.mock('@/buzz/room-list-new-corner', () => ({ alertCornerOpenFailure: vi.fn() }));
vi.mock('@/buzz/message-corner-forward', () => ({
  takeCornerComposerDraft: () => undefined,
  stageCornerComposerDraft: vi.fn(),
  subscribeCornerComposerDraft: () => () => undefined,
  forwardMessageToNewCorner: vi.fn(),
}));
vi.mock('@/push/push-room-prefetch', () => ({ prefetchRoomOpen: vi.fn() }));
import { useChatActionState } from './useChatActionState';
import { useChatCornerActions } from './useChatCornerActions';

it('guards corner creation without redrawing the departing conversation', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.mocked(prefetchRoomOpen).mockClear();
  vi.mocked(router.push).mockClear();
  let accept!: (id: string) => void;
  const created = new Promise<string>(resolve => { accept = resolve; });
  const createHumanCorner = vi.fn(() => created);
  let open!: () => Promise<void>;
  let renders = 0;
  function Fixture() {
    renders++;
    const state = useChatActionState({
    decodedId: 'room', userPubkey: 'viewer', roomSurface: null, inputTextRef: { current: '' }, inputText: '', setDesktopDeliveryState: vi.fn(), setInputText: vi.fn(), setInputSelection: vi.fn(), setDismissedMentionKey: vi.fn(), composerRef: { current: null },
  });
    const props = {
      canRenameTitle: false, renameTextDraft: {}, storedRoomName: 'Room', setRenameError: vi.fn(), setRenameEditing: vi.fn(),
      isCorner: false, setRoomActionsVisible: vi.fn(), openingRandomCorner: state.openingRandomCorner, isArchived: false, viewerIsAgent: false,
      transport: { createHumanCorner }, setOpeningRandomCorner: state.setOpeningRandomCorner, parentChannelId: undefined, decodedId: 'room',
      desktopExperience: false, openDesktopCorner: vi.fn(), setForwardCornerPrompt: vi.fn(), forwardCornerPrompt: null, displayRoomName: 'Room',
    };
    ({ handleOpenRandomCorner: open } = useChatCornerActions(props as unknown as Parameters<typeof useChatCornerActions>[0]));
    return null;
  }
  let renderer!: ReturnType<typeof create>;
  let pending!: Promise<void>;
  try {
    act(() => { renderer = create(<Fixture />); });
    const mounted = renders;
    act(() => { pending = open(); void open(); });
    expect(createHumanCorner).toHaveBeenCalledOnce();
    expect(renders).toBe(mounted);
    // Pending thread shell pushes immediately on tap before createHumanCorner resolves.
    expect(router.push).toHaveBeenCalledOnce();
    expect(vi.mocked(router.push).mock.calls[0]?.[0]).toMatchObject({
      pathname: '/beeline/chat/[channelId]',
      params: {
        channelId: expect.stringMatching(/^pending-corner:/),
        parent: 'room',
        attemptId: expect.any(String),
      },
    });
    expect(prefetchRoomOpen).not.toHaveBeenCalled();
    await act(async () => { accept('accepted-corner'); await pending; });
    expect(renders).toBe(mounted);
    expect(prefetchRoomOpen).toHaveBeenCalledExactlyOnceWith('accepted-corner');
    expect(router.push).toHaveBeenCalledOnce();
  } finally { act(() => renderer.unmount()); }
});

it('warms the parent only when its corner actions are opened', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.mocked(prefetchRoomOpen).mockClear();
  let show!: React.Dispatch<React.SetStateAction<boolean>>;
  function Fixture() {
    const surface = { room: { parentId: 'parent' } } as unknown as Parameters<typeof useChatActionState>[0]['roomSurface'];
    const state = useChatActionState({
    decodedId: 'corner', userPubkey: 'viewer', roomSurface: surface, inputTextRef: { current: '' }, inputText: '', setDesktopDeliveryState: vi.fn(), setInputText: vi.fn(), setInputSelection: vi.fn(), setDismissedMentionKey: vi.fn(), composerRef: { current: null },
  });
    show = state.setCornerActionsVisible;
    return null;
  }
  let renderer!: ReturnType<typeof create>;
  try {
    act(() => { renderer = create(<Fixture />); });
    expect(prefetchRoomOpen).not.toHaveBeenCalled();
    act(() => show(true));
    expect(prefetchRoomOpen).toHaveBeenCalledExactlyOnceWith('parent');
    act(() => show(false));
    expect(prefetchRoomOpen).toHaveBeenCalledOnce();
  } finally { act(() => renderer.unmount()); }
});
