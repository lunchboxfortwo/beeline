import type { DaemonOperationMap } from '@beeline/api-contract/daemon';
import { WallRefusal } from '@beeline/api-contract/daemon';
import { createHash,randomBytes } from 'node:crypto';
import { currentAgentInvocation, currentInvocationCommand } from '../agent-invocation.js';
import { assertAgentPlaceReset } from '../agent-place-reset.js';
import { authorizeCommandOutput } from '../agent-command-route-agent-result.js';
import { assertCanSendNewMessage } from '../agent-messaging.js';
import { CornerAccessDatabase } from '../corner-access-database.js';
import { lockCornerLifecycle } from '../corner-lifecycle.js';
import { createDaemonCommandService } from '../daemon-service.js';
import { queueDatabaseWork } from '../database-work-queue.js';
import type { AfterCommit } from '../institutional-memory-embeddings.js';
import { precomputeInstitutionalQueryEmbedding } from '../institutional-memory-shadow.js';
import { LiveHub,type LiveEvent } from '../live.js';
import { replyableWake } from '../message-route.js';
import { cleanVoiceReply } from '../voice-reply.js';
import { daemonAccess,daemonReviewSourceAccess } from './access.js';
import type { DaemonContext } from './context.js';
import { daemonReach,daemonWriteResult } from './corner-messages.js';
import { daemonAuthorizeScopedGrant } from './grants.js';
import { daemonPostRoomMessage } from './messages.js';
import { daemonExecuteOperation } from './operations.js';
import { daemonTurnReceipt } from './turn-receipts.js';
import { normalizePlaceAddresses } from './place-address.js';
import { AccessDeniedError,CORNER_CLEANUP_OPERATIONS,CORNER_REACH_OPERATIONS,Input,Output } from './values.js';
import { sendSessionMessage } from '../session-message.js';


  /** One request from an agent: the membership wall, then the queue item the
   * call serves (its `requestId`), then the operation. An answer for an item
   * that is already done returns the stored result. */
  async function daemonExecuteTool<Name extends keyof DaemonOperationMap>(ctx: DaemonContext,
    name: Name,
    input: Input<Name>,
    authenticatedAgentId: string,
  ): Promise<Output<Name>> {
    // Diagnostics are written after the answer and never change the item.
    if (name === 'postAgentTurnReceipt') {
      await daemonAccess(ctx, (input as Input<'postAgentTurnReceipt'>).roomId, authenticatedAgentId);
      await daemonTurnReceipt(ctx, input as Input<'postAgentTurnReceipt'>, authenticatedAgentId)
        .catch((error: unknown) => console.warn('[turn-receipt] diagnostics dropped', error instanceof Error ? error.message : String(error)));
      return daemonWriteResult(ctx) as Output<Name>;
    }
    const turnWrites = new Set([
      'becomeImplementer',
      'postVaultSaveCard',
      'postAgentAvatar',
      'postAgentAttachment',
      'postAgentDraft',
      'postAgentThought',
      'retractAgentLiveOutput',
      'markAgentTurnSilent',
      'postAgentActivity',
      'postSquireApproval',
      'postComputerSession',
      'postSquireLoginWall',
      'createLinkSpendRequest',
      'retrieveLinkSpendRequest',
      'stopAgentTurn',
      'createCorner',
      'reviseCornerBrief',
      'postRoomEvent',
      'requestAgentGrant',
      'createAgentSubscription',
      'deleteAgentSubscription',
      'setAgentWakePaused',
      'authorizeSquireCall',
      'authorizeResourceCall',
      'authorizeRepositoryCall',
      'authorizeHostCall',
      'getWalletToolState',
      'getWalletToolBalance',
      'getWalletToolChains',
      'getWalletToolHistory',
      'getWalletToolQuote',
      'walletPay',
      'walletSwap',
      'walletContractCall',
      'walletSignTypedData',

      'listTurnAgentGrants',
      'offerConnector',
      'connectMcpServer',
      'connectApp',
      'connect',
      'listAppTools',
      'executeAppTool',
      'postRepositoryOnboarding',
      'postRoomInvite',
      'postStarterWelcome',
      'postStarterGame',
      'askRoomChoice',
      'askOwnerQuestion',
      'addWorkNote',
      'attachToWorkItem',
      'updateWorkItem',
      'closeAgentAsk',
      'openRoomPoll',
      'renameCorner',
      'getInstitutionalContext',
      'saveInstitutionalMemory',
      'updateInstitutionalMemory',
      'deleteInstitutionalMemory',
      'reportInstitutionalMemoryUsed',
      'searchInstitutionalMemory',
      'loadWorkspaceSkill',
      'saveSkill',
      'deleteSkill',
      'saveWorkflow',
      'startWorkflow',
      'cancelWorkflowRun',
      'handoff',
      'archiveWorkflow',
      'assignWorkflowRole',
      'notifyFeedbackFixed',
      'sendOperatorSystemDm',
      'readOperatorSystemDm',
    ]);
    input = { ...input };
    const candidate = input as Record<string, unknown>;
    if (typeof candidate.agentId === 'string' && candidate.agentId !== authenticatedAgentId)
      throw new AccessDeniedError();
    // Command writes authorize their source before the operation checks its
    // target. Lifecycle and read operations authorize the addressed corner,
    // independently of any source context the helper also supplies.
    const scopedRoom =
      CORNER_REACH_OPERATIONS.has(name) && typeof candidate.cornerId === 'string'
        ? candidate.cornerId
        : typeof candidate.roomId === 'string'
          ? candidate.roomId
          : typeof candidate.cornerId === 'string'
            ? candidate.cornerId
            : undefined;
    const addressedRoom = !turnWrites.has(name) && typeof candidate.cornerId === 'string'
      ? candidate.cornerId : scopedRoom;
    const walletCall = [
      'getWalletToolState',
      'getWalletToolBalance',
      'getWalletToolChains',
      'getWalletToolHistory',
      'getWalletToolQuote',
      'walletPay',
      'walletSwap',
      'walletContractCall',
      'walletSignTypedData',
    ].includes(name);
    if (walletCall && !scopedRoom) throw new AccessDeniedError();
    let cornerReviewer = false;
    let isCorner = false;
    let privateCommand = false;
    let voiceAgentName: string | null | undefined;
    if (addressedRoom && name !== 'ensureAgentMembership' && !ctx.commandTransaction)
      ({ cornerReviewer, isCorner, privateCommand, voiceAgentName } = await daemonAccess(ctx, addressedRoom, authenticatedAgentId, candidate.requestId ?? candidate.turnId).catch(
        (error: unknown) => {
          if ((error instanceof AccessDeniedError || error instanceof WallRefusal && error.kind === 'membership' && error.status < 500) &&
              (name === 'getRoomConversation' || name === 'getRoomMessage'))
            return daemonReviewSourceAccess(ctx, addressedRoom, authenticatedAgentId).then(() => ({
              cornerReviewer: false, isCorner: false, privateCommand: false, voiceAgentName: null,
            })).catch((sourceError: unknown) => {
              if (sourceError instanceof AccessDeniedError || sourceError instanceof WallRefusal && sourceError.kind === 'membership' && sourceError.status < 500)
                return daemonReach(ctx, addressedRoom, authenticatedAgentId).then(() => ({
                  cornerReviewer: false, isCorner: true, privateCommand: false, voiceAgentName: null,
                }));
              throw sourceError;
            });
          // Reachable corner operations also admit a parent Room member.
          if ((error instanceof AccessDeniedError || error instanceof WallRefusal && error.kind === 'membership' && error.status < 500) &&
              (CORNER_REACH_OPERATIONS.has(name) || CORNER_CLEANUP_OPERATIONS.has(name)))
            return daemonReach(ctx, addressedRoom, authenticatedAgentId).then(() => ({
              cornerReviewer: false,
              isCorner: true,
              privateCommand: false,
              voiceAgentName: null,
            }));
          throw error;
        },
      ));
    // Repository tools resolve provider facts themselves; an answer never
    // depends on a GitHub read or a successful token refresh.
    if (voiceAgentName && typeof candidate.text === 'string')
      candidate.text = cleanVoiceReply(candidate.text, voiceAgentName);

    if (
      !ctx.commandTransaction && scopedRoom && turnWrites.has(name)
    ) {
      const writeStartedAt = Date.now();
      const events: LiveEvent[] = [];
      const buffered = new LiveHub();
      buffered.publish = (event) => {
        events.push(event);
      };
      const memoryEmbed = !ctx.institutionalMemoryShadow.live
        ? undefined
        : name === 'getInstitutionalContext'
          ? await precomputeInstitutionalQueryEmbedding(ctx.database, {
              kind: 'context',
              roomId: scopedRoom,
              agentId: authenticatedAgentId,
              requestId: String(candidate.requestId ?? candidate.turnId ?? ''),
            })
          : name === 'searchInstitutionalMemory'
            ? await precomputeInstitutionalQueryEmbedding(ctx.database, {
                kind: 'search',
                query: typeof candidate.query === 'string' ? candidate.query : '',
              })
            : undefined;
      const committedTasks: Parameters<AfterCommit>[0][] = [];
      const output = await queueDatabaseWork(ctx.database, `turn:${scopedRoom}:${authenticatedAgentId}`, () => ctx.database.transaction(async (db) => {
        if (name === 'createCorner' || name === 'reviseCornerBrief') await lockCornerLifecycle(db, scopedRoom);
        const requestId = candidate.requestId ?? candidate.turnId;
        if (name === 'postAgentDraft' || name === 'postAgentThought' || name === 'retractAgentLiveOutput' || name === 'postAgentActivity') {
          const { invocation } = input as Input<'postAgentActivity'>;
          if (invocation && !await currentAgentInvocation(db, authenticatedAgentId, scopedRoom, invocation))
            return daemonWriteResult(ctx) as Output<Name>;
        }
        const command = await authorizeCommandOutput(db, scopedRoom, authenticatedAgentId, requestId);
        if (command.state === 'complete' && name === 'markAgentTurnSilent')
          return daemonWriteResult(ctx) as Output<Name>;
        // Drafts for private commands remain private; answers use the queue exit.
        if (command.private_payload && ['postAgentDraft', 'postAgentThought', 'postAgentActivity'].includes(name) &&
            !(await db.query('SELECT 1 FROM corner_facts WHERE corner_id=$1', [scopedRoom])).rowCount)
          return daemonWriteResult(ctx) as Output<Name>;
        const scoped = createDaemonCommandService(ctx.dependencies, {
          database: db, live: buffered, authorizedCommand: command,
          starterOnboarding: ctx.starterOnboarding, memoryEmbed,
          afterCommit: (task) => { committedTasks.push(task); },
        });
        let result: Output<Name> = await scoped.execute(name, input, authenticatedAgentId);
        if (name === 'requestAgentGrant') {
          await db.query(
            `UPDATE agent_grants SET command_id=$2 WHERE id=$1 AND command_id IS NULL`,
            [(result as { grantId: string }).grantId, command.id],
          );
        }
        if (
          [
            'authorizeSquireCall',
            'authorizeResourceCall',
            ...[
              'getWalletToolState',
              'getWalletToolBalance',
              'getWalletToolChains',
              'getWalletToolHistory',
              'getWalletToolQuote',
              'walletPay',
              'walletSwap',
              'walletContractCall',
              'walletSignTypedData',
            ],
          ].includes(name) &&
          ['pending', 'permission-required'].includes(
            (result as { status?: string }).status ?? '',
          ) &&
          (result as { grantId?: string }).grantId
        ) {
          await db.query(
            `UPDATE agent_grants SET command_id=$2 WHERE id=$1 AND command_id IS NULL`,
            [(result as { grantId: string }).grantId, command.id],
          );
        }
        if (name === 'offerConnector' || name === 'postSquireLoginWall') {
          // The accept's (or the reconnect's own) hidden `connector-offer-decided`
          // line resumes THIS command's turn, the way a grant decision resumes
          // its ask. A `postSquireLoginWall` call that produced no card (an
          // `awaiting_human` wall, or no connected connector) has no offerId.
          const offerId = (result as { offerId?: string }).offerId;
          if (offerId)
            await db.query(
              `UPDATE connector_offers SET command_id=$2 WHERE id::text=$1 AND command_id IS NULL`,
              [offerId, command.id],
            );
        }
        return result;
      }));
      for (const event of events) {
        if (event.type !== 'invalidate' || !event.committedRow) {
          ctx.live.publish(event);
        } else {
        const emittedAt = Date.now();
        ctx.live.publish({
          ...event,
          trace: {
            id: randomBytes(16).toString('hex'),
            databaseAt: event.committedRow.row.created_at.getTime(),
            emittedAt,
            startedAt: event.committedRow.startedAt ?? writeStartedAt,
          },
        });
        }
      }
      for (const task of committedTasks) void Promise.resolve().then(() => task(ctx.database))
        .catch(error => console.error('[daemon] post-commit task failed', error));
      return output;
    }
    if (walletCall && ctx.commandTransaction) {
      const permission = await daemonAuthorizeScopedGrant(ctx,
        input as Input<'authorizeSquireCall'>,
        authenticatedAgentId,
        'mcp',
        'wallet',
      );
      if (!permission.allowed)
        return { status: 'permission-required', grantId: permission.grantId } as Output<Name>;
    }
    return daemonExecuteOperation(ctx, name, input, authenticatedAgentId, candidate, scopedRoom);

  }


/** Conversational operations have one queue entry and one answer exit. */
export async function daemonExecute<Name extends keyof DaemonOperationMap>(ctx: DaemonContext,
  name: Name, input: Input<Name>, agentId: string,
  helperConnection?: { connectionId: string; epoch: number },
): Promise<Output<Name>> {
  input = normalizePlaceAddresses(name, input);
  const value = input as Record<string, unknown>;
  if (name === 'message') {
    const request = input as Input<'message'>;
    const messageId = typeof value.transportRequestId === 'string'
      ? createHash('sha256').update(`message:${agentId}:${value.transportRequestId}`).digest('hex') : undefined;
    return ctx.database.transaction(async db => {
      if (request.resetId !== undefined) {
        // Blocked reports lock corner_facts then the Room. Take those locks before
        // the place reset lock, in the same lifecycle-first order as queueMessage.
        if (request.type === 'blocked') {
          await db.query('SELECT corner_id FROM corner_facts WHERE corner_id=$1 FOR UPDATE', [request.roomId]);
          await db.query('SELECT id FROM rooms WHERE id=$1 FOR UPDATE', [request.roomId]);
        }
        await assertAgentPlaceReset(db, agentId, request.roomId, request.resetId);
      }
      const reply = request.type === 'reply';
      const parent = await currentInvocationCommand(db,agentId,request.roomId,
        reply ? { quote: request.quoteMsgId } : undefined)
        ?? (!reply && request.requestId
          ? await authorizeCommandOutput(db,request.roomId,agentId,request.requestId) : undefined);
      const blocker = request.type === 'blocked' && request.address === undefined && request.quoteMsgId === undefined;
      if (!blocker && (!reply || request.address !== undefined || !replyableWake(parent)))
        assertCanSendNewMessage(reply ? await currentInvocationCommand(db,agentId,request.roomId) : parent);
      return sendSessionMessage(db,agentId,request,parent,messageId);
    }) as Promise<Output<Name>>;
  }
  if (name === 'postRoomMessage') {
    const saved = await daemonPostRoomMessage(ctx,input as Input<'postRoomMessage'>,agentId);
    if (saved.completed || saved.published) {
      const refresh = () => ctx.reconcileZeroCheckWorkerCompletion(String(value.roomId),agentId)
        .catch(error => console.warn('[answer] optional lifecycle refresh omitted:',error));
      const background = CornerAccessDatabase.physical(ctx.database).backgroundWork;
      if (background) background.run(refresh); else void refresh();
    }
    return saved as Output<Name>;
  }
  return daemonExecuteTool(helperConnection ? {...ctx,helperConnection} : ctx, name, input, agentId);
}
