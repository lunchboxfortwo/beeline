import React, { useContext, useEffect, useState } from 'react';
import { YStack } from 'tamagui';
import { TranscriptRowPartContext } from '@/buzz/transcript-row-part';
import { ContentTarget } from './IndexRow';
import { cancelAnimation, Easing, runOnJS, useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from 'react-native-reanimated';
import { useMessageReveal } from '@/buzz/message-reveal';
import { TranscriptLine, type TranscriptSender } from '@/ui/screens/transcript/TranscriptLine';
import { MonoMarkdown } from './MonoMarkdown';
import { Motion, TypedView } from '@/ui/grammar';
import type { ChannelReferenceIndex, ChannelReferenceTarget } from '@/buzz/channel-reference';



/**
 * The one transcript primitive a Room and a Corner both render. The same rule
 * holds for people and agents (build spec → "Transcript line"): a 28 px face in
 * a 44 px tap target, the name and the time open each sender group, and
 * follow-ups sit in the same column under it. The viewer's byline is brass,
 * and a mention of the viewer is highlighted.
 *
 * The layout lives in `ui/screens/transcript/TranscriptLine.tsx`; this file
 * keeps the list mechanics (rhythm on the upright cell, the reveal, the settle).
 */

/** The speaker's identity mark on the sender line. */
export type LedgerBylineMark = NonNullable<TranscriptSender['mark']>;

/** The author byline; continuations omit it. */
export type LedgerByline = TranscriptSender;


export type LedgerBodyProps = {
  itemId: string;
  bodyText: string | undefined;
  bodyTestID: string;
  /**
   * The message byline. Omitted only for a human continuation in the same run.
   */
  byline?: LedgerByline;
  /** True when this message continues the speaker run above it. */
  continued?: boolean;
  /**
   * The transcript lays rows out chronologically (desktop's ordinary flow)
   * rather than in the phone's inverted list, so a cell's layout-top — not its
   * layout-bottom — is its visual top. Speaker-change extra padding mirrors to
   * that visual-top edge.
   */
  chronological?: boolean;
  /**
   * The day caption already occupies the visual-top edge of this cell, so the
   * extra speaker-change padding would double the air.
   */
  precededByDayCaption?: boolean;
  marginalia?: React.ReactNode;
  replyReference?: React.ReactNode;
  /** An exact source jump for bodies whose whole quote is one control. */
  bodyAction?: {
    onPress(): void;
    accessibilityLabel: string;
    testID: string;
  };
  attachments?: React.ReactNode;
  /** The turn's tool run, collapsed — rendered under the prose it belongs to. */
  machineNoise?: React.ReactNode;
  /** A just-committed agent paragraph can reveal locally, even though the
   * relay publishes it atomically. */
  typewriter?: boolean;
  /**
   * The provisional text this durable reply is replacing (C98). Present only
   * when the reader was actually watching this turn stream, and spent once —
   * the settled words cross-fade up out of it instead of snapping over it.
   */
  settleFrom?: string;
  /** Handles backed by this message's real p-tags and current Room members. */
  mentionHandles?: readonly string[];
  /** The viewer's own handle: a mention of it is highlighted. */
  viewerHandle?: string;
  /** Invoked when a resolved member mention is pressed. */
  onMention?: (handle: string) => void;
  /** Known rooms/corners of THIS workspace; omitted → no `#` reference links. */
  channelIndex?: ChannelReferenceIndex;
  /** Invoked when a recognized `#room`/`#room/corner` reference is pressed. */
  onChannelReference?: (target: ChannelReferenceTarget, text: string) => void;
  /** Opens a long code block and restores this row when the reader closes. */
  codeRoomId?: string;
  onOpenCode?: (messageId: string) => void;
};


/**
 * The transcript's one paragraph and speaker rhythm. Activity rows share this
 * with durable prose so crossing the streaming boundary cannot add a second
 * margin system.
 *
 * Adjacent compact rows give 4 below and 8 above, a 12 pt same-speaker gap. A
 * bylined row takes 20 on its visual-top edge, so with the preceding row's 4
 * the speaker-change boundary is 24 pt whether that row is an agent (always
 * bylined) or a person continuation (no byline). Both lists are upright within
 * a cell (the chronological desktop list is upright; the inverted phone list
 * flips the column and each cell back), so the byline's air belongs on the
 * top in BOTH.
 */
export function LedgerEntryFrame({
  hasByline,
  chronological: _chronological = false,
  precededByDayCaption = false,
  bylineLine = true,
  testID,
  children,
}: {
  hasByline: boolean;
  /** False when the byline is the face alone, with no name and time line. */
  bylineLine?: boolean;
  chronological?: boolean;
  precededByDayCaption?: boolean;
  testID?: string;
  children: React.ReactNode;
}) {
  // A split row's body keeps the same air whether or not the head above it
  // still shows a byline: 8 above, 4 below. The head carries the rest of a
  // bylined row's top air, less the 8 the body already gives a face-only one.
  const part = useContext(TranscriptRowPartContext);
  const opensRun = hasByline && !precededByDayCaption;
  return (
    <YStack
      width="100%"
      minWidth={0}
      paddingTop={
        part === 'body'
          ? '2'
          : part === 'head' && (!hasByline || (!bylineLine && precededByDayCaption))
            ? 0
            : part === 'head' && !bylineLine
              ? '3'
              : opensRun
                ? '5'
                : '2'
      }
      paddingBottom={part === 'head' ? 0 : '1'}
      testID={part === 'head' ? undefined : testID}
    >
      {children}
    </YStack>
  );
}


const TYPEWRITER_MS_PER_CHARACTER = 10;


function TypewriterMarkdown({
  markdown,
  testID,
  revealId,
  mentionHandles,
  viewerHandle,
  onMention,
  channelIndex,
  onChannelReference,
  codeRoomId,
  onOpenCode,
}: {
  markdown: string;
  testID: string;
  /** Stable id of the message this prose belongs to. The reveal plays at
   *  most once per id per app session — the SAME consume-once registry the
   *  entrance fade uses (`NewMessageMaterialize`) — so warm revalidation or a
   *  WS replay re-stamping `isNew` on room open cannot re-run it over
   *  already-seen text.
   */
  revealId?: string;
  mentionHandles?: readonly string[];
  viewerHandle?: string;
  onMention?: (handle: string) => void;
  channelIndex?: ChannelReferenceIndex;
  onChannelReference?: (target: ChannelReferenceTarget, text: string) => void;
  codeRoomId?: string;
  onOpenCode?: (messageId: string) => void;
}) {
  const reducedMotion = useReducedMotion();
  const animate = useMessageReveal(codeRoomId, revealId, !reducedMotion, true);
  const opacity = useSharedValue(animate ? 0 : 1);
  const revealStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));

  useEffect(() => {
    if (!animate) return;
    if (reducedMotion) {
      opacity.value = 1;
      return;
    }
    opacity.value = withTiming(1, {
      duration: Math.min(900, markdown.length * TYPEWRITER_MS_PER_CHARACTER),
      easing: Easing.out(Easing.cubic),
    });
    return () => cancelAnimation(opacity);
  }, [markdown, reducedMotion, animate, opacity]);

  return (
    <Motion motion={revealStyle}>
      <TypedView
        view={MonoMarkdown}
        v="body"
        color="ink"
        markdown={markdown}
        boldCodespans
        mentionHandles={mentionHandles}
        viewerHandle={viewerHandle}
        onMention={onMention}
        channelIndex={channelIndex}
        onChannelReference={onChannelReference}
        codeSource={codeRoomId && revealId ? { roomId: codeRoomId, messageId: revealId } : undefined}
        onOpenCode={onOpenCode}
        testID={testID}
      />
    </Motion>
  );
}


/** One short transition. Long enough to read as a dissolve, short enough that
 *  nobody waits for the words they were already reading. */
const SETTLE_MS = 220;


/**
 * The settle (C98): provisional out, settled in, at the same place on the page.
 *
 * The two layers overlap — the settled words drive the layout and the
 * provisional ghost is hung over them, absolutely, so nothing reflows while
 * the fade runs. When the reply differs from what was streamed (a retracted
 * sentence, a rewritten opening) the dissolve is what carries the reader
 * across the difference; when it is identical the reader sees only the tone
 * and the face resolve.
 *
 * Reduced motion settles instantly: no ghost, no steps, the provisional style
 * simply gives way to the settled one.
 */
function SettleFade({ provisional, children }: { provisional: string; children: React.ReactNode }) {
  const reducedMotion = useReducedMotion();
  const [complete, setComplete] = useState(reducedMotion);
  const progress = useSharedValue(reducedMotion ? 1 : 0);
  const settledStyle = useAnimatedStyle(() => ({ opacity: progress.value }));
  const ghostStyle = useAnimatedStyle(() => ({ opacity: 1 - progress.value }));
  useEffect(() => {
    if (reducedMotion) return;
    progress.value = withTiming(1, { duration: SETTLE_MS }, (finished) => {
      if (finished) runOnJS(setComplete)(true);
    });
    return () => cancelAnimation(progress);
  }, [reducedMotion, progress]);
  if (complete || reducedMotion) return <>{children}</>;
  return (
    <YStack testID="ledger-settle">
      <Motion motion={settledStyle}>{children}</Motion>
      {/* Hung over the settled words, so the dissolve never moves the column. */}
      <Motion overlay pointerEvents="none" motion={ghostStyle}>
        <TypedView
          view={MonoMarkdown}
          v="body"
          color="secondary"
          markdown={provisional}
          boldCodespans
          testID="ledger-settle-ghost"
        />
      </Motion>
    </YStack>
  );
}


/**
 * One turn on the transcript line: plain body text in ink for every speaker
 * (an agent's settled reply may type out once), under the sender line when it
 * opens a group.
 */
export function LedgerEntry(props: Omit<LedgerBodyProps, 'marginalia'>) {
  return <LedgerMessage {...props} bodyColor="ink" />;
}

/** The viewer's own message, dimmed while its send is pending. */
export function LedgerSteer({
  pending = false,
  ...props
}: Omit<LedgerBodyProps, 'marginalia' | 'machineNoise' | 'typewriter' | 'settleFrom'> & { pending?: boolean }) {
  return <LedgerMessage {...props} bodyColor={pending ? 'secondary' : 'ink'} />;
}

function LedgerMessage({
  itemId,
  bodyText,
  bodyTestID,
  bodyColor,
  byline,
  chronological = false,
  precededByDayCaption = false,
  replyReference,
  bodyAction,
  attachments,
  machineNoise,
  typewriter = false,
  settleFrom,
  mentionHandles,
  viewerHandle,
  onMention,
  channelIndex,
  onChannelReference,
  codeRoomId,
  onOpenCode,
}: Omit<LedgerBodyProps, 'marginalia' | 'continued'> & { bodyColor: 'ink' | 'secondary' }) {
  const text = bodyText ?? '';
  // A settling reply was already typed out, live, in front of the reader. It
  // cross-fades; it never re-types itself.
  const typeOut = typewriter && !settleFrom;
  const body = text ? (
    typeOut ? (
      <TypewriterMarkdown
        key={itemId}
        markdown={text}
        testID={bodyTestID}
        revealId={itemId}
        mentionHandles={mentionHandles}
        viewerHandle={viewerHandle}
        onMention={onMention}
        channelIndex={channelIndex}
        onChannelReference={onChannelReference}
        codeRoomId={codeRoomId}
        onOpenCode={onOpenCode}
      />
    ) : (
      <TypedView
        view={MonoMarkdown}
        v="body"
        color={bodyColor === 'secondary' ? 'secondary' : 'ink'}
        markdown={text}
        boldCodespans
        mentionHandles={mentionHandles}
        viewerHandle={viewerHandle}
        onMention={onMention}
        channelIndex={channelIndex}
        onChannelReference={onChannelReference}
        codeSource={codeRoomId ? { roomId: codeRoomId, messageId: itemId } : undefined}
        onOpenCode={onOpenCode}
        testID={bodyTestID}
      />
    )
  ) : null;
  const renderedBody = settleFrom && body ? (
    <SettleFade key={itemId} provisional={settleFrom}>{body}</SettleFade>
  ) : body;
  return (
    <LedgerEntryFrame
      hasByline={Boolean(byline)}
      chronological={chronological}
      precededByDayCaption={precededByDayCaption}
      testID={`chat-message-${itemId}`}
    >
      <TranscriptLine sender={byline}>
        {replyReference}
        {bodyAction && renderedBody ? (
          <ContentTarget
            accessibilityLabel={bodyAction.accessibilityLabel}
            accessibilityRole="button"
            onPress={bodyAction.onPress}
            testID={bodyAction.testID}
          >
            {renderedBody}
          </ContentTarget>
        ) : renderedBody}
        {machineNoise}
        {attachments}
      </TranscriptLine>
    </LedgerEntryFrame>
  );
}


export type SystemLineCutSearch = {
  key: string;
  mode: 'word' | 'char';
  candidates: number[];
  /** Highest candidate index known to fit, or -1. */
  lo: number;
  /** Lowest candidate index known not to fit. */
  hi: number;
};


export function startCutSearch(key: string, fullText: string, mode: 'word' | 'char'): SystemLineCutSearch {
  const candidates: number[] = [];
  for (let at = 1; at < fullText.length; at += 1) {
    if (mode === 'char' || (/\s/.test(fullText[at]!) && !/\s/.test(fullText[at - 1]!))) {
      candidates.push(at);
    }
  }
  if (!candidates.length && mode === 'word') return startCutSearch(key, fullText, 'char');
  return { key, mode, candidates, lo: -1, hi: candidates.length };
}


/** Drops trailing spaces and a dangling "·" so the ellipsis follows a word. */
export function closedCutLength(fullText: string, at: number): number {
  return fullText.slice(0, at).replace(/[\s·]+$/u, '').length;
}


export function webFitsTwoLines(element: HTMLElement): boolean | null {
  const lineHeight = parseFloat(getComputedStyle(element).lineHeight);
  if (!Number.isFinite(lineHeight)) return null;
  return element.getBoundingClientRect().height <= lineHeight * 2 + 1;
}
export { LedgerRoomUpdate } from './Ledger-ledger-steer';
export { LedgerHistoryPill } from './Ledger-ledger-steer';
export { LedgerSystemLine } from './Ledger-ledger-steer';
export { LedgerDayCaption } from './Ledger-ledger-steer';
export { withLedgerDayCaption } from './Ledger-ledger-steer';
export { LedgerGhostLine } from './Ledger-ledger-steer';
export { LedgerUntaggedHint } from './Ledger-ledger-steer';
