import React, { createContext } from 'react';
import { Platform } from 'react-native';

/**
 * Which part of a message one transcript list row draws. The list gives every
 * message a head row (its day caption, and its byline with the air above it)
 * followed by a body row, so a head that an older page makes redundant can go
 * without changing the body's height under the reader.
 */
export type TranscriptRowPart = 'whole' | 'head' | 'body';

/** The part a list cell asks its message renderer for. */
export const TranscriptCellPart = createContext<TranscriptRowPart>('whole');

/** The part a prose row's frame and line draw; set only around a split row. */
export const TranscriptRowPartContext = createContext<TranscriptRowPart>('whole');

const HEAD = '#head';

export function transcriptHeadId(rowId: string): string {
  return rowId + HEAD;
}

/** The message row a head row belongs to, or null for a message row. */
export function transcriptHeadOwner(listId: string): string | null {
  return listId.endsWith(HEAD) ? listId.slice(0, -HEAD.length) : null;
}

/**
 * Whether the list splits messages into head and body rows. The phone does;
 * desktop web keeps whole rows, where each row's hover toolbar sets its
 * minimum height and FlashList anchors older pages better on whole rows.
 */
export function transcriptSplitsRows(): boolean {
  return Platform?.OS !== 'web';
}

/** Each message as a head row followed by its body row, where rows split. */
export function transcriptListIds(rowIds: readonly string[]): string[] {
  return transcriptSplitsRows() ? rowIds.flatMap(id => [transcriptHeadId(id), id]) : [...rowIds];
}

/** The list index of a message's first row (its head, where rows split). */
export function transcriptListIndex(messageIndex: number): number {
  return transcriptSplitsRows() ? 2 * messageIndex : messageIndex;
}

/** The list index of a message's body row. */
export function transcriptBodyIndex(messageIndex: number): number {
  return transcriptSplitsRows() ? 2 * messageIndex + 1 : messageIndex;
}

type Props = Record<string, unknown>;
const splitting = new WeakMap<object, (props: Props) => boolean>();
const wrappers = new WeakSet<object>();

/**
 * Marks a message component whose rendering splits into a head and a body,
 * when `splits` accepts its props.
 */
export function splitsTranscriptRow<P>(type: object, splits: (props: P) => boolean = () => true): void {
  splitting.set(type, splits as (props: Props) => boolean);
}

/** Marks a component that only wraps a message, such as its swipe area. */
export function wrapsTranscriptRow(type: object): void {
  wrappers.add(type);
}

function splitsRendered(rendered: React.ReactNode): boolean {
  let node = rendered;
  while (React.isValidElement<Props>(node) && typeof node.type !== 'string' && wrappers.has(node.type)) {
    node = node.props.children as React.ReactNode;
  }
  if (!React.isValidElement<Props>(node) || typeof node.type === 'string') return false;
  return splitting.get(node.type)?.(node.props) ?? false;
}

/**
 * What one list row draws of a rendered message. A message drawn by a
 * splitting component draws its head in the head row and its body in the body
 * row; any other message draws whole in its body row and nothing in its head.
 */
export function transcriptRowPart(rendered: React.ReactNode, part: TranscriptRowPart): React.ReactNode {
  if (part === 'whole') return rendered;
  if (!splitsRendered(rendered)) return part === 'head' ? null : rendered;
  return React.createElement(TranscriptRowPartContext.Provider, { value: part }, rendered);
}
