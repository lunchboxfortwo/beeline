import { useTranscriptRowState } from '@/buzz/transcript-row-identity';
import React, { createContext, useContext, type ReactNode } from 'react';
import { Card, Input, ListItem, Separator, XStack, YStack } from 'tamagui';
import { Check, ChevronDown, ChevronRight, ExternalLink, X } from 'lucide-react-native';
import { Btn, Copy, Glyph, HEIGHT, T, Spinner, typeStyle, useTextSize } from '@/ui/grammar';
import { SettledLine } from '@/ui/screens/transcript/cards/RequestCard';
import { ChoiceOption } from '@/ui/screens/transcript/cards/ChoiceOption';
import { ErrorBanner } from './ErrorBanner';
import type { ButtonDestination } from './Button';
import type { TranscriptCardChoice } from './ChoicePlate';

export type { TranscriptCardChoice };
export type TranscriptCardTier = 'record' | 'ask';
export type TranscriptCardRowTone = 'settled' | 'waiting' | 'failed';

export type TranscriptCardRow = {
  id: string;
  state: string;
  title: string;
  kindLine: string;
  tone?: TranscriptCardRowTone;
  onPress?(): void;
};

export type TranscriptCardAction = {
  label: string;
  onPress(): void;
  primary?: boolean;
  secondary?: boolean;
  dismiss?: boolean;
  labelTone?: 'quiet';
  disabled?: boolean;
  loading?: boolean;
  testID?: string;
  accessibilityRole?: 'button' | 'link';
  /** Where the action goes, drawn after its label. */
  destination?: ButtonDestination;
  /** A link that belongs to the folded details: shown only while they are open. */
  inDetails?: boolean;
};

/** An optional one-line text field above the choices (a workflow gate's note). */
type TranscriptCardNoteInput = {
  value: string;
  onChangeText(text: string): void;
  placeholder: string;
  maxLength: number;
  editable?: boolean;
  testID?: string;
};

export type TranscriptCardProps = {
  tier: TranscriptCardTier;
  /** Uniform inner inset; sign-in steps use the standard gutter. */
  padding?: '3' | '4';
  alignSublineWithTitle?: boolean;
  title: ReactNode;
  wrapTitle?: boolean;
  /** A row above the title (an asking agent's face, name and time). */
  byline?: ReactNode;
  /** Always-visible lines under the title, kept out of a folded Details. */
  lead?: ReactNode;
  subline?: ReactNode;
  /** Cut the subline to this many lines (a collapsed record's first line). */
  sublineLines?: number;
  sublineTestID?: string;
  stamp?: string;
  identity?: ReactNode;
  body?: ReactNode;
  quietBody?: boolean;
  compactBody?: boolean;
  primaryBody?: boolean;
  /** The asking message's attached image, full width under the ask. */
  media?: ReactNode;
  inlineError?: { title: string; description?: string };
  /** Retained for callers; the grammar card has no footer rule. */
  footerDivider?: boolean;
  balancedFooterInset?: boolean;
  /** Controls an ask needs beyond rows and choices (a field, a step list). */
  children?: ReactNode;
  rows?: readonly TranscriptCardRow[];
  choices?: readonly TranscriptCardChoice[];
  noteInput?: TranscriptCardNoteInput;
  code?: ReactNode;
  codeTestID?: string;
  codePath?: string;
  foldCode?: boolean;
  /**
   * Fold body, facts and code out of the first view. An ask shows a Details
   * row; a record opens them from its header.
   */
  foldDetails?: boolean;
  codeLabel?: string;
  facts?: readonly { label: string; value: string }[];
  footerNote?: ReactNode;
  footerNoteTestID?: string;
  footerNoteTone?: 'quiet' | 'failed';
  decisionNote?: boolean;
  decisionScope?: 'Once' | 'Always';
  actions?: readonly TranscriptCardAction[];
  onHeaderPress?(): void;
  headerExpanded?: boolean;
  headerTestID?: string;
  /** An X at the end of the title line that closes the card for good. */
  onDismiss?(): void;
  dismissLabel?: string;
  testID?: string;
};

/**
 * True inside a transcript row whose speaker gutter already shows the card's
 * author. The card then sits on the prose column and drops its own identity.
 */
export const transcriptCardInGutter = createContext(false);

/**
 * The one transcript card (build spec → Card, chat-milo-cards): a raised card
 * with a strong title and a quiet line under it. Facts, code, rows and choices
 * stack under it; Approve / Deny (primary first) close a request waiting on you.
 */
export function TranscriptCard({
  tier,
  padding = '3',
  alignSublineWithTitle = false,
  title,
  wrapTitle = false,
  byline,
  lead,
  subline,
  sublineLines,
  sublineTestID,
  stamp,
  identity: ownIdentity,
  children,
  body,
  quietBody = false,
  compactBody = false,
  primaryBody = false,
  media,
  inlineError,
  rows = [],
  choices = [],
  noteInput,
  code,
  codeTestID,
  codePath,
  foldCode = false,
  foldDetails = false,
  codeLabel,
  facts = [],
  footerNote,
  footerNoteTestID,
  footerNoteTone = 'quiet',
  decisionNote = false,
  decisionScope,
  actions = [],
  onHeaderPress,
  headerExpanded,
  headerTestID,
  onDismiss,
  dismissLabel = 'Dismiss',
  testID,
}: TranscriptCardProps) {
  // In the transcript the author's face is in the speaker gutter, not in the frame.
  const identity = useContext(transcriptCardInGutter) ? undefined : ownIdentity;
  const [codeOpen, setCodeOpen] = useTranscriptRowState(false);
  const [detailsOpen, setDetailsOpen] = useTranscriptRowState(false);
  const hasDetails = Boolean(body) || facts.length > 0 || code !== undefined;
  const foldInHeader = foldDetails && tier === 'record' && hasDetails;
  const headerPress = foldInHeader ? () => setDetailsOpen((open) => !open) : onHeaderPress;
  const headerOpen = foldInHeader ? detailsOpen : headerExpanded;
  const showDetails = !foldDetails || detailsOpen;
  const links = actions.filter((action) => action.accessibilityRole === 'link' && !action.inDetails);
  const detailLinks = showDetails ? actions.filter((action) => action.inDetails) : [];
  // Approve leads, as in the mock's ApproveDeny; the rest keep their order.
  const decisions = actions
    .filter((action) => action.accessibilityRole !== 'link' && !action.inDetails)
    .sort((a, b) => Number(Boolean(b.primary)) - Number(Boolean(a.primary)));
  const headingLine = typeStyle('heading', useTextSize()).lineHeight;
  const headSlot = identity ? Math.max(28, headingLine) : headingLine;
  const headInset = Math.max(0, (headSlot - headingLine) / 2);
  const multiLineHead = Boolean(subline) || wrapTitle;
  const titleTestID = testID ? `${testID}-title` : undefined;
  const titleLine = (
    <XStack gap="2" alignItems={alignSublineWithTitle || wrapTitle ? 'flex-start' : 'center'}>
      {identity ? <YStack height={headSlot} justifyContent="center">{identity}</YStack> : null}
      <YStack flex={1} minWidth={0}>
        {headInset > 0 && (alignSublineWithTitle || wrapTitle) ? (
          <YStack height={headInset} testID={testID ? `${testID}-title-inset` : undefined} />
        ) : null}
        <T v="heading" numberOfLines={wrapTitle ? undefined : 1} testID={titleTestID}>{title}</T>
        {alignSublineWithTitle && subline ? (
          <T v="meta" color="secondary" numberOfLines={sublineLines} testID={sublineTestID}>{subline}</T>
        ) : null}
      </YStack>
    </XStack>
  );
  const head = (
    <XStack gap="2" alignItems={multiLineHead ? 'flex-start' : 'center'} flex={1} minWidth={0}>
      <YStack flex={1} minWidth={0} gap="1">
        {titleLine}
        {!alignSublineWithTitle && subline ? (
          <T v="meta" color="secondary" numberOfLines={sublineLines} testID={sublineTestID}>{subline}</T>
        ) : null}
      </YStack>
      {stamp ? <YStack height={headSlot} justifyContent="center"><T v="meta" color="secondary">{stamp}</T></YStack> : null}
      {headerPress ? (
        <YStack height={headSlot} justifyContent="center">
          <Glyph icon={headerOpen ? ChevronDown : ChevronRight} size={16} />
        </YStack>
      ) : null}
      {onDismiss ? (
        <Btn
          kind="icon"
          label={dismissLabel}
          onPress={onDismiss}
          alignItems={multiLineHead ? 'flex-start' : 'center'}
          padding="0"
          testID={testID ? `${testID}-dismiss` : undefined}
        >
          {multiLineHead ? (
            <YStack height={headSlot} justifyContent="center">
              <Glyph icon={X} size={16} />
            </YStack>
          ) : (
            <Glyph icon={X} size={16} />
          )}
        </Btn>
      ) : null}
    </XStack>
  );
  const note = footerNote === undefined ? null
    : decisionScope && typeof footerNote === 'string' ? `${decisionScope} · ${footerNote}` : footerNote;
  return (
    <Card
      // Records have no fill; the raised fill marks an ask still waiting on an answer.
      backgroundColor={tier === 'ask' ? 'raised' : 'transparent'}
      borderWidth={1}
      borderColor="stroke"
      borderRadius="md"
      padding={padding === '4' ? '4' : '3'}
      gap="3"
      testID={testID}
    >
      {byline}
      {headerPress ? (
        <ListItem padding="0" minHeight={HEIGHT.control} backgroundColor="transparent" onPress={headerPress}
          accessibilityRole="button" aria-expanded={headerOpen}
          testID={headerTestID ?? (foldInHeader && testID ? `${testID}-details-toggle` : undefined)}>
          {head}
        </ListItem>
      ) : (
        <XStack testID={headerTestID}>{head}</XStack>
      )}
      {lead}
      {foldDetails ? media : null}
      {foldDetails && tier === 'ask' && hasDetails ? (
        // ListItem renders a list item and drops accessibilityRole on web; the role,
        // tab stop and Enter/Space make the fold a button keyboard users can reach and press.
        <ListItem padding="0" gap="2" minHeight={HEIGHT.control} backgroundColor="transparent"
          onPress={() => setDetailsOpen((open) => !open)} accessibilityRole="button"
          role="button" tabIndex={0}
          onKeyDown={(event: { key: string; preventDefault: () => void }) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            setDetailsOpen((open) => !open);
          }}
          aria-label="Details" aria-expanded={detailsOpen}
          testID={testID ? `${testID}-details-toggle` : undefined}>
          <Glyph icon={detailsOpen ? ChevronDown : ChevronRight} size={16} />
          <YStack flex={1} minWidth={0}>
            <Copy small quiet>Details</Copy>
          </YStack>
        </ListItem>
      ) : null}
      {showDetails && body ? (
        <T v={compactBody ? 'meta' : 'body'} color={quietBody && !primaryBody ? 'secondary' : 'ink'}>{body}</T>
      ) : null}
      {foldDetails ? null : media}
      {inlineError ? <ErrorBanner inline title={inlineError.title} description={inlineError.description} /> : null}
      {showDetails && facts.length ? (
        <YStack gap="2">
          {facts.map((fact) => (
            <XStack key={fact.label} gap="3" alignItems="flex-start">
              <YStack width={92}><Copy small quiet>{fact.label}</Copy></YStack>
              <YStack flex={1} minWidth={0}><Copy small>{fact.value}</Copy></YStack>
            </XStack>
          ))}
        </YStack>
      ) : null}
      {children}
      {showDetails && foldCode && code !== undefined ? (
        <ListItem padding="0" gap="2" minHeight={HEIGHT.control} backgroundColor="transparent"
          onPress={() => setCodeOpen((open) => !open)} accessibilityRole="button"
          aria-label={codeLabel ?? 'Script'} aria-expanded={codeOpen}
          testID={codeTestID ? `${codeTestID}-toggle` : undefined}>
          <Glyph icon={codeOpen ? ChevronDown : ChevronRight} size={16} />
          <YStack flex={1} minWidth={0}>
            <Copy small quiet>{`${codeLabel ?? 'Script'} · ${String(code).replace(/\r?\n$/, '').split('\n').length} lines`}</Copy>
          </YStack>
        </ListItem>
      ) : null}
      {showDetails && code !== undefined && (!foldCode || codeOpen) ? (
        <YStack padding="3" gap="1" borderRadius="md" borderWidth={1} borderColor="stroke" backgroundColor="canvas" testID={codeTestID}>
          {codePath ? <T v="code" color="secondary">{codePath}</T> : null}
          <T v="code" userSelect="text">{code}</T>
        </YStack>
      ) : null}
      {detailLinks.length ? (
        <XStack gap="2" flexWrap="wrap" alignItems="center">
          {detailLinks.map((action) => <ActionButton key={action.testID ?? action.label} action={action} />)}
        </XStack>
      ) : null}
      {rows.length ? (
        <YStack>
          {rows.map((row, index) => (
            <React.Fragment key={row.id}>
              {index > 0 ? <Separator borderColor="stroke" /> : null}
              <CardRow row={row} wrapTitle={wrapTitle} />
            </React.Fragment>
          ))}
        </YStack>
      ) : null}
      {choices.length ? (
        <YStack gap="2" testID={testID ? `${testID}-choices` : undefined}>
          {noteInput ? (
            <Input
              size="md"
              minHeight={HEIGHT.control}
              aria-label={noteInput.placeholder}
              disabled={noteInput.editable === false}
              maxLength={noteInput.maxLength}
              onChangeText={noteInput.onChangeText}
              placeholder={noteInput.placeholder}
              testID={noteInput.testID}
              value={noteInput.value}
            />
          ) : null}
          {choices.map((choice) => (
            <ChoiceOption key={choice.id} choice={choice} closed={tier === 'record'} />
          ))}
        </YStack>
      ) : null}
      {note !== null ? (
        decisionNote ? (
          <SettledLine failed={footerNoteTone === 'failed'} testID={footerNoteTestID}>{note}</SettledLine>
        ) : (
          <T v="meta" color={footerNoteTone === 'failed' ? 'removed' : 'secondary'} testID={footerNoteTestID}>{note}</T>
        )
      ) : null}
      {decisions.length || links.length ? (
        <XStack gap="2" flexWrap="wrap" alignItems="center">
          {decisions.map((action) => <ActionButton key={action.testID ?? action.label} action={action} />)}
          {links.map((action) => <ActionButton key={action.testID ?? action.label} action={action} />)}
        </XStack>
      ) : null}
    </Card>
  );
}

/** One card action on the grammar's buttons: primary, secondary, or quiet. */
function ActionButton({ action }: { action: TranscriptCardAction }) {
  const link = action.accessibilityRole === 'link';
  const kind = action.primary ? 'primary' : action.dismiss || (link && !action.secondary) ? 'quiet' : 'secondary';
  const quiet = action.labelTone === 'quiet' || kind === 'quiet';
  return (
    <Btn
      kind={kind}
      label={action.label}
      disabled={action.disabled || action.loading}
      aria-busy={action.loading === true}
      accessibilityRole={link ? 'link' : 'button'}
      onPress={action.onPress}
      testID={action.testID}
      {...(kind === 'quiet' && link ? { paddingHorizontal: '0', minWidth: HEIGHT.control, justifyContent: 'flex-start' } : null)}
    >
      <XStack gap="2" alignItems="center">
        {action.loading ? <Spinner size="small" color={kind === 'primary' ? 'primaryInk' : quiet ? 'secondary' : 'ink'} />
          : kind === 'primary' && action.label === 'Approve' ? <Glyph icon={Check} size={16} color="primaryInk" /> : null}
        <T v="heading" color={kind === 'primary' ? 'primaryInk' : quiet ? 'secondary' : 'ink'}>{action.label}</T>
        {action.destination === 'external' ? <Glyph icon={ExternalLink} size={16} />
          : action.destination === 'screen' ? <Glyph icon={ChevronRight} size={16} /> : null}
      </XStack>
    </Btn>
  );
}

function CardRow({ row, wrapTitle }: { row: TranscriptCardRow; wrapTitle: boolean }) {
  const line = typeStyle('body', useTextSize()).lineHeight;
  const content = (
    <XStack gap="3" alignItems="flex-start" paddingVertical="2" flex={1} minWidth={0}>
      <YStack width={80} height={line} justifyContent="center">
        <T v="meta" color={row.tone === 'waiting' ? 'needsYou' : row.tone === 'failed' ? 'removed' : 'secondary'}>{row.state}</T>
      </YStack>
      <YStack flex={1} minWidth={0} gap="1">
        <T v="body" numberOfLines={wrapTitle ? undefined : 1}>{row.title}</T>
        <T v="meta" color="secondary" numberOfLines={wrapTitle ? undefined : 1}>{row.kindLine}</T>
      </YStack>
      {row.onPress ? <YStack height={line} justifyContent="center"><Glyph icon={ChevronRight} size={16} /></YStack> : null}
    </XStack>
  );
  return row.onPress ? (
    <ListItem padding="0" minHeight={HEIGHT.control} backgroundColor="transparent" onPress={row.onPress}
      accessibilityRole="link" aria-label={`${row.state}: ${row.title}. ${row.kindLine}`}
      testID={`transcript-card-row-${row.id}`}>
      {content}
    </ListItem>
  ) : (
    <XStack testID={`transcript-card-row-${row.id}`}>{content}</XStack>
  );
}
