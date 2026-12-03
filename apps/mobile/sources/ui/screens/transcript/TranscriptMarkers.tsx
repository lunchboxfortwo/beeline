import React from 'react';
import { YStack } from 'tamagui';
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
