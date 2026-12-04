import React, { useContext } from 'react';
import { TranscriptRowPartContext } from '@/buzz/transcript-row-part';
import { XStack, YStack } from 'tamagui';
import { HEIGHT, T } from '@/ui/grammar';
import { IdentityMark } from '@/components/buzz/IdentityMark';
import { ContentTarget } from '@/components/buzz/IndexRow';

/** The transcript face: 28 px, in a 44 px tap target (build spec → grammar, Heights). */
export const TRANSCRIPT_FACE_SIZE = 28;

export type TranscriptSenderMark = {
    /** The speaker's stable seed (pubkey); same seed, same mark as everywhere. */
    seed: string;
    kind: 'agent' | 'human';
    face?: string;
    avatarUrl?: string;
};

/** Who opens a sender group: face, name and time. Follow-ups omit it. */
export type TranscriptSender = {
    name?: string;
    stamp: string;
    mark?: TranscriptSenderMark;
    onOpenProfile?: () => void;
    /** Claims a long press before the face's own press can turn it into a tap. */
    onLongPress?: () => void;
    feedbackReported?: boolean;
    /** True only for the viewer's own turn: the name is brass, the body stays ink. */
    isViewer?: boolean;
};

function SenderFace({ sender }: { sender: TranscriptSender }) {
    const mark = sender.mark;
    const face = mark ? (
        mark.kind === 'agent' ? (
            <IdentityMark seed={mark.seed} kind="agent" face={mark.face} avatarUrl={mark.avatarUrl}
                name={sender.name} size={TRANSCRIPT_FACE_SIZE} testID="chat-byline-mark" />
        ) : (
            <IdentityMark seed={mark.seed} kind="human" face={mark.face} avatarUrl={mark.avatarUrl}
                name={sender.name} size={TRANSCRIPT_FACE_SIZE} testID="chat-byline-mark" />
        )
    ) : null;
    if (!sender.onOpenProfile) {
        return <YStack width={HEIGHT.control} alignItems="flex-start">{face}</YStack>;
    }
    const label = `Open ${sender.name ?? 'agent'} profile`;
    return (
        <ContentTarget
            webPress="byline"
            width={HEIGHT.control}
            minHeight={HEIGHT.control}
            alignItems="flex-start"
            cursor="pointer"
            onPress={sender.onOpenProfile}
            onLongPress={sender.onLongPress}
            accessible
            accessibilityRole="button"
            accessibilityLabel={label}
            aria-label={label}
            testID="chat-byline-profile"
        >
            {face}
        </ContentTarget>
    );
}

/** The name, time and report marker beside the face. */
function BylineWords({ sender }: { sender: TranscriptSender }) {
    return (
        <XStack height={TRANSCRIPT_FACE_SIZE} alignItems="center" minWidth={0}>
            <XStack gap="2" alignItems="baseline" minWidth={0} testID="chat-byline-words">
                {sender.name ? (
                    <T v="metaStrong" color={sender.isViewer ? 'needsYou' : 'ink'} numberOfLines={1} testID="chat-byline-name">{sender.name}</T>
                ) : null}
                <T v="meta" color="secondary" numberOfLines={1} testID="chat-byline-stamp">{sender.stamp}</T>
                {sender.feedbackReported ? (
                    <T v="meta" color="secondary" aria-label="Reported to Beeline" testID="chat-reported-marker">Reported</T>
                ) : null}
            </XStack>
        </XStack>
    );
}

/**
 * One transcript line: the same rule for people and agents. The face, the name
 * (metaStrong) and the time (meta, secondary) open a sender group; follow-ups
 * sit in the same column under it with an empty face column.
 */
export function TranscriptLine({ sender, faceOnly = false, children, testID }: {
    sender?: TranscriptSender;
    /** Show the face in the gutter but no name and time line (a card carries its own stamp). */
    faceOnly?: boolean;
    children?: React.ReactNode;
    testID?: string;
}) {
    const part = useContext(TranscriptRowPartContext);
    const byline = sender && !faceOnly ? sender : undefined;
    // A split row draws the byline in its head row and everything else in its
    // body row, so the body keeps its height when an older page makes the
    // byline redundant.
    if (part === 'head') {
        // A gutter card's face sits beside the card, so it overhangs the body
        // row from a head row of no height.
        if (sender && faceOnly) {
            return (
                <XStack height={0} overflow="visible" testID={testID}>
                    {/* Level with the card, below the body row's top air. */}
                    <YStack paddingTop="2"><SenderFace sender={sender} /></YStack>
                </XStack>
            );
        }
        if (!byline) return null;
        return (
            <XStack gap="0" alignItems="flex-start" width="100%" minWidth={0} testID={testID}>
                {/* The face's 44 px tap area reaches into the body row, as it does in a whole line. */}
                <YStack height={TRANSCRIPT_FACE_SIZE} overflow="visible"><SenderFace sender={byline} /></YStack>
                {/* The body row's top air is the gap between the byline and the text. */}
                <YStack flex={1} minWidth={0}>
                    <BylineWords sender={byline} />
                </YStack>
            </XStack>
        );
    }
    const face = part === 'body' ? undefined : sender;
    return (
        // The 28 px face sits at the column edge inside its 44 px tap area, which
        // also spaces the words from it.
        <XStack gap="0" alignItems="flex-start" width="100%" minWidth={0} testID={testID}>
            {face ? <SenderFace sender={face} /> : <YStack width={HEIGHT.control} />}
            <YStack flex={1} minWidth={0} gap="2">
                {face && !faceOnly ? <BylineWords sender={face} /> : null}
                {/* Holds the row's text, so the list can keep it in place when the byline above goes. */}
                <YStack gap="2" minWidth={0}>{children}</YStack>
            </YStack>
        </XStack>
    );
}
