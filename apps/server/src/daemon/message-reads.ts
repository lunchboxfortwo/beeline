import { CommandRefusalError } from '../command-refusal.js';
import { MESSAGE_PAGE_REPLY_EXCERPT_MAX, type DaemonAttachment, type RoomAttachmentResult, type RoomMessageResult } from '@beeline/api-contract/daemon';
import { roomAudienceCanReadSourceSql } from '../institutional-history.js';
import { mediaIdFromPublicUrl, mediaIdFromUrl } from '../media-ttl.js';
import type { DaemonContext } from './context.js';
import { Input, AccessDeniedError, daemonTranscriptVisibilitySql, markExpiredAttachments, messageLinkSql, seconds } from './values.js';
import { agentRoomMembershipJoins } from './access.js';
import { daemonReach } from './corner-messages.js';
import { deliveredMessage } from '../corner-brief.js';
import { cornerReviewerSql } from '../corner-reviewer.js';
import { privateHandoffReadableSql, unreadablePrivateHandoffSql } from '../private-handoff-access.js';

function boundMessageReplyExcerpt(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= MESSAGE_PAGE_REPLY_EXCERPT_MAX) return clean;
  return `${clean.slice(0, MESSAGE_PAGE_REPLY_EXCERPT_MAX - 1).trimEnd()}…`;
}

type ReadableMessageRow = {
  body: string;
  attachments: DaemonAttachment[];
  receipt_refs?: unknown;
  author_id?: string | null;
  author_handle?: string | null;
  created_at?: Date | null;
  reply_to_message_id?: string | null;
  reply_to_author_id?: string | null;
  reply_to_author_name?: string | null;
  reply_to_excerpt?: string | null;
  root_message_id?: string | null;
  request_author_id?: string | null;
  message_link?: string | null;
};

const readableParentSql = `parent.id=message.reply_to_message_id AND parent.room_id=message.room_id AND parent.deleted_at IS NULL AND NOT ${unreadablePrivateHandoffSql('parent', '$3', '$4::boolean')}`;

const messageMetadataColumns = `
  message.author_id,
  beeline_room_handle(message.author_id,message.room_id) author_handle,
  ${messageLinkSql('message')} message_link,
  message.created_at,
  CASE WHEN EXISTS(SELECT 1 FROM messages parent
   WHERE ${readableParentSql})
   THEN message.reply_to_message_id END reply_to_message_id,
  (SELECT parent.author_id FROM messages parent
   WHERE ${readableParentSql}) reply_to_author_id,
  (SELECT author.name FROM messages parent JOIN identities author ON author.id=parent.author_id
   WHERE ${readableParentSql}) reply_to_author_name,
  (SELECT left(parent.text,16001) FROM messages parent
   WHERE ${readableParentSql}) reply_to_excerpt,
  message.root_message_id,
  (SELECT request.author_id FROM messages request
   WHERE request.id=message.request_id AND request.room_id=message.room_id AND request.deleted_at IS NULL) request_author_id`;

const citedInBriefSql = (idExpr: string) =>
  `(${idExpr}=brief.source_message_id
    OR ${idExpr}=brief.approval_basis->>'sourceMessageId'
    OR EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(brief.intent_verbatim,'[]'::jsonb)) intent
      WHERE intent->>'sourceMessageId'=${idExpr}))`;

const reviewOnlyMessageMetadataColumns = `
  message.author_id,
  beeline_room_handle(message.author_id,message.room_id) author_handle,
  ${messageLinkSql('message')} message_link,
  message.created_at,
  CASE WHEN EXISTS(SELECT 1 FROM messages parent
   WHERE parent.id=message.reply_to_message_id AND parent.room_id=message.room_id
     AND parent.deleted_at IS NULL AND parent.presentation='message'
     AND ${citedInBriefSql('parent.id')})
   THEN message.reply_to_message_id END reply_to_message_id,
  (SELECT parent.author_id FROM messages parent
   WHERE parent.id=message.reply_to_message_id AND parent.room_id=message.room_id
     AND parent.deleted_at IS NULL AND parent.presentation='message'
     AND ${citedInBriefSql('parent.id')}) reply_to_author_id,
  (SELECT author.name FROM messages parent JOIN identities author ON author.id=parent.author_id
   WHERE parent.id=message.reply_to_message_id AND parent.room_id=message.room_id
     AND parent.deleted_at IS NULL AND parent.presentation='message'
     AND ${citedInBriefSql('parent.id')}) reply_to_author_name,
  (SELECT left(parent.text,16001) FROM messages parent
   WHERE parent.id=message.reply_to_message_id AND parent.room_id=message.room_id
     AND parent.deleted_at IS NULL AND parent.presentation='message'
     AND ${citedInBriefSql('parent.id')}) reply_to_excerpt,
  CASE WHEN EXISTS(SELECT 1 FROM messages root
   WHERE root.id=message.root_message_id AND root.room_id=message.room_id
     AND root.deleted_at IS NULL AND root.presentation='message'
     AND ${citedInBriefSql('root.id')})
   THEN message.root_message_id END root_message_id,
  (SELECT request.author_id FROM messages request
   WHERE request.id=message.request_id AND request.room_id=message.room_id
     AND request.deleted_at IS NULL AND request.presentation='message'
     AND ${citedInBriefSql('request.id')}) request_author_id`;

const readableMessage = daemonTranscriptVisibilitySql('message');
const privateHandoffBody = `COALESCE(
  CASE WHEN command.reason IN ('corner_review_needed','corner_review_dispatch')
    THEN command.private_payload->>'fullReviewText' END, command.private_payload->>'text')`;

// Briefs can name a full message ID or use the displayed abbreviation after
// "msg" or "message". An abbreviation must identify just one stored message.
function citesMessageSql(prose: string): string {
  return String.raw`EXISTS (
    SELECT 1 FROM regexp_matches(${prose},
      '(?:\m(?:msg|message)(?:[[:blank:]]+id)?[[:blank:]:]+\x60?([0-9a-f]{8,63})\M|\m([0-9a-f]{64})\M)', 'gi') citation(parts)
    WHERE lower(parts[2])=requested.id
      OR (starts_with(requested.id,lower(parts[1]))
        AND NOT EXISTS (
          SELECT 1 FROM messages other WHERE starts_with(other.id,lower(parts[1])) AND other.id<>requested.id
          UNION ALL
          SELECT 1 FROM agent_commands other WHERE other.private_payload IS NOT NULL
            AND starts_with(other.id,lower(parts[1])) AND other.id<>requested.id)))`;
}

// IDs in free text authorize a read only when the citer can open the source.
function citationAuthorCanReadSql(author: string): string {
  return `CASE WHEN command.id IS NOT NULL THEN ${privateHandoffReadableSql('command', author)}
    ELSE EXISTS (SELECT 1 FROM rooms citation_source ${agentRoomMembershipJoins('citation_source', author)}
      WHERE citation_source.id=source.id) END`;
}

/** A single-message grant from the addressed thread's current assignment. */
async function readReviewerCitation(
  ctx: DaemonContext, roomId: string, agentId: string, messageId: string,
): Promise<(ReadableMessageRow & { id: string }) | undefined> {
  const prefix = /^[0-9a-f]{8,63}$/.test(messageId);
  const match = (alias: string) => prefix ? `starts_with(${alias}.id,$3)` : `${alias}.id=$3`;
  const { rows } = await ctx.database.query<ReadableMessageRow & { id: string }>(
    String.raw`WITH requested AS (
      SELECT message.id FROM messages message WHERE ${match('message')}
      UNION
      SELECT command.id FROM agent_commands command WHERE ${match('command')} AND command.private_payload IS NOT NULL
    )
    SELECT requested.id,
      CASE WHEN command.id IS NOT NULL THEN ${privateHandoffBody}
        WHEN message.card_type='agent-command' THEN COALESCE(message.card->>'text',message.text) ELSE message.text END body,
      CASE WHEN command.id IS NOT NULL THEN command.private_payload->'attachments' ELSE message.attachments END attachments,
      COALESCE(command.private_payload->>'authorId',message.author_id) author_id
    FROM requested
    LEFT JOIN messages message ON message.id=requested.id
    LEFT JOIN agent_commands command ON command.id=requested.id AND command.private_payload IS NOT NULL
    JOIN rooms source ON source.id=COALESCE(command.room_id,message.room_id)
    JOIN rooms corner ON corner.id=$1 AND corner.workspace_id=source.workspace_id AND corner.archived_at IS NULL
    JOIN rooms parent ON parent.id=corner.parent_id
    JOIN corner_facts fact ON fact.corner_id=corner.id
    JOIN memberships workspace_member ON workspace_member.workspace_id=corner.workspace_id
      AND workspace_member.room_id IS NULL AND workspace_member.identity_id=$2 AND workspace_member.removed_at IS NULL
    WHERE ${readableMessage} AND ${cornerReviewerSql()}=$2
      AND (EXISTS (
        SELECT 1 FROM corner_brief_revisions brief WHERE brief.corner_id=corner.id
          AND ((brief.approval_basis->>'sourceMessageId'=requested.id AND brief.source_room_id=source.id
            AND brief.approval_basis->>'kind' IS DISTINCT FROM 'agent-initiated')
          OR (${citationAuthorCanReadSql('brief.author_id')} AND EXISTS (
            SELECT 1 FROM regexp_split_to_table(brief.spec, '(?n)^[[:blank:]]{0,3}#{1,6}[[:blank:]]+') section
            WHERE section ~* '^Provenance[[:blank:]#]*\r?\n' AND ${citesMessageSql('section')}))))
        OR EXISTS (
          SELECT 1 FROM agent_commands handoff
          LEFT JOIN messages transcript ON transcript.id=handoff.id
          WHERE handoff.agent_id=$2 AND handoff.private_payload->>'authorId'=fact.implementer_agent_id
            AND handoff.private_payload->>'fromRoomId'=corner.id::text
            AND handoff.private_payload->>'kind' IN ('order','report','message','reply')
            AND transcript.deleted_at IS NULL
            AND ${citationAuthorCanReadSql('fact.implementer_agent_id')}
            AND (handoff.private_payload->>'inReplyTo'=requested.id OR ${citesMessageSql("handoff.private_payload->>'text'")})))
    ORDER BY (requested.id=$3) DESC
    LIMIT 2`,
    [roomId, agentId, messageId],
  );
  if (rows[0]?.id === messageId || rows.length === 1) return rows[0];
  return undefined;
}

// A borrowed review source grants access only to the addressed transcript.
// A lookup outside the addressed chat must also respect its human audience.
const readableScope = `${readableMessage} AND (message.room_id=$1 OR (NOT $4::boolean AND EXISTS (
  SELECT 1 FROM rooms source ${agentRoomMembershipJoins('source', '$3')}
  JOIN rooms output ON output.id=$1 AND output.workspace_id=source.workspace_id
  WHERE source.id=message.room_id
    AND ${roomAudienceCanReadSourceSql('COALESCE(output.parent_id,output.id)', 'COALESCE(source.parent_id,source.id)')})))`;

async function workflowReceiptAttachments(
  ctx: DaemonContext, refs: unknown, roomId: string, agentId: string, borrowedSource: boolean,
): Promise<DaemonAttachment[]> {
  if (!ctx.objects || !Array.isArray(refs)) return [];
  const ids = new Set<string>();
  for (const ref of refs) {
    if (ref?.kind !== 'file' || typeof ref.url !== 'string') continue;
    const id = mediaIdFromPublicUrl(ref.url, ctx.objects.publicOrigin);
    if (id) ids.add(id);
  }
  if (!ids.size) return [];

  // Receipt links are agent-supplied. Resolve each through an original post
  // in the same readable scope before exposing its stored attachment metadata.
  const { rows } = await ctx.database.query<{ attachment: DaemonAttachment }>(
    `SELECT original.attachment
     FROM unnest($2::text[]) WITH ORDINALITY ref(id, position)
     CROSS JOIN LATERAL (
       SELECT file.attachment FROM messages message
       CROSS JOIN LATERAL jsonb_array_elements(message.attachments) file(attachment)
       WHERE message_attachment_media_ids(message.attachments) @> ARRAY[ref.id]
         AND file.attachment->>'url' LIKE '%/v1/media/' || ref.id
         AND ${readableScope}
         AND NOT EXISTS (SELECT 1 FROM agent_commands command
           WHERE command.id=message.id AND command.private_payload IS NOT NULL)
       ORDER BY (message.room_id=$1) DESC, message.created_at, message.id
       LIMIT 1
     ) original
     ORDER BY ref.position`,
    [roomId, [...ids], agentId, borrowedSource],
  );
  return rows.map(row => row.attachment);
}

  export async function daemonRoomMessage(
    ctx: DaemonContext, input: Input<'getRoomMessage'>, agentId: string, allowReviewerCitation = true,
  ): Promise<RoomMessageResult> {
    let borrowedSource = false;
    const access = await ctx.access(input.roomId, agentId).catch(async (error: unknown) => {
      if (!(error instanceof AccessDeniedError)) throw error;
      try {
        await ctx.reviewSourceAccess(input.roomId, agentId);
        borrowedSource = true;
      } catch (sourceError) {
        if (!(sourceError instanceof AccessDeniedError)) throw sourceError;
        await ctx.reach(input.roomId, agentId);
      }
    });
    if (!input.messageId || input.messageId.length > 128) throw new CommandRefusalError('invalid message id', 400);
    const offset = input.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000_000)
      throw new CommandRefusalError('invalid message offset', 400);
    const delivered = await deliveredMessage(ctx.database, input.messageId, agentId);
    if (delivered) input = { ...input, messageId: delivered.id };
    // Private hand-offs expose the command ID as their message ID.
    const handoff = (await ctx.database.query<{
      author_id: string; body: string;
      attachments: DaemonAttachment[]; readable: boolean; deleted: boolean;
    }>(
      `SELECT command.private_payload->>'authorId' author_id,
              ${privateHandoffBody} body,
              command.private_payload->'attachments' attachments,
              ${privateHandoffReadableSql('command', '$2', '$3::boolean')} readable,
              transcript.deleted_at IS NOT NULL deleted
       FROM agent_commands command
       LEFT JOIN messages transcript ON transcript.id=command.id
       WHERE command.id=$1 AND command.private_payload IS NOT NULL`,
      [input.messageId, agentId, borrowedSource],
    )).rows[0];
    if (handoff?.deleted) throw new CommandRefusalError('message not found in this chat', 404);
    let row: ReadableMessageRow | undefined = handoff
      ? (handoff.readable ? handoff : undefined)
      : (
      await ctx.database.query<ReadableMessageRow>(
        `SELECT CASE WHEN card_type='agent-command' THEN COALESCE(card->>'text',text) ELSE text END body,
                attachments,
                CASE WHEN card_type='workflow-handoff' THEN card->'receipt'->'refs' END receipt_refs,
                ${messageMetadataColumns}
         FROM messages message
         WHERE message.id=$2 AND ${readableScope}`,
        [input.roomId, input.messageId, agentId, borrowedSource],
      )
    ).rows[0];
    if (!row && !handoff && !borrowedSource) {
      // A dispatched review lends access to current brief citations only.
      // Keep this separate from Room access and requester-derived authority.
      row = (await ctx.database.query<ReadableMessageRow>(
        `SELECT message.text body,message.attachments,
                ${reviewOnlyMessageMetadataColumns}
         FROM messages message
         JOIN rooms corner ON corner.id=$1 AND corner.archived_at IS NULL
         JOIN rooms parent ON parent.id=corner.parent_id
         JOIN rooms source ON source.id=message.room_id AND source.workspace_id=corner.workspace_id
         JOIN corner_github_cache fact ON fact.corner_id=corner.id
         JOIN LATERAL (SELECT corner_brief_revisions.* FROM corner_brief_revisions
           WHERE corner_id=corner.id ORDER BY revision DESC LIMIT 1) brief
           ON brief.source_room_id=message.room_id
         WHERE message.id=$3 AND ${readableMessage} AND message.presentation='message'
           AND ${cornerReviewerSql()}=$2
           AND ${citedInBriefSql('message.id')}
           AND EXISTS(SELECT 1 FROM agent_commands command
             WHERE command.room_id=corner.id AND command.agent_id=$2
               AND command.state='pending' AND command.review_context IS NOT NULL
               AND command.review_context->>'headSha'=fact.lifecycle->'pr'->>'headSha'
               AND command.review_context->'pullRequest'=fact.lifecycle->'pr'->'number'
               AND command.review_context->>'briefRevision'=brief.revision::text)
         LIMIT 1`,
        [input.roomId,agentId,input.messageId],
      )).rows[0];
    }
    if (!row && allowReviewerCitation && access?.cornerReviewer) {
      const cited = await readReviewerCitation(ctx, input.roomId, agentId, input.messageId);
      if (cited) {
        row = cited;
        input = { ...input, messageId: cited.id };
      }
    }
    if (!row && handoff) throw new CommandRefusalError('message access denied: private hand-off', 403);
    if (!row) {
      // Literal prefix comparison avoids treating user-supplied % or _ as wildcards.
      // Resolve the entire readable scope before selecting a candidate.
      const candidates = await ctx.database.query<{ id: string }>(
        `SELECT message.id FROM messages message
         WHERE starts_with(message.id,$2) AND ${readableScope}
         ORDER BY message.id LIMIT 21`,
        [input.roomId, input.messageId, agentId, borrowedSource],
      );
      if (candidates.rows.length > 1)
        throw new CommandRefusalError(`ambiguous message id: ${candidates.rows.slice(0, 20).map(candidate => candidate.id).join(', ')}${candidates.rows.length > 20 ? ' (more matches; use a longer id)' : ''}`, 400);
      if (candidates.rows.length === 1 && candidates.rows[0]!.id !== input.messageId)
        return ctx.roomMessage({ ...input, messageId: candidates.rows[0]!.id }, agentId, allowReviewerCitation);
      if (borrowedSource) throw new AccessDeniedError();
      // Existing messages outside the readable scope are refusals, not misses:
      // download_attachment must preserve forbidden rather than not_found.
      const elsewhere = await ctx.database.query(
        `SELECT 1 FROM messages message
         WHERE message.id=$1 AND ${readableMessage}`,
        [input.messageId],
      );
      if (elsewhere.rowCount) throw new CommandRefusalError('message access denied from this chat', 403);
      throw new CommandRefusalError('message not found in this chat', 404);
    }
    let body = row.body;
    if (offset) {
      const characters = [...body];
      if (offset > characters.length) throw new CommandRefusalError('offset exceeds message body', 400);
      body = characters.slice(offset).join('');
    }
    const files = row.attachments ?? [];
    const referencedFiles = await workflowReceiptAttachments(ctx, row.receipt_refs, input.roomId, agentId, borrowedSource);
    const allFiles = referencedFiles.length ? [...files, ...referencedFiles] : files;
    const attachments = markExpiredAttachments(allFiles, await ctx.expiredMediaIds(allFiles));
    const replyExcerpt =
      typeof row.reply_to_excerpt === 'string' && row.reply_to_excerpt.trim()
        ? boundMessageReplyExcerpt(row.reply_to_excerpt)
        : undefined;
    return {
      messageId: input.messageId,
      body,
      attachments: await ctx.withStoredDigests(attachments),
      ...(row.author_id ? { authorId: row.author_id } : {}),
      ...(row.author_handle ? { authorHandle: row.author_handle } : {}),
      ...(row.message_link ? { messageLink: row.message_link } : {}),
      ...(row.created_at ? { createdAt: seconds(row.created_at) } : {}),
      ...(row.reply_to_message_id
        ? {
            repliesTo: {
              messageId: row.reply_to_message_id,
              ...(row.reply_to_author_id ? { authorId: row.reply_to_author_id } : {}),
              ...(row.reply_to_author_name ? { authorName: row.reply_to_author_name } : {}),
              ...(replyExcerpt ? { excerpt: replyExcerpt } : {}),
            },
          }
        : {}),
      ...(row.root_message_id ? { rootMessageId: row.root_message_id } : {}),
      ...(row.request_author_id ? { requestAuthorId: row.request_author_id } : {}),
    };
  }


  /** Locate candidates only; the existing message/brief reads decide reach. */
  export async function daemonRoomAttachment(ctx: DaemonContext, input: Input<'getRoomMessage'>, agentId: string): Promise<RoomAttachmentResult> {
    const wanted = input.attachmentId!.trim().toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(wanted))
      throw new CommandRefusalError('no attachment with this id is visible from this address', 404);
    const candidates = input.messageId ? [{id:input.messageId}] : (await ctx.database.query<{ id: string }>(
      `SELECT message.id FROM messages message
       WHERE ${readableMessage} AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(message.attachments) file
         WHERE file->>'mediaId'=$1 OR file->>'url' LIKE '%/v1/media/' || $1)
       UNION
       SELECT command.id FROM agent_commands command WHERE EXISTS (
         SELECT 1 FROM jsonb_array_elements(command.private_payload->'attachments') file
         WHERE file->>'mediaId'=$1 OR file->>'url' LIKE '%/v1/media/' || $1)`, [wanted])).rows;
    for (const candidate of candidates) {
      try {
        const message = await daemonRoomMessage(ctx, { ...input, attachmentId: undefined, messageId: candidate.id }, agentId, false);
        const attachment = message.attachments.find(file => file.attachmentId === wanted);
        if (attachment) {
          const source = await ctx.database.query('SELECT 1 FROM messages WHERE id=$1 AND deleted_at IS NULL', [message.messageId]);
          return {attachmentId:wanted, messageId:source.rowCount ? message.messageId : null, attachment};
        }
      } catch (error) {
        if (!(error instanceof AccessDeniedError) &&
            !(error instanceof CommandRefusalError && [403,404].includes(error.status))) throw error;
      }
    }
    if (input.messageId) throw new CommandRefusalError('no attachment with this id is visible from this address', 404);
    const briefs = await ctx.database.query<{ corner_id: string; attachments: import('@beeline/api-contract/daemon').CornerBriefAttachment[] }>(
      `SELECT corner_id,attachments FROM corner_brief_revisions brief WHERE EXISTS (
         SELECT 1 FROM jsonb_array_elements(brief.attachments) file WHERE file->>'objectId'=$1)
       ORDER BY revision DESC`, [wanted]);
    for (const brief of briefs.rows) {
      try { await daemonReach(ctx, brief.corner_id, agentId); }
      catch (error) { if (error instanceof AccessDeniedError) continue; throw error; }
      const file = brief.attachments.find(file => file.objectId === wanted)!;
      return { attachmentId:wanted, messageId:null, attachment: {
        attachmentId:wanted, url: `/v1/media/${wanted}`, name: file.title, mimeType: file.mime,
        size: file.size, sha256: file.sha256,
      } };
    }
    throw new CommandRefusalError('no attachment with this id is visible from this address', 404);
  }


  /** Each ready attachment's stored sha256, so a helper can skip re-downloading bytes it holds. */
  export async function daemonWithStoredDigests(ctx: DaemonContext,
    attachments: readonly DaemonAttachment[],
  ): Promise<DaemonAttachment[]> {
    const ids = attachments.flatMap((attachment) => mediaIdFromUrl(attachment.url) ?? []);
    if (!ids.length) return [...attachments];
    const digests = new Map(
      (
        await ctx.database.query<{ id: string; sha256: string }>(
          `SELECT id::text id,sha256 FROM objects WHERE id=ANY($1::uuid[]) AND state='ready'`,
          [ids],
        )
      ).rows.map((object) => [object.id, object.sha256]),
    );
    return attachments.map((attachment) => {
      const attachmentId = mediaIdFromUrl(attachment.url);
      if (!attachmentId) return attachment;
      const sha256 = digests.get(attachmentId);
      return {...attachment, attachmentId, ...(sha256 ? {sha256} : {})};
    });
  }


  /** Media ids these attachments name whose bytes are past the TTL (`media-ttl.ts`). */
  export async function daemonExpiredMediaIds(ctx: DaemonContext,
    attachments: readonly DaemonAttachment[],
  ): Promise<ReadonlySet<string>> {
    const ids = new Set<string>();
    for (const attachment of attachments) {
      const id = mediaIdFromUrl(attachment.url);
      if (id) ids.add(id);
    }
    if (!ids.size) return ids;
    const expired = await ctx.database.query<{ id: string }>(
      `SELECT id::text id FROM object_expirations WHERE id=ANY($1::uuid[])`,
      [[...ids]],
    );
    return new Set(expired.rows.map((row) => row.id));
  }
