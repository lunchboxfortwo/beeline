import { fixCornerText, type ThreadApproverLink } from '@beeline/api-contract/daemon';
import { systemMessage } from '@beeline/api-contract/system-message-catalog';
import { randomUUID } from 'node:crypto';
import { authorizeCommandOutput } from '../agent-command.js';
import { ExpectedRefusalError } from '../command-refusal.js';
import { assertCornerCommandTarget,CommandRefusalError } from '../commander.js';
import { deleteCornerBranchBestEffort } from '../corner-branch-cleanup.js';
import { cornerBriefRevisionHash,currentCornerBrief,resolveCornerBriefApproval,resolveCornerBriefAttachments,resolvePendingCornerBriefAttachments,validateCornerBrief } from '../corner-brief.js';
import { closeCornerPullRequestBestEffort,closeCornerState,lockCornerArchivalAuthority } from '../corner-close.js';
import { setCornerHold } from '../corner-holds.js';
import { advanceCorner,createCornerFacts,lockCornerLifecycle } from '../corner-lifecycle.js';
import { cornerObjectiveSql,readCornerObjective } from '../corner-objective.js';
import { cornerKindSql,cornerOpeningSql,cornerRequestSql } from '../corner-opening.js';
import { setCornerReviewer } from '../corner-reviewer.js';
import { cornerImplementerSql,cornerOwnerSql } from '../corner-worker.js';
import { type SqlDatabase } from '../database.js';
import { joinRooms } from '../membership-join.js';
import { systemLine } from '../system-line.js';
import { daemonAccess,daemonIdentity } from './access.js';
import type { DaemonContext } from './context.js';
import { daemonReach,daemonWriteResult } from './corner-messages.js';
import { daemonCheckReviewerAuthors } from './corner-reads.js';
import { daemonBriefAttachmentRooms } from './corner-reports.js';
import { Input } from './values.js';
import { modelText } from '../message-origin.js';
import { normalizedThreadWorkItems } from '../work-item-threads.js';
import { normalizeWorkTitle, promoteBacklogTaskInThread, recordBacklogThreadResumed } from '../work-board.js';

const CORNER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;



  export async function daemonCreateCorner(ctx: DaemonContext, input: Input<'createCorner'>, agentId: string) {
    // Validate even an idempotent opening retry; prior creation is not consent.
    if (input.hold === true) await resolveCornerBriefApproval(ctx.database, [],
      { spec: 'Merge hold', approval: { sourceMessageId: input.sourceMessageId ?? '' } }, [],
      undefined, undefined, undefined, { agentId });
    // Spaces in a name become hyphens. A long objective is cut on a word boundary.
    const fixedName = fixCornerText('name', input.name);
    const fixedObjective = fixCornerText('objective', input.objective);
    const name = fixedName.text;
    const objective = fixedObjective.text;
    const textNotes = [fixedName.note, fixedObjective.note].filter((note): note is string => Boolean(note));
    if (input.brief) validateCornerBrief(input.brief);
    const idempotencyKey = input.idempotencyKey ?? input.requestId;
    if (!idempotencyKey || idempotencyKey.length > 128) {
      throw new Error('invalid thread idempotency key');
    }
    await daemonAccess(ctx, input.roomId, agentId);
    // A turn inside a corner opens its new corner beside it, in the parent
    // Room: corners do not nest. `commandRoomId` is where the turn's command
    // lives; `roomId` is the Room the new corner belongs to.
    const commandRoomId = input.roomId;
    const host = (
      await ctx.database.query<{ parent_id: string | null }>(
        `SELECT parent_id FROM rooms WHERE id=$1`,
        [commandRoomId],
      )
    ).rows[0];
    const targetRoomId = input.targetRoomId ?? host?.parent_id ?? commandRoomId;
    const target = (await ctx.database.query<{ parent_id: string | null }>(`SELECT parent_id FROM rooms WHERE id=$1`, [targetRoomId])).rows[0];
    const roomId = target?.parent_id ?? targetRoomId;
    if (roomId !== commandRoomId) await daemonAccess(ctx, roomId, agentId);
    const parent = (
      await ctx.database.query<{
        workspace_id: string;
        repository_key: string | null;
        repository_resolution: string;
      }>(`SELECT workspace_id,repository_key,repository_resolution FROM rooms WHERE id=$1`, [
        roomId,
      ])
    ).rows[0]!;
    // A corner is repository work exactly when its parent Room has a
    // repository (or the caller names one). A corner in a Room without one
    // works in a scratch workspace and never opens a pull request.
    const repositoryWork =
      Boolean(input.repository) ||
      parent.repository_resolution === 'repository' ||
      Boolean(parent.repository_key);
    if (repositoryWork && !input.brief)
      throw new Error('a brief is required for repository threads');
    const normalizedWorkItems = normalizedThreadWorkItems(input.workItems);
    if (normalizedWorkItems.length > 1) {
      throw new CommandRefusalError('a thread promotes at most one backlog task; pass one task id in workItems', 400);
    }
    let cornerId: string = randomUUID();
    let effectiveName: string = name;
    let resumedThread = false;
    let approvedBy: ThreadApproverLink | undefined;
    let implementerHandle: string | undefined;
    const opener = await daemonIdentity(ctx, agentId);
    await ctx.database.transaction(async (db) => {
      // Opening a corner is idempotent for one confirmed tool call while that
      // corner remains active. Locking the parent closes the read/insert race:
      // a concurrent retry waits, sees the winner, and returns its id without
      // creating another Room, command, or open card.
      await db.query(`SELECT id FROM rooms WHERE id=$1 FOR UPDATE`, [roomId]);
      const existing = (
        await db.query<{
          corner_id: string;
          name: string;
          objective: string;
          owner_agent_id: string;
          created_by: string;
          request_id: string;
          repository_key: string | null;
          repository_target_branch: string;
          brief_revision: number | null;
          brief_revision_hash: string | null;
          brief_change: string | null;
          brief_attachments: import('@beeline/api-contract/daemon').CornerBriefAttachment[] | null;
          opening_work_items: string[] | null;
        }>(
          `SELECT child.id::text corner_id,child.name,${cornerObjectiveSql('child')} objective,${cornerOwnerSql('child.id')} owner_agent_id,child.created_by,
                  ${cornerRequestSql('child.id')} request_id,child.repository_key,child.repository_target_branch,
                  initial.revision brief_revision,
                  initial.revision_hash brief_revision_hash,initial.change brief_change,
                  initial.attachments brief_attachments,
                  ARRAY(SELECT jsonb_array_elements_text(COALESCE(opening.private_payload->'workItems','[]'::jsonb))) opening_work_items
           FROM rooms child
           JOIN corner_facts fact ON fact.corner_id=child.id
           LEFT JOIN LATERAL (${cornerOpeningSql('child.id')}) opening ON true
           LEFT JOIN corner_brief_revisions initial
             ON initial.corner_id=child.id AND initial.revision=1
           WHERE child.parent_id=$1
             AND COALESCE(opening.private_payload->>'openKey',${cornerRequestSql('child.id')})=$2
             AND child.archived_at IS NULL
           ORDER BY child.created_at,child.id
           LIMIT 1`,
          [roomId, idempotencyKey],
        )
      ).rows[0];
      let implementerAgentId = agentId;
      if (existing && input.implementer !== undefined) {
        // A retry validates the original assignee, even after departure; it never
        // searches other identities that happen to share the requested handle.
        const named = (await db.query<{ id: string }>(
          `SELECT id FROM identities
           WHERE id=$3 AND kind='agent' AND beeline_room_handle(id,$1)=$2`,
          [roomId,input.implementer,existing.owner_agent_id],
        )).rows[0];
        implementerAgentId = named?.id ?? '';
      }
      if (existing) {
        const sameAttachments =
          (input.brief?.attachments?.length ?? 0) <= (existing.brief_attachments?.length ?? 0) &&
          (input.brief?.attachments ?? []).every((item, index) => {
            const saved = existing.brief_attachments?.[index];
            return (
              saved?.objectId === item.objectId.toLowerCase() &&
              saved.purpose === item.purpose.trim() &&
              saved.required === item.required
            );
          });
        const sameBrief = input.brief
          ? existing.brief_revision_hash ===
              cornerBriefRevisionHash(input.brief, existing.brief_attachments ?? []) &&
            existing.brief_change === (input.brief.change ?? null) &&
            sameAttachments
          : existing.brief_revision === null;
        // A retry names the same task the first open promoted, or it is a different assignment.
        const recordedWorkItems = normalizedThreadWorkItems(existing.opening_work_items ?? undefined);
        const sameWorkItems = recordedWorkItems.join('\n') === normalizedWorkItems.join('\n');
        const promotedNameMatches =
          sameWorkItems && normalizedWorkItems.length === 1 && existing.corner_id === normalizedWorkItems[0];
        if (
          !sameWorkItems ||
          existing.owner_agent_id !== implementerAgentId ||
          existing.created_by !== agentId ||
          existing.request_id !== input.requestId ||
          (!promotedNameMatches && existing.name !== name) ||
          existing.objective !== objective ||
          existing.repository_key !== (input.repository ?? null) ||
          existing.repository_target_branch !== (input.targetBranch ?? 'main') ||
          !sameBrief
        ) {
          const mismatches = [
            existing.owner_agent_id !== implementerAgentId && 'implementer',
            existing.created_by !== agentId && 'opener',
            existing.request_id !== input.requestId && 'request',
            !promotedNameMatches && existing.name !== name && 'name',
            existing.objective !== objective && 'objective',
            existing.repository_key !== (input.repository ?? null) && 'repository',
            existing.repository_target_branch !== (input.targetBranch ?? 'main') && 'target branch',
            !sameBrief && 'brief',
            !sameWorkItems && 'work items',
          ].filter(Boolean);
          throw new Error(
            `thread assignment conflict: idempotency key was already used for a different assignment (${mismatches.join(', ')})`,
          );
        }
        cornerId = existing.corner_id;
        effectiveName = existing.name;
        const current = await currentCornerBrief(db, cornerId);
        if (current?.approval) {
          approvedBy = {
            identityId: current.approval.approvedBy,
            ...(current.approval.approverName ? { name: current.approval.approverName } : {}),
            ...(current.approval.sourceMessageId ? { sourceMessageId: current.approval.sourceMessageId } : {}),
            ...(current.approval.kind ? { kind: current.approval.kind } : {}),
          };
        }
        implementerHandle =
          (await db.query<{ handle: string | null }>('SELECT beeline_room_handle($1,$2) handle', [existing.owner_agent_id, roomId])).rows[0]?.handle ??
          input.implementer;
        return;
      }
      let promotedTask: { id: string; title: string | null; objective: string | null } | undefined;
      let parkedThread: { id: string; name: string } | undefined;
      const resumeEffectKey = `${idempotencyKey}:${agentId}:${input.requestId}`;
      if (normalizedWorkItems.length === 1) {
        const taskId = normalizedWorkItems[0]!;
        if (CORNER_UUID_RE.test(taskId)) {
          const resumedExisting = (
            await db.query<{
              corner_id: string;
              name: string;
              reachable_implementer_id: string | null;
            }>(
              `SELECT child.id::text corner_id,child.name,
                      (SELECT i.id FROM identities i
                       LEFT JOIN work_items w ON w.id=child.id::text
                       JOIN room_access a ON a.room_id=$2 AND a.identity_id=i.id AND a.removed_at IS NULL
                       WHERE i.id=COALESCE(fact.implementer_agent_id,w.assignee_id) AND i.kind='agent'
                       LIMIT 1) reachable_implementer_id
               FROM rooms child
               JOIN corner_facts fact ON fact.corner_id=child.id
               WHERE child.id=$1::uuid AND child.parent_id=$2 AND child.archived_at IS NULL
                 AND (
                   COALESCE(fact.machine->'effects','[]'::jsonb) @> jsonb_build_array('resume:' || $3::text)
                   OR EXISTS(
                     SELECT 1 FROM agent_commands cmd
                     WHERE cmd.room_id=child.id AND cmd.reason='corner_objective'
                       AND cmd.private_payload->>'openKey'=$4
                   )
                 )`,
              [taskId, roomId, resumeEffectKey, idempotencyKey],
            )
          ).rows[0];
          if (resumedExisting) {
            cornerId = resumedExisting.corner_id;
            effectiveName = resumedExisting.name;
            resumedThread = true;
            const current = await currentCornerBrief(db, cornerId);
            if (current?.approval) {
              approvedBy = {
                identityId: current.approval.approvedBy,
                ...(current.approval.approverName ? { name: current.approval.approverName } : {}),
                ...(current.approval.sourceMessageId ? { sourceMessageId: current.approval.sourceMessageId } : {}),
                ...(current.approval.kind ? { kind: current.approval.kind } : {}),
              };
            }
            implementerHandle = resumedExisting.reachable_implementer_id
              ? ((await db.query<{ handle: string | null }>('SELECT beeline_room_handle($1,$2) handle', [resumedExisting.reachable_implementer_id, roomId])).rows[0]?.handle ?? undefined)
              : undefined;
            return;
          }
        }
        promotedTask = (
          await db.query<{ id: string; title: string | null; objective: string | null }>(
            `SELECT w.id,w.title,w.objective FROM work_items w
             WHERE w.id=$1 AND w.room_id=$2 AND w.source_message_id IS NULL
               AND NOT EXISTS(SELECT 1 FROM rooms thread WHERE thread.id::text=w.id)
             FOR UPDATE OF w`,
            [taskId, roomId],
          )
        ).rows[0];
        if (!promotedTask) {
          parkedThread = CORNER_UUID_RE.test(taskId)
            ? (
                await db.query<{ id: string; name: string }>(
                  `SELECT r.id::text id,r.name FROM rooms r
                   JOIN corner_facts f ON f.corner_id=r.id
                   WHERE r.id=$1::uuid AND r.parent_id=$2 AND r.archived_at IS NULL
                     AND f.machine->>'backlog'='true'
                   FOR UPDATE OF r, f`,
                  [taskId, roomId],
                )
              ).rows[0]
            : undefined;
          if (!parkedThread) {
            throw new CommandRefusalError(
              `workItems must be task ids in the thread's parent chat: ${taskId}`,
              400,
            );
          }
          cornerId = parkedThread.id;
          effectiveName = parkedThread.name;
          resumedThread = true;
        } else {
          if (CORNER_UUID_RE.test(promotedTask.id)) cornerId = promotedTask.id.toLowerCase();
          effectiveName = normalizeWorkTitle(promotedTask.title ?? undefined) ?? name;
        }
      }
      await lockCornerLifecycle(db, cornerId);
      if (input.implementer !== undefined) {
        const implementer = (
          await db.query<{ id: string; kind: string }>(
            `SELECT identity.id,identity.kind FROM memberships member
             JOIN identities identity ON identity.id=member.identity_id
             WHERE member.room_id=$1 AND member.removed_at IS NULL AND beeline_workspace_handle(identity.id,member.workspace_id)=$2
             FOR SHARE OF member,identity`,
            [roomId, input.implementer],
          )
        ).rows[0];
        if (!implementer) throw new ExpectedRefusalError('implementer must be a current member of the parent chat');
        if (implementer.kind !== 'agent') throw new Error('implementer must be an agent');
        implementerAgentId = implementer.id;
      }
      const parentCommand = await authorizeCommandOutput(db, commandRoomId, agentId, input.requestId);
      const commissionedBy = (
        await db.query<{ author_id: string }>(
          `SELECT message.author_id FROM messages message
           JOIN identities requester ON requester.id=message.author_id AND requester.kind='human'
           WHERE message.id=$1`,
          [parentCommand.root_source_message_id],
        )
      ).rows[0]?.author_id;
      if (parkedThread) {
        // Preserve the parked thread's existing brief, objective, and implementer; changing them
        // requires the normal thread-scoped revise_thread / claim_thread authority paths.
        await recordBacklogThreadResumed(db, cornerId, agentId);
        if (input.hold === true) {
          await setCornerHold(db, { cornerId, sourceMessageId: input.sourceMessageId }, commissionedBy ?? agentId, agentId);
        }
        const current = await currentCornerBrief(db, cornerId);
        if (current?.approval) {
          approvedBy = {
            identityId: current.approval.approvedBy,
            ...(current.approval.approverName ? { name: current.approval.approverName } : {}),
            ...(current.approval.sourceMessageId ? { sourceMessageId: current.approval.sourceMessageId } : {}),
            ...(current.approval.kind ? { kind: current.approval.kind } : {}),
          };
        }
        const existingImplementer = (
          await db.query<{ id: string }>(
            `SELECT i.id FROM corner_facts f
             LEFT JOIN work_items w ON w.id=f.corner_id::text
             JOIN identities i ON i.id=COALESCE(f.implementer_agent_id,w.assignee_id) AND i.kind='agent'
             JOIN room_access a ON a.room_id=$2 AND a.identity_id=i.id AND a.removed_at IS NULL
             WHERE f.corner_id=$1`,
            [cornerId, roomId],
          )
        ).rows[0]?.id;
        const from = { agent: agentId, place: commandRoomId };
        const resumeCommand = existingImplementer
          ? {
              roomId: cornerId,
              agentId: existingImplementer,
              sourceMessageId: null,
              privatePayload: {
                objective: await readCornerObjective(db, cornerId),
                text: modelText(`Moved back to In progress from Backlog. Resume work on ${effectiveName}.`),
                authorId: from.agent,
                fromRoomId: from.place,
                kind: 'message' as const,
                route: { from, to: { agent: existingImplementer, place: cornerId } },
                openKey: idempotencyKey,
                workItems: normalizedWorkItems,
              },
              reason: 'corner_objective',
              parent: parentCommand,
              retainDepth: true,
            }
          : undefined;
        await advanceCorner(db, cornerId, {
          kind: 'backlog',
          backlog: false,
          openKey: resumeEffectKey,
          ...(resumeCommand ? { command: resumeCommand } : {}),
        });
        implementerHandle = existingImplementer
          ? ((await db.query<{ handle: string | null }>('SELECT beeline_room_handle($1,$2) handle', [existingImplementer, roomId])).rows[0]?.handle ?? undefined)
          : undefined;
        return;
      }
      await db.query(
        `INSERT INTO rooms(id,workspace_id,parent_id,created_by,name,repository_key,repository_target_branch) VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [
          cornerId,
          parent.workspace_id,
          roomId,
          agentId,
          effectiveName,
          input.repository ?? null,
          input.targetBranch ?? 'main',
        ],
      );
      await createCornerFacts(db, cornerId);
      if (promotedTask) {
        await promoteBacklogTaskInThread(db, {
          taskId: promotedTask.id,
          cornerId,
          effectiveName,
          objective,
          implementerAgentId,
          actorId: agentId,
        });
      }
      if (input.hold === true) {
        await setCornerHold(db, { cornerId, sourceMessageId: input.sourceMessageId }, commissionedBy ?? agentId, agentId);
      }
      if (input.brief) {
        const sourceRoomIds = [...new Set([roomId, commandRoomId])];
        const explicitAttachments = await resolveCornerBriefAttachments(
          db,
          input.brief.attachments?.length
            ? await daemonBriefAttachmentRooms(ctx, db, sourceRoomIds, cornerId, agentId, parentCommand)
            : sourceRoomIds,
          input.brief,
          { roomId: commandRoomId, agentId, requestId: input.requestId },
        );
        const attachments = [
          ...explicitAttachments,
          ...(await resolvePendingCornerBriefAttachments(db, {
            roomId: commandRoomId,
            agentId,
            requestId: input.requestId,
            excluding: explicitAttachments.map((attachment) => attachment.objectId),
          })),
        ];
        if (attachments.length > 16) throw new Error('thread brief has too many attachments');
        const authority = await resolveCornerBriefApproval(
          db,
          sourceRoomIds,
          input.brief,
          attachments,
          parentCommand.private_payload ? parentCommand.id : parentCommand.root_source_message_id,
          undefined,
          { agentId, roomId },
        );
        const approverName =
          (await db.query<{ name: string | null }>('SELECT NULLIF(name,\'\') name FROM identities WHERE id=$1', [authority.approvalBasis.approvedBy])).rows[0]?.name ?? undefined;
        approvedBy = {
          identityId: authority.approvalBasis.approvedBy,
          ...(approverName ? { name: approverName } : {}),
          ...(authority.approvalBasis.sourceMessageId ? { sourceMessageId: authority.approvalBasis.sourceMessageId } : {}),
          ...(authority.approvalBasis.kind ? { kind: authority.approvalBasis.kind } : {}),
        };
        await db.query(
          `INSERT INTO corner_brief_revisions(
             corner_id,revision,spec,approval_basis,revision_hash,change,author_id,
             source_room_id,source_message_id,attachments,objective
           ) VALUES($1,1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            cornerId,
            input.brief.spec.trim(),
            JSON.stringify(authority.approvalBasis),
            authority.revisionHash,
            input.brief.change ?? null,
            agentId,
            authority.sourceRoomId,
            input.brief.approval?.sourceMessageId,
            JSON.stringify(attachments),
            objective,
          ],
        );
      }
      const from = { agent: agentId, place: commandRoomId };
      const taskText=implementerAgentId===agentId
        ? parentCommand.message?.body ?? parentCommand.private_payload?.text ?? input.brief?.spec ?? objective
        : input.brief?.spec ?? objective;
      await advanceCorner(db, cornerId, {
        kind: 'open',
        command: {
          roomId: cornerId,
          agentId: implementerAgentId,
          sourceMessageId: null,
          privatePayload: { objective, text: modelText(taskText),authorId:from.agent,fromRoomId:from.place,
            kind:'message',route:{from,to:{agent:implementerAgentId,place:cornerId}},openKey:idempotencyKey,
            ...(normalizedWorkItems.length ? { workItems: normalizedWorkItems } : {}) },
          reason: 'corner_objective',
          parent: parentCommand,
          retainDepth: true,
        },
      });
      // Only a real message in the command's transcript is a call site. Private
      // orders/reports have no message row; automatic wakes must not borrow a root.
      const source = (
        await db.query<{ id: string }>(
          `SELECT id FROM messages WHERE id=$1 AND room_id=$2
             AND presentation='message' AND system_event IS NULL AND deleted_at IS NULL`,
          [parentCommand.source_message_id, commandRoomId],
        )
      ).rows[0];
      // Only the message that requested the corner gets an opening line.
      const destinations = source ? [{ roomId: commandRoomId, sourceMessageId: source.id }] : [];
      for (const destination of destinations) {
        await systemLine(db, {
          roomId: destination.roomId,
          subject: { kind: 'agent', id: agentId, name: opener.name },
          verb: systemMessage("daemon-service.opened-a-corner"),
          kind: destination.roomId === roomId ? 'corner-opened' : undefined,
          object: { text: effectiveName, id: cornerId },
          presentation: 'card',
          cardType: 'daemon-fact',
          card: { type: 'corner-open', cornerId, name: effectiveName,
            objective: destination.roomId === roomId ? effectiveName : objective,
            ...(destination.sourceMessageId ? { sourceMessageId: destination.sourceMessageId } : {}) },
          afterMessageId: destination.sourceMessageId,
        });
      }
      implementerHandle =
        (await db.query<{ handle: string | null }>('SELECT beeline_room_handle($1,$2) handle', [implementerAgentId, roomId])).rows[0]?.handle ??
        input.implementer;

    });
    const warnings = [...textNotes, ...(!resumedThread && input.brief ? validateCornerBrief(input.brief, repositoryWork) : [])];
    const receiptParts = [`${resumedThread ? 'Resumed' : 'Opened'} thread ${effectiveName}`];
    if (implementerHandle) receiptParts.push(`assigned @${implementerHandle.replace(/^@/, '')}`);
    if (approvedBy) receiptParts.push(`approved by ${approvedBy.name || approvedBy.identityId.slice(0, 8)}`);
    return {
      cornerId,
      name: effectiveName,
      ...(implementerHandle ? { implementer: implementerHandle } : {}),
      ...(approvedBy ? { approvedBy } : {}),
      receipt: receiptParts.join(' · '),
      ...(warnings.length ? { warnings } : {}),
    };
  }

  export async function daemonReviseCornerBrief(ctx: DaemonContext, input: Input<'reviseCornerBrief'>, agentId: string) {
    let draft = input.brief;
    if (!draft.change?.trim())
      throw new CommandRefusalError('thread brief revision requires a change description', 400);
    const brief = await ctx.database.transaction(async (db) => {
      await lockCornerLifecycle(db, input.cornerId);
      const corner = (
        await db.query<{
          name: string;
          parent_id: string;
          repository_backed: boolean;
          owner_agent_id: string | null;
          implementer_agent_id: string | null;
          kind: string;
        }>(
          `SELECT room.name,room.parent_id,${cornerOwnerSql('room.id')} owner_agent_id,${cornerImplementerSql('fact', 'room')} implementer_agent_id,
             ${cornerKindSql('room.id')} kind,EXISTS(SELECT 1 FROM rooms parent WHERE parent.id=room.parent_id
               AND (parent.repository_resolution='repository' OR parent.repository_key IS NOT NULL)) repository_backed FROM rooms room
         JOIN corner_facts fact ON fact.corner_id=room.id
         WHERE room.id=$1 AND room.archived_at IS NULL FOR UPDATE OF room`,
          [input.cornerId],
        )
      ).rows[0];
      // The commander approves directly; other reachable agents need a cited approval.
      if (!corner?.parent_id) throw new CommandRefusalError('thread brief revision denied', 403);
      await daemonReach(ctx, input.cornerId, agentId, db).catch(() => {
        throw new CommandRefusalError('thread brief revision denied', 403);
      });
      // A copied read projection with no message citation reads as no citation.
      if (draft.approval && (draft.approval.sourceMessageId === '' ||
          draft.approval.sourceMessageId === undefined))
        draft = { ...draft, approval: undefined };
      validateCornerBrief(draft);
      const commandRoomId = input.roomId ?? input.cornerId;
      const command = await authorizeCommandOutput(db, commandRoomId, agentId, input.requestId);
      await assertCornerCommandTarget(db, command.room_id, input.cornerId);
      const current = await currentCornerBrief(db, input.cornerId);
      if ((current?.revision ?? 0) !== input.expectedRevision)
        throw new CommandRefusalError('thread brief revision changed; read the current assignment', 409);
      const opening = (
        await db.query<{ source_room_id: string }>(
          `SELECT first.source_room_id FROM (
             SELECT source_room_id FROM corner_brief_revisions
             WHERE corner_id=$1 ORDER BY revision ASC LIMIT 1
           ) first JOIN memberships member ON member.room_id=first.source_room_id
           WHERE member.identity_id=$2 AND member.removed_at IS NULL`,
          [input.cornerId, agentId],
        )
      ).rows[0];
      const sourceRoomIds = [corner.parent_id, input.cornerId, commandRoomId];
      if (opening && !sourceRoomIds.includes(opening.source_room_id))
        sourceRoomIds.push(opening.source_room_id);
      const explicitAttachments = await resolveCornerBriefAttachments(
        db,
        draft.attachments?.length
          ? await daemonBriefAttachmentRooms(ctx, db, sourceRoomIds, input.cornerId, agentId, command)
          : sourceRoomIds,
        draft,
        { roomId: commandRoomId, agentId, requestId: input.requestId },
      );
      const attachments = [
        ...explicitAttachments,
        ...(await resolvePendingCornerBriefAttachments(db, {
          roomId: input.cornerId,
          agentId,
          requestId: input.requestId,
          excluding: explicitAttachments.map((attachment) => attachment.objectId),
        })),
      ];
      if (attachments.length > 16) throw new CommandRefusalError('thread brief has too many attachments', 400);
      const authority = await resolveCornerBriefApproval(
        db,
        sourceRoomIds,
        draft,
        attachments,
        command.private_payload ? command.id : command.root_source_message_id,
        { cornerId: input.cornerId, agentId, command },
      );
      if (input.reviewer !== undefined) await setCornerReviewer(db, input.cornerId, input.reviewer, agentId,
        (id, reviewer) => daemonCheckReviewerAuthors(ctx, db, id, reviewer));
      const revision = input.expectedRevision + 1;
      await db.query(
        `INSERT INTO corner_brief_revisions(
           corner_id,revision,spec,approval_basis,revision_hash,change,author_id,
           source_room_id,source_message_id,attachments,objective
         ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          input.cornerId,
          revision,
          draft.spec.trim(),
          JSON.stringify(authority.approvalBasis),
          authority.revisionHash,
          draft.change?.trim() ?? null,
          agentId,
          authority.sourceRoomId,
          draft.approval?.sourceMessageId,
          JSON.stringify(attachments),
          await readCornerObjective(db, input.cornerId),
        ],
      );
      // The revision and worker wake commit together. A green reviewer will
      // read the latest revision at verdict time, so its old verdict cannot pass.
      const note = await systemLine(db, {
        roomId: input.cornerId,
        subject: { kind: 'agent', id: agentId, name: (await daemonIdentity(ctx, agentId)).name },
        verb: systemMessage("daemon-service.revised-the-corner-brief"),
        object: { text: systemMessage("daemon-service.revision", revision), id: input.cornerId },
      });
      const outcome = await advanceCorner(db, input.cornerId, {
        kind: 'brief-revised',
        revision,
        sourceMessageId: note.id,
        command,
      });
      const warnings = validateCornerBrief(draft, corner.repository_backed);
      const savedBrief = (await currentCornerBrief(db, input.cornerId))!;
      const wake = outcome.wake ?? { queued: false, reason: 'No lifecycle wake queued' };
      const approvedBy: ThreadApproverLink | undefined = savedBrief.approval
        ? {
            identityId: savedBrief.approval.approvedBy,
            ...(savedBrief.approval.approverName ? { name: savedBrief.approval.approverName } : {}),
            ...(savedBrief.approval.sourceMessageId ? { sourceMessageId: savedBrief.approval.sourceMessageId } : {}),
            ...(savedBrief.approval.kind ? { kind: savedBrief.approval.kind } : {}),
          }
        : undefined;
      const wokenHandle =
        wake.queued && wake.agentId
          ? (await db.query<{ handle: string | null }>('SELECT beeline_room_handle($1,$2) handle', [wake.agentId, input.cornerId])).rows[0]?.handle
          : undefined;
      const wakeLabel = wake.queued
        ? `woke @${(wokenHandle ?? wake.agentId ?? 'worker').replace(/^@/, '')}`
        : 'no wake';
      const receiptParts = [`Revised thread ${corner.name} brief (r${revision})`, wakeLabel];
      if (approvedBy) receiptParts.push(`approved by ${approvedBy.name || approvedBy.identityId.slice(0, 8)}`);
      return {
        ...savedBrief,
        ...(warnings.length ? { warnings } : {}),
        wake,
        ...(approvedBy ? { approvedBy } : {}),
        receipt: receiptParts.join(' · '),
      };
    });
    return brief!;
  }

  export async function daemonArchiveCorner(ctx: DaemonContext, input: Input<'archiveCorner'>, agentId: string) {
    const { cornerId } = input;
    let cornerName: string | undefined;
    const authorize = async (database: SqlDatabase) => {
      await lockCornerLifecycle(database, cornerId);
      await lockCornerArchivalAuthority(database);
      // Closing is lifecycle cleanup, not command output. A completed turn or
      // an unrelated source place cannot revoke current parent Room access.
      await daemonReach(ctx, cornerId, agentId, database);
      cornerName ??= (await database.query<{ name: string }>('SELECT name FROM rooms WHERE id=$1', [cornerId])).rows[0]?.name;
      if ((await database.query(
        `SELECT 1 FROM corner_facts WHERE corner_id=$1 AND locked`, [cornerId],
      )).rowCount) {
        throw new CommandRefusalError('This thread is locked. A person must unlock it before agents can close it.', 409);
      }
    };
    const preserveTurn =
      input.roomId === undefined || input.roomId === cornerId
        ? {
            agentId,
            ...(typeof input.requestId === 'string' && input.requestId ? { requestId: input.requestId } : {}),
          }
        : undefined;
    const closedBy = {
      agentId,
      ...(typeof input.roomId === 'string' && input.roomId ? { roomId: input.roomId } : {}),
    };
    const closed = await ctx.database.transaction(async database => {
      await authorize(database);
      return closeCornerState(database, cornerId, {
        ...(preserveTurn ? { preserveTurn } : {}),
        closedBy,
      });
    });
    await closeCornerPullRequestBestEffort(ctx.database, cornerId, ctx.closePullRequest);
    if (closed.archived) await deleteCornerBranchBestEffort(cornerId, ctx.github ? id => ctx.github!.deleteCornerBranch(id) : undefined);
    return daemonWriteResult(ctx, {
      receipt: cornerName ? `Closed thread #${cornerName}` : `Closed thread ${cornerId.slice(0, 8)}`,
    });
  }

  export async function daemonEnsureMembership(ctx: DaemonContext, input: Input<'ensureAgentMembership'>, agentId: string) {
    const room = (
      await ctx.database.query<{ workspace_id: string; parent_id: string | null; visibility: string; direct_participants: unknown; archived_at: Date | null }>(
        `SELECT workspace_id,parent_id,visibility,direct_participants,archived_at FROM rooms WHERE id=$1`,
        [input.roomId],
      )
    ).rows[0];
    if (!room) throw new Error('chat not found');
    if (room.parent_id || room.visibility !== 'public' || room.direct_participants || room.archived_at) {
      await daemonAccess(ctx, input.roomId, agentId);
      return daemonWriteResult(ctx);
    }
    const workspaceMember = await ctx.database.query(
      `SELECT 1 FROM memberships WHERE workspace_id=$1 AND room_id IS NULL AND identity_id=$2 AND removed_at IS NULL`,
      [room.workspace_id, agentId],
    );
    if (!workspaceMember.rowCount) throw new Error('daemon workspace access denied');
    await joinRooms(ctx.database, { workspaceId: room.workspace_id, identityId: agentId,
      invitedById: agentId, rooms: { type: 'rooms', roomIds: [input.roomId], publicOnly: true } });
    await daemonAccess(ctx, input.roomId, agentId);
    return daemonWriteResult(ctx);
  }
