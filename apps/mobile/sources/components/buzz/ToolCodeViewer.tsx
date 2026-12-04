import React, { useMemo, useState } from 'react';
import { useWindowDimensions } from 'react-native';
import { ScrollView, XStack, YStack } from 'tamagui';
import {
  CodeLineSlot,
  T,
  codeSlotColumns,
  useCodeLineHeight,
  useTextSize,
} from '@/ui/grammar';
import { tokenizeCode, type HighlightToken, type TokenizedLine } from '@/buzz/syntax-highlight';
import {
  MAX_HIGHLIGHTED_CODE_CHARS,
  diffActionVerb,
  wrapMonospaceSpans,
  type IntralineSegment,
  type SheetCodeBlock,
  type SheetDiffFile,
  type SheetDiffLine,
  type StyledCodeSpan,
} from '@/buzz/code-viewer-model';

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

/** Edge-to-edge code well with tabular line-number gutter, Two Inks highlighting, and Wrap/Scroll modes. */
export function ToolCodeWell({
  block,
  wrap = true,
  topBorder = true,
  inSheet = false,
  focusRange,
  testID = 'tool-output-code',
}: {
  block: SheetCodeBlock;
  wrap?: boolean;
  topBorder?: boolean;
  inSheet?: boolean;
  focusRange?: { start: number; end: number };
  testID?: string;
}) {
  const lineHeight = useCodeLineHeight();
  const textSize = useTextSize();
  const { width: windowWidth, fontScale = 1 } = useWindowDimensions();
  const [wellWidth, setWellWidth] = useState(0);
  const isNative = typeof document === 'undefined';
  const maxLine = block.lines.reduce((last, line) => line.line ?? last, 1);
  const gutterWidth = codeGutterWidth(maxLine);
  const slotWidth = Math.max(160, (wellWidth > 0 ? wellWidth : windowWidth) - gutterWidth);

  const tokenizedLines = useMemo(() => {
    const joined = block.lines.map(line => line.line === null ? '' : line.content).join('\n');
    if (!joined || joined.length > MAX_HIGHLIGHTED_CODE_CHARS) return null;
    return tokenizeCode(joined, block.language);
  }, [block.lines, block.language]);

  const isFocused = (lineNum: number | null) =>
    Boolean(lineNum !== null && focusRange && lineNum >= focusRange.start && lineNum <= focusRange.end);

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
                    {line.line === null ? null : String(line.line)}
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
                    <T v="code" color={line.line === null ? 'secondary' : 'ink'} userSelect="text" numberOfLines={1}>
                      {line.line === null ? line.content : renderTokenizedContent(tokenizedLines?.[index], line.content)}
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
      borderTopWidth={topBorder && !inSheet ? 1 : 0}
      borderBottomWidth={inSheet ? 0 : 1}
      borderRadius={inSheet ? 'lg' : undefined}
      overflow={inSheet ? 'hidden' : undefined}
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
        const omission = line.line === null;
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
                {omission ? null : String(line.line)}
              </T>
            </YStack>
            <CodeLineSlot
              indent={line.indent}
              wrap
              fontScale={fontScale}
              wrappedRows={
                isNative && !omission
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
              {!isNative || omission ? (
                <T v="code" color={omission ? 'secondary' : 'ink'} userSelect="text">
                  {omission ? line.content : renderTokenizedContent(lineTokens, line.content)}
                </T>
              ) : null}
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
  inSheet,
}: {
  file: SheetDiffFile;
  wrap: boolean;
  showHeader: boolean;
  inSheet: boolean;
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
          paddingHorizontal={inSheet ? undefined : '3'}
          paddingVertical="1"
          backgroundColor={inSheet ? undefined : 'highlight'}
          borderBottomWidth={inSheet ? 0 : 1}
          borderColor="stroke"
        >
          <XStack alignItems="center" gap="2" flex={1} minWidth={0}>
            {file.status || inSheet ? (
              <T v={inSheet ? 'meta' : 'metaStrong'} color={inSheet ? 'secondary' : 'ink'} flexShrink={0}>
                {inSheet ? diffActionVerb(file.status) : file.status}
              </T>
            ) : null}
            <T v="code" color="secondary" flex={1} minWidth={0} numberOfLines={1}>
              {file.path}
            </T>
          </XStack>
          <XStack alignItems="center" gap="1" flexShrink={0}>
            <T v="code" color="added">{`+${file.addedCount}`}</T>
            <T v="code" color="removed">{`−${file.removedCount}`}</T>
            {file.truncated ? <T v={inSheet ? 'meta' : 'code'} color="secondary">partial</T> : null}
          </XStack>
        </XStack>
      ) : null}

      <YStack backgroundColor={inSheet ? 'codeWell' : undefined} borderRadius={inSheet ? 'lg' : undefined}
        overflow={inSheet ? 'hidden' : undefined}>{sections.map((section, sectionIndex) => (
        <YStack key={sectionIndex} width="100%">
          {section.hunk ? (
            <XStack
              alignItems="center"
              justifyContent="space-between"
              gap="2"
              paddingHorizontal="3"
              paddingVertical="1"
              backgroundColor={inSheet ? undefined : 'highlight'}
              borderTopWidth={!inSheet && sectionIndex > 0 ? 1 : 0}
              borderBottomWidth={inSheet ? 0 : 1}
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
      ))}</YStack>
    </YStack>
  );
}

/** Option A tuned red & green unified diff well with dual old/new line numbers and intraline highlights. */
export function ToolDiffWell({
  files,
  wrap = true,
  topBorder = true,
  showFileHeaders = false,
  inSheet = false,
  testID = 'tool-output-diff',
}: {
  files: readonly SheetDiffFile[];
  wrap?: boolean;
  topBorder?: boolean;
  showFileHeaders?: boolean;
  inSheet?: boolean;
  testID?: string;
}) {
  return (
    <YStack
      width="100%"
      backgroundColor={inSheet ? undefined : 'codeWell'}
      borderTopWidth={topBorder && !inSheet ? 1 : 0}
      borderBottomWidth={inSheet ? 0 : 1}
      borderColor="stroke"
      gap={inSheet ? '2' : undefined}
      paddingBottom={inSheet ? undefined : '1'}
      testID={testID}
    >
      {files.map((file, index) => (
        <DiffFileSection
          key={`${file.path}-${index}`}
          file={file}
          wrap={wrap}
          showHeader={showFileHeaders || files.length > 1}
          inSheet={inSheet}
        />
      ))}
    </YStack>
  );
}
