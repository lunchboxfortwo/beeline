import React from 'react';
import { ListItem, XStack, YStack } from 'tamagui';
import { CornerDownRight, Users } from 'lucide-react-native';
import type { RoomViewIdentity } from '@beeline/api-contract/phone';
import { WorkAvatar } from '@/ui/screens/tags/WorkAssigneePicker';
import { Btn, Glyph, T, typeStyle, useStep, useTextSize } from '@/ui/grammar';

/** Split a name into runs that each end at a hyphen, so it wraps only at '-' boundaries. */
function hyphenRuns(name: string): string[] {
    return name.match(/[^-]*-|[^-]+$/g) ?? [''];
}

/**
 * A chat's name in a title style, its leading # in brass. It wraps only at
 * hyphens, like a thread name; with `numberOfLines` it stays one cut-off line.
 */
export function ChatName({ name, v = 'title', numberOfLines, testID }: { name: string; v?: 'title' | 'listTitle'; numberOfLines?: number; testID?: string }) {
    const hash = name.startsWith('#');
    const rest = hash ? name.slice(1) : name;
    const runs = hyphenRuns(rest);
    // One text node when there is nothing to wrap at: the wrapping row below can
    // measure a line too tall on Android during a re-layout.
    if (numberOfLines || runs.length === 1) {
        return (
            <T v={v} numberOfLines={numberOfLines} testID={testID}>
                {hash ? <T v={v} color="needsYou">#</T> : null}
                {rest}
            </T>
        );
    }
    // Runs shrink to the row instead of taking a percentage maxWidth, which can
    // make Android measure the wrapping row a line too tall.
    return (
        <XStack flexShrink={1} minWidth={0} flexWrap="wrap" accessible accessibilityLabel={name} aria-label={name} testID={testID}>
            {runs.map((run, index) => (
                <T key={index} v={v} flexShrink={1} minWidth={0}>
                    {hash && index === 0 ? <T v={v} color="needsYou">#</T> : null}
                    {run}
                </T>
            ))}
        </XStack>
    );
}

/** Wrap at hyphens and keep the state mark with the final run. */
export function ThreadName({ title, v, regular = false, testID, trail }: {
    title: string; v: 'title' | 'heading' | 'meta' | 'metaStrong'; regular?: boolean; testID?: string; trail?: React.ReactNode;
}) {
    const parts = hyphenRuns(title);
    const last = parts.pop();
    const line = typeStyle(v, useTextSize()).lineHeight;
    return (
        <XStack flexShrink={1} minWidth={0} flexWrap="wrap" alignItems="center" accessible accessibilityLabel={title}
            aria-label={title} testID={testID}>
            {parts.map((part, index) => (
                <T key={index} v={v} regular={regular} color="ink" maxWidth="100%">{part}</T>
            ))}
            <XStack maxWidth="100%" minWidth={0} alignItems="flex-end">
                <T v={v} regular={regular} color="ink" minWidth={0} flexShrink={1}>{last}</T>
                {trail ? <YStack flexShrink={0} height={line} paddingTop={v === 'title' ? '1' : '0.5'} marginLeft="2" alignItems="center" justifyContent="center" testID={testID ? `${testID}-state` : undefined}>{trail}</YStack> : null}
            </XStack>
        </XStack>
    );
}

/** The assignee mark: a 26 pt face, or the bare people glyph when nobody holds the work. */
const ASSIGNEE_SIZE = 26;

/**
 * The one title row for a piece of work, shared by the thread's title block
 * and the task sheet: an optional chat link above, then the optional thread
 * arrow, the title with its state mark after it, and the assignee on the
 * right. Without `onAssignee` the assignee is shown but cannot be changed.
 */
export function WorkTitleRow({
    v, title, mark, strong = false, arrow = false, chatTag, onOpenChat, assignee, onAssignee, testID,
}: {
    v: 'title' | 'heading';
    title: string;
    /** The state mark drawn after the title's last run. */
    mark?: React.ReactNode;
    /** Semibold title (a thread waiting on you); regular otherwise. */
    strong?: boolean;
    arrow?: boolean;
    /** `#chat` above the title; taps open the chat. */
    chatTag?: string;
    onOpenChat?: () => void;
    /** Undefined hides the assignee; null shows the unassigned glyph. */
    assignee?: RoomViewIdentity | null;
    onAssignee?: () => void;
    /** Prefix for the row's test ids (`thread` gives `thread-title-row`, `thread-title`, …). */
    testID: string;
}) {
    const step = useStep();
    const lineHeight = typeStyle(v, useTextSize()).lineHeight;
    const face = assignee ? <WorkAvatar person={assignee} size={ASSIGNEE_SIZE} /> : <Glyph icon={Users} />;
    const row = (
        <XStack gap={step('2')} alignItems="flex-start" testID={`${testID}-title-row`}>
            {arrow ? (
                <YStack height={lineHeight} alignSelf="flex-start" justifyContent="center" testID={`${testID}-arrow-box`}>
                    <Glyph icon={CornerDownRight} size={v === 'title' ? 18 : 16} alignTo={v} />
                </YStack>
            ) : null}
            <YStack flex={1} minWidth={0}>
                <ThreadName title={title} v={v} regular={!strong} testID={`${testID}-title`} trail={mark} />
            </YStack>
            {assignee !== undefined ? (
                <YStack height={Math.max(ASSIGNEE_SIZE, lineHeight)} justifyContent="center" testID={`${testID}-assignee-box`}>
                    {onAssignee ? (
                        // The 26 pt mark plus 10 pt of slop on every side gives a 46 pt target without growing the row.
                        <Btn kind="quiet" label={assignee ? `Change assignee ${assignee.name}` : 'Assign'} paddingHorizontal="0"
                            minHeight={0} height={ASSIGNEE_SIZE} hitSlop={10} onPress={onAssignee} testID={`${testID}-assignee`}>
                            {face}
                        </Btn>
                    ) : (
                        <YStack aria-label={assignee ? `Assignee ${assignee.name}` : 'Unassigned'} testID={`${testID}-assignee`}>{face}</YStack>
                    )}
                </YStack>
            ) : null}
        </XStack>
    );
    if (!chatTag) return row;
    return (
        <YStack minWidth={0} testID={`${testID}-title-stack`}>
            <ListItem padding="0" minHeight={0} alignSelf="flex-start" width="auto" maxWidth="100%"
                backgroundColor="transparent" justifyContent="flex-start" onPress={onOpenChat}
                aria-label={`Open chat ${chatTag}`} accessibilityRole="button" testID={`${testID}-chat-link`}>
                <T v="meta" color="secondary" flexShrink={1}>{chatTag}</T>
            </ListItem>
            {row}
        </YStack>
    );
}
