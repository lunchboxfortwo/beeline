import React from 'react';
import { Card, ListItem, XStack, YStack } from 'tamagui';
import { ChevronRight, FileText } from 'lucide-react-native';
import { Btn, Copy, Glyph, HEIGHT } from '@/ui/grammar';

/**
 * An artifact in the transcript (build spec decision 18): its preview, the
 * title, “@author · FORMAT · size”, and one Open that opens the viewer. The
 * preview itself is drawn by `components/buzz/ArtifactCard.tsx`, which owns
 * the byte reads, caching and sandboxes.
 */
export function ArtifactCardFrame({
    title,
    kindLine,
    onOpen,
    preview,
    rows,
    testID,
}: {
    title: string;
    kindLine: string;
    onOpen(): void;
    preview: React.ReactNode;
    /** The stacked card's file list, between the kind line and Open. */
    rows?: React.ReactNode;
    testID?: string;
}) {
    return (
        <Card backgroundColor="raised" borderWidth={1} borderColor="stroke" borderRadius="md" padding="3" gap="3" testID={testID}>
            <YStack borderRadius="md" borderWidth={1} borderColor="stroke" backgroundColor="canvas" overflow="hidden">
                {preview}
            </YStack>
            <YStack gap="1">
                <Copy strong numberOfLines={1} testID="artifact-title">{title}</Copy>
                <Copy small quiet numberOfLines={1} testID="artifact-kind-line">{kindLine}</Copy>
            </YStack>
            {rows}
            <XStack justifyContent="flex-end">
                <Btn kind="secondary" label="Open artifact" accessibilityRole="link" onPress={onOpen} testID="artifact-open">Open</Btn>
            </XStack>
        </Card>
    );
}

/** A file with no preview: one row that opens the viewer. */
export function ArtifactFileRow({
    title,
    kindLine,
    onOpen,
    testID,
}: {
    title: string;
    kindLine: string;
    onOpen(): void;
    testID?: string;
}) {
    return (
        <ListItem
            padding="3"
            gap="3"
            minHeight={HEIGHT.control}
            borderRadius="md"
            borderWidth={1}
            borderColor="stroke"
            backgroundColor="raised"
            onPress={onOpen}
            accessibilityRole="button"
            aria-label={`Open ${title}`}
            testID={testID}
        >
            <Glyph icon={FileText} />
            <YStack flex={1} minWidth={0}>
                <Copy numberOfLines={1} testID="artifact-title">{title}</Copy>
                <Copy small quiet numberOfLines={1} testID="artifact-kind-line">{kindLine}</Copy>
            </YStack>
            <Glyph icon={ChevronRight} size={16} />
        </ListItem>
    );
}

export interface ArtifactFileGroupItem {
    key: string;
    title: string;
    kindLine: string;
    onOpen(): void;
}

/** Two or more non-previewable files in one bordered card with hairline dividers and a fold row. */
export function ArtifactFileGroup({
    items,
    hiddenCount = 0,
    onShowMore,
    testID,
}: {
    items: readonly ArtifactFileGroupItem[];
    hiddenCount?: number;
    onShowMore?: () => void;
    testID?: string;
}) {
    return (
        <Card
            backgroundColor="raised"
            borderWidth={1}
            borderColor="stroke"
            borderRadius="md"
            overflow="hidden"
            testID={testID}
        >
            {items.map((item, rowIndex) => (
                <ListItem
                    key={item.key}
                    padding="3"
                    gap="3"
                    minHeight={HEIGHT.control}
                    backgroundColor="raised"
                    borderTopWidth={rowIndex > 0 ? 1 : 0}
                    borderColor="stroke"
                    onPress={item.onOpen}
                    accessibilityRole="button"
                    aria-label={`Open ${item.title}`}
                    testID={`artifact-group-row-${rowIndex}`}
                >
                    <Glyph icon={FileText} />
                    <YStack flex={1} minWidth={0}>
                        <Copy numberOfLines={1} testID="artifact-title">{item.title}</Copy>
                        <Copy small quiet numberOfLines={1} testID="artifact-kind-line">{item.kindLine}</Copy>
                    </YStack>
                    <Glyph icon={ChevronRight} size={16} />
                </ListItem>
            ))}
            {hiddenCount > 0 && onShowMore ? (
                <ListItem
                    padding="3"
                    gap="3"
                    minHeight={HEIGHT.control}
                    justifyContent="flex-start"
                    backgroundColor="raised"
                    borderTopWidth={1}
                    borderColor="stroke"
                    onPress={onShowMore}
                    accessibilityRole="button"
                    aria-label={`Show ${hiddenCount} more files`}
                    testID="artifact-group-more"
                >
                    {/* Lines up with the file titles, past the row glyph. */}
                    <YStack width={20} />
                    <Copy small quiet>{`Show ${hiddenCount} more`}</Copy>
                </ListItem>
            ) : null}
        </Card>
    );
}
