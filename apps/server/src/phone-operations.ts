import { WallRefusal } from '@beeline/api-contract/daemon';
import { parseSigninFunnelEvent } from '@beeline/api-contract/signin-funnel';
import { createHash } from 'node:crypto';
import { ingestDiagnostics,recordDiagnostic } from './diagnostics.js';
import { readRoomTools } from './room-tool-projection.js';
import { recordSigninFunnelEvent } from './signin-funnel.js';
import { dispatchTrayDecisionCommand,isTrayDecisionCommand } from './tray-decision-command.js';

import { CHAT_LINK_TOKEN_LIMIT,CHAT_LINK_TOKEN_MAX_LENGTH } from '@beeline/api-contract/chat-links';
import {
MESSAGE_SEARCH_QUERY_MAX_BYTES,PHONE_READ_OPERATIONS,messageSearchTerms,
} from '@beeline/api-contract/phone';
import { parseRouterCommandIdentity,type RouterCommandIdentity } from '@beeline/api-contract/router-command';
import { randomUUID } from 'node:crypto';
import { PhoneOperationError } from './command-refusal.js';
import { recordOperatorFunctionEvent } from './operator-dashboard.js';
import { readMediaMetadata } from './phone-media.js';
import { IdentityRateLimit } from './phone-read-limit.js';
import { MessageSearchTooBroadError,PHONE_OPERATION_NAMES,parseArchivedCornerCursor } from './phone-service.js';
import { CommandDigestConflict,InvalidCommandArguments,RouterCommandLedger } from './router-command-ledger.js';
import { runnableOrigin } from './runnable-artifact.js';
import type { ServerOptions } from './server.js';
import { VoiceBudgetExceeded } from './voice-budget.js';

export { PhoneOperationError } from './command-refusal.js';

const quiet = new Set<string>([
  ...PHONE_READ_OPERATIONS, 'reopenChat', 'updateRoomPushState',
  'reportSigninFunnel', 'reportDiagnostics', 'markRead', 'markUnread', 'reportClientError', 'reportPageLoad', 'reportRunningUpdate',
  // These services publish their own precise changes.
  'voiceJoin', 'voiceLeave', 'voiceIdle', 'voiceResume',
  'saveAgentVoice', 'previewAgentVoice',
]);
/** Closed opt-in list: reviewed DB-only paths; provider ceremonies have no
 * generic retry adapter. Keep legacy hints until projection closure is proven. */
export const ATOMIC_ROUTER_COMMANDS = new Set([
  'markRead', 'markUnread', 'reactToMessage', 'deleteRoomMessage',
  'setMessageBookmark', 'clearMessageBookmarks',
  'clearNeedsYou', 'clearNeedsYouSection',
  'deleteRoomSchedule',
]);
const scheduledStopCommands=new Set(['deleteRoomSchedule','deleteRoomSubscription']);
const clientErrorLimit = new IdentityRateLimit('client-error', 12);
function refuse(status: number, error: string): never {
  throw new PhoneOperationError(status, { error });
}
function found<T>(result: T | null): T {
  if (result === null) refuse(404, 'not_found');
  return result;
}
function required(input: Record<string, unknown>, key: string): string {
  if (typeof input[key] !== 'string') throw new PhoneOperationError(400, { error: `${key} is required` });
  return input[key];
}
function optional(input: Record<string, unknown>, key: string): string | undefined {
  if (input[key] === undefined) return undefined;
  return required(input, key);
}
function uuid(input: Record<string, unknown>, key: string): string {
  const value = required(input, key);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))
    throw new PhoneOperationError(400, { error: `${key} is invalid` });
  return value;
}
function messageId(input: Record<string, unknown>): string {
  const value = required(input, 'messageId');
  if (!/^[0-9a-f]{64}$/.test(value)) refuse(400, 'invalid_message_id');
  return value;
}
function isIanaTimeZone(value: string): boolean {
  if (value !== 'UTC' && !/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+$/.test(value)) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: value }); return true; }
  catch { return false; }
}

/** One authenticated context for both transports; no operation is reimplemented per transport. */
export function createPhoneOperationDispatcher(
  options: ServerOptions,
  errorStatus: (error: unknown) => number = error => error instanceof PhoneOperationError || error instanceof WallRefusal ? error.status : 500,
) {
  const ledger = new RouterCommandLedger(options.database);
  const diagnosticsDb = options.databasePools?.diagnostics ?? options.database;
  const readRoom = async (input: Record<string, unknown>, viewerId: string) => {
    const room = uuid(input, 'roomId');
    if (input.messageId === undefined) return found(await options.phone.readRoom(room, viewerId, input.opening === true));
    const target = messageId(input);
    const [view, context] = await Promise.all([
      options.phone.readRoom(room, viewerId, input.opening === true), options.phone.readHistoryAround(room, viewerId, target),
    ]);
    return { ...found(view), openingContext: found(context) };
  };
  const execute = async (name: string, input: Record<string, unknown>, viewerId: string,
    familyId?: string): Promise<unknown> => {
    const phone = options.phone;
    switch (name) {
      case 'reportSigninFunnel': {
        const event = parseSigninFunnelEvent(input.event);
        if (!event) refuse(400,'invalid_funnel_event');
        await recordSigninFunnelEvent(options.database,event,'client',viewerId);
        return null;
      }
      case 'reportDiagnostics': return ingestDiagnostics(diagnosticsDb,input,viewerId,familyId);
      case 'readMediaMetadata': return readMediaMetadata(options.database,uuid(input,'objectId'),viewerId);
      case 'readMediaLink':
      case 'readMediaPlayback': {
        const objectId=uuid(input,'objectId');
        if(!options.objectService)refuse(503,'object_storage_unavailable');
        // The browser link follows the same retention rule as the canonical
        // media route: a ready object remains readable until it is tombstoned.
        await readMediaMetadata(options.database, objectId, viewerId, {
          includePastRetention: name === 'readMediaLink',
        });
        if(name==='readMediaLink')return found(await options.objectService.mediaLink(objectId));
        const origin=runnableOrigin();if(!origin)refuse(503,'game_host_unavailable');
        return found(await options.objectService.runnableLink(objectId,origin));
      }
      case 'readWorkspaces': return phone.readWorkspaces(viewerId);
      case 'readWorkspace': return found(await phone.readWorkspace(uuid(input, 'workspaceId'), viewerId));
      case 'readWorkspaceMembers': {
        const offset = input.offset;
        return found(await phone.readWorkspaceMembers(uuid(input, 'workspaceId'), viewerId, {
          ...(input.ownerId ? { ownerId: required(input, 'ownerId') } : {}),
          ...(input.memberId ? { memberId: required(input, 'memberId') } : {}),
          ...(input.q ? { q: required(input, 'q') } : {}),
          ...(input.kind === 'human' || input.kind === 'agent' ? { kind: input.kind } : {}),
          ...(Number.isSafeInteger(offset) && (offset as number) >= 0 ? { offset: offset as number } : {}),
        }));
      }
      // v142 (98c2a49a) still reads this wire format; the 12-Room compatibility
      // matrix is documented in the Room-list release compatibility audit.
      // New clients select/dispatch it only inside server-read-owner.ts.
      case 'readChats': return found(await phone.readChats(uuid(input, 'workspaceId'), viewerId));
      case 'readAgent': return found(await phone.readAgent(uuid(input, 'workspaceId'), required(input, 'agentId'), viewerId, optional(input, 'workCursor')));
      case 'resolveMessageLink': return found(await phone.resolveMessageLink(messageId(input), viewerId));
      case 'searchMessages': {
        const query = required(input, 'query').trim();
        if (!query || Buffer.byteLength(query, 'utf8') > MESSAGE_SEARCH_QUERY_MAX_BYTES) refuse(400, 'invalid_query');
        if (!messageSearchTerms(query)) refuse(400, 'query_too_short');
        const before = optional(input, 'before');
        if (before !== undefined && !/^[0-9a-f]{64}$/.test(before)) refuse(400, 'invalid_cursor');
        try { return found(await phone.searchMessages(uuid(input, 'workspaceId'), viewerId, query, before)); }
        catch (error) {
          if (error instanceof MessageSearchTooBroadError) refuse(422, 'query_too_broad');
          throw error;
        }
      }
      case 'resolveChatLinks': {
        const tokens = input.tokens;
        if (!Array.isArray(tokens) || tokens.length > CHAT_LINK_TOKEN_LIMIT
          || tokens.some((token) => typeof token !== 'string' || token.length > CHAT_LINK_TOKEN_MAX_LENGTH)) refuse(400, 'invalid_tokens');
        return found(await phone.resolveChatLinks(uuid(input, 'roomId'), tokens as string[], viewerId));
      }
      case 'readRoomTools': {
        const anchor=required(input,'anchor'),before=optional(input,'before'),target=optional(input,'messageId');
        if([anchor,before,target].some(value=>value!==undefined&&(!value.length||value.length>128)))refuse(400,'invalid_tool_target');
        return readRoomTools(options.database,{roomId:uuid(input,'roomId'),anchor,...(before?{before}:{}),...(target?{messageId:target}:{})},viewerId);
      }
      // Older clients receive the full Room unless they request the opening projection.
      case 'readRoom': return readRoom(input, viewerId);
      case 'readHistory':
      case 'readHistoryAfter':
      case 'readHistoryAround': {
        const room = uuid(input, 'roomId');
        if (name === 'readHistoryAfter') return found(await phone.readHistoryAfter(room, viewerId, messageId(input)));
        if (name === 'readHistoryAround') return found(await phone.readHistoryAround(room, viewerId, messageId(input)));
        const before = input.before as { createdAt?: unknown; id?: unknown; micros?: unknown } | undefined;
        if (before !== undefined && (!before || typeof before !== 'object' ||
          typeof before.createdAt !== 'number' || !Number.isSafeInteger(before.createdAt) ||
          (before.micros !== undefined && (typeof before.micros !== 'number' || !Number.isSafeInteger(before.micros) || Math.floor(before.micros / 1e6) !== before.createdAt)) ||
          before.createdAt < 0 || typeof before.id !== 'string' || !/^[0-9a-f]{64}$/.test(before.id)))
          refuse(400, 'invalid_cursor');
        return found(await phone.readHistory(room, viewerId, before as { createdAt: number; id: string; micros?: number } | undefined));
      }
      case 'readHistoryOutline': {
        const timeZone = required(input, 'timeZone');
        if (!isIanaTimeZone(timeZone)) refuse(400, 'invalid_time_zone');
        return found(await phone.readHistoryOutline(uuid(input, 'roomId'), viewerId, timeZone));
      }
      case 'readCorners': {
        const before = optional(input, 'before');
        const openBeforeRaw = optional(input, 'openBefore');
        const archivedBefore = parseArchivedCornerCursor(before ?? null);
        const openBefore = parseArchivedCornerCursor(openBeforeRaw ?? null);
        const archived = input.archived === true;
        if ((before !== undefined && !archivedBefore) || (openBeforeRaw !== undefined && !openBefore) ||
          (archived && openBeforeRaw !== undefined) || (!archived && before !== undefined)) refuse(400, 'invalid_cursor');
        return found(await phone.readCorners(uuid(input, 'roomId'), viewerId, false, archived, archivedBefore, openBefore));
      }
      case 'markRead': return phone.markRead(uuid(input, 'roomId'), required(input, 'messageId'), viewerId);
      case 'markUnread': return phone.markUnread(uuid(input, 'roomId'), required(input, 'messageId'), viewerId);
      case 'voiceCurrent':
      case 'voiceJoin':
      case 'voiceState':
      case 'voiceIdle':
      case 'voiceResume':
      case 'voiceLeave': {
        if (!options.voice) refuse(503, 'Voice mode is unavailable');
        if (name === 'voiceCurrent') return options.voice.current(uuid(input, 'roomId'), viewerId);
        if (name === 'voiceJoin') {
          try { return await options.voice.join(uuid(input, 'roomId'), viewerId, optional(input, 'expectedCallId')); }
          catch (error) {
            if (error instanceof VoiceBudgetExceeded)
              throw new PhoneOperationError(429, { error: error.message, code: 'voice-daily-limit', budget: error.budget });
            throw error;
          }
        }
        const call = uuid(input, 'callId');
        if (name === 'voiceState') return options.voice.idleState(call, viewerId, undefined, optional(input, 'sessionId'));
        if (name === 'voiceIdle') return options.voice.idle(call, viewerId, optional(input, 'sessionId'));
        if (name === 'voiceResume') {
          await options.voice.resume(call, viewerId, required(input, 'sessionId')); return { resumed: true };
        }
        await options.voice.leave(call, viewerId, false, optional(input, 'sessionId')); return { left: true };
      }
      case 'readAgentVoices':
      case 'saveAgentVoice':
      case 'previewAgentVoice': {
        if (!options.voice) refuse(503, 'The Workspace voice provider is unavailable');
        const workspace = uuid(input, 'workspaceId'), agent = required(input, 'agentId');
        if (name === 'readAgentVoices') return options.voice.profiles.catalog(workspace, agent, viewerId, optional(input, 'roomId'));
        const voiceId = input.voiceId;
        if (typeof voiceId !== 'string' || voiceId.length > 128) refuse(400, 'Invalid voice selection');
        return name === 'saveAgentVoice' ? options.voice.profiles.save(workspace, agent, viewerId, voiceId)
          : options.voice.profiles.preview(workspace, agent, viewerId, voiceId);
      }
      case 'reportClientError': {
        if (!clientErrorLimit.admit(viewerId)) refuse(429, 'too_many_requests');
        const limits = { message: 2048, stack: 4096, platform: 32, platformVersion: 64, releaseSha: 128, runtimeVersion: 64, updateId: 64 };
        const nativeLimits = { device: 128, appVersion: 64, crashTimestamp: 32 };
        if (!['app', 'conversation', 'voice-join', 'voice-cleanup', 'native-crash'].includes(String(input.scope)) ||
          Object.entries(limits).some(([key, limit]) => typeof input[key] !== 'string' || (input[key] as string).length > limit) ||
          Object.entries(nativeLimits).some(([key, limit]) => input[key] !== undefined &&
            (typeof input[key] !== 'string' || (input[key] as string).length > limit)) || !input.message)
          refuse(400, 'invalid_observation');
        const clean = (value: unknown) => String(value).replace(/https?:\/\/[^\s)]+/gi, '[url]')
          .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]').replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, '[token]');
        console.warn('[client-error]', JSON.stringify({ identityId: viewerId, scope: input.scope,
          ...Object.fromEntries(Object.keys(limits).map(key => [key, clean(input[key])])),
          ...Object.fromEntries(Object.keys(nativeLimits).filter(key => input[key] !== undefined).map(key => [key, clean(input[key])])) }));
        return;
      }
      case 'reportPageLoad': {
        const duration = input.durationMs, network = input.network;
        const jsResponseDelay = network && typeof network === 'object'
          ? (network as { jsResponseDelayMs?: unknown }).jsResponseDelayMs : undefined;
        const validNetwork = network === undefined || (network !== null && typeof network === 'object' &&
          Number.isFinite((network as { requestToFirstByteMs?: unknown }).requestToFirstByteMs) &&
          Number.isFinite((network as { serverProcessingMs?: unknown }).serverProcessingMs) &&
          (network as { requestToFirstByteMs: number }).requestToFirstByteMs >= 0 &&
          (network as { requestToFirstByteMs: number }).requestToFirstByteMs <= 15_000 &&
          (network as { serverProcessingMs: number }).serverProcessingMs >= 0 &&
          (network as { serverProcessingMs: number }).serverProcessingMs <= (network as { requestToFirstByteMs: number }).requestToFirstByteMs);
        if (!Number.isInteger(duration) || (duration as number) < 0 || (duration as number) > 600_000 ||
          typeof input.failed !== 'boolean' || !validNetwork || (jsResponseDelay !== undefined &&
            (typeof jsResponseDelay !== 'number' || !Number.isFinite(jsResponseDelay) || jsResponseDelay < 0 || jsResponseDelay > 600_000)))
          refuse(400, 'invalid_observation');
        await recordOperatorFunctionEvent(options.database, 'page_load', duration as number, input.failed,
          network === undefined ? undefined : Math.round((network as { requestToFirstByteMs: number }).requestToFirstByteMs -
            (network as { serverProcessingMs: number }).serverProcessingMs), jsResponseDelay as number | undefined);
        return;
      }
      default: return phone.execute(name as never, input as never, viewerId, undefined, familyId, true);
    }
  };

  const dispatchOptional = async (name: string, input: Record<string, unknown>, viewerId: string, _signal?: AbortSignal,
    familyId?: string, command?: RouterCommandIdentity): Promise<unknown> => {
    if (!PHONE_OPERATION_NAMES.has(name as never)) throw new PhoneOperationError(404, { error: 'unknown_phone_operation' });
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new PhoneOperationError(400, { error: 'invalid_args' });
    const startedAt = Date.now();
    // Let admitted writes settle atomically. Never race a transaction against socket closure.
    let identity: RouterCommandIdentity | undefined;
    if (command !== undefined) {
      try { identity = parseRouterCommandIdentity(command); }
      catch { throw new PhoneOperationError(400, { error: 'invalid_command_identity' }); }
      if (!ATOMIC_ROUTER_COMMANDS.has(name)&&!scheduledStopCommands.has(name)&&!isTrayDecisionCommand(name))
        throw new PhoneOperationError(400, { error: 'command_operation_not_supported' });
    }
    if(identity&&scheduledStopCommands.has(name)){
      uuid(input,'roomId');
      if(name==='deleteRoomSchedule')uuid(input,'scheduleId');else required(input,'subscriptionId');
    }
    let result: unknown;
    let receipt;
    let performed = false;
    const effect = () => { performed = true;
      if(identity&&scheduledStopCommands.has(name))return options.phone.stopScheduledWorkCommand(name as 'deleteRoomSchedule'|'deleteRoomSubscription',
        input as {roomId:string;scheduleId?:string;subscriptionId?:string},viewerId);
      return execute(name, input, viewerId, familyId);
    };
    try {
      if (identity) {
        if(isTrayDecisionCommand(name))return await dispatchTrayDecisionCommand(ledger,options.phone,options.live,name,input,viewerId,identity);
        const key = { principal: viewerId, operation: name, commandId: identity.id };
        receipt = ATOMIC_ROUTER_COMMANDS.has(name)
          ? await ledger.atomic(key, input, tx => options.phone.withCommandTransaction(tx, effect))
          : await ledger.external(key, input, async () => {
              const sent = await effect() as { messageId?: unknown }|undefined;
              // External/post-commit paths carry the stable effect identity only.
              // Their earlier optional DTO cannot be certified at a later cut.
              return scheduledStopCommands.has(name)?null:{ messageId: sent?.messageId };
            });
        result = receipt.result;
        if (receipt.state !== 'committed') {
          if (command) return receipt;
          throw new PhoneOperationError(409, { error: receipt.state === 'result-expired' ? 'command_result_expired' : 'command_outcome_unknown' });
        }
      } else result = await execute(name, input, viewerId, familyId);
    } catch (error) {
      if (error instanceof CommandDigestConflict) throw new PhoneOperationError(409, { error: 'command_identity_conflict' });
      if (error instanceof InvalidCommandArguments) throw new PhoneOperationError(400, { error: 'invalid_command_arguments' });
      throw error;
    }
    // Replaying a receipt must not replay post-commit hooks or notifications.
    if (command && !performed) return receipt;
    if ((name === 'sendRoomMessage' || name === 'sendRoomReply') && typeof input.roomId === 'string')
      void options.github?.onWebhook?.('beeline:human-message', { cornerId: input.roomId })
        .catch(error => console.error('[server] human-triggered merge recovery failed:', error));
    // Linking a chat to a repository resolves that repository's picture once, after commit.
    if (name === 'createRoom' || name === 'setRoomRepository')
      void options.github?.resolveRepositoryIcons?.()
        .catch(error => console.error('[server] repository icon resolution failed:', error));
    const roomId = typeof input.roomId === 'string' ? input.roomId
      : result && typeof (result as { roomId?: unknown }).roomId === 'string' ? (result as { roomId: string }).roomId : undefined;
    if (roomId && !quiet.has(name)) {
      const messageId = result && typeof (result as { messageId?: unknown }).messageId === 'string'
        ? (result as { messageId: string }).messageId
        : (name === 'reactToMessage' || name === 'deleteRoomMessage') && result && typeof (result as { id?: unknown }).id === 'string'
          ? (result as { id: string }).id : undefined;
      options.live.publish({ type: 'invalidate', roomId, reason: 'phone-write',
        ...(messageId ? { messageId } : {}),
        ...(messageId && (name === 'sendRoomMessage' || name === 'sendRoomReply')
          ? { trace: { id: randomUUID(), databaseAt: Date.now(), emittedAt: Date.now(), startedAt } } : {}),
      });
    }
    return command ? receipt : result;
  };
  const dispatch = async (name: string, input: Record<string, unknown>, viewerId: string, _signal?: AbortSignal,
    familyId?: string, command?: RouterCommandIdentity): Promise<unknown> => {
    if (name === 'sendRoomMessage' || name === 'sendRoomReply') {
      const intent = command && typeof command.id === 'string' ? command.id : undefined;
      const result = await execute(name, { ...input,
        roomId: String(input.roomId ?? ''), text: String(input.text ?? ''),
        ...(intent ? { messageId: /^[0-9a-f]{64}$/.test(intent) ? intent :
          createHash('sha256').update(`message:${viewerId}:${name}:${intent}`).digest('hex') } : {}),
      } as never, viewerId);
      return command ? { v: 1, operation: name, commandId: intent, state: 'committed', result } : result;
    }
    return dispatchOptional(name, input, viewerId, _signal, familyId, command);
  };
  return async (...args: Parameters<typeof dispatch>): Promise<unknown> => {
    const started = Date.now();
    // Unknown RPCs retain their database-free refusal boundary, including retired
    // secret-bearing operations. Only admitted names may enter diagnostics.
    const operation=PHONE_OPERATION_NAMES.has(args[0] as never) ? args[0] : undefined;
    try {
      const result = await dispatch(...args);
      if (operation && operation !== 'reportDiagnostics') void recordDiagnostic(diagnosticsDb, { name: 'operation_completed', operation, outcome: 'success', durationMs: Date.now()-started },args[2]).catch(()=>undefined);
      options.operationOutcomes?.record(args[0], 200, '');
      return result;
    } catch (error) {
      const explicit = error instanceof PhoneOperationError ? error.payload.code ?? error.payload.error : error instanceof WallRefusal ? error.message : undefined;
      const code = typeof explicit === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(explicit)
        ? explicit : error instanceof Error ? error.name || 'Error' : 'Error';
      if (operation && operation !== 'reportDiagnostics') void recordDiagnostic(diagnosticsDb, { name: 'operation_failed', operation, outcome: errorStatus(error)<500 ? 'refused' : 'failed', code: errorStatus(error)<500 ? 'refused' : 'unexpected_error', durationMs: Date.now()-started },args[2]).catch(()=>undefined);
      options.operationOutcomes?.record(args[0], errorStatus(error), code);
      throw error;
    }
  };
}

export type PhoneOperationDispatcher = ReturnType<typeof createPhoneOperationDispatcher>;
