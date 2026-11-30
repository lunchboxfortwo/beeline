import React, { useMemo, useState } from 'react';
import { useWindowDimensions } from 'react-native';
import { ScrollView, XStack, YStack } from 'tamagui';
import { Check, Copy as CopyIcon, Maximize2 } from 'lucide-react-native';
import {
  Btn,
  CodeLineSlot,
  Glyph,
  HEIGHT,
  T,
  codeSlotColumns,
  useCodeLineHeight,
  useTextSize,
} from '@/ui/grammar';
import { tokenizeCode, type HighlightToken, type TokenizedLine } from '@/buzz/syntax-highlight';
import {
  MAX_HIGHLIGHTED_CODE_CHARS,
  wrapMonospaceSpans,
  type CodeArgumentRow,
  type IntralineSegment,
  type SheetCodeBlock,
  type SheetDiffFile,
  type SheetDiffLine,
  type StyledCodeSpan,
} from '@/buzz/code-viewer-model';
import { LedgerDisclosure } from './LedgerDisclosure';

function tokenizedToSpans(
  tokens: TokenizedLine | undefined,
  fallback: string,
): Array<StyledCodeSpan<HighlightToken>> {
  if (!tokens || tokens.length === 0) {
    return [{ text: fallback || ' ', meta: 'plain' }];
  }
  return tokens.map((span) => ({ text: span.text, meta: span.token }));
}

function intralineToSpans(
  segments: readonly IntralineSegment[] | undefined,
  fallback: string,
): Array<StyledCodeSpan<boolean>> {
  if (!segments || segments.length === 0) {
    return [{ text: fallback || ' ', meta: false }];
  }
  return segments.map((segment) => ({ text: segment.text, meta: segment.changed }));
}

function TwoInksSpan({ token, text }: { token: HighlightToken; text: string }) {
  return (
    <T
      v="code"
      color={
        token === 'structure'
          ? 'syntaxStructure'
          : token === 'name'
            ? 'syntaxName'
            : token === 'value'
              ? 'syntaxValue'
              : 'ink'
      }
    >
      {text}
    </T>
  );
}

function renderTokenizedContent(tokens: TokenizedLine | undefined, fallback: string) {
  if (!tokens) return fallback || ' ';
  if (tokens.length === 0) return ' ';
  return tokens.map((span, index) => (
    <TwoInksSpan key={index} token={span.token} text={span.text} />
  ));
}

function renderIntralineContent(
  kind: 'add' | 'del',
  segments: readonly IntralineSegment[] | undefined,
  fallback: string,
) {
  if (!segments || segments.length === 0) return fallback || ' ';
  if (segments.length === 1 && !segments[0]!.changed) {
    return segments[0]!.text || ' ';
  }
  return segments.map((segment, index) =>
    segment.changed ? (
      <T
        key={index}
        v="code"
        color={kind === 'add' ? 'diffAddedInk' : 'diffRemovedInk'}
        backgroundColor={kind === 'add' ? 'diffAddedIntra' : 'diffRemovedIntra'}
      >
        {segment.text}
      </T>
    ) : (
      <React.Fragment key={index}>{segment.text}</React.Fragment>
    ),
  );
}

function codeGutterWidth(maxLine: number): number {
  const digits = String(Math.max(1, maxLine)).length;
  if (digits <= 3) return 38;
  if (digits === 4) return 46;
  return 54;
}

function diffLineNumberWidth(maxLine: number): number {
  const digits = String(Math.max(1, maxLine)).length;
  if (digits <= 3) return 30;
  if (digits === 4) return 36;
  return 44;
}

/** Compact header for code-read and diff sheets: filename, diff stat, quiet mono subtitle, Copy + Expand. */
export function CodeSheetHeader({
  filename,
  subtitle,
  addedCount,
  removedCount,
  copied,
  copyLabel,
  canCopy,
  desktop = false,
  onCopy,
  onExpand,
}: {
  filename: string;
  subtitle?: string;
  addedCount?: number;
  removedCount?: number;
  copied: boolean;
  copyLabel: string;
  canCopy: boolean;
  desktop?: boolean;
  onCopy: () => void;
  onExpand: () => void;
}) {
  const showDiffStat =
    typeof addedCount === 'number' &&
    typeof removedCount === 'number' &&
    (addedCount > 0 || removedCount > 0);
  return (
    <XStack
      alignItems="center"
      justifyContent="space-between"
      gap="2"
      paddingLeft="4"
      paddingRight="2"
      paddingTop={desktop ? '3' : '0.5'}
      paddingBottom="2"
      testID="tool-code-header"
    >
      <YStack flex={1} minWidth={0} gap="0.5">
        <XStack alignItems="baseline" gap="2" minWidth={0}>
          <T v="heading" numberOfLines={1} flexShrink={1} testID="tool-code-filename">
            {filename}
          </T>
          {showDiffStat ? (
            <XStack gap="1" flexShrink={0} testID="tool-diff-stat">
              <T v="code" color="added">{`+${addedCount}`}</T>
              <T v="code" color="removed">{`−${removedCount}`}</T>
            </XStack>
          ) : null}
        </XStack>
        {subtitle ? (
          <T v="code" color="secondary" numberOfLines={1} testID="tool-code-subtitle">
            {subtitle}
          </T>
        ) : null}
      </YStack>
      <XStack alignItems="center" flexShrink={0}>
        {canCopy ? (
          <Btn
            kind="icon"
            label={copied ? 'Copied' : copyLabel}
            onPress={onCopy}
            testID="tool-output-copy"
          >
            <Glyph icon={copied ? Check : CopyIcon} size={18} accent={copied} />
          </Btn>
        ) : null}
        <Btn
          kind="icon"
          label="Open full-screen reader"
          onPress={onExpand}
          testID="tool-output-expand"
        >
          <Glyph icon={Maximize2} size={18} />
        </Btn>
      </XStack>
    </XStack>
  );
}

/** Edge-to-edge code well with tabular line-number gutter, Two Inks highlighting, and Wrap/Scroll modes. */
export function ToolCodeWell({
  block,
  wrap = true,
  topBorder = true,
  focusRange,
  testID = 'tool-output-code',
}: {
  block: SheetCodeBlock;
  wrap?: boolean;
  topBorder?: boolean;
  focusRange?: { start: number; end: number };
  testID?: string;
}) {
  const lineHeight = useCodeLineHeight();
  const textSize = useTextSize();
  const { width: windowWidth, fontScale = 1 } = useWindowDimensions();
  const [wellWidth, setWellWidth] = useState(0);
  const isNative = typeof document === 'undefined';
  const maxLine = block.lines.at(-1)?.line ?? 1;
  const gutterWidth = codeGutterWidth(maxLine);
  const slotWidth = Math.max(160, (wellWidth > 0 ? wellWidth : windowWidth) - gutterWidth);

  const tokenizedLines = useMemo(() => {
    const joined = block.lines.map((l) => l.content).join('\n');
    if (!joined || joined.length > MAX_HIGHLIGHTED_CODE_CHARS) return null;
    return tokenizeCode(joined, block.language);
  }, [block.lines, block.language]);

  const isFocused = (lineNum: number) =>
    Boolean(focusRange && lineNum >= focusRange.start && lineNum <= focusRange.end);

  if (!wrap) {
    return (
      <YStack
        width="100%"
        backgroundColor="codeWell"
        borderTopWidth={topBorder ? 1 : 0}
        borderBottomWidth={1}
        borderColor="stroke"
        paddingVertical="1"
        testID={testID}
      >
        <XStack width="100%" alignItems="stretch">
          <YStack
            width={gutterWidth}
            flexShrink={0}
            backgroundColor="codeGutter"
            borderRightWidth={1}
            borderRightColor="stroke"
            testID="code-well-gutter"
          >
            {block.lines.map((line, index) => {
              const focus = isFocused(line.line);
              return (
                <YStack
                  key={`${line.line}-${index}`}
                  height={lineHeight}
                  paddingHorizontal="1"
                  alignItems="flex-end"
                  justifyContent="center"
                  borderLeftWidth={focus ? 2 : 0}
                  borderLeftColor={focus ? 'codeFocusBar' : 'transparent'}
                >
                  <T
                    v="code"
                    color={focus ? 'secondary' : 'codeGutterInk'}
                    textAlign="right"
                    fontVariant={['tabular-nums']}
                    userSelect="none"
                    numberOfLines={1}
                  >
                    {String(line.line)}
                  </T>
                </YStack>
              );
            })}
          </YStack>
          <ScrollView
            horizontal
            flex={1}
            minWidth={0}
            nestedScrollEnabled
            testID="code-well-scroll-x"
          >
            <YStack flexGrow={1}>
              {block.lines.map((line, index) => (
                <XStack key={`${line.line}-${index}`} height={lineHeight} alignItems="center">
                  <CodeLineSlot indent={line.indent} wrap={false}>
                    <T v="code" color="ink" userSelect="text" numberOfLines={1}>
                      {renderTokenizedContent(tokenizedLines?.[index], line.content)}
                    </T>
                  </CodeLineSlot>
                </XStack>
              ))}
            </YStack>
          </ScrollView>
        </XStack>
      </YStack>
    );
  }

  return (
    <YStack
      width="100%"
      backgroundColor="codeWell"
      borderTopWidth={topBorder ? 1 : 0}
      borderBottomWidth={1}
      borderColor="stroke"
      paddingVertical="1"
      onLayout={
        isNative
          ? (event) => {
              const next = Math.round(event.nativeEvent.layout.width);
              if (next > 0 && next !== wellWidth) setWellWidth(next);
            }
          : undefined
      }
      testID={testID}
    >
      {block.lines.map((line, index) => {
        const focus = isFocused(line.line);
        const lineTokens = tokenizedLines?.[index];
        return (
          <XStack
            key={`${line.line}-${index}`}
            width="100%"
            alignItems="stretch"
            backgroundColor={focus ? 'codeFocusWash' : 'transparent'}
          >
            <YStack
              width={gutterWidth}
              flexShrink={0}
              backgroundColor="codeGutter"
              borderRightWidth={1}
              borderRightColor="stroke"
              borderLeftWidth={focus ? 2 : 0}
              borderLeftColor={focus ? 'codeFocusBar' : 'transparent'}
              paddingHorizontal="1"
              alignItems="flex-end"
              justifyContent="flex-start"
            >
              <T
                v="code"
                color={focus ? 'secondary' : 'codeGutterInk'}
                textAlign="right"
                fontVariant={['tabular-nums']}
                userSelect="none"
                numberOfLines={1}
              >
                {String(line.line)}
              </T>
            </YStack>
            <CodeLineSlot
              indent={line.indent}
              wrap
              fontScale={fontScale}
              wrappedRows={
                isNative
                  ? wrapMonospaceSpans(
                      tokenizedToSpans(lineTokens, line.content),
                      codeSlotColumns(slotWidth, line.indent, textSize, fontScale),
                    ).map((rowSpans, rIdx) => (
                      <T key={rIdx} v="code" color="ink" userSelect="text">
                        {renderTokenizedContent(
                          rowSpans.map((span) => ({ token: span.meta, text: span.text })),
                          '',
                        )}
                      </T>
                    ))
                  : undefined
              }
            >
              {isNative ? null : (
                <T v="code" color="ink" userSelect="text">
                  {renderTokenizedContent(lineTokens, line.content)}
                </T>
              )}
            </CodeLineSlot>
          </XStack>
        );
      })}
    </YStack>
  );
}

type DiffSection = {
  hunk?: SheetDiffLine;
  rows: SheetDiffLine[];
};

function groupDiffHunks(lines: readonly SheetDiffLine[]): DiffSection[] {
  const sections: DiffSection[] = [];
  let current: DiffSection | null = null;
  for (const line of lines) {
    if (line.kind === 'hunk') {
      current = { hunk: line, rows: [] };
      sections.push(current);
    } else {
      if (!current) {
        current = { rows: [] };
        sections.push(current);
      }
      current.rows.push(line);
    }
  }
  return sections;
}

function DiffFileSection({
  file,
  wrap,
  showHeader,
}: {
  file: SheetDiffFile;
  wrap: boolean;
  showHeader: boolean;
}) {
  const lineHeight = useCodeLineHeight();
  const textSize = useTextSize();
  const { width: windowWidth, fontScale = 1 } = useWindowDimensions();
  const [sectionWidth, setSectionWidth] = useState(0);
  const isNative = typeof document === 'undefined';
  const maxLine = useMemo(() => {
    let max = 1;
    for (const line of file.lines) {
      if (line.oldLine && line.oldLine > max) max = line.oldLine;
      if (line.newLine && line.newLine > max) max = line.newLine;
    }
    return max;
  }, [file.lines]);
  const lnWidth = diffLineNumberWidth(maxLine);
  const diffGutterWidth = lnWidth * 2 + 18 + 2;
  const slotWidth = Math.max(160, (sectionWidth > 0 ? sectionWidth : windowWidth) - diffGutterWidth);
  const sections = useMemo(() => groupDiffHunks(file.lines), [file.lines]);

  // Tokenize context lines for Two Inks highlighting, bounded to MAX_HIGHLIGHTED_CODE_CHARS.
  const contextTokens = useMemo(() => {
    const map = new Map<SheetDiffLine, TokenizedLine>();
    let chars = 0;
    const contextRows: SheetDiffLine[] = [];
    for (const line of file.lines) {
      if (line.kind === 'context' && line.content) {
        chars += line.content.length + 1;
        if (chars > MAX_HIGHLIGHTED_CODE_CHARS) return map;
        contextRows.push(line);
      }
    }
    if (contextRows.length === 0) return map;
    const tokenized = tokenizeCode(
      contextRows.map((row) => row.content ?? '').join('\n'),
      file.language,
    );
    contextRows.forEach((row, idx) => {
      if (tokenized[idx]) map.set(row, tokenized[idx]!);
    });
    return map;
  }, [file.lines, file.language]);

  return (
    <YStack
      width="100%"
      onLayout={
        isNative
          ? (event) => {
              const next = Math.round(event.nativeEvent.layout.width);
              if (next > 0 && next !== sectionWidth) setSectionWidth(next);
            }
          : undefined
      }
    >
      {showHeader ? (
        <XStack
          alignItems="center"
          justifyContent="space-between"
          gap="2"
          paddingHorizontal="3"
          paddingVertical="1"
          backgroundColor="highlight"
          borderBottomWidth={1}
          borderColor="stroke"
        >
          <XStack alignItems="center" gap="2" flex={1} minWidth={0}>
            {file.status ? (
              <T v="metaStrong" color="ink" flexShrink={0}>
                {file.status}
              </T>
            ) : null}
            <T v="code" color="secondary" flex={1} minWidth={0} numberOfLines={1}>
              {file.path}
            </T>
          </XStack>
          <XStack alignItems="center" gap="1" flexShrink={0}>
            <T v="code" color="added">{`+${file.addedCount}`}</T>
            <T v="code" color="removed">{`−${file.removedCount}`}</T>
            {file.truncated ? <T v="code" color="secondary">partial</T> : null}
          </XStack>
        </XStack>
      ) : null}

      {sections.map((section, sectionIndex) => (
        <YStack key={sectionIndex} width="100%">
          {section.hunk ? (
            <XStack
              alignItems="center"
              justifyContent="space-between"
              gap="2"
              paddingHorizontal="3"
              paddingVertical="1"
              backgroundColor="highlight"
              borderTopWidth={sectionIndex > 0 ? 1 : 0}
              borderBottomWidth={1}
              borderColor="stroke"
              testID={`diff-hunk-${sectionIndex}`}
            >
              <T v="code" color="secondary" flexShrink={0}>
                {section.hunk.hunkRange ?? section.hunk.text}
              </T>
              {section.hunk.hunkContext ? (
                <T v="code" color="secondary" numberOfLines={1} flexShrink={1}>
                  {section.hunk.hunkContext}
                </T>
              ) : null}
            </XStack>
          ) : null}

          {wrap ? (
            section.rows.map((row, rowIndex) => (
              <XStack
                key={rowIndex}
                width="100%"
                alignItems="stretch"
                backgroundColor={
                  row.kind === 'add'
                    ? 'diffAddedWash'
                    : row.kind === 'del'
                      ? 'diffRemovedWash'
                      : 'transparent'
                }
                borderLeftWidth={2}
                borderLeftColor={
                  row.kind === 'add'
                    ? 'added'
                    : row.kind === 'del'
                      ? 'removed'
                      : 'transparent'
                }
              >
                <YStack
                  width={lnWidth}
                  flexShrink={0}
                  backgroundColor={
                    row.kind === 'add'
                      ? 'diffAddedGutter'
                      : row.kind === 'del'
                        ? 'diffRemovedGutter'
                        : 'codeGutter'
                  }
                  paddingHorizontal="0.5"
                  alignItems="flex-end"
                >
                  <T
                    v="code"
                    color={
                      row.kind === 'add'
                        ? 'diffAddedInk'
                        : row.kind === 'del'
                          ? 'diffRemovedInk'
                          : 'codeGutterInk'
                    }
                    textAlign="right"
                    fontVariant={['tabular-nums']}
                    userSelect="none"
                    numberOfLines={1}
                  >
                    {row.oldLine !== undefined ? String(row.oldLine) : ''}
                  </T>
                </YStack>
                <YStack
                  width={lnWidth}
                  flexShrink={0}
                  backgroundColor={
                    row.kind === 'add'
                      ? 'diffAddedGutter'
                      : row.kind === 'del'
                        ? 'diffRemovedGutter'
                        : 'codeGutter'
                  }
                  paddingHorizontal="0.5"
                  alignItems="flex-end"
                >
                  <T
                    v="code"
                    color={
                      row.kind === 'add'
                        ? 'diffAddedInk'
                        : row.kind === 'del'
                          ? 'diffRemovedInk'
                          : 'codeGutterInk'
                    }
                    textAlign="right"
                    fontVariant={['tabular-nums']}
                    userSelect="none"
                    numberOfLines={1}
                  >
                    {row.newLine !== undefined ? String(row.newLine) : ''}
                  </T>
                </YStack>
                <YStack
                  width={18}
                  flexShrink={0}
                  backgroundColor={
                    row.kind === 'add'
                      ? 'diffAddedGutter'
                      : row.kind === 'del'
                        ? 'diffRemovedGutter'
                        : 'codeGutter'
                  }
                  borderRightWidth={1}
                  borderRightColor="stroke"
                  alignItems="center"
                >
                  <T
                    v="code"
                    color={
                      row.kind === 'add'
                        ? 'diffAddedInk'
                        : row.kind === 'del'
                          ? 'diffRemovedInk'
                          : 'secondary'
                    }
                    userSelect="none"
                    numberOfLines={1}
                  >
                    {row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ' '}
                  </T>
                </YStack>
                <CodeLineSlot
                  indent={row.indent ?? 0}
                  wrap
                  fontScale={fontScale}
                  wrappedRows={
                    isNative
                      ? row.kind === 'add' || row.kind === 'del'
                        ? wrapMonospaceSpans(
                            intralineToSpans(row.intraline, row.content ?? ''),
                            codeSlotColumns(slotWidth, row.indent ?? 0, textSize, fontScale),
                          ).map((rowSpans, rIdx) => (
                            <T
                              key={rIdx}
                              v="code"
                              color={row.kind === 'add' ? 'diffAddedInk' : 'diffRemovedInk'}
                              userSelect="text"
                            >
                              {renderIntralineContent(
                                row.kind as 'add' | 'del',
                                rowSpans.map((span) => ({ text: span.text, changed: span.meta })),
                                '',
                              )}
                            </T>
                          ))
                        : wrapMonospaceSpans(
                            tokenizedToSpans(contextTokens.get(row), row.content ?? ''),
                            codeSlotColumns(slotWidth, row.indent ?? 0, textSize, fontScale),
                          ).map((rowSpans, rIdx) => (
                            <T key={rIdx} v="code" color="ink" userSelect="text">
                              {renderTokenizedContent(
                                rowSpans.map((span) => ({ token: span.meta, text: span.text })),
                                '',
                              )}
                            </T>
                          ))
                      : undefined
                  }
                >
                  {isNative ? null : (
                    <T
                      v="code"
                      color={
                        row.kind === 'add'
                          ? 'diffAddedInk'
                          : row.kind === 'del'
                            ? 'diffRemovedInk'
                            : 'ink'
                      }
                      userSelect="text"
                    >
                      {row.kind === 'add' || row.kind === 'del'
                        ? renderIntralineContent(row.kind, row.intraline, row.content ?? '')
                        : renderTokenizedContent(contextTokens.get(row), row.content ?? '')}
                    </T>
                  )}
                </CodeLineSlot>
              </XStack>
            ))
          ) : (
            <XStack width="100%" alignItems="stretch">
              <YStack flexShrink={0} borderRightWidth={1} borderRightColor="stroke" testID="diff-well-gutter">
                {section.rows.map((row, rowIndex) => (
                  <XStack
                    key={rowIndex}
                    height={lineHeight}
                    alignItems="center"
                    borderLeftWidth={2}
                    borderLeftColor={
                      row.kind === 'add'
                        ? 'added'
                        : row.kind === 'del'
                          ? 'removed'
                          : 'transparent'
                    }
                    backgroundColor={
                      row.kind === 'add'
                        ? 'diffAddedGutter'
                        : row.kind === 'del'
                          ? 'diffRemovedGutter'
                          : 'codeGutter'
                    }
                  >
                    <YStack width={lnWidth} paddingHorizontal="0.5" alignItems="flex-end">
                      <T
                        v="code"
                        color={
                          row.kind === 'add'
                            ? 'diffAddedInk'
                            : row.kind === 'del'
                              ? 'diffRemovedInk'
                              : 'codeGutterInk'
                        }
                        textAlign="right"
                        fontVariant={['tabular-nums']}
                        userSelect="none"
                        numberOfLines={1}
                      >
                        {row.oldLine !== undefined ? String(row.oldLine) : ''}
                      </T>
                    </YStack>
                    <YStack width={lnWidth} paddingHorizontal="0.5" alignItems="flex-end">
                      <T
                        v="code"
                        color={
                          row.kind === 'add'
                            ? 'diffAddedInk'
                            : row.kind === 'del'
                              ? 'diffRemovedInk'
                              : 'codeGutterInk'
                        }
                        textAlign="right"
                        fontVariant={['tabular-nums']}
                        userSelect="none"
                        numberOfLines={1}
                      >
                        {row.newLine !== undefined ? String(row.newLine) : ''}
                      </T>
                    </YStack>
                    <YStack width={18} alignItems="center">
                      <T
                        v="code"
                        color={
                          row.kind === 'add'
                            ? 'diffAddedInk'
                            : row.kind === 'del'
                              ? 'diffRemovedInk'
                              : 'secondary'
                        }
                        userSelect="none"
                        numberOfLines={1}
                      >
                        {row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ' '}
                      </T>
                    </YStack>
                  </XStack>
                ))}
              </YStack>
              <ScrollView
                horizontal
                flex={1}
                minWidth={0}
                nestedScrollEnabled
                testID="diff-well-scroll-x"
              >
                <YStack flexGrow={1}>
                  {section.rows.map((row, rowIndex) => (
                    <XStack
                      key={rowIndex}
                      height={lineHeight}
                      alignItems="center"
                      backgroundColor={
                        row.kind === 'add'
                          ? 'diffAddedWash'
                          : row.kind === 'del'
                            ? 'diffRemovedWash'
                            : 'transparent'
                      }
                    >
                      <CodeLineSlot indent={row.indent ?? 0} wrap={false}>
                        <T
                          v="code"
                          color={
                            row.kind === 'add'
                              ? 'diffAddedInk'
                              : row.kind === 'del'
                                ? 'diffRemovedInk'
                                : 'ink'
                          }
                          userSelect="text"
                          numberOfLines={1}
                        >
                          {row.kind === 'add' || row.kind === 'del'
                            ? renderIntralineContent(row.kind, row.intraline, row.content ?? '')
                            : renderTokenizedContent(contextTokens.get(row), row.content ?? '')}
                        </T>
                      </CodeLineSlot>
                    </XStack>
                  ))}
                </YStack>
              </ScrollView>
            </XStack>
          )}
        </YStack>
      ))}
    </YStack>
  );
}

/** Option A tuned red & green unified diff well with dual old/new line numbers and intraline highlights. */
export function ToolDiffWell({
  files,
  wrap = true,
  topBorder = true,
  showFileHeaders = false,
  testID = 'tool-output-diff',
}: {
  files: readonly SheetDiffFile[];
  wrap?: boolean;
  topBorder?: boolean;
  showFileHeaders?: boolean;
  testID?: string;
}) {
  return (
    <YStack
      width="100%"
      backgroundColor="codeWell"
      borderTopWidth={topBorder ? 1 : 0}
      borderBottomWidth={1}
      borderColor="stroke"
      paddingBottom="1"
      testID={testID}
    >
      {files.map((file, index) => (
        <DiffFileSection
          key={`${file.path}-${index}`}
          file={file}
          wrap={wrap}
          showHeader={showFileHeaders || files.length > 1}
        />
      ))}
    </YStack>
  );
}

/** Subtle range-status bar under scrollable code wells so scroll boundaries stay crisp. */
export function CodeRangeBar({
  startLine,
  endLine,
  lineCount,
  truncated,
}: {
  startLine?: number;
  endLine?: number;
  lineCount: number;
  truncated?: boolean;
}) {
  if (lineCount <= 16) return null;
  const leftLabel =
    startLine && endLine
      ? `Lines ${startLine}–${endLine}`
      : `${lineCount} lines`;
  const rightLabel = truncated ? 'Bounded excerpt' : `${lineCount} lines`;
  return (
    <XStack
      justifyContent="space-between"
      alignItems="center"
      paddingHorizontal="4"
      paddingVertical="1"
      backgroundColor="codeGutter"
      borderBottomWidth={1}
      borderColor="stroke"
      testID="tool-code-range-bar"
    >
      <T v="code" color="secondary">{leftLabel}</T>
      <T v="code" color="secondary">{rightLabel}</T>
    </XStack>
  );
}

/** Collapsible Arguments key-value panel for file-read sheets (long file paths stacked cleanly). */
export function CodeArgumentsPanel({
  rows,
  command,
}: {
  rows: readonly CodeArgumentRow[];
  command?: string;
}) {
  return (
    <YStack
      paddingHorizontal="4"
      paddingVertical="2"
      backgroundColor="codeGutter"
      borderBottomWidth={1}
      borderColor="stroke"
      gap="2"
      testID="tool-output-raw-panel"
    >
      {command ? (
        <YStack gap="0.5" testID="tool-output-command">
          <T v="meta" color="secondary">Command</T>
          <T v="code" color="ink" userSelect="text">{command}</T>
        </YStack>
      ) : null}
      {rows.map((row, index) =>
        row.stacked ? (
          <YStack key={`${row.key}-${index}`} gap="0.5">
            <T v="meta" color="secondary">{row.key}</T>
            <T v="code" color="ink" userSelect="text">{row.value}</T>
          </YStack>
        ) : (
          <XStack
            key={`${row.key}-${index}`}
            justifyContent="space-between"
            alignItems="baseline"
            gap="3"
          >
            <T v="meta" color="secondary" flexShrink={0}>{row.key}</T>
            <T
              v={row.mono ? 'code' : 'metaStrong'}
              color="ink"
              textAlign="right"
              flex={1}
              minWidth={0}
              userSelect="text"
            >
              {row.value}
            </T>
          </XStack>
        ),
      )}
    </YStack>
  );
}

/** Compact code/diff sheet footer: Arguments / Raw patch disclosure left, mono inscription right. */
export function CodeSheetFooter({
  rawLabel,
  hasDisclosure,
  expanded,
  onToggleDisclosure,
  inscription,
}: {
  rawLabel: string;
  hasDisclosure: boolean;
  expanded: boolean;
  onToggleDisclosure: () => void;
  inscription: string;
}) {
  return (
    <XStack
      justifyContent="space-between"
      alignItems="center"
      minHeight={HEIGHT.control}
      paddingHorizontal="4"
      paddingVertical="1"
      gap="2"
      testID="tool-output-footer"
    >
      {hasDisclosure ? (
        <LedgerDisclosure
          expanded={expanded}
          onPress={onToggleDisclosure}
          accessibilityLabel={`${rawLabel}, expandable`}
          accessibilityState={{ expanded }}
          rowTestID="tool-output-raw-toggle"
        >
          {rawLabel}
        </LedgerDisclosure>
      ) : (
        <YStack />
      )}
      <T v="code" color="secondary" flexShrink={0} testID="tool-output-inscription">
        {inscription}
      </T>
    </XStack>
  );
}
