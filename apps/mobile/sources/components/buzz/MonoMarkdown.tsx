import { useMarkdownBody } from '@/buzz/markdown-body-cache';
import React, { useCallback, useMemo } from 'react';
import { Platform, type TextStyle } from 'react-native';
import { YStack } from 'tamagui';
import Parser from 'react-native-marked/dist/module/lib/Parser';
import type { MarkedStyles, RendererInterface } from 'react-native-marked';
import { ProseRun, typeStyle, useTextSize, type ProseMark } from '@/ui/grammar';
import {
  fenceLanguage,
  glossProse,
  inlineCodeUrl,
  joinCommands,
  splitCodeUrls,
  TASK_DONE,
  TASK_OPEN,
} from '@/components/markdown/markdown-tokens';
import {
  type ChannelReferenceIndex,
  type ChannelReferenceTarget,
} from '@/buzz/channel-reference';
import { messageLinkId, openMessageLink } from '@/buzz/message-link';
import { findChatLinkTokens } from '@beeline/api-contract/phone';
import { ChatLinkRun, MessageLinkLabel } from '@/components/buzz/ChatLinks';
import { openExternalUrl } from '@/utils/open-external-url';
import { beelineUrlHref } from '@/buzz/beeline-url';
import {
  BLOCKS,
  Code,
  Heading,
  INLINE_HOSTS,
  List,
  ListItem,
  Paragraph,
  Quote,
  Rule,
  Table,
  TaskMark,
  type Level,
  type ListProps,
  type RenderOptions,
  type Slot,
} from './mono-markdown-blocks';

export { glossProse };

/**
 * The parser hands each inline run the styles of the constructs around it.
 * These keys say which constructs those are; they never reach a view.
 */
type Context = { mdStrong?: true; mdEm?: true; mdLink?: true; mdLevel?: number; textAlign?: string };
const context = (value: Context) => value as TextStyle;
const MARKERS: MarkedStyles = {
  strong: context({ mdStrong: true }),
  em: context({ mdEm: true }),
  link: context({ mdLink: true }),
  h1: context({ mdLevel: 1 }),
  h2: context({ mdLevel: 2 }),
  h3: context({ mdLevel: 3 }),
  h4: context({ mdLevel: 4 }),
  h5: context({ mdLevel: 5 }),
  h6: context({ mdLevel: 6 }),
};

/**
 * react-native-marked's renderer contract, drawn in the transcript's own type:
 * Tamagui stacks, `ProseRun` marks, the shared code frame. One instance draws
 * one message body; its counters restart with it.
 */
class TranscriptRenderer implements RendererInterface {
  private key = 0;
  private fence = 0;

  constructor(readonly options: RenderOptions) {}

  private next(): string {
    return String(this.key++);
  }

  /** The marks a run takes from the constructs around it. */
  private marks(style: TextStyle | undefined): ProseMark[] {
    const at = (style ?? {}) as Context;
    const marks: ProseMark[] = [];
    if (at.mdStrong) marks.push('strong');
    if (at.mdEm) marks.push('emphasis');
    return marks;
  }

  private level(style: TextStyle | undefined): Level | undefined {
    const level = (style as Context | undefined)?.mdLevel;
    return this.options.document && level ? (level as Level) : undefined;
  }

  private linkRun(label: React.ReactNode, url: string, marks: ProseMark[], level?: Level): React.ReactNode {
    return (
      <ProseRun key={this.next()} accessibilityRole="link" onPress={() => this.options.onLink(url)} marks={[...marks, 'link']} level={level}>
        {label}
      </ProseRun>
    );
  }

  /** One run of words. Plain prose is glossed for mentions, rooms and chat links. */
  private run(text: string, style: TextStyle | undefined): React.ReactNode {
    const at = (style ?? {}) as Context;
    const marks = this.marks(style);
    const level = this.level(style);
    // Link labels and table cells are not addresses.
    // A table cell is its own run, as the grid has always drawn it.
    if (at.textAlign !== undefined) return <ProseRun key={this.next()} marks={marks}>{text}</ProseRun>;
    if (at.mdLink) {
      return marks.length ? <ProseRun key={this.next()} marks={marks} level={level}>{text}</ProseRun> : text;
    }
    const { handles, channelIndex, onMention, onChannelReference, viewerHandle } = this.options;
    const segments = glossProse(text, handles, channelIndex);
    const nodes = segments.map((segment) => {
      if (segment.chatLink) {
        return <ChatLinkRun key={this.next()} token={segment.chatLink} body={undefined} marks={marks} level={level} />;
      }
      if (segment.url) {
        const id = messageLinkId(segment.url);
        return this.linkRun(id ? <MessageLinkLabel id={id} label={segment.text} /> : segment.text, segment.url, marks, level);
      }
      const words = joinCommands(segment.text);
      if (!segment.mention && !segment.channelRef) {
        return marks.length ? <ProseRun key={this.next()} marks={marks} level={level}>{words}</ProseRun> : words;
      }
      // A tagged identity, and a resolved channel reference, pop in the theme's
      // brass; a mention of the viewer is semibold brass on the highlight.
      const viewer = segment.mention && viewerHandle !== undefined &&
        segment.text.slice(1).normalize('NFKC').toLocaleLowerCase() === viewerHandle;
      const onPress = segment.mention
        ? onMention && (() => onMention(segment.text.slice(1).normalize('NFKC').toLocaleLowerCase()))
        : onChannelReference && (() => onChannelReference(segment.channelRef!, segment.text));
      return (
        <ProseRun
          key={this.next()}
          accessibilityRole={onPress ? 'link' : undefined}
          onPress={onPress}
          marks={[...marks, 'brass', viewer && 'viewer']}
          level={level}
        >
          {words}
        </ProseRun>
      );
    });
    return nodes.length === 1 ? nodes[0] : <React.Fragment key={this.next()}>{nodes}</React.Fragment>;
  }

  private slot(): Slot {
    return { options: this.options };
  }

  paragraph(children: React.ReactNode[]) {
    return <Paragraph key={this.next()} parts={children} {...this.slot()} />;
  }

  blockquote(children: React.ReactNode[]) {
    return <Quote key={this.next()} parts={children} {...this.slot()} />;
  }

  heading(text: string | React.ReactNode[], style?: TextStyle, depth = 1) {
    const parts = typeof text === 'string' ? [this.run(text, style)] : text;
    return <Heading key={this.next()} parts={parts} depth={depth} {...this.slot()} />;
  }

  code(text: string, language?: string) {
    return <Code key={this.next()} code={text} language={fenceLanguage(language)} index={this.fence++} {...this.slot()} />;
  }

  hr() {
    return <Rule key={this.next()} {...this.slot()} />;
  }

  listItem(children: React.ReactNode[]) {
    return <ListItem key={this.next()} parts={children} />;
  }

  list(ordered: boolean, items: React.ReactNode[], _list?: unknown, _text?: unknown, start = 1) {
    return (
      <List
        key={this.next()}
        ordered={ordered}
        start={start}
        items={items as ListProps['items']}
        {...this.slot()}
      />
    );
  }

  escape(text: string, style?: TextStyle) {
    return this.run(text, style);
  }

  link(children: string | React.ReactNode[], joined: string, style?: TextStyle, written?: string) {
    const href = written ?? joined;
    const marks = this.marks(style);
    if (typeof children !== 'string') return this.linkRun(children, href, marks, this.level(style));
    const id = children !== href ? messageLinkId(href) : undefined;
    return this.linkRun(id ? <MessageLinkLabel id={id} label={children} /> : children, href, marks, this.level(style));
  }

  image(uri: string, alt?: string) {
    return this.linkRun(alt || uri, uri, []);
  }

  linkImage(href: string, imageUrl: string, alt?: string) {
    return this.linkRun(alt || imageUrl, href, []);
  }

  strong(children: string | React.ReactNode[], style?: TextStyle) {
    return typeof children === 'string' ? this.run(children, style) : <React.Fragment key={this.next()}>{children}</React.Fragment>;
  }

  em(children: string | React.ReactNode[], style?: TextStyle) {
    return this.strong(children, style);
  }

  del(children: string | React.ReactNode[], style?: TextStyle) {
    return this.strong(children, style);
  }

  codespan(text: string, style?: TextStyle) {
    const at = (style ?? {}) as Context;
    const marks = this.marks(style);
    const cell = at.textAlign !== undefined;
    const codeMarks: ProseMark[] = cell ? marks : [...marks, 'code'];
    const url = at.mdLink ? null : inlineCodeUrl(text);
    if (url) return this.linkRun(text, url, codeMarks);
    if (!at.mdLink && at.mdStrong && this.options.boldCodespans) {
      const parts = splitCodeUrls(text);
      if (parts.some((part) => part.url)) {
        return (
          <ProseRun key={this.next()} marks={codeMarks}>
            {parts.map((part) => (part.url ? this.linkRun(part.text, part.url, codeMarks) : part.text))}
          </ProseRun>
        );
      }
    }
    return <ProseRun key={this.next()} marks={codeMarks}>{text}</ProseRun>;
  }

  br() {
    return '\n';
  }

  text(text: string | React.ReactNode[], style?: TextStyle) {
    if (typeof text !== 'string') return <React.Fragment key={this.next()}>{text}</React.Fragment>;
    return this.run(text, style);
  }

  html(text: string | React.ReactNode[], style?: TextStyle) {
    if (typeof text !== 'string') return <React.Fragment key={this.next()}>{text}</React.Fragment>;
    if (text === TASK_DONE || text === TASK_OPEN) return <TaskMark key={this.next()} checked={text === TASK_DONE} />;
    const options = [...text.matchAll(/<option>(.*?)<\/option>/g)].map((match) => `· ${match[1]}`);
    if (text.trimStart().startsWith('<options>')) return options.length ? options.join('\n') : null;
    // Raw HTML is shown as written.
    return this.run(text.replace(/\n+$/, ''), style);
  }

  table(header: React.ReactNode[][], rows: React.ReactNode[][][]) {
    return <Table key={this.next()} header={header} rows={rows} {...this.slot()} />;
  }
}

type MonoMarkdownProps = {
  markdown: string;
  /**
   * The caller's own body style. Required in practice: the ledger owns every
   * transcript text tone (`components/buzz/Ledger.tsx`).
   */
  textStyle: TextStyle;
  /** Give full-page attachments a reading rhythm without changing chat rows. */
  document?: boolean;
  /** Render inline code inside bold spans without raw backticks (main transcript). */
  boldCodespans?: boolean;
  /**
   * A node set as the very first inline child of the first text block — the
   * ledger's speaker handle, so an entry reads as one log line. It nests
   * inside the paragraph's `Text`, which also keeps it clear of the Android
   * bug where a `flex: 1` `Text` holding only other `Text` lays out at zero
   * height. When the first block cannot host it (a fence, a rule, a table),
   * it takes its own line above the content.
   */
  leadingInline?: React.ReactNode;
  /** Handles backed by this event's real p-tags and current Room members. */
  mentionHandles?: readonly string[];
  /** The viewer's own handle; a resolved mention of it is highlighted. */
  viewerHandle?: string;
  /** Invoked for a resolved member mention. The handle is normalized. */
  onMention?: (handle: string) => void;
  /** Known rooms/corners of THIS workspace; omitted → no reference is linked. */
  channelIndex?: ChannelReferenceIndex;
  /** Invoked when a recognized `#room`/`#room/corner` reference is pressed. */
  onChannelReference?: (target: ChannelReferenceTarget, text: string) => void;
  /** Stable Room/message coordinates used to resolve code after navigation. */
  codeSource?: { roomId: string; messageId: string };
  /** Arms the transcript return anchor before the full-page reader opens. */
  onOpenCode?: (messageId: string) => void;
  testID?: string;
};

function sameHandles(previous: readonly string[] | undefined, next: readonly string[] | undefined): boolean {
  if (previous === next) return true;
  if (!previous || !next || previous.length !== next.length) return false;
  return previous.every((handle, index) => handle === next[index]);
}

/**
 * Rows derive `mentionHandles` with `.filter().map()`, so an unrelated render
 * hands down a new array with equal contents. Compare that one prop by value;
 * every other prop by identity.
 */
export function monoMarkdownPropsAreEqual(previous: MonoMarkdownProps, next: MonoMarkdownProps): boolean {
  return (
    previous.markdown === next.markdown &&
    previous.textStyle === next.textStyle &&
    previous.document === next.document &&
    previous.boldCodespans === next.boldCodespans &&
    previous.leadingInline === next.leadingInline &&
    previous.channelIndex === next.channelIndex &&
    previous.onChannelReference === next.onChannelReference &&
    previous.codeSource?.roomId === next.codeSource?.roomId &&
    previous.codeSource?.messageId === next.codeSource?.messageId &&
    previous.onOpenCode === next.onOpenCode &&
    previous.onMention === next.onMention &&
    previous.viewerHandle === next.viewerHandle &&
    previous.testID === next.testID &&
    sameHandles(previous.mentionHandles, next.mentionHandles)
  );
}

function lineHeightOf(style: unknown, fallback: number): number {
  if (!style) return fallback;
  if (Array.isArray(style)) {
    for (let index = style.length - 1; index >= 0; index -= 1) {
      const value = lineHeightOf(style[index], -1);
      if (value > 0) return value;
    }
    return fallback;
  }
  if (typeof style === 'object' && 'lineHeight' in style && typeof style.lineHeight === 'number') {
    return style.lineHeight;
  }
  return fallback;
}

function openLink(url: string) {
  if (messageLinkId(url)) {
    void openMessageLink(url).catch(async () => {
      const { Modal } = await import('@/modal/ModalManager');
      Modal.alert('Message not available', 'This message could not be opened. Check your access and try again.');
    });
    return;
  }
  const href = beelineUrlHref(url);
  if (href) {
    void import('expo-router').then(({ router }) => router.navigate(href)).catch(() => undefined);
    return;
  }
  if (/^https?:\/\//i.test(url)) void openExternalUrl(url).catch(() => undefined);
}

/**
 * Compact markdown for the transcript: react-native-marked's parser with a
 * renderer in the transcript's own type. LaTeX is not typeset; it reads as
 * the text that was written.
 */
export const MonoMarkdown = React.memo(function MonoMarkdown({
  markdown,
  textStyle,
  document = false,
  boldCodespans = false,
  leadingInline,
  mentionHandles,
  viewerHandle,
  onMention,
  channelIndex,
  onChannelReference,
  codeSource,
  onOpenCode,
  testID,
}: MonoMarkdownProps) {
  const bodyLine = typeStyle('body', useTextSize()).lineHeight;
  const { tokens, fences } = useMarkdownBody(markdown, document, boldCodespans);
  // Android starts native text selection under a long-pressed link as well as
  // the link's preview. The row's long press already owns selection there, so
  // prose holding a link is not selectable. Tamagui reads an absent userSelect
  // as selectable, so say 'none'.
  const select = Platform.OS === 'android' && findChatLinkTokens(markdown).length ? 'none' : 'text';
  const handles = useMemo(
    () => new Set((mentionHandles ?? []).map((handle) => handle.normalize('NFKC').toLocaleLowerCase())),
    [mentionHandles],
  );
  const viewer = viewerHandle?.replace(/^@/, '').normalize('NFKC').toLocaleLowerCase();
  const onLink = useCallback(openLink, []);
  const taskLine = lineHeightOf(textStyle, bodyLine);
  const roomId = codeSource?.roomId;
  const messageId = codeSource?.messageId;
  const blocks = useMemo(() => {
    const renderer = new TranscriptRenderer({
      base: textStyle,
      document,
      boldCodespans,
      select,
      taskLine,
      handles,
      viewerHandle: viewer,
      onLink,
      onMention,
      channelIndex,
      onChannelReference,
      codeSource: roomId && messageId ? { roomId, messageId } : undefined,
      onOpenCode,
      fences,
    });
    const slot: Slot = { options: renderer.options };
    // Inline runs outside any block (raw HTML at the top) become paragraphs.
    return new Parser({ styles: MARKERS, renderer }).parse(tokens).map((node, index) =>
      React.isValidElement(node) && BLOCKS.has(node.type)
        ? node
        : <Paragraph key={`inline-${index}`} parts={[node]} {...slot} />,
    );
  }, [tokens, fences, textStyle, document, boldCodespans, select, taskLine, handles, viewer, onLink, onMention, channelIndex, onChannelReference, roomId, messageId, onOpenCode]);

  const hosted = Boolean(leadingInline) && blocks.length > 0 && INLINE_HOSTS.has(blocks[0]!.type);
  return (
    <YStack width="100%" minWidth={0} testID={testID}>
      {leadingInline && !hosted ? (
        <ProseRun userSelect={select} marginBottom="2" body={textStyle}>
          {leadingInline}
        </ProseRun>
      ) : null}
      {/* Blocks sit 8 apart; full-page attachments read at 16. */}
      {blocks.map((block, index) =>
        React.cloneElement(block as React.ReactElement<Partial<Slot>>, {
          first: index === 0,
          last: index === blocks.length - 1,
          lead: hosted && index === 0 ? leadingInline : undefined,
        }),
      )}
    </YStack>
  );
}, monoMarkdownPropsAreEqual);
