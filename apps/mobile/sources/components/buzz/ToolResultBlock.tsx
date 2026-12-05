import React from 'react';
import { XStack, YStack } from 'tamagui';
import { T } from '@/ui/grammar';
import { openExternalUrl } from '@/utils/open-external-url';
import { formatBytesCompact, type ToolSheetBody } from '@/buzz/tool-output-format';
import { Button } from './Button';
import { LedgerDisclosure } from './LedgerDisclosure';
import { ToolCodeWell, ToolDiffWell } from './ToolCodeViewer';

const INITIAL_ARRAY_ROWS = 10;

export function ToolOutputCodeBox({ text, textTestID }: { text: string; textTestID?: string }) {
  return <YStack backgroundColor="codeWell" borderRadius="lg" padding="2" minWidth={0}>
    <T v="code" color="ink" userSelect="text" testID={textTestID}>{text}</T>
  </YStack>;
}

function Receipt({ text }: { text?: string }) {
  return text ? <T v="meta" color="ink" userSelect="text" testID="tool-output-receipt">{text}</T> : null;
}

/** Render one result in the order supplied by the tool presentation. */
export function ToolResultBlock({ block, blockIndex, showAllCards, showRemainingCards }: {
  block: ToolSheetBody;
  blockIndex: number;
  showAllCards: boolean;
  showRemainingCards: () => void;
}) {
  if (block.kind === 'secret') {
    return <YStack testID="tool-output-secret">
      <T v="meta" color="secondary" testID="tool-output-text">{block.notice}</T>
    </YStack>;
  }

  if (block.kind === 'caption') {
    return <T v="meta" color="ink" userSelect="text" testID={`tool-output-caption-${blockIndex}`}>{block.text}</T>;
  }

  if (block.kind === 'sent-message') {
    const byline = [block.fromTo, block.tag, block.status].filter(Boolean).join(' · ');
    return <YStack gap="2" testID="tool-output-sent-message">
      {byline ? <T v="meta" color="secondary">{byline}</T> : null}
      <T v="meta" color="ink" userSelect="text" testID="tool-output-text">{block.text}</T>
    </YStack>;
  }

  if (block.kind === 'code') return <ToolCodeWell block={block} inSheet />;
  if (block.kind === 'diff') return <ToolDiffWell files={block.files} inSheet showFileHeaders />;

  if (block.kind === 'matches') {
    return <YStack gap="3" testID="tool-output-matches">
      {block.groups.map((group, groupIndex) => (
        <YStack key={`${group.path}-${groupIndex}`} gap="1">
          <XStack alignItems="baseline" justifyContent="space-between" gap="2">
            <T v="code" color="secondary" flex={1} minWidth={0} numberOfLines={1}>{group.path}</T>
            <T v="meta" color="secondary" flexShrink={0}>
              {`${group.matches.length} ${group.matches.length === 1 ? 'match' : 'matches'}`}
              {block.truncated ? ' · excerpt' : null}
            </T>
          </XStack>
          <YStack backgroundColor="codeWell" borderRadius="lg" padding="2">
            {group.matches.map((match, matchIndex) => (
              <XStack key={`${match.line}-${matchIndex}`} alignItems="flex-start" gap="2">
                <T v="code" color="secondary" minWidth={28} textAlign="right" flexShrink={0} fontVariant={['tabular-nums']}>
                  {String(match.line)}
                </T>
                <T v="code" color="ink" flex={1} minWidth={0} userSelect="text">{match.text}</T>
              </XStack>
            ))}
          </YStack>
        </YStack>
      ))}
    </YStack>;
  }

  if (block.kind === 'media') {
    const headline = [
      block.mediaKind === 'image' ? 'Image' : 'Audio',
      block.mimeType,
      formatBytesCompact(block.sizeBytes),
      block.label,
      block.available ? 'available in attachment' : 'not saved',
    ].filter(Boolean).join(' · ');
    return <T v="meta" color="secondary" testID={`tool-output-media-${blockIndex}`}>{headline}</T>;
  }

  if (block.kind === 'resource') {
    const modeLabel = block.mode === 'link' ? 'Link' : block.mode === 'blob' ? 'Blob' : 'Embedded text';
    const label = [
      block.name, modeLabel, block.mimeType,
      block.mode === 'blob' ? formatBytesCompact(block.sizeBytes) : undefined,
      block.mode === 'link' ? 'not fetched' : block.mode === 'blob' ? 'not saved' : undefined,
    ].filter(Boolean).join(' · ');
    return <YStack gap="1" testID={`tool-output-resource-${blockIndex}`}>
      <T v="meta" color="secondary">{label}</T>
      {block.uri ? <T v="code" color="secondary" userSelect="text">{block.uri}</T> : null}
      {block.mode === 'text' && block.text ? <ToolOutputCodeBox text={block.text} /> : null}
    </YStack>;
  }

  if (block.kind === 'unknown') {
    return <YStack gap="1" testID={`tool-output-unknown-${blockIndex}`}>
      <T v="meta" color="secondary">
        Unrecognized result{block.rawType ? <T v="code">{` · ${block.rawType}`}</T> : null}
      </T>
      {block.text ? <ToolOutputCodeBox text={block.text} /> : null}
    </YStack>;
  }

  if (block.kind === 'checklist') {
    return <YStack testID="tool-output-checklist">
      {block.objective ? <T v="meta" color="secondary">{block.objective}</T> : null}
      {block.items.map((item, index) => (
        <XStack key={`${item.step}-${index}`} alignItems="flex-start" gap="2" paddingVertical="2"
          borderTopWidth={index > 0 ? 0.5 : 0} borderTopColor="stroke">
          <T v="meta" color={item.status === 'pending' ? 'secondary' : 'ink'} flexShrink={0}>
            {item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '●' : '○'}
          </T>
          <T v="meta" color="ink" flex={1} minWidth={0} userSelect="text">{item.step}</T>
        </XStack>
      ))}
    </YStack>;
  }

  if (block.kind === 'empty') {
    const text = [block.heading, block.detail].filter(Boolean).join(' · ');
    return <YStack testID="tool-output-empty">
      <T v="meta" color="secondary" testID="tool-output-text">
        {block.query ? <>{text} for <T v="code" color="ink">{block.query}</T></> : text}
      </T>
    </YStack>;
  }

  if (block.kind === 'array-cards') {
    const visible = showAllCards ? block.cards : block.cards.slice(0, INITIAL_ARRAY_ROWS);
    const hidden = block.cards.length - visible.length;
    return <YStack testID="tool-output-array-cards">
      <Receipt text={block.receipt} />
      {visible.map((card, index) => (
        <YStack key={`${card.lead}-${index}`} borderTopWidth={index > 0 ? 0.5 : 0} borderTopColor="stroke"
          paddingVertical="2" gap="1" testID={`tool-output-card-${index}`}>
          <XStack justifyContent="space-between" alignItems="baseline" gap="2">
            <T v="meta" color="ink" flex={1} minWidth={0} userSelect="text">{card.lead}</T>
            {card.badge ? <T v="meta" color="secondary" flexShrink={0}>{card.badge}</T> : null}
          </XStack>
          {card.meta ? <T v="meta" color="secondary" userSelect="text">{card.meta}</T> : null}
        </YStack>
      ))}
      {hidden > 0 ? (
        <LedgerDisclosure expanded={false} accessibilityState={{ expanded: false }}
          accessibilityLabel={`Show ${hidden} more saved ${block.itemNoun}`}
          rowTestID="tool-output-show-more" onPress={showRemainingCards}>
          <T v="meta" color="needsYou">{`${hidden + (block.omittedCount ?? 0)} more`}</T>
        </LedgerDisclosure>
      ) : block.omittedCount ? (
        <T v="meta" color="secondary" testID="tool-output-omitted-note">
          {`${block.omittedCount} more ${block.itemNoun} not saved`}
        </T>
      ) : null}
    </YStack>;
  }

  if (block.kind === 'kv-card') {
    if (!block.receipt && block.rows.length === 0) return null;
    return <YStack>
      <Receipt text={block.receipt} />
      <YStack testID="tool-output-kv-card">
        {block.rows.map((row, index) => {
          const value = <T v={row.mono ? 'code' : 'meta'} color={row.muted ? 'secondary' : 'ink'}
            textAlign={row.stacked ? undefined : 'right'} flex={row.stacked ? undefined : 1} minWidth={0} userSelect="text">
            {row.value}
          </T>;
          return <YStack key={`${row.key}-${index}`} borderTopWidth={index > 0 ? 0.5 : 0} borderTopColor="stroke"
            paddingVertical="2" gap="1">
            {row.stacked ? <><T v="meta" color="secondary">{row.key}</T>{value}</> :
              <XStack justifyContent="space-between" alignItems="baseline" gap="3">
                <T v="meta" color="secondary" flexShrink={0}>{row.key}</T>{value}
              </XStack>}
          </YStack>;
        })}
      </YStack>
    </YStack>;
  }

  if (block.kind === 'prose') {
    return <YStack gap="2" testID="tool-output-prose">
      <Receipt text={block.receipt} />
      {block.paragraphs.map((paragraph, index) => (
        <T key={index} v="meta" color="ink" userSelect="text" testID={index === 0 ? 'tool-output-text' : `tool-output-prose-${index}`}>
          {paragraph}
        </T>
      ))}
      {block.links?.length ? (
        <YStack gap="1" testID="tool-output-prose-links">
          {block.links.map((link, index) => (
            <Button
              key={`${link.url}-${index}`}
              label={link.label}
              size="inline"
              variant="quiet"
              destination="external"
              onPress={() => void openExternalUrl(link.url).catch(() => undefined)}
            />
          ))}
        </YStack>
      ) : null}
    </YStack>;
  }

  return <YStack gap="2">
    <Receipt text={block.receipt} />
    <ToolOutputCodeBox text={block.text} textTestID="tool-output-text" />
  </YStack>;
}
