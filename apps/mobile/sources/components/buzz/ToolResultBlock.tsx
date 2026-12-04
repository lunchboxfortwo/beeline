import React from 'react';
import { XStack, YStack } from 'tamagui';
import { T } from '@/ui/grammar';
import { openExternalUrl } from '@/utils/open-external-url';
import { formatBytesCompact, type ToolSheetBody } from '@/buzz/tool-output-format';
import { Button } from './Button';
import { ToolCodeWell, ToolDiffWell } from './ToolCodeViewer';

const INITIAL_ARRAY_CARDS = 10;

/** Render one result in the order supplied by the tool presentation. */
export function ToolResultBlock({ block, blockIndex, embedded, showAllCards, showRemainingCards }: {
  block: ToolSheetBody;
  blockIndex: number;
  embedded: boolean;
  showAllCards: boolean;
  showRemainingCards: () => void;
}) {
  if (block.kind === 'secret') {
    return (
      <YStack
        backgroundColor="raised"
        borderWidth={1}
        borderColor="stroke"
        borderRadius="sm"
        padding="3"
        testID="tool-output-secret"
      >
        <T v="meta" color="secondary" testID="tool-output-text">
          {block.notice}
        </T>
      </YStack>
    );
  }

  if (block.kind === 'caption') {
    return (
      <T v="meta" color="ink" userSelect="text" testID={`tool-output-caption-${blockIndex}`}>
        {block.text}
      </T>
    );
  }

  if (block.kind === 'sent-message') {
    return (
      <YStack
        backgroundColor="raised"
        borderWidth={1}
        borderColor="stroke"
        borderRadius="sm"
        padding="3"
        gap="2"
        testID="tool-output-sent-message"
      >
        {block.fromTo || block.tag ? (
          <XStack
            justifyContent="space-between"
            alignItems="center"
            paddingBottom="2"
            borderBottomWidth={0.5}
            borderBottomColor="stroke"
          >
            <T v="meta" color="secondary">
              {block.fromTo ?? ''}
            </T>
            <T v="meta" color="secondary">
              {block.tag ?? ''}
            </T>
          </XStack>
        ) : null}
        <T v="body" color="ink" userSelect="text" testID="tool-output-text">
          {block.text}
        </T>
      </YStack>
    );
  }

  if (block.kind === 'code') {
    return <ToolCodeWell block={block} wrap={!embedded} />;
  }

  if (block.kind === 'diff') {
    return <ToolDiffWell files={block.files} wrap={!embedded} showFileHeaders />;
  }

  if (block.kind === 'matches') {
    return (
      <YStack gap="2" testID="tool-output-matches">
        {block.groups.map((group, groupIndex) => (
          <YStack
            key={`${group.path}-${groupIndex}`}
            backgroundColor="raised"
            borderWidth={1}
            borderColor="stroke"
            borderRadius="sm"
            overflow="hidden"
          >
            <XStack
              alignItems="center"
              justifyContent="space-between"
              gap="2"
              paddingHorizontal="3"
              paddingVertical="2"
              backgroundColor="highlight"
              borderBottomWidth={0.5}
              borderBottomColor="stroke"
            >
              <T v="code" color="secondary" flex={1} minWidth={0} numberOfLines={1}>
                {group.path}
              </T>
              {!block.truncated ? (
                <T v="code" color="secondary" flexShrink={0}>
                  {`${group.matches.length} ${group.matches.length === 1 ? 'match' : 'matches'}`}
                </T>
              ) : (
                <T v="code" color="secondary" flexShrink={0}>
                  excerpt
                </T>
              )}
            </XStack>
            {group.matches.map((match, matchIndex) => (
              <XStack
                key={`${match.line}-${matchIndex}`}
                alignItems="flex-start"
                gap="2"
                paddingHorizontal="3"
                paddingVertical="2"
                borderTopWidth={matchIndex > 0 ? 0.5 : 0}
                borderTopColor="stroke"
              >
                <T
                  v="code"
                  color="secondary"
                  minWidth={28}
                  textAlign="right"
                  flexShrink={0}
                  fontVariant={['tabular-nums']}
                >
                  {String(match.line)}
                </T>
                <T v="code" color="ink" flex={1} minWidth={0} userSelect="text">
                  {match.text}
                </T>
              </XStack>
            ))}
          </YStack>
        ))}
      </YStack>
    );
  }

  if (block.kind === 'media') {
    const kindLabel = block.mediaKind === 'image' ? 'Image' : 'Audio';
    const size = formatBytesCompact(block.sizeBytes);
    const headline = [kindLabel, block.mimeType, size].filter(Boolean).join(' · ');
    return (
      <YStack
        backgroundColor="raised"
        borderWidth={1}
        borderColor="stroke"
        borderRadius="sm"
        padding="3"
        gap="1"
        testID={`tool-output-media-${blockIndex}`}
      >
        <T v="metaStrong" color="ink">
          {block.label ? `${headline} — ${block.label}` : headline}
        </T>
        <T v="meta" color="secondary">
          {block.available
            ? 'Media available in attachment.'
            : 'Media bytes not stored in activity log'}
        </T>
      </YStack>
    );
  }

  if (block.kind === 'resource') {
    const size = formatBytesCompact(block.sizeBytes);
    const modeLabel =
      block.mode === 'link'
        ? [block.mimeType ? `Link · ${block.mimeType}` : 'Link', '(not fetched)'].join(' ')
        : block.mode === 'blob'
          ? ['Blob', block.mimeType, size].filter(Boolean).join(' · ')
          : ['Embedded text', block.mimeType].filter(Boolean).join(' · ');
    return (
      <YStack
        backgroundColor="raised"
        borderWidth={1}
        borderColor="stroke"
        borderRadius="sm"
        padding="3"
        gap="2"
        testID={`tool-output-resource-${blockIndex}`}
      >
        <XStack justifyContent="space-between" alignItems="baseline" gap="2">
          <T v="meta" color="secondary" flexShrink={0}>
            Resource
          </T>
          <T v="metaStrong" color="ink" textAlign="right" flex={1} minWidth={0}>
            {block.name ? `${block.name} · ${modeLabel}` : modeLabel}
          </T>
        </XStack>
        {block.uri ? (
          <T v="code" color="secondary" userSelect="text">
            {block.uri}
          </T>
        ) : null}
        {block.mode === 'blob' ? (
          <T v="meta" color="secondary">
            Binary resource bytes not stored in activity log
          </T>
        ) : null}
        {block.mode === 'text' && block.text ? (
          <YStack
            paddingTop="2"
            borderTopWidth={0.5}
            borderTopColor="stroke"
          >
            <T v="code" color="ink" userSelect="text">
              {block.text}
            </T>
          </YStack>
        ) : null}
      </YStack>
    );
  }

  if (block.kind === 'unknown') {
    return (
      <YStack
        backgroundColor="raised"
        borderWidth={1}
        borderColor="stroke"
        borderRadius="sm"
        padding="3"
        gap="1"
        testID={`tool-output-unknown-${blockIndex}`}
      >
        <T v="metaStrong" color="secondary">
          {block.rawType ? `Unrecognized result block · ${block.rawType}` : 'Unrecognized result block'}
        </T>
        {block.text ? (
          <T v="code" color="ink" userSelect="text">
            {block.text}
          </T>
        ) : null}
      </YStack>
    );
  }

  if (block.kind === 'checklist') {
    return (
      <YStack
        backgroundColor="raised"
        borderWidth={1}
        borderColor="stroke"
        borderRadius="sm"
        testID="tool-output-checklist"
      >
        {block.objective ? (
          <YStack
            paddingHorizontal="3"
            paddingVertical="2"
            borderBottomWidth={0.5}
            borderBottomColor="stroke"
          >
            <T v="metaStrong" color="ink">
              {block.objective}
            </T>
          </YStack>
        ) : null}
        {block.items.map((item, index) => (
          <XStack
            key={`${item.step}-${index}`}
            alignItems="flex-start"
            gap="2"
            paddingHorizontal="3"
            paddingVertical="2"
            borderTopWidth={index > 0 ? 0.5 : 0}
            borderTopColor="stroke"
          >
            <T
              v="code"
              color={item.status === 'pending' ? 'secondary' : 'ink'}
              flexShrink={0}
            >
              {item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '●' : '○'}
            </T>
            <T v="meta" color="ink" flex={1} minWidth={0} userSelect="text">
              {item.step}
            </T>
          </XStack>
        ))}
      </YStack>
    );
  }

  if (block.kind === 'empty') {
    return (
      <YStack
        backgroundColor="raised"
        borderWidth={1}
        borderColor="stroke"
        borderRadius="sm"
        padding="3"
        gap="2"
        testID="tool-output-empty"
      >
        <T v="metaStrong" color="ink" testID="tool-output-text">
          {block.heading}
        </T>
        {block.detail || block.chips?.length ? (
          <XStack flexWrap="wrap" alignItems="center" gap="1">
            {block.detail ? (
              <T v="meta" color="secondary">
                {block.detail}
              </T>
            ) : null}
            {(block.chips ?? []).map((chip, index) => (
              <YStack
                key={`${chip}-${index}`}
                backgroundColor="highlight"
                borderRadius="sm"
                paddingHorizontal="2"
                paddingVertical="0.5"
              >
                <T v="code" color="ink">
                  {chip}
                </T>
              </YStack>
            ))}
          </XStack>
        ) : null}
      </YStack>
    );
  }

  if (block.kind === 'array-cards') {
    const visibleArrayCards = showAllCards ? block.cards : block.cards.slice(0, INITIAL_ARRAY_CARDS);
    const hiddenLocalCards = block.cards.length - visibleArrayCards.length;
    return (
      <YStack gap="2" testID="tool-output-array-cards">
        {block.receipt ? (
          <YStack
            backgroundColor="raised"
            borderWidth={1}
            borderColor="stroke"
            borderRadius="sm"
            padding="3"
            testID="tool-output-receipt"
          >
            <T v="meta" color="ink" userSelect="text">
              {block.receipt}
            </T>
          </YStack>
        ) : null}
        {visibleArrayCards.map((card, index) => (
          <YStack
            key={`${card.lead}-${index}`}
            backgroundColor="raised"
            borderWidth={1}
            borderColor="stroke"
            borderRadius="sm"
            paddingHorizontal="3"
            paddingVertical="2"
            gap="1"
            testID={`tool-output-card-${index}`}
          >
            <XStack justifyContent="space-between" alignItems="baseline" gap="2">
              <T v="metaStrong" color="ink" flex={1} minWidth={0} userSelect="text">
                {card.lead}
              </T>
              {card.badge ? (
                <T v="metaStrong" color="secondary" flexShrink={0}>
                  {card.badge}
                </T>
              ) : null}
            </XStack>
            {card.meta ? (
              <T v="meta" color="secondary" userSelect="text">
                {card.meta}
              </T>
            ) : null}
          </YStack>
        ))}
        {hiddenLocalCards > 0 ? (
          <Button
            size="inline"
            variant="quiet"
            label={`Show ${hiddenLocalCards} more`}
            alignSelf="flex-start"
            onPress={showRemainingCards}
            testID="tool-output-show-more"
          />
        ) : null}
        {block.omittedCount ? (
          <T v="meta" color="secondary" testID="tool-output-omitted-note">
            {`+ ${block.omittedCount} more ${block.itemNoun} omitted at the 4 KiB step cap`}
          </T>
        ) : null}
      </YStack>
    );
  }

  if (block.kind === 'kv-card') {
    return (
      <YStack gap="2">
        {block.receipt ? (
          <YStack
            backgroundColor="raised"
            borderWidth={1}
            borderColor="stroke"
            borderRadius="sm"
            padding="3"
            testID="tool-output-receipt"
          >
            <T v="meta" color="ink" userSelect="text">
              {block.receipt}
            </T>
          </YStack>
        ) : null}
        <YStack
          backgroundColor="raised"
          borderWidth={1}
          borderColor="stroke"
          borderRadius="sm"
          testID="tool-output-kv-card"
        >
          {block.rows.map((row, index) => (
            <YStack
              key={`${row.key}-${index}`}
              borderTopWidth={index > 0 ? 0.5 : 0}
              borderTopColor="stroke"
              paddingHorizontal="3"
              paddingVertical="2"
              gap="1"
            >
              {row.stacked ? (
                <>
                  <T v="meta" color="secondary">
                    {row.key}
                  </T>
                  <T
                    v={row.mono ? 'code' : 'meta'}
                    color={row.muted ? 'secondary' : 'ink'}
                    userSelect="text"
                  >
                    {row.value}
                  </T>
                </>
              ) : (
                <XStack justifyContent="space-between" alignItems="baseline" gap="3">
                  <T v="meta" color="secondary" flexShrink={0}>
                    {row.key}
                  </T>
                  <T
                    v={row.mono ? 'code' : 'metaStrong'}
                    color={row.muted ? 'secondary' : 'ink'}
                    textAlign="right"
                    flex={1}
                    minWidth={0}
                    userSelect="text"
                  >
                    {row.value}
                  </T>
                </XStack>
              )}
            </YStack>
          ))}
        </YStack>
      </YStack>
    );
  }

  if (block.kind === 'prose') {
    return (
      <YStack gap="2" testID="tool-output-prose">
        {block.receipt ? (
          <YStack backgroundColor="raised" borderWidth={1} borderColor="stroke" borderRadius="sm" padding="3" testID="tool-output-receipt">
            <T v="meta" color="ink" userSelect="text">{block.receipt}</T>
          </YStack>
        ) : null}
        <YStack backgroundColor="raised" borderWidth={1} borderColor="stroke" borderRadius="sm" padding="3" gap="2">
          {block.paragraphs.map((paragraph, pIndex) => (
            <T key={pIndex} v="body" color="ink" userSelect="text" testID={pIndex === 0 ? 'tool-output-text' : `tool-output-prose-${pIndex}`}>
              {paragraph}
            </T>
          ))}
          {block.links?.length ? (
            <YStack paddingTop="2" borderTopWidth={0.5} borderTopColor="stroke" gap="1" testID="tool-output-prose-links">
              {block.links.map((link, lIndex) => (
                <Button
                  key={`${link.url}-${lIndex}`}
                  label={link.label}
                  size="inline"
                  variant="quiet"
                  destination="external"
                  onPress={() => void openExternalUrl(link.url).catch(() => undefined)}
                />
              ))}
            </YStack>
          ) : null}
        </YStack>
      </YStack>
    );
  }

  return (
    <YStack gap="2">
      {block.receipt ? (
        <YStack backgroundColor="raised" borderWidth={1} borderColor="stroke" borderRadius="sm" padding="3" testID="tool-output-receipt">
          <T v="meta" color="ink" userSelect="text">{block.receipt}</T>
        </YStack>
      ) : null}
      <T v="code" color="ink" userSelect="text" width="100%" minWidth={0} flexShrink={1} testID="tool-output-text">
        {block.text}
      </T>
    </YStack>
  );
}
