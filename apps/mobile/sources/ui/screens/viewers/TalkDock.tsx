import React from 'react';
import { useSharedValue, useAnimatedStyle, withTiming } from 'react-native-reanimated';
import { Platform } from 'react-native';
import { ConversationGlyph } from '@/components/buzz/MicGlyph';
import { MonoMarkdown } from '@/components/buzz/MonoMarkdown';
import { Card, ScrollView, Separator, XStack, YStack } from 'tamagui';
import { FileText, MessagesSquare } from 'lucide-react-native';
import { Btn, Copy, Glyph, HEIGHT, T, Inked, Motion, TypedView } from '@/ui/grammar';

export type TalkDockEntry = {
    id: string;
    speaker: string;
    text: string;
    mine: boolean;
    /** Compact browser context line shown on sent turns. */
    context?: string;
    /** Inline divider shown only when the user switched to a different file mid-session. */
    contextChange?: string;
};

/**
 * Talk to agent: a floating glyph for the browser, or a pill for artifacts, opening
 * into a raised card with the recent conversation, quiet scope header, and composer.
 * Positions come from the mechanics file, which owns the keyboard lift.
 */
export function TalkDock({ open, onToggle, bottom, top = 0, maxTranscriptHeight, heading, scopeLabel, entries, showTranscript, error, composer, compact }: {
    open: boolean;
    compact?: boolean;
    onToggle: () => void;
    /** Distance from the viewer's bottom edge, keyboard and home indicator included. */
    bottom: number;
    /** Compact: the distance from the viewer's top edge the transcript may rise to. */
    top?: number;
    maxTranscriptHeight: number;
    heading: string;
    /** Quiet scope label shown in the artifact dock header (e.g. "This artifact"). */
    scopeLabel?: string;
    entries: readonly TalkDockEntry[];
    showTranscript: boolean;
    error: string | null;
    composer: React.ReactNode;
}) {
    const scroll = React.useRef<{ scrollToEnd(options?: { animated?: boolean }): void } | null>(null);
    const [availableWidth, setAvailableWidth] = React.useState(366);
    const width = useSharedValue(44);
    React.useEffect(() => { width.value = withTiming(open ? Math.max(44, availableWidth) : 44, { duration: 220 }); }, [open, availableWidth, width]);
    const pillStyle = useAnimatedStyle(() => ({ width: width.value }));
    const scrollToNewest = () => { const run = () => scroll.current?.scrollToEnd({ animated: false }); if (Platform.OS === 'web') run(); else requestAnimationFrame(run); };
    const lines = entries.map((entry) => (
        <YStack key={entry.id} gap="1" testID="viewer-conversation-entry">
            {entry.contextChange ? (
                <XStack alignItems="center" gap="2" paddingVertical="1" testID="viewer-conversation-context-divider">
                    <Separator flex={1} borderColor="stroke" />
                    <Copy small quiet numberOfLines={1}>{entry.contextChange}</Copy>
                    <Separator flex={1} borderColor="stroke" />
                </XStack>
            ) : null}
            <T v="metaStrong" color={entry.mine ? 'needsYou' : 'ink'}>{entry.speaker}</T>
            {open ? <TypedView view={MonoMarkdown} v="body" markdown={entry.text} /> : <Copy numberOfLines={2}>{entry.text}</Copy>}
        </YStack>
    ));
    // Compact: the transcript and the pill share one bottom-aligned column, so
    // a taller pill (a multiline draft, the keyboard lift) moves the transcript
    // in the same layout pass. The composer is laid out at its open width from
    // the first frame; the growing pill only uncovers it.
    if (compact) return (
        <YStack position="absolute" top={0} left={0} right={0} bottom={0} zIndex={20} pointerEvents="box-none" testID="viewer-conversation-dock"
            onLayout={event => setAvailableWidth(event.nativeEvent.layout.width - 24)}>
            <YStack position="absolute" top={top} left={12} right={12} bottom={bottom} justifyContent="flex-end" alignItems="flex-end"
                pointerEvents="box-none" testID="viewer-conversation-column">
            {showTranscript ? <YStack alignSelf="stretch" marginHorizontal="1" marginBottom="2" flexShrink={1} minHeight={0} maxHeight={maxTranscriptHeight}
                padding="4" borderRadius="transcript" borderWidth={1} borderColor="strongStroke" backgroundColor="raised" overflow="hidden" testID="viewer-conversation-transcript">
                <Copy small quiet>{heading}</Copy>
                <ScrollView ref={scroll as never} flexShrink={1} maxHeight={maxTranscriptHeight} keyboardShouldPersistTaps="handled" onLayout={scrollToNewest} onContentSizeChange={scrollToNewest} testID="viewer-conversation-scroll">
                    {entries.map(entry => <YStack key={entry.id} marginTop="1" testID="viewer-conversation-entry"><T v="metaStrong" color={entry.mine ? 'needsYou' : 'ink'}>{entry.speaker}</T>
                        {open ? <TypedView view={MonoMarkdown} v="body" markdown={entry.text}/> : <Copy numberOfLines={2}>{entry.text}</Copy>}
                        {entry.context ? <T v="code" color="secondary">{entry.context}</T> : null}</YStack>)}
                    {error ? <T color="removed">{error}</T> : null}
                </ScrollView>
            </YStack> : null}
            <YStack flexShrink={0} minHeight={44} borderRadius={open ? 'viewer' : 'full'} overflow={open ? 'hidden' : 'visible'}
                {...(open ? null : TALK_GLYPH_SHADOW)}>
              <Motion motion={pillStyle} testID="viewer-conversation-pill">
                <XStack minHeight={44} borderRadius={open ? 'viewer' : 'full'} borderWidth={open ? 1 : 0} borderColor="strongStroke" backgroundColor={open ? 'raised' : 'canvas'} overflow="hidden" alignItems="center" testID="viewer-conversation-pill-frame">
                    {open ? (
                        <Btn kind="icon" label="Collapse conversation" accessibilityState={{ expanded: true }} onPress={onToggle}
                            width={44} minWidth={44} height="auto" viewerInset alignSelf="stretch" borderRadius={0}
                            borderRightWidth={1} borderColor="strongStroke" backgroundColor="transparent" padding={0} testID="viewer-conversation-toggle">
                            <Inked glyph={ConversationGlyph} color="needsYou" size={20}/>
                        </Btn>
                    ) : <TalkGlyphButton onPress={onToggle} />}
                    {/* The open pill less its 1 px border on each side and the 44 px toggle. */}
                    {open ? <YStack width={Math.max(0, availableWidth - 2 - 44)} flexShrink={0} minWidth={0} testID="viewer-conversation-composer">{composer}</YStack> : null}
                </XStack>
              </Motion>
            </YStack>
            </YStack>
        </YStack>
    );
    return (
        <YStack position="absolute" top={0} left={0} right={0} bottom={0} zIndex={20} pointerEvents="box-none" testID="viewer-conversation-dock">
            <YStack position="absolute" right={12} left={open ? 12 : undefined} bottom={bottom} alignItems="flex-end" gap="2" pointerEvents="box-none">
                {showTranscript || open ? (
                    <Card backgroundColor="raised" borderRadius="transcript" borderWidth={1} borderColor="strongStroke" padding="3" gap="2" alignSelf="stretch" testID="viewer-conversation-transcript">
                        <XStack alignItems="center" justifyContent="space-between" gap="2" testID="viewer-conversation-header">
                            <T v="metaStrong" color="ink" numberOfLines={1}>{heading}</T>
                            {scopeLabel ? (
                                <XStack alignItems="center" gap="1" flexShrink={1} minWidth={0} testID="viewer-conversation-scope">
                                    <Glyph icon={FileText} size={14} />
                                    <Copy small quiet numberOfLines={1}>{scopeLabel}</Copy>
                                </XStack>
                            ) : null}
                        </XStack>
                        <Separator borderColor="stroke" />
                        {showTranscript ? (
                            <>
                                {open ? (
                                    <ScrollView ref={scroll as never} maxHeight={maxTranscriptHeight} keyboardShouldPersistTaps="handled"
                                        onLayout={scrollToNewest} onContentSizeChange={scrollToNewest} testID="viewer-conversation-scroll">
                                        <YStack gap="3">{lines}</YStack>
                                    </ScrollView>
                                ) : <YStack gap="2">{lines}</YStack>}
                                {error ? <T v="meta" color="removed" testID="viewer-conversation-error">{error}</T> : null}
                            </>
                        ) : null}
                        {open ? composer : null}
                    </Card>
                ) : null}
                {open ? (
                    <Btn kind="primary" label="Collapse conversation" accessibilityState={{ expanded: true }}
                        borderRadius="full" minHeight={HEIGHT.control} onPress={onToggle} testID="viewer-conversation-toggle">
                        <XStack gap="2" alignItems="center">
                            <Glyph icon={MessagesSquare} size={16} color="primaryInk" />
                            <T v="heading" color="primaryInk">Collapse</T>
                        </XStack>
                    </Btn>
                ) : (
                    <YStack borderRadius="full" {...TALK_GLYPH_SHADOW}><TalkGlyphButton onPress={onToggle} /></YStack>
                )}
            </YStack>
        </YStack>
    );
}

/** The collapsed toggle's lift: a soft shadow instead of an outline. */
const TALK_GLYPH_SHADOW = {
    shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.18, shadowRadius: 10, elevation: 4,
} as const;

/** Collapsed Talk to agent: a 44 px round glyph on the canvas, no word, no outline. */
function TalkGlyphButton({ onPress }: { onPress: () => void }) {
    return (
        <Btn kind="icon" label="Talk to agent" accessibilityState={{ expanded: false }} onPress={onPress}
            width={HEIGHT.control} minWidth={HEIGHT.control} height={HEIGHT.control} borderRadius="full"
            backgroundColor="canvas" padding={0} testID="viewer-conversation-toggle">
            <Inked glyph={ConversationGlyph} color="ink" size={20}/>
        </Btn>
    );
}
