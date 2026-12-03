import { CornerAccessDatabase } from './corner-access-database.js';
import { SYSTEM_IDENTITY_HANDLE } from '@beeline/api-contract/system-identity';
import type { SqlDatabase } from './database.js';

const MENTION_TOKEN = /@([\p{L}\p{M}\p{N}_]+(?:[.-][\p{L}\p{M}\p{N}_]+)*)/gu;
const TOKEN_CHARACTER = /[\p{L}\p{M}\p{N}_.-]/u;
/**
 * The attribution line a forward ends with (`FORWARDED FROM #room · @author`).
 * It credits the original author; it does not address them, so its handle is
 * never read as a tag.
 */
const FORWARD_CAPTION = /\n\nFORWARDED FROM #[^\n]+$/;
const FORWARD_CAPTION_SQL = `'\\n\\nFORWARDED FROM #[^\\n]+$'`;

/**
 * `@channel` is not a handle: it is the one reserved broadcast token, read
 * through the SAME tokenizer path as an ordinary `@handle` (case-insensitive,
 * quoted lines excluded) but never resolved against a specific identity.
 * Written at write time (and re-read live, like every other tag) it expands
 * to every CURRENT human member of the effective Room — the parent Room for
 * a corner — excluding the author; agents are never in that set, so
 * `@channel` never routes to or wakes an agent.
 */
const CHANNEL_MENTION_HANDLE = 'channel';

export function isChannelMentionToken(handle: string): boolean {
  return handle.trim().toLowerCase() === CHANNEL_MENTION_HANDLE;
}

/** Whether the text addresses the whole Room via a live `@channel` token. */
export function hasChannelMention(text: string): boolean {
  for (const handle of typedMentionHandles(text)) if (isChannelMentionToken(handle)) return true;
  return false;
}

/**
 * Code is quoted machine text, not an address: a handle inside a fenced block
 * or an inline code span is never a tag. An unclosed fence runs to the end of
 * the message, as the client renders it; a lone backtick closes nothing, so
 * it hides nothing.
 */
const FENCED_CODE = /```[\s\S]*?(?:```|$)/g;
const INLINE_CODE = /`[^`\n]*`/g;
// Only matching double quotes on one line suppress a tag; unmatched quotes hide nothing.
const DOUBLE_QUOTES = /"[^"\n]*"|“[^”\n]*”/g;
/** Non-code chunks cannot cross a fence opener; each match retains its original newlines. */
const CODE_CHUNKS_SQL = "'(```(?:(?!```).)*(?:```|$)|(?:[^`]|`(?!``))+)'";
const INLINE_CODE_SQL = "'`[^`\\n]*`'";

/**
 * `@system` is a report, never a tag: System is not a Room member, so it
 * resolves to nobody, wakes nobody and pushes nobody. A person who writes it
 * as a standalone token outside code and quoted lines files a feedback item
 * (`recordSystemReportMention`, `feedback.ts`).
 */
export function hasSystemReportMention(text: string): boolean {
  for (const handle of typedMentionHandles(text))
    if (handle.toLowerCase() === SYSTEM_IDENTITY_HANDLE) return true;
  return false;
}

/** Code blanked rather than cut, so quoted-line detection still reads each line from its own start. */
function withoutCode(text: string): string {
  return text
    .replace(FENCED_CODE, (block) => block.replace(/[^\n]/g, ' '))
    .replace(INLINE_CODE, (span) => ' '.repeat(span.length));
}

function codePointBefore(text: string, offset: number): string | undefined {
  if (offset <= 0) return undefined;
  const prefix = text.slice(0, offset);
  return [...prefix].at(-1);
}

function codePointAt(text: string, offset: number): string | undefined {
  return [...text.slice(offset)][0];
}

/** Exact @handles written as standalone tokens outside code and quotes. */
function* mentionTokens(message: string) {
  const text = withoutCode(message.replace(FORWARD_CAPTION, ''))
    .replace(DOUBLE_QUOTES, (span) => ' '.repeat(span.length));
  for (const match of text.matchAll(MENTION_TOKEN)) {
    const offset = match.index ?? 0;
    const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
    // Quoted transcript is attribution, not a fresh address. Forwarded and
    // manually quoted messages must never wake the people or agents they quote.
    if (/^\s*>/.test(text.slice(lineStart, offset))) continue;
    const before = codePointBefore(text, offset);
    const punctuation = text.slice(offset + match[0].length).match(/^[.-]+/u)?.[0];
    const afterPunctuation = punctuation
      ? codePointAt(text, offset + match[0].length + punctuation.length)
      : undefined;
    if (
      (!before || !TOKEN_CHARACTER.test(before)) &&
      (!afterPunctuation || !TOKEN_CHARACTER.test(afterPunctuation))
    )
      yield { handle: match[1]!, start: offset, end: offset + match[0].length };
  }
}

export function typedMentionHandles(message: string): Set<string> {
  return new Set(Array.from(mentionTokens(message), token => token.handle));
}

/** Preserve the source outside replaced tokens, including whitespace inside quotes and code. */
function replaceMentions(text: string, replacement: (handle: string) => string | undefined): string {
  let result = '';
  let cursor = 0;
  for (const { handle, start, end } of mentionTokens(text)) {
    const value = replacement(handle);
    if (value === undefined) continue;
    result += text.slice(cursor, start) + value;
    cursor = end;
    if (!value) {
      // Remove only the gap left by this token. Preserve paragraph breaks.
      if (!result || /[ \t]$/.test(result)) {
        while (text[cursor] === ' ' || text[cursor] === '\t') cursor++;
      }
      if (cursor === text.length || /[.,!?]/.test(text[cursor]!)) result = result.replace(/[ \t]+$/, '');
    }
  }
  return result + text.slice(cursor);
}

export function stripMentionHandles(text: string, handles: readonly string[]): string {
  if (!handles.length) return text;
  const drop = new Set(handles.map(handle => handle.toLowerCase()));
  return replaceMentions(text, handle => drop.has(handle.toLowerCase()) ? '' : undefined);
}

type MentionMember = { id: string; handle: string | null; name: string | null };

export function normalizeAgentIdMentions(text: string, members: readonly MentionMember[]): string {
  if (!/@[a-f0-9]{12}/i.test(text)) return text;
  return replaceMentions(text, token => {
    if (!/^(?:[a-f0-9]{12}|[a-f0-9]{64})$/i.test(token)) return;
    const key = token.toLowerCase();
    if (members.some(member => member.handle?.toLowerCase() === key)) return;
    const candidates = members.filter(member => member.id.toLowerCase().startsWith(key));
    if (!candidates.length) return;
    if (candidates.length > 1) return '';
    const member = candidates[0]!;
    const handle = member.handle;
    if (handle && typedMentionHandles('@' + handle).has(handle) && !isChannelMentionToken(handle) && handle.toLowerCase() !== SYSTEM_IDENTITY_HANDLE &&
        !members.some(other => other.id !== member.id && other.handle?.toLowerCase() === handle.toLowerCase()))
      return '@' + handle;
    return member.name?.replaceAll('@', '').trim() ?? '';
  });
}

/** Resolve the destination roster for transcript writers without a loaded audience. */
export async function normalizeAgentTranscriptText(db: Pick<SqlDatabase, 'query'>, roomId: string, authorId: string, text: string) {
  if (!/@[a-f0-9]{12}/i.test(text)) return text;
  const members = await db.query<MentionMember>(
    `SELECT identity.id,identity.name,beeline_workspace_handle(identity.id,member.workspace_id) handle
     FROM room_access member JOIN identities identity ON identity.id=member.identity_id
     WHERE member.room_id=$1 AND member.removed_at IS NULL
       AND EXISTS (SELECT 1 FROM identities WHERE id=$2 AND kind='agent')`, [roomId, authorId]);
  return normalizeAgentIdMentions(text, members.rows);
}

export interface ResolvedMessageMention {
  readonly id: string;
  readonly kind: 'human' | 'agent';
  readonly handle: string;
  /** An MCP member's registered outgoing webhook, resolved with the mention. */
  readonly mcpCallbackUrl?: string;
  readonly mcpMember?: boolean;
}

/** Resolve exact typed handles against the Room's current membership. */
export async function resolveCurrentMemberMentions(
  database: SqlDatabase,
  roomId: string,
  text: string,
  authorId?: string,
): Promise<ResolvedMessageMention[]> {
    database = new CornerAccessDatabase(database);
  const typedHandles = typedMentionHandles(text);
  if (!typedHandles.size) return [];
  const members = await database.query<{
    id: string;
    kind: 'human' | 'agent';
    handle: string;
    mcp_callback_url: string | null;
    mcp_member: boolean;
  }>(
    `SELECT identity.id,identity.kind,beeline_workspace_handle(identity.id,membership.workspace_id) handle,COALESCE(member.callback_url,client.callback_url) mcp_callback_url,
       member.member_id IS NOT NULL mcp_member
     FROM memberships membership
     JOIN identities identity ON identity.id=membership.identity_id
     LEFT JOIN rooms_mcp_members member ON member.member_id=identity.id
     LEFT JOIN rooms_mcp_clients client ON client.id=member.client_id
     WHERE membership.room_id=$1 AND membership.removed_at IS NULL
       AND identity.handle IS NOT NULL AND btrim(identity.handle)<>''`,
    [roomId],
  );
  const byHandle = new Map<string, ResolvedMessageMention[]>();
  for (const member of members.rows) {
    if (member.id === authorId) continue;
    const handle = member.handle.trim().replace(/^@/, '');
    const candidates = byHandle.get(handle) ?? [];
    candidates.push({
      id: member.id,
      kind: member.kind,
      handle,
      ...(member.mcp_member ? { mcpMember: true } : {}),
      ...(member.mcp_callback_url ? { mcpCallbackUrl: member.mcp_callback_url } : {}),
    });
    byHandle.set(handle, candidates);
  }
  const resolved = [...typedHandles].flatMap((handle) => {
    const candidates = byHandle.get(handle);
    return candidates?.length === 1 ? candidates : [];
  });
  if (![...typedHandles].some(isChannelMentionToken)) return resolved;
  const seen = new Set(resolved.map((member) => member.id));
  for (const member of await resolveChannelMentionMembers(database, roomId, authorId)) {
    if (seen.has(member.id)) continue;
    seen.add(member.id);
    resolved.push(member);
  }
  return resolved;
}

/**
 * Every current human member of `roomId`'s EFFECTIVE Room (its parent, for a
 * corner) excluding the author — the `@channel` expansion set. Read fresh
 * against live membership, same as every other mention; never an agent.
 */
async function resolveChannelMentionMembers(
  database: SqlDatabase,
  roomId: string,
  authorId?: string,
): Promise<ResolvedMessageMention[]> {
    database = new CornerAccessDatabase(database);
  const members = await database.query<{ id: string; handle: string }>(
    `SELECT identity.id,identity.handle
     FROM rooms room
     JOIN memberships membership ON membership.room_id=COALESCE(room.parent_id,room.id)
       AND membership.removed_at IS NULL
     JOIN identities identity ON identity.id=membership.identity_id AND identity.kind='human'
       AND identity.handle IS NOT NULL AND btrim(identity.handle)<>''
     WHERE room.id=$1 AND ($2::text IS NULL OR identity.id<>$2)`,
    [roomId, authorId ?? null],
  );
  return members.rows.map((row) => ({
    id: row.id,
    kind: 'human' as const,
    handle: row.handle.trim().replace(/^@/, ''),
  }));
}

/**
 * `typedMentionHandles`, written as a SQL predicate against one known handle.
 *
 * The two readings must agree, because the same tag decides routing in
 * TypeScript (`resolveCurrentMemberMentions`, on write) and delivery in SQL
 * (push fan-out, helper wake, highlight). So the boundaries are the same ones:
 * the `@` may not sit inside a word, and a trailing `.` or `-` is punctuation
 * rather than part of the handle — `@ada.` names Ada, `@ada.b` does not.
 *
 * Only `.` and `-` need escaping; a handle is otherwise letters, digits and
 * underscores, none of which are pattern operators.
 */
function handleWrittenIn(textExpr: string, handleExpr: string, sanitized = false): string {
  return `${sanitized ? textExpr : withoutForwardCaptionSql(textExpr)} ~ ('(^|[^[:alnum:]_.-])@' ||
    regexp_replace(btrim(ltrim(${handleExpr},'@')),'([.-])','\\\\\\&','g') ||
    '[.-]*($|[^[:alnum:]_.-])')`;
}

/**
 * The text a tag is read from: everything but a forward's attribution line and
 * code, paired double quotes and blockquote lines. Removed spans become token boundaries.
 */
function withoutForwardCaptionSql(textExpr: string): string {
  const attributed = `regexp_replace(${textExpr},${FORWARD_CAPTION_SQL},'')`;
  // Most delivery text has no fence. Only fenced messages need chunking to
  // blank code without joining source lines before quote and blockquote reads.
  const withoutFences = `(CASE WHEN strpos(${attributed},'\`\`\`')=0 THEN ${attributed}
    ELSE (SELECT string_agg(CASE WHEN left(chunk.parts[1],3)='\`\`\`'
      THEN regexp_replace(chunk.parts[1],'[^\\n]',' ','g') ELSE chunk.parts[1] END,'' ORDER BY chunk.ordinality)
      FROM regexp_matches(${attributed},${CODE_CHUNKS_SQL},'g') WITH ORDINALITY AS chunk(parts,ordinality)) END)`;
  return `regexp_replace(regexp_replace(regexp_replace(${withoutFences},${INLINE_CODE_SQL},' ','g'),
    '"[^"\\n]*"|“[^”\\n]*”',' ','g'), '^[ \\t\\r]*>[^\\n]*','','gn')`;
}

/** `handleWrittenIn`, pinned to the reserved `@channel` token, case-insensitive. */
function channelMentionWrittenSql(textExpr: string, sanitized = false): string {
  return `${sanitized ? textExpr : withoutForwardCaptionSql(textExpr)} ~* '(^|[^[:alnum:]_.-])@channel[.-]*($|[^[:alnum:]_.-])'`;
}

/**
 * Every current human member of a message's EFFECTIVE Room (its parent, for a
 * corner) reachable through its `@channel` token — the SQL twin of
 * `resolveChannelMentionMembers`. `message` is the SQL alias of the row being
 * read.
 */
function channelTaggedMembersSql(message: string, sanitizedText: string): string {
  return `SELECT channel_member.identity_id
    FROM rooms channel_room
    JOIN memberships channel_member ON channel_member.room_id=COALESCE(channel_room.parent_id,channel_room.id)
      AND channel_member.removed_at IS NULL
    JOIN identities channel_identity ON channel_identity.id=channel_member.identity_id
      AND channel_identity.kind='human'
    WHERE channel_room.id=${message}.room_id
      AND ${message}.presentation NOT IN ('system','card')
      AND channel_member.identity_id<>${message}.author_id
      AND ${channelMentionWrittenSql(sanitizedText, true)}`;
}

/**
 * The identities a message tags, read from its text and the Room's membership
 * AS IT STANDS — never from a snapshot taken when the message was written.
 *
 * A tag is therefore a live fact: renaming a handle, or removing the person it
 * named, changes who an old line reaches, and that is the intended meaning. A
 * message addresses whoever is in the Room under that handle now.
 *
 * Three rules ride along, each of them the durable behaviour the retired
 * stored-mention column used to carry:
 *  - the author never tags themself;
 *  - an ambiguous handle names NOBODY, rather than everyone who shares it;
 *  - a system line tags nobody at all. Its sentence names people as GRAMMAR —
 *    `@greeter did not answer @ada · only @bee may address @greeter` names
 *    three handles and is addressed to none of them. A system line reaches
 *    agents through the explicit wake list the server passes it
 *    (`system-line.ts`), and a person through the card rules in
 *    `background.ts`; reading its display text as an address would push a
 *    refusal to everybody it happened to mention by name.
 *
 * `message` is the SQL alias of the `messages` row being read.
 */
export function taggedIdentityIdsSql(message: string): string {
  return `ARRAY(
    WITH mention_text AS MATERIALIZED (
      SELECT ${withoutForwardCaptionSql(`${message}.text`)} text
    ), mention_members AS MATERIALIZED (
      SELECT tagged_roster_member.identity_id,beeline_workspace_handle(tagged.id,tagged_roster_member.workspace_id) handle
      FROM memberships tagged_roster_member JOIN identities tagged ON tagged.id=tagged_roster_member.identity_id
      WHERE tagged_roster_member.room_id=(SELECT COALESCE(parent_id,id) FROM rooms WHERE id=${message}.room_id)
        AND tagged_roster_member.removed_at IS NULL
    )
    SELECT tagged_member.identity_id
    FROM mention_members tagged_member CROSS JOIN mention_text
    WHERE ${message}.presentation NOT IN ('system','card')
      AND tagged_member.identity_id<>${message}.author_id
      AND tagged_member.handle IS NOT NULL AND btrim(tagged_member.handle)<>''
      AND ${handleWrittenIn('mention_text.text', 'tagged_member.handle', true)}
      AND NOT EXISTS (
        SELECT 1 FROM mention_members rival_member
        WHERE rival_member.identity_id<>tagged_member.identity_id
          AND btrim(ltrim(rival_member.handle,'@'))=btrim(ltrim(tagged_member.handle,'@'))
      )
    UNION
    SELECT channel_tag.identity_id FROM mention_text
    CROSS JOIN LATERAL (${channelTaggedMembersSql(message, 'mention_text.text')}) channel_tag
  )`;
}

/**
 * Whether one already-resolved current Room member is tagged by a message.
 *
 * Delivery queries already know the candidate recipient. Rebuilding the full
 * Room tag array for every message/device pair multiplies regex work by the
 * whole roster. Keep the same ambiguity rule while testing only that known
 * identity.
 *
 * `identityKindExpr` gates the `@channel` branch: only a `'human'` identity
 * can be reached by the broadcast token, so an agent recipient (pass the
 * literal `'agent'`) never matches it and is never woken by `@channel`.
 * Pass `includeChannel=false` when only an exact personal handle qualifies.
 */
export function tagsKnownIdentitySql(
  message: string,
  identityIdExpr: string,
  identityHandleExpr: string,
  identityKindExpr: string,
  includeChannel = true,
): string {
  // Human handles remain global. Keep their existing expression so common
  // human-only Tray reads do not resolve the same workspace address per row.
  identityHandleExpr = `(CASE WHEN ${identityKindExpr}='agent'
    THEN beeline_room_handle(${identityIdExpr},${message}.room_id) ELSE ${identityHandleExpr} END)`;
  return `(
    ${message}.presentation NOT IN ('system','card')
    AND (
      (
        ${identityHandleExpr} IS NOT NULL AND btrim(${identityHandleExpr})<>''
        AND ${handleWrittenIn(`${message}.text`, identityHandleExpr)}
        AND NOT EXISTS (
          SELECT 1 FROM memberships rival_member
          JOIN identities rival ON rival.id=rival_member.identity_id
          LEFT JOIN workspace_handles rival_address
            ON rival_address.workspace_id=rival_member.workspace_id AND rival_address.identity_id=rival.id
          WHERE rival_member.room_id=(SELECT COALESCE(parent_id,id) FROM rooms WHERE id=${message}.room_id) AND rival_member.removed_at IS NULL
            AND rival_member.identity_id<>${identityIdExpr}
            AND btrim(ltrim(CASE WHEN rival.kind='agent' THEN COALESCE(rival_address.handle,rival.handle) ELSE rival.handle END,'@'))=btrim(ltrim(${identityHandleExpr},'@'))
        )
      )
      ${includeChannel ? `OR (
        ${identityKindExpr}='human'
        AND ${identityIdExpr}<>${message}.author_id
        AND ${channelMentionWrittenSql(`${message}.text`)}
        AND EXISTS (
          SELECT 1 FROM rooms channel_room
          JOIN memberships channel_member
            ON channel_member.room_id=COALESCE(channel_room.parent_id,channel_room.id)
           AND channel_member.identity_id=${identityIdExpr}
           AND channel_member.removed_at IS NULL
          WHERE channel_room.id=${message}.room_id
        )
      )` : ''}
    )
  )`;
}
