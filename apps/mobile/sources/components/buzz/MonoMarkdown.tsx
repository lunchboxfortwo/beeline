import { useMarkdownBody } from '@/buzz/markdown-body-cache';
import React, { useCallback, useMemo } from 'react';
import { Platform, type StyleProp, type TextStyle } from 'react-native';
import { XStack, YStack } from 'tamagui';
import Parser from 'react-native-marked/dist/module/lib/Parser';
import type { MarkedStyles, RendererInterface } from 'react-native-marked';
import { Glyph, Indent, ProseRun, T, typeStyle, useTextSize, type ProseMark } from '@/ui/grammar';
import { Check } from 'lucide-react-native';
import { CodeBlock } from '@/components/buzz/CodeBlock';
import { fencePreview } from '@/buzz/code-fence';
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

export { glossProse };

/**
 * Column flex weights for a pipe table: each column's longest cell, clamped
 * so one huge column cannot squeeze the rest into slivers. Every row uses the
 * same weights, so column boundaries align while each cell wraps.
 */
export const TABLE_MIN_COLUMN_WEIGHT = 3;
export const TABLE_MAX_COLUMN_WEIGHT = 48;

export function tableColumnWeights(rows: string[][]): number[] {
  const columnCount = rows.reduce((count, row) => Math.max(count, row.length), 1);
  return Array.from({ length: columnCount }, (_, column) => {
    let longest = 0;
    for (const row of rows) longest = Math.max(longest, (row[column] ?? '').length);
    return Math.min(TABLE_MAX_COLUMN_WEIGHT, Math.max(TABLE_MIN_COLUMN_WEIGHT, longest));
  });
}

function nodeText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  if (React.isValidElement<{ children?: React.ReactNode; label?: string }>(node)) {
    return node.props.label ?? nodeText(node.props.children);
  }
  return '';
}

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

type Level = 1 | 2 | 3 | 4 | 5 | 6;

/** What one message's render needs from its props. */
type RenderOptions = {
  base: StyleProp<TextStyle>;
  document: boolean;
  boldCodespans: boolean;
  select: 'none' | 'text';
  taskLine: number;
  handles: ReadonlySet<string>;
  viewerHandle?: string;
  onLink: (url: string) => void;
  onMention?: (handle: string) => void;
  channelIndex?: ChannelReferenceIndex;
  onChannelReference?: (target: ChannelReferenceTarget, text: string) => void;
  codeSource?: { roomId: string; messageId: string };
  onOpenCode?: (messageId: string) => void;
  fences: readonly ReturnType<typeof fencePreview>[];
};

/** Where a top-level block sits. Nested blocks keep the defaults. */
type Slot = { first?: boolean; last?: boolean; lead?: React.ReactNode; options: RenderOptions };

function Paragraph({ parts, ...slot }: Slot & { parts: React.ReactNode[] }) {
  return (
    <ProseRun userSelect={slot.options.select} marginBottom={slot.last ? 0 : slot.options.document ? '4' : '2'} body={slot.options.base}>
      {slot.lead}
      {parts}
    </ProseRun>
  );
}

function Heading({ parts, depth, ...slot }: Slot & { parts: React.ReactNode[]; depth: number }) {
  const { document, select, base } = slot.options;
  // A heading gets air rather than mass, in ink; a document heading takes its level's type style.
  const level = document ? (Math.min(6, Math.max(1, depth)) as Level) : undefined;
  return (
    <ProseRun
      userSelect={select}
      marginTop={document ? (slot.first ? 0 : '4') : '1'}
      marginBottom={document || !slot.last ? '2' : 0}
      body={base}
      marks={['strong']}
      level={level}
    >
      {slot.lead}
      {parts}
    </ProseRun>
  );
}

/** Paragraphs inside a quote or a loose list item read as one run of prose. */
function proseParts(parts: React.ReactNode[], separator: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  for (const part of parts) {
    if (React.isValidElement<{ parts: React.ReactNode[] }>(part) && part.type === Paragraph) {
      if (out.length) out.push(separator);
      out.push(...part.props.parts);
    } else {
      out.push(part);
    }
  }
  return out;
}

type BlockGroup =
  | { kind: 'prose'; parts: React.ReactNode[] }
  | { kind: 'block'; node: React.ReactElement<Partial<Slot>> };

function isNonParagraphBlock(node: React.ReactNode): node is React.ReactElement<Partial<Slot>> {
  return React.isValidElement(node) && BLOCKS.has(node.type) && node.type !== Paragraph;
}

function isEmptyParagraph(node: React.ReactNode): boolean {
  return (
    React.isValidElement<{ parts: React.ReactNode[] }>(node) &&
    node.type === Paragraph &&
    node.props.parts.length === 0
  );
}

/**
 * Splits a block container's children into ordered prose runs and non-Paragraph
 * blocks so block elements render as direct siblings instead of inside `Text`.
 */
function partitionBlocks(parts: React.ReactNode[]): BlockGroup[] {
  const groups: BlockGroup[] = [];
  let proseRun: React.ReactNode[] = [];
  const flushProse = () => {
    // Trim blank-line spacer paragraphs at block boundaries while preserving
    // interior blank quoted lines (e.g. `> first\n>\n> second`).
    let start = 0;
    let end = proseRun.length;
    while (start < end && isEmptyParagraph(proseRun[start])) start += 1;
    while (end > start && isEmptyParagraph(proseRun[end - 1])) end -= 1;
    if (start < end) {
      const merged = proseParts(proseRun.slice(start, end), '\n');
      if (merged.length) groups.push({ kind: 'prose', parts: merged });
    }
    proseRun = [];
  };
  for (const part of parts) {
    if (part === null || part === undefined || part === false) continue;
    if (isNonParagraphBlock(part)) {
      flushProse();
      groups.push({ kind: 'block', node: part });
    } else {
      proseRun.push(part);
    }
  }
  flushProse();
  return groups;
}

function Quote({ parts, ...slot }: Slot & { parts: React.ReactNode[] }) {
  const { document, select, base } = slot.options;
  const groups = partitionBlocks(parts);
  return (
    <YStack
      width="100%"
      minWidth={0}
      borderLeftWidth={2}
      borderLeftColor="stroke"
      paddingLeft="4"
      paddingVertical={document ? '2' : 0}
      marginBottom={slot.last ? 0 : document ? '4' : '2'}
    >
      {groups.map((group, index) => {
        const first = index === 0;
        const last = index === groups.length - 1;
        if (group.kind === 'prose') {
          return (
            <ProseRun
              key={`prose-${index}`}
              userSelect={select}
              body={base}
              marks={['quiet']}
              marginBottom={last ? 0 : document ? '4' : '2'}
            >
              {first ? slot.lead : null}
              {group.parts}
            </ProseRun>
          );
        }
        return React.cloneElement(group.node, {
          key: group.node.key ?? `block-${index}`,
          first,
          last,
        });
      })}
    </YStack>
  );
}

function TaskMark(_: { checked: boolean }) {
  return null;
}

function ListItem(_: { parts: React.ReactNode[] }) {
  return null;
}

type ListProps = { ordered: boolean; start: number; items: React.ReactElement<{ parts: React.ReactNode[] }>[] };
type FlatItem = { depth: number; number?: number; checked?: boolean; groups: BlockGroup[] };

/** Nested lists draw as one column of items, each indented by its depth. */
function flattenList({ ordered, start, items }: ListProps, depth: number, out: FlatItem[]): FlatItem[] {
  items.forEach((item, index) => {
    const nested: ListProps[] = [];
    let checked: boolean | undefined;
    const content = item.props.parts.filter((part) => {
      if (React.isValidElement<ListProps>(part) && part.type === List) {
        nested.push(part.props);
        return false;
      }
      if (React.isValidElement<{ checked: boolean }>(part) && part.type === TaskMark) {
        checked = part.props.checked;
        return false;
      }
      return true;
    });
    const groups = partitionBlocks(content);
    out.push({ depth, ...(ordered ? { number: start + index } : {}), ...(checked !== undefined ? { checked } : {}), groups });
    for (const list of nested) flattenList(list, depth + 1, out);
  });
  return out;
}

function List({ ordered, start, items, ...slot }: Slot & ListProps) {
  const flat = useMemo(() => flattenList({ ordered, start, items }, 0, []), [ordered, start, items]);
  const { document, select, base, taskLine } = slot.options;
  return (
    <YStack width="100%" minWidth={0} gap={document ? '2' : '1'} marginBottom={slot.last ? 0 : document ? '4' : '2'}>
      {flat.map((item, index) => {
        const marker = item.number !== undefined ? `${item.number}. ` : item.checked !== undefined ? '' : '· ';
        const hasBlock = item.groups.some((group) => group.kind === 'block');
        const lead = index === 0 ? slot.lead : null;
        return (
          <Indent key={index} depth={item.depth}>
            <XStack gap="2" alignItems="flex-start">
              {item.checked !== undefined ? (
                // A task item's box, drawn in the stroke token; done holds the check.
                <YStack height={taskLine} justifyContent="center">
                  <YStack borderWidth={1} borderColor="stroke" borderRadius="sm" testID={item.checked ? 'task-done' : 'task-open'}>
                    {item.checked ? <Glyph icon={Check} size={14} /> : <YStack width={14} height={14} />}
                  </YStack>
                </YStack>
              ) : null}
              {hasBlock ? (
                <>
                  {item.groups[0]?.kind !== 'prose' && (lead || marker) ? (
                    <ProseRun userSelect={select} body={base}>
                      {lead}
                      {marker ? <ProseRun marks={['quiet']}>{marker.trimEnd()}</ProseRun> : null}
                    </ProseRun>
                  ) : null}
                  <YStack flex={1} minWidth={0}>
                    {item.groups.map((group, groupIndex) => {
                      const first = groupIndex === 0;
                      const last = groupIndex === item.groups.length - 1;
                      if (group.kind === 'prose') {
                        return (
                          <ProseRun
                            key={`prose-${groupIndex}`}
                            userSelect={select}
                            body={base}
                            marginBottom={last ? 0 : document ? '4' : '2'}
                          >
                            {first ? lead : null}
                            {first ? <ProseRun marks={['quiet']}>{marker}</ProseRun> : null}
                            {group.parts}
                          </ProseRun>
                        );
                      }
                      return React.cloneElement(group.node, {
                        key: group.node.key ?? `block-${groupIndex}`,
                        first,
                        last,
                      });
                    })}
                  </YStack>
                </>
              ) : (
                <ProseRun userSelect={select} flex={1} body={base}>
                  {lead}
                  <ProseRun marks={['quiet']}>{marker}</ProseRun>
                  {item.groups[0]?.kind === 'prose' ? item.groups[0].parts : null}
                </ProseRun>
              )}
            </XStack>
          </Indent>
        );
      })}
    </YStack>
  );
}

function Code({ code, language, index, ...slot }: Slot & { code: string; language: string | null; index: number }) {
  const { codeSource, onOpenCode, fences } = slot.options;
  return (
    <YStack marginBottom={slot.last ? 0 : slot.options.document ? '4' : '2'}>
      <CodeBlock
        code={code}
        language={language}
        roomId={codeSource?.roomId}
        messageId={codeSource?.messageId}
        blockIndex={index}
        preview={fences[index] ?? fencePreview(code)}
        onOpen={onOpenCode}
      />
    </YStack>
  );
}

function Rule(slot: Slot) {
  return <YStack height={1} backgroundColor="stroke" marginTop="1" marginBottom={slot.last ? 0 : slot.options.document ? '4' : '2'} />;
}

/**
 * A pipe table is machine output, so it keeps the fenced block's vocabulary —
 * the 2px left rule, the mono body — as an aligned wrapping grid. No
 * horizontal scroll: a table fits the tile or its cells wrap.
 */
function Table({ header, rows, ...slot }: Slot & { header: React.ReactNode[][]; rows: React.ReactNode[][][] }) {
  const grid = [header, ...rows];
  const weights = useMemo(
    () => tableColumnWeights([header, ...rows].map((row) => row.map(nodeText))),
    [header, rows],
  );
  return (
    <YStack maxWidth="100%" paddingLeft="4" paddingVertical="1" borderLeftWidth={2} borderLeftColor="strongStroke" marginBottom={slot.last ? 0 : slot.options.document ? '4' : '2'}>
      <YStack width="100%" minWidth={0}>
        {grid.map((row, rowIndex) => (
          // A hairline between rows in the machine vocabulary; the header lifts to ink.
          <XStack
            key={rowIndex}
            alignItems="flex-start"
            columnGap="2"
            paddingVertical="1"
            borderBottomWidth={rowIndex === grid.length - 1 ? 0 : 1}
            borderBottomColor="stroke"
          >
            {Array.from({ length: weights.length }, (_, column) => (
              <YStack key={column} minWidth={0} flex={weights[column] ?? 1}>
                <T v="code" userSelect="text" color={rowIndex === 0 ? 'ink' : 'secondary'}>
                  {row[column] ?? null}
                </T>
              </YStack>
            ))}
          </XStack>
        ))}
      </YStack>
    </YStack>
  );
}

const BLOCKS = new Set<unknown>([Paragraph, Heading, Quote, List, Code, Rule, Table]);

/** Block kinds whose first line is a `Text` that can host the speaker handle. */
const INLINE_HOSTS = new Set<unknown>([Paragraph, Heading, List]);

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
