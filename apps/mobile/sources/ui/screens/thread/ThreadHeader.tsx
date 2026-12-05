import { RepositoryMark } from '@/components/buzz/RepositoryMark';
import React, {useState} from 'react';
import { WorkAssigneePicker } from '@/ui/screens/tags/WorkAssigneePicker';
import { useChangeAssignee } from '@/ui/screens/tags/use-change-assignee';
import { WorkStateMark } from '@/ui/screens/tags/WorkMarks';
import type { WorkItemView, RoomViewIdentity } from '@beeline/api-contract/phone';
import type { View } from 'react-native';
import { ListItem, XStack, YStack, useThemeName } from 'tamagui';
import { ArrowLeft, CornerDownRight, GitPullRequest, MoreHorizontal } from 'lucide-react-native';
import { threadActivityLabel, threadDisplayState, threadWorkMark, type CornerState, type CornerStateReason } from '@beeline/api-contract/phone';
import { Btn, Glyph, HEIGHT, SafeTop, SheetFrame, T, typeStyle, useTextSize } from '@/ui/grammar';
import { ThreadName, WorkTitleRow } from './WorkTitleRow';

/**
 * Header B (the only thread header). A slim bar keeps Back, the chat (opens
 * it) and ⋯; the title, pull request and objective are the first
 * block of the transcript. Once that block scrolls away, the bar takes the
 * title with the work-state glyph. A small scroll up, or a tap on that title, shows
 * the full header under the bar until the reader scrolls down.
 * The running session name supplies the working sentence.
 */
export type ThreadHeaderData = {
    /** `#beeline`, or null while the parent's name has not landed. */
    workItem?:WorkItemView;
    people?:readonly RoomViewIdentity[];
    /** The workspace whose task board refreshes after an assignee change. */
    workspaceId?: string;
    chatTag: string | null;
    title: string;
    repositoryHomepageIcon?: string;
    /** The state from the parent Room's thread row, when available. */
    state?: CornerState;
    /** Activity from the live thread read, including idle after a turn ends. */
    activityState?: CornerState;
    workingAgentName?: string;
    /** The machine's reason alongside `state` (`backlog` on an idle thread). */
    reason?: CornerStateReason;
    prLine?: string;
    objective?: string;
};

/** The live turn updates the work ring while the parent thread list catches up. */
function headerMark(h: ThreadHeaderData) {
    const state = h.state ?? h.activityState;
    if (!state) return undefined;
    if ((state === 'working' || (state === 'idle' && h.reason !== 'backlog')) && h.activityState === 'review') {
        return threadWorkMark({ state: h.activityState });
    }
    const running = h.activityState === undefined ? Boolean(h.workingAgentName) : h.activityState === 'working';
    return threadWorkMark({ state: threadDisplayState(state, running, h.reason), reason: h.reason });
}

function HeaderMark({ h }: { h: ThreadHeaderData }) {
    const mark = headerMark(h);
    return mark ? <WorkStateMark state={mark.state} idle={mark.idle} /> : null;
}

export function ThreadBar({ h, collapsed, expanded, desktop = false, back, openChat, expand, openActions, safeTop = true, barRef, onBarLayout }: {
    h: ThreadHeaderData; collapsed: boolean;
    /** The full header, shown under the bar while the title block is away. */
    expanded?: React.ReactNode;
    desktop?: boolean;
    back?: () => void; openChat: () => void;
    expand?: () => void; openActions?: () => void; safeTop?: boolean;
    barRef?: React.Ref<View>; onBarLayout?: () => void;
}) {
    const [overlayTop, setOverlayTop] = useState(0);
    const lineHeight = typeStyle('meta', useTextSize()).lineHeight;
    const vSlop = Math.max(0, (HEIGHT.control - lineHeight) / 2);
    const chatSlop = { top: vSlop, bottom: vSlop, left: 0, right: 0 };
    const activity = threadActivityLabel({ state: h.activityState ?? h.state, workingAgentName: h.workingAgentName });
    const idle = headerMark(h)?.idle;
    return (
        <>
        <YStack ref={barRef as never} onLayout={event => {
            const { y, height } = event.nativeEvent.layout;
            setOverlayTop(y + height);
            onBarLayout?.();
        }}
            backgroundColor="raised" borderBottomWidth={1} borderColor="stroke" testID="corner-session-header">
            <YStack>
                {safeTop ? <SafeTop fill="raised" /> : null}
                <XStack paddingHorizontal="4" paddingVertical="1" gap="2" alignItems="center" testID="thread-header">
                    {back ? <Btn kind="icon" label="Back" onPress={back} testID="chat-back"><Glyph icon={ArrowLeft} /></Btn> : null}
                    <XStack flex={1} minWidth={0} gap="2" alignItems="center">
                        <RepositoryMark homepageIconUrl={h.repositoryHomepageIcon} size={28} />
                        {/* The chat and the title stack, so each wraps across the bar's full width and neither starves the other. */}
                        <YStack flex={1} minWidth={0} justifyContent="center" minHeight={HEIGHT.control} testID="thread-bar-names">
                            {h.chatTag ? (
                                // The tap target grows by hit slop, not layout height, so the title sits right under the chat name.
                                <XStack minWidth={HEIGHT.control} alignSelf="flex-start" maxWidth="100%"
                                    hitSlop={chatSlop} alignItems="center" onPress={openChat} cursor="pointer" accessible
                                    accessibilityLabel={`Open chat ${h.chatTag}`} accessibilityRole="button" testID="thread-chat-link">
                                    <T v="meta" color="secondary" flexShrink={1}>{h.chatTag}</T>
                                </XStack>
                            ) : null}
                            {collapsed && (!expanded || desktop) ? (
                                <ListItem opacity={expanded ? 0 : 1} pointerEvents={expanded ? 'none' : 'auto'}
                                    accessibilityElementsHidden={Boolean(expanded)} importantForAccessibility={expanded ? 'no-hide-descendants' : 'auto'}
                                    padding="0" minHeight={0} gap="2" alignItems="flex-start"
                                    backgroundColor="transparent" justifyContent="flex-start" onPress={expand}
                                    aria-label={h.title} accessibilityRole={expand ? 'button' : 'text'} testID="thread-bar-title">
                                    <YStack height={lineHeight} alignSelf="flex-start" justifyContent="center" testID="thread-bar-arrow-box"><Glyph icon={CornerDownRight} size={16} alignTo="meta" /></YStack>
                                    <ThreadName title={h.title} v={headerMark(h)?.state === 'needs-you' ? "metaStrong" : "meta"} testID="thread-bar-name" trail={<HeaderMark h={h} />} />
                                </ListItem>
                            ) : null}
                            {activity ? <T v="meta" color="needsYou" testID="thread-header-working">{activity}</T>
                                : idle ? <T v="meta" color="secondary" testID="thread-header-idle">idle</T> : null}
                        </YStack>
                    </XStack>
                    {openActions ? (
                        <Btn kind="icon" label="Thread actions" onPress={openActions} testID="corner-actions-menu">
                            <Glyph icon={MoreHorizontal} />
                        </Btn>
                    ) : null}
                </XStack>
            </YStack>
        </YStack>
        {expanded ? <YStack position="absolute" top={overlayTop} left={0} right={0} zIndex={1}
                backgroundColor="raised" testID="thread-header-overlay">{expanded}</YStack> : null}
        </>
    );
}

/** The transcript's first (oldest) block: state glyph, title, avatars, PR and objective. */
export function ThreadTitleBlock({ h, openBrief, openPr, blockRef, onBlockLayout, inset = true, hidden = false }: {
    h: ThreadHeaderData; openBrief?: () => void; openPr?: () => void;
    blockRef?: React.Ref<View>; onBlockLayout?: () => void; inset?: boolean; hidden?: boolean;
}) {
    const [assigneeOpen, setAssigneeOpen] = useState(false);
    const assignee = useChangeAssignee({ item: h.workItem, workspaceId: h.workspaceId });
    const stone = useThemeName().includes('stone');
    const mark = headerMark(h);
    return (
        <>
        <YStack ref={blockRef as never} onLayout={onBlockLayout} width="100%" maxWidth={720} alignSelf="center"
            opacity={hidden ? 0 : 1} pointerEvents={hidden ? 'none' : 'auto'} aria-hidden={hidden}
            accessibilityElementsHidden={hidden} importantForAccessibility={hidden ? 'no-hide-descendants' : 'auto'}
            paddingHorizontal={inset ? "4" : "0"} paddingTop={inset ? "4" : "0"} paddingBottom="3" gap="2" borderBottomWidth={1} borderColor="stroke"
            testID="thread-title-block">
            <WorkTitleRow v="title" arrow title={h.title} strong={mark?.state === 'needs-you'} mark={<HeaderMark h={h} />}
                assignee={h.workItem ? h.workItem.assignee : undefined}
                // An archived thread's assignee is read-only, as in the task sheet.
                onAssignee={h.workItem && !h.workItem.roomArchived ? () => setAssigneeOpen(true) : undefined} testID="thread" />
            {h.objective || openBrief ? (
                <ListItem padding="0" paddingLeft="3" borderLeftWidth={2} borderColor={stone ? "strongStroke" : "needsYou"} backgroundColor="transparent"
                    justifyContent="flex-start" onPress={openBrief} disabled={!openBrief}
                    aria-label="Read the brief" accessibilityRole="button" testID="thread-brief">
                    <YStack gap="1" flex={1} minWidth={0}>
                        {h.objective ? <T v="meta" testID="thread-objective">{h.objective}</T> : null}
                        {openBrief ? <T v="metaStrong" color="needsYou">Read the brief</T> : null}
                    </YStack>
                </ListItem>
            ) : null}
            {h.prLine ? (
                <ListItem padding="0" minHeight={HEIGHT.control} gap="2" justifyContent="flex-start" backgroundColor="transparent"
                    onPress={openPr} aria-label={`Open pull request: ${h.prLine}`} accessibilityRole="button" testID="thread-pr">
                    <Glyph icon={GitPullRequest} size={14} />
                    <T v="meta">{h.prLine}</T>
                </ListItem>
            ) : null}
        </YStack>
        {/* Outside the block, so the sheet's host never takes a gap in it. */}
        {h.workItem && !h.workItem.roomArchived ? (
            <SheetFrame open={assigneeOpen} close={() => setAssigneeOpen(false)} title="Assignee" testID="thread-assignee-sheet">
                <WorkAssigneePicker people={h.people ?? []} selectedId={h.workItem.assignee?.pubkey ?? null} onPick={person => {
                    setAssigneeOpen(false);
                    void assignee.change(person?.pubkey ?? null);
                }} />
            </SheetFrame>
        ) : null}
        </>
    );
}
