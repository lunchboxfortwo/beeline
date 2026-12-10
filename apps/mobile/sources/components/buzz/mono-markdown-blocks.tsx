import React, { useMemo } from 'react';
import type { StyleProp, TextStyle } from 'react-native';
import { XStack, YStack } from 'tamagui';
import { Check } from 'lucide-react-native';
import { Glyph, Indent, ProseRun, T } from '@/ui/grammar';
import { CodeBlock } from '@/components/buzz/CodeBlock';
import { fencePreview } from '@/buzz/code-fence';
import type {
  ChannelReferenceIndex,
  ChannelReferenceTarget,
} from '@/buzz/channel-reference';

/**
 * Column flex weights for a pipe table: each column's longest cell, clamped
 * so one huge column cannot squeeze the rest into slivers. Every row uses the
 * same weights, so column boundaries align while each cell wraps.
 */
const TABLE_MIN_COLUMN_WEIGHT = 3;
const TABLE_MAX_COLUMN_WEIGHT = 48;

function tableColumnWeights(rows: string[][]): number[] {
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

export type Level = 1 | 2 | 3 | 4 | 5 | 6;

/** What one message's render needs from its props. */
export type RenderOptions = {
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
export type Slot = { first?: boolean; last?: boolean; lead?: React.ReactNode; options: RenderOptions };

export function Paragraph({ parts, ...slot }: Slot & { parts: React.ReactNode[] }) {
  return (
    <ProseRun userSelect={slot.options.select} marginBottom={slot.last ? 0 : slot.options.document ? '4' : '2'} body={slot.options.base}>
      {slot.lead}
      {parts}
    </ProseRun>
  );
}

export function Heading({ parts, depth, ...slot }: Slot & { parts: React.ReactNode[]; depth: number }) {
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
  const flushProse = (trimStart: boolean, trimEnd: boolean) => {
    // Trim blank-line spacer paragraphs only where prose meets a nested block,
    // preserving intentional trailing blank lines and interior blank lines.
    let start = 0;
    let end = proseRun.length;
    if (trimStart) while (start < end && isEmptyParagraph(proseRun[start])) start += 1;
    if (trimEnd) while (end > start && isEmptyParagraph(proseRun[end - 1])) end -= 1;
    if (start < end) {
      const merged = proseParts(proseRun.slice(start, end), '\n');
      if (merged.length) groups.push({ kind: 'prose', parts: merged });
    }
    proseRun = [];
  };
  for (const part of parts) {
    if (part === null || part === undefined || part === false) continue;
    if (isNonParagraphBlock(part)) {
      flushProse(groups.length > 0, true);
      groups.push({ kind: 'block', node: part });
    } else {
      proseRun.push(part);
    }
  }
  flushProse(groups.length > 0, false);
  return groups;
}

export function Quote({ parts, ...slot }: Slot & { parts: React.ReactNode[] }) {
  const { document, select, base } = slot.options;
  if (!parts.some(isNonParagraphBlock)) {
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
        <ProseRun userSelect={select} body={base} marks={['quiet']}>
          {slot.lead}
          {proseParts(parts, '\n')}
        </ProseRun>
      </YStack>
    );
  }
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

export function TaskMark(_: { checked: boolean }) {
  return null;
}

export function ListItem(_: { parts: React.ReactNode[] }) {
  return null;
}

export type ListProps = { ordered: boolean; start: number; items: React.ReactElement<{ parts: React.ReactNode[] }>[] };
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

export function List({ ordered, start, items, ...slot }: Slot & ListProps) {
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

export function Code({ code, language, index, ...slot }: Slot & { code: string; language: string | null; index: number }) {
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

export function Rule(slot: Slot) {
  return <YStack height={1} backgroundColor="stroke" marginTop="1" marginBottom={slot.last ? 0 : slot.options.document ? '4' : '2'} />;
}

/**
 * A pipe table is machine output, so it keeps the fenced block's vocabulary —
 * the 2px left rule, the mono body — as an aligned wrapping grid. No
 * horizontal scroll: a table fits the tile or its cells wrap.
 */
export function Table({ header, rows, ...slot }: Slot & { header: React.ReactNode[][]; rows: React.ReactNode[][][] }) {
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

export const BLOCKS = new Set<unknown>([Paragraph, Heading, Quote, List, Code, Rule, Table]);

/** Block kinds whose first line is a `Text` that can host the speaker handle. */
export const INLINE_HOSTS = new Set<unknown>([Paragraph, Heading, List]);
