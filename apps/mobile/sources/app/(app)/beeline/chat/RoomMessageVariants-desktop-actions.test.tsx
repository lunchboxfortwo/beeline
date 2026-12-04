import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { beforeEach, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ OS: 'android' }));
vi.mock('react-native', () => ({
  Platform: platform,
  I18nManager: { isRTL: false },
  Pressable: 'Pressable',
  Text: 'Text',
  View: 'View',
}));
vi.mock('tamagui', async () =>
  (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts(),
);
vi.mock('lucide-react-native', async () =>
  (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts(),
);
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/components/buzz/Ledger', () => ({
  LedgerUntaggedHint: vi.fn(() => null),
  LedgerEntry: vi.fn(() => null),
  LedgerGhostLine: vi.fn(() => null),
  LedgerSystemLine: vi.fn(() => null),
  LedgerSteer: vi.fn(() => null),
}));
vi.mock('@/components/buzz/ErrorBanner', () => ({ ErrorBanner: vi.fn(() => null) }));
vi.mock('@/components/buzz/LifecycleCard', () => ({
  GitHubEventCard: vi.fn(() => null),
  DaemonFactCard: vi.fn(() => null),
}));
vi.mock('@/components/buzz/PrLifecycleCard', () => ({
  NotificationLifecycleCard: vi.fn(() => null),
}));
vi.mock('@/components/buzz/TurnProgressLine', () => ({ TurnSettledLine: vi.fn(() => null) }));
vi.mock('@/components/buzz/DesktopMessageAction', () => ({
  DesktopMessageAction: 'DesktopMessageAction',
}));
vi.mock('@/components/buzz/ButtonRow', async () => {
  const R = await import('react');
  return {
    ButtonRowFrame: R.forwardRef((props: any, _ref) =>
      R.createElement('ButtonRowFrame', props, props.children),
    ),
  };
});
vi.mock('@/components/buzz/DesktopWorkspacePortal', () => ({
  DesktopWorkspacePortal: vi.fn(() => null),
}));
vi.mock('@/components/buzz/AppMark', () => ({ AppMark: vi.fn(() => null) }));
vi.mock('@/components/buzz/ArtifactMedia', () => ({ ArtifactImage: vi.fn(() => null) }));
vi.mock('@/components/buzz/TranscriptReference', () => ({
  TranscriptReference: vi.fn(() => null),
}));
vi.mock('@/components/buzz/ComputerSession', () => ({
  openComputerSessionViewer: vi.fn(() => null),
}));
vi.mock('@/components/buzz/ArtifactCard', () => ({
  ArtifactCard: vi.fn(() => null),
  openArtifactViewer: vi.fn(() => null),
}));
vi.mock('@/components/buzz/ArtifactViewer', () => ({ ArtifactViewerScreen: vi.fn(() => null) }));
vi.mock('@/components/buzz/IndexRow', () => ({
  ContentTarget: vi.fn((props: any) => React.createElement('Pressable', props, props.children)),
}));
vi.mock('@/components/buzz/AgentApprovalCard', () => ({
  AgentApprovalCard: vi.fn(() => null),
  approvalAudience: vi.fn(() => null),
  approvalDecisionNote: vi.fn(() => null),
  AgentCardLine: vi.fn(({ children }: { children: unknown }) => children),
}));
vi.mock('@/components/buzz/ActivityTimeline', () => ({
  ActivityTimeline: vi.fn(() => null),
  TurnStepsLine: vi.fn(() => null),
}));
vi.mock('@/components/buzz/IdentityMark', () => ({ IdentityMark: vi.fn(() => null) }));
vi.mock('@/components/buzz/MessageReactionRoster', () => ({
  MessageReactionRoster: vi.fn(() => null),
}));
vi.mock('@/components/buzz/Button', () => ({ Button: vi.fn(() => null) }));
vi.mock('@/components/buzz/MonoHull', () => ({
  NewMessageMaterialize: vi.fn(() => null),
  PixelLoader: vi.fn(() => null),
}));
vi.mock('@/modal', () => ({ Modal: vi.fn(() => null) }));
vi.mock('@/buzz/picture-actions', () => ({ showPictureActions: vi.fn(() => null) }));
vi.mock('@/buzz/chat-attachment', () => ({ formatAttachmentSize: vi.fn(() => null) }));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: vi.fn(() => null) }));
vi.mock('@/auth/signin-funnel', () => ({ funnelOnboarding: vi.fn(() => null) }));
vi.mock('@/buzz/artifact-viewport', () => ({ useArtifactRowVisible: vi.fn(() => null) }));
vi.mock('@/buzz/live-draft-drain', () => ({ liveDraftDrainStore: vi.fn(() => null) }));
vi.mock('@/buzz/viewer-conversation', () => ({
  currentViewerConversation: vi.fn(() => null),
  subscribeViewerConversation: vi.fn(() => null),
  viewerContextLabel: vi.fn(() => null),
  splitViewerContext: vi.fn(() => null),
}));
vi.mock('@/buzz/draft-settle', () => ({
  draftRequestId: vi.fn(() => null),
  provisionalDraftKey: vi.fn(() => null),
  rememberProvisionalDraft: vi.fn(() => null),
  takeProvisionalDraft: vi.fn(() => null),
}));
vi.mock('@/buzz/use-transcript-stamp', () => ({ useTranscriptStamp: vi.fn(() => null) }));
// Keep the card boundary small while exercising the production choice plates.
vi.mock('@/components/buzz/TranscriptCard', async () => ({ TranscriptCard: 'TranscriptCard', transcriptCardInGutter: (await import('react')).createContext(false) }));

// Draw both swipe panels; the test opens them as a drag does.
vi.mock('react-native-gesture-handler/ReanimatedSwipeable', () => ({ default: () => null }));
import { SwipeToReply } from './RoomMessageVariants-attachment-card';
import { TranscriptRowPartContext, type TranscriptRowPart } from '@/buzz/transcript-row-part';

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

it('DESKTOP-MESSAGE-ACTIONS-1: the desktop toolbar adds New thread and More, which opens the phone sheet', () => {
  const onActions = vi.fn();
  const onSwipeThread = vi.fn();
  let renderer: any;
  act(() => {
    renderer = create(
      <SwipeToReply
        messageId="m1"
        isDesktop
        onLongPress={vi.fn()}
        onReact={vi.fn()}
        onForward={vi.fn()}
        onReply={vi.fn()}
        onReportIssue={vi.fn()}
        onActions={onActions}
        onSwipeThread={onSwipeThread}
      >
        <></>
      </SwipeToReply>,
    );
  });
  const actions = () => renderer.root.findAllByType('DesktopMessageAction');
  expect(actions().map((node: any) => node.props.action)).toEqual([
    'copy',
    'reply',
    'react',
    'report',
    'forward',
    'thread',
    'more',
  ]);
  const action = (name: string) => actions().find((node: any) => node.props.action === name);
  expect(action('thread').props.tooltip).toBe('New thread');
  act(() => action('thread').props.onPress());
  expect(onSwipeThread).toHaveBeenCalledOnce();
  act(() => action('more').props.onPress());
  expect(onActions).toHaveBeenCalledOnce();

  // A row with no thread or sheet offers neither.
  act(() => {
    renderer.update(
      <SwipeToReply
        messageId="m1"
        isDesktop
        onLongPress={vi.fn()}
        onReact={vi.fn()}
        onForward={vi.fn()}
      >
        <></>
      </SwipeToReply>,
    );
  });
  expect(actions().map((node: any) => node.props.action)).toEqual(['copy', 'react', 'forward']);
  act(() => renderer.unmount());
});

it('keeps each web toolbar beside the transcript and delegates leave and keyboard focus to the browser', () => {
  platform.OS = 'web';
  const renderRow = (id: string) => (
    <SwipeToReply key={id} messageId={id} isDesktop onLongPress={vi.fn()} onReact={vi.fn()} onForward={vi.fn()}>
      <span>{id}</span>
    </SwipeToReply>
  );
  let renderer: any;
  try {
    act(() => { renderer = create(<>{renderRow('first')}{renderRow('second')}</>); });
    for (const id of ['first', 'second']) {
      const row = renderer.root.findAllByType('XStack').find((node: any) =>
        node.props.className === 'transcript-pointer-row' && node.findAllByProps({ testID: `message-actions-${id}` }).length);
      expect(row.props).toMatchObject({ flexWrap: 'wrap' });
      expect(row.props.onMouseEnter).toBeUndefined();
      expect(row.props.onMouseLeave).toBeUndefined();
      expect(row.findByType('ButtonRowFrame').props).toMatchObject({ className: 'transcript-pointer-actions', position: undefined, opacity: undefined });
      expect(row.findByType('span').props.children).toBe(id);
    }
  } finally {
    platform.OS = 'android';
    act(() => renderer?.unmount());
  }
});

it('overlays the actions on a split desktop web body row and keeps them off its head row', () => {
  platform.OS = 'web';
  const onReply = vi.fn();
  const onActions = vi.fn();
  const part = (value: TranscriptRowPart) => (
    <TranscriptRowPartContext.Provider key={value} value={value}>
      <SwipeToReply messageId="m" isDesktop onLongPress={vi.fn()} onReact={vi.fn()} onForward={vi.fn()} onReply={onReply} onActions={onActions}>
        <span>{value}</span>
      </SwipeToReply>
    </TranscriptRowPartContext.Provider>
  );
  let renderer: any;
  try {
    act(() => { renderer = create(<>{part('head')}{part('body')}</>); });
    // The head row draws only its byline: its actions would be lost once it scrolls away.
    expect(renderer.root.findAllByType('XStack').filter((node: any) => node.props.className === 'transcript-pointer-row')).toHaveLength(1);
    const row = renderer.root.findByProps({ className: 'transcript-pointer-row' });
    expect(row.findByType('span').props.children).toBe('body');
    // The actions sit at the top of the visible text without setting the row's height.
    const overlay = row.findAllByType('YStack').find((node: any) => node.props.className === 'transcript-pointer-actions');
    expect(overlay.props.height).toBe(0);
    act(() => overlay.findByProps({ testID: 'reply-button-m' }).props.onPress());
    act(() => overlay.findByProps({ testID: 'more-button-m' }).props.onPress());
    expect(onReply).toHaveBeenCalledOnce();
    expect(onActions).toHaveBeenCalledOnce();
  } finally {
    platform.OS = 'android';
    act(() => renderer?.unmount());
  }
});
