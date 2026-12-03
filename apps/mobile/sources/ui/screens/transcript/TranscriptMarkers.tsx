import React from 'react';
import { XStack, YStack } from 'tamagui';
import { Copy } from '@/ui/grammar';

/** The day caption over a day's first row: meta, secondary, sentence case ("Today"). */
export function DayCaption({ label }: { label: string }) {
    return (
        <YStack paddingVertical="3">
            <Copy small quiet testID="ledger-day-caption">{label}</Copy>
        </YStack>
    );
}

/** Paging state inside the transcript: one quiet centred line. */
export function HistoryLine({ text }: { text: string }) {
    return (
        <YStack paddingVertical="3" alignItems="center" testID="transcript-history-status">
            <Copy small quiet>{text}</Copy>
        </YStack>
    );
}

/**
 * Older-history paging state, floated over the top of the transcript. The pill
 * is opaque so its text never lies on message text, and it stays out of the
 * list so rows do not move when it appears or goes away.
 */
export function HistoryPill({ text }: { text: string }) {
    return (
        <XStack borderRadius="full" borderWidth={1} borderColor="stroke" backgroundColor="raised"
            paddingHorizontal="3" paddingVertical="1" testID="transcript-history-pill">
            <Copy small quiet>{text}</Copy>
        </XStack>
    );
}
