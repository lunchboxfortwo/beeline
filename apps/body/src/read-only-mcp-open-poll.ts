import { normalizeApprovalIntent } from '@beeline/api-contract/phone';
import {
  INSTITUTIONAL_SEARCH_QUERY_MAX_CHARACTERS,
  institutionalSearchQueryHasNul,
  REPOSITORY_SUBSCRIPTION_EVENTS,
  fixCornerText,
  validateMessageAsk,
  type MessageAsk,
} from '@beeline/api-contract/daemon';
import { SUBSCRIBABLE_EVENT_KINDS } from '@beeline/api-contract/phone';
import { builtinBeelineApp } from '@beeline/api-contract/workbench';
import { WRITE_REFUSED_NOTE_ENV } from './native-shell-output.js';
import { Check, Errors } from 'typebox/value';
import {
  CAPABILITY_ROUTES,
  CAPABILITY_TOOLS,
  REQUEST_ID_PROPERTY,
  SCRATCH_ROUTES,
  agentToolsFor,
  placeBeelineApps,
  toolValidationSchema,
} from './minimal-tool-surface.js';
import {
  AgentGrantDeps,
  agentGrantDepsFromEnv,
  choiceOptionArgs,
} from './read-only-mcp-agent-grant-deps.js';
import {
  agentScheduleDepsFromEnv,
  agentScheduleRoomId,
  createSchedule,
  deleteSchedule,
  subscribeEvents,
  updateSchedule,
} from './read-only-mcp-download-attachment.js';
import {
  executeAgentOperation,
} from './read-only-mcp-execute-agent-operation.js';
import {
  JsonObject,
  ToolDefinition,
  asObject,
  commandRequest,
  daemonExecute,
  grantRunDepsFromEnv,
  requiredEnv,
  operatorAgentTools,
} from './read-only-mcp.js';

/** open_poll: Room/corner only; a plurality is a fact, never a mandate. */
export async function openPoll(
  args: JsonObject,
  deps: AgentGrantDeps = agentGrantDepsFromEnv(),
): Promise<string> {
  const result = await deps.execute('openRoomPoll', {
    roomId: deps.roomId,
    prompt: args.prompt,
    ...(typeof args.constraint === 'string' ? { constraint: args.constraint } : {}),
    options: choiceOptionArgs(args),
    ttlSeconds: args.ttl,
  });
  const choiceId = typeof result.choiceId === 'string' ? result.choiceId : 'unknown';
  const electorate =
    typeof result.electorateCount === 'number' ? result.electorateCount : undefined;
  const closesAt =
    typeof result.closesAt === 'number'
      ? new Date(result.closesAt * 1000).toISOString()
      : undefined;
  return (
    `posted [${choiceId}] · electorate ${electorate ?? 'n'} · closes at ${closesAt ?? 'deadline'}. ` +
    'Not paused. A plurality is a preference fact: it does not grant sandbox reach, spend, merge, or branch-target authority. ' +
    'A tie or no votes means do not pick.'
  );
}

export interface GrantRunDeps {
  roomId: string;
  run: (input: {
    roomId: string;
    argv: string[];
    stdin?: string;
    secrets?: string[];
  }) => Promise<JsonObject>;
}

/** run_granted_command: the daemon checks the rule and runs outside the sandbox. */
export async function runGrantedCommand(
  args: JsonObject,
  deps: GrantRunDeps = grantRunDepsFromEnv(),
): Promise<string> {
  const argv = args.argv;
  if (
    !Array.isArray(argv) ||
    argv.length === 0 ||
    !argv.every((word) => typeof word === 'string' && word)
  ) {
    throw new Error('argv must be a non-empty array of words');
  }
  if (args.stdin !== undefined && typeof args.stdin !== 'string')
    throw new Error('stdin must be text');
  const secrets = args.secrets;
  if (
    secrets !== undefined &&
    (!Array.isArray(secrets) || !secrets.every((name) => typeof name === 'string'))
  )
    throw new Error('secrets must be an array of secret names');
  const result = await deps.run({
    roomId: deps.roomId,
    argv: argv as string[],
    ...(typeof args.stdin === 'string' ? { stdin: args.stdin } : {}),
    ...(secrets?.length ? { secrets: secrets as string[] } : {}),
  });
  const grantId = typeof result.grantId === 'string' ? result.grantId : 'unknown';
  const verdict =
    result.sandboxFailure === true
      ? 'sandbox failed before command start'
      : result.timedOut === true
        ? 'timed out: the run limit killed its process group'
        : typeof result.exitCode === 'number'
          ? `exit ${result.exitCode}`
          : `did not start${typeof result.signal === 'string' ? ` (${result.signal})` : ''}`;
  const output = typeof result.output === 'string' && result.output ? result.output : '(no output)';
  const refused =
    result.writeRefused === true
      ? (process.env.BEELINE_DAEMON_CORNER_ID
          ? `\n${process.env[WRITE_REFUSED_NOTE_ENV] ?? 'A write was refused outside your scratch directory.'}`
          : '\nThis chat is read-only outside your scratch directory. Open a thread with open_thread to change files;') +
        ' For host work, ask with request_grant(mode:request, kind:command, target, action, purpose, reason), then use run_granted_command.'
      : '';
  const recovery =
    result.sandboxFailure === true
      ? '\nFor host work, open a thread and ask with request_grant(mode:request, kind:command, target, action, purpose, reason), then use run_granted_command.'
      : '';
  return `ran under grant ${grantId}: ${verdict}\n${output}${refused}${recovery}`;
}

export function advertisedAgentTool(name: string): ToolDefinition {
  const tool = agentToolsFor(
    true,
    process.env.BEELINE_AGENT_DM === '1',
    Boolean(process.env.BEELINE_DAEMON_CORNER_ID),
    process.env.BEELINE_CORNER_REPOSITORY === '1',
    Boolean(process.env.BEELINE_GRANT_RUNNER_URL || process.env.BEELINE_GRANT_RUNNER_FILE),
    true,
    process.env.BEELINE_NATIVE_IO_PROVEN === '1',
    false,
    operatorAgentTools(),
  ).find((tool) => tool.name === name);
  if (!tool) throw new Error(`unknown or unavailable tool: ${name}; use only advertised tools`);
  return tool;
}

export function validateAdvertisedToolInput(tool: ToolDefinition, args: JsonObject): void {
  // Restore root combinations while retaining surface-specific restrictions
  // such as scratch_io without quota. App operations have their own contracts
  // and may share a name (e.g. workflow read) with an ordinary tool.
  // requestId is not advertised, but explicit callers may still pass it on
  // every tool except message; it is checked here and stripped by callAgentTool.
  const inputSchema = { ...toolValidationSchema(tool.name), ...tool.inputSchema };
  if (tool.name !== 'message')
    inputSchema.properties = { ...(inputSchema.properties as JsonObject | undefined), requestId: REQUEST_ID_PROPERTY };
  validateToolInput({ ...tool, inputSchema }, args);
}

/** Name a string that misses its advertised length, including a matching allOf branch. */
function fieldLimitDetails(schema: JsonObject, value: unknown, path = ''): string[] {
  const details: string[] = [];
  if (typeof value === 'string') {
    const length = value.length;
    const label = path || 'input';
    if (typeof schema.maxLength === 'number' && length > schema.maxLength)
      details.push(`${label}: ${length} characters; the limit is ${schema.maxLength}`);
    if (typeof schema.minLength === 'number' && length < schema.minLength)
      details.push(`${label}: ${length} characters; the minimum is ${schema.minLength}`);
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const properties = asObject(schema.properties);
    for (const [field, raw] of Object.entries(properties)) {
      const child = (value as JsonObject)[field];
      if (child !== undefined)
        details.push(...fieldLimitDetails(asObject(raw), child, path ? `${path}.${field}` : field));
    }
  }
  const branches = schema.allOf;
  if (Array.isArray(branches)) {
    for (const branch of branches) {
      const rule = asObject(branch);
      if (rule.if && !Check(asObject(rule.if), value)) continue;
      details.push(...fieldLimitDetails(asObject(rule.then ?? rule), value, path));
    }
  }
  return details;
}

/** Fix tool input that should succeed: drop a broken reply link and lowercase memory keywords. */
export function normalizeAgentToolArgs(name: string, args: JsonObject): string[] {
  const removed: string[] = [];
  if (name === 'open_thread') {
    for (const field of ['name', 'objective'] as const) {
      if (args[field] === undefined) continue;
      const fixed = fixCornerText(field, args[field]);
      args[field] = fixed.text;
      if (fixed.note) removed.push(fixed.note);
    }
  }
  if (name === 'remember' && Array.isArray(args.keywords)) {
    let changed = false;
    const keywords = args.keywords.map((word) => {
      if (typeof word !== 'string') return word;
      const next = word.trim().toLocaleLowerCase('en-US');
      if (next !== word) changed = true;
      return next;
    });
    args.keywords = keywords;
    if (changed)
      removed.push(
        `keywords saved as ${keywords.filter((word) => typeof word === 'string').join(', ')}`,
      );
  }
  return removed;
}

function withAdjustments(result: string, removed: string[]): string {
  if (!removed.length) return result;
  const note = `Removed: ${removed.join(', ')}.`;
  try {
    const parsed = JSON.parse(result) as JsonObject;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      parsed.receipt =
        typeof parsed.receipt === 'string' && parsed.receipt ? `${parsed.receipt}\n${note}` : note;
      return JSON.stringify(parsed);
    }
  } catch {
    /* The tool result is plain text. */
  }
  return `${result}\n${note}`;
}

export function validateToolInput(tool: ToolDefinition, args: JsonObject): void {
  if (
    tool.name === 'request_grant' &&
    args.mode === undefined &&
    (args.action === 'request' || args.action === 'list')
  )
    args = { ...args, mode: args.action };
  const requestedAction = args.action;
  const requestedMode = args.mode;
  const requestedMessageType = args.type;
  if (tool.name === 'link_request') normalizeApprovalIntent(args);
  if (
    (tool.name === 'request_grant' && args.mode !== 'list') ||
    (tool.name === 'connect' && args.mode === 'ensure')
  )
    normalizeApprovalIntent(args);
  if (
    tool.name === 'search' &&
    typeof args.query === 'string' &&
    [...args.query].length > INSTITUTIONAL_SEARCH_QUERY_MAX_CHARACTERS
  ) {
    throw new Error(
      `search: query: at most ${INSTITUTIONAL_SEARCH_QUERY_MAX_CHARACTERS} characters`,
    );
  }
  if (tool.name === 'search' && typeof args.query === 'string' && institutionalSearchQueryHasNul(args.query))
    throw new Error('search: query: expected a non-whitespace string of 1–500 characters without NUL');
  if (tool.name === 'message' && args.ask !== undefined) {
    if (requestedMessageType !== 'blocked')
      throw new Error('message: ask is only allowed on type "blocked".');
    if (!args.ask || typeof args.ask !== 'object' || Array.isArray(args.ask))
      throw new Error('message: ask must be an object');
    validateMessageAsk(args.ask as MessageAsk);
  }
  if (!Check(tool.inputSchema, args)) {
    if (tool.name === 'search') {
      const properties = asObject(tool.inputSchema.properties);
      const required = new Set(tool.inputSchema.required as string[] | undefined);
      const details = Object.entries(properties).flatMap(([field, rawSchema]) => {
        if (args[field] === undefined) return required.has(field) ? [`${field}: required`] : [];
        const rule = asObject(rawSchema);
        if (Check(rule, args[field])) return [];
        if (Array.isArray(rule.enum))
          return [`${field}: expected one of ${(rule.enum as string[]).join(', ')}`];
        if (field === 'query')
          return [`${field}: expected a non-whitespace string of 1–500 characters without NUL`];
        if (field === 'limit')
          return [`${field}: expected an integer from ${rule.minimum} to ${rule.maximum}`];
        return [`${field}: invalid value`];
      });
      const extra = Object.keys(args).filter((field) => !Object.hasOwn(properties, field));
      if (extra.length)
        details.push(
          `unknown fields: ${extra.join(', ')}; allowed fields: ${Object.keys(properties).join(', ')}`,
        );
      throw new Error(
        `search: invalid arguments; ${details.join('; ')}; follow the advertised schema`,
      );
    }
    if (tool.name === 'request_grant') {
      const properties = asObject(tool.inputSchema.properties);
      const branches = tool.inputSchema.anyOf as JsonObject[];
      const branch = branches.find((schema) =>
        Check(asObject(asObject(schema.properties).mode), requestedMode ?? 'request'),
      );
      const required = new Set([
        ...(tool.inputSchema.required as string[]),
        ...((branch?.required as string[] | undefined) ?? []),
      ]);
      // Build diagnostics from the advertised schema only, never request values.
      const details = Object.entries(properties).flatMap(([field, schema]) => {
        if (args[field] === undefined && !required.has(field)) return [];
        const rule = asObject(schema);
        if (Check(rule, args[field])) return [];
        const expectation = [
          rule.enum ? `one of ${(rule.enum as string[]).join(', ')}` : rule.type,
          rule.minLength !== undefined ? `at least ${rule.minLength} characters` : undefined,
          rule.maxLength !== undefined ? `at most ${rule.maxLength} characters` : undefined,
          rule.minimum !== undefined ? `at least ${rule.minimum}` : undefined,
        ]
          .filter(Boolean)
          .join(', ');
        return [`${field}: expected ${expectation}`];
      });
      if (Object.keys(args).some((field) => !Object.hasOwn(properties, field)))
        details.push('input: expected only advertised fields');
      throw new Error(
        `${tool.name}: invalid arguments; ${details.join('; ')}; follow the advertised schema`,
      );
    }
    const required = tool.inputSchema.required as string[] | undefined;
    const missing = required?.filter((field) => args[field] === undefined);
    if (tool.name === 'read' && missing?.includes('facet'))
      throw new Error('read requires facet. Send {"facet":"messages"} for this chat or {"facet":"addresses"} for place IDs.');
    if (tool.name === 'message' && requestedMessageType !== 'normal' && requestedMessageType !== 'blocked')
      throw new Error('message: invalid arguments. Give the full answer in your final response, or send type "reply" with the full answer in text. The tool posts text immediately.');
    const extra = Object.keys(args).filter(
      (field) => !(field in asObject(tool.inputSchema.properties)),
    );
    const branches =
      tool.name === 'revise_thread'
        ? (tool.inputSchema.allOf as JsonObject[])
            .filter((schema) => Check(asObject(schema.if), args))
            .map((schema) => schema.then)
        : tool.inputSchema.anyOf;
    const diagnosticSchema =
      tool.name === 'wake' || tool.name === 'revise_thread'
        ? {
            ...tool.inputSchema,
            allOf: undefined,
            anyOf: (branches as JsonObject[]).filter((schema) => {
              const action = asObject(schema.properties).action;
              return !action || Check(action, requestedAction);
            }),
          }
        : tool.inputSchema;
    const details =
      tool.name === 'wake' || tool.name === 'revise_thread' || tool.name === 'search'
        ? Errors(diagnosticSchema, args)
            .filter((error) => error.keyword !== 'anyOf')
            .map((error) => `${error.instancePath || 'input'}: ${error.message}`)
            .join('; ')
        : '';
    const limits = fieldLimitDetails(tool.inputSchema, args);
    throw new Error(
      `${tool.name}: invalid arguments${details ? `; ${details}` : ''}${limits.length ? `; ${limits.join('; ')}` : ''}${missing?.length ? `; required: ${missing.join(', ')}` : ''}${extra.length ? `; unknown fields: ${extra.join(', ')}` : ''}; follow the advertised schema`,
    );
  }
}

export async function callAgentTool(
  name: string,
  args: JsonObject,
  toolCallId: string,
): Promise<string> {
  if (name === 'message') return executeAgentTool(name, args, toolCallId);
  // requestId stays in the arguments so executeResourceTool validates it
  // before stripping it; a malformed one never reaches the command lookup.
  const { requestId } = args;
  return commandRequest.run({ requestId: typeof requestId === 'string' ? requestId : undefined }, () =>
    executeAgentTool(name, args, toolCallId),
  );
}

/** Execute only the advertised vocabulary; internal operations retain server authority. */
export async function executeAgentTool(
  name: string,
  args: JsonObject,
  toolCallId: string,
): Promise<string> {
  return executeResourceTool(name, args, toolCallId);
}

async function executeResourceTool(
  name: string,
  input: JsonObject,
  toolCallId: string,
): Promise<string> {
  if (
    name === 'read' &&
    input.cursor !== undefined &&
    (!input.cursor || typeof input.cursor !== 'object' || Array.isArray(input.cursor))
  )
    throw new Error('read: pass the returned next object unchanged as cursor');
  const removed = normalizeAgentToolArgs(name, input);
  validateAdvertisedToolInput(advertisedAgentTool(name), input);
  // callAgentTool already carries a valid requestId as command context.
  const { requestId: _requestId, ...valid } = input;
  let args: JsonObject = valid;
  const addressed = {
    ...args,
    ...(typeof args.address === 'string' ? { cornerId: args.address } : {}),
  };
  const execute = async (operation: string, input = args) => {
    const result = await executeAgentOperation(operation, input, toolCallId);
    return withAdjustments(result, removed);
  };
  switch (name) {
    case 'message':
      return execute(name);
    case 'create_work_item':
    case 'update_work':
    case 'close_ask':
      return execute(name);
    case 'read': {
      const facet = args.facet;
      if (facet === 'procedure' && args.slug === undefined) args.slug = args.name;
      const requiredField =
        facet === 'message'
          ? 'messageId'
          : facet === 'attachment'
            ? 'attachmentId'
            : facet === 'procedure'
              ? 'slug'
              : undefined;
      if (requiredField && !args[requiredField])
        throw new Error(`read: ${requiredField} is required for facet ${facet}`);
      const address =
        args.address ??
        (process.env.BEELINE_DAEMON_CORNER_ID?.trim() || process.env.BEELINE_DAEMON_ROOM_ID);
      const input = { ...args, ...asObject(args.cursor), address, cornerId: address };
      switch (facet) {
        case 'addresses':
          return execute('list_chats', input);
        case 'threads':
          return execute('list_threads', input);
        case 'tasks':
          return execute('list_tasks', input);
        case 'members':
          return execute('list_chat_members', input);
        case 'messages':
          return execute('inspect_thread', { ...input, mode: 'transcript' });
        case 'message':
          return execute('get_chat_message', { ...input, messageId: args.messageId });
        case 'attachment':
          return execute('download_attachment', input);
        case 'brief':
          return execute('read_thread_brief', input);
        case 'status':
          return execute('inspect_thread', { ...input, mode: 'status' });
        case 'checks':
          return execute('pr_checks_status', input);
        case 'pr':
          return execute('read_pull_request', input);
        case 'procedure':
          return execute('load_workspace_skill', { ...input, slug: args.slug });
        case 'usage':
          return execute('read_agent_usage', {});
        case 'session':
          return execute('read_session_context', { prepare: args.name === 'prepare' });
        default:
          throw new Error('unknown read facet');
      }
    }
    case 'search': {
      if (args.scope !== 'history' && args.scope !== 'memory')
        throw new Error('scope must be history or memory');
      return execute(args.scope === 'history' ? 'search_history' : 'search_memory');
    }
    case 'remember': {
      const routes: Record<string, Record<string, string>> = {
        fact: {
          save: 'save_memory',
          update: 'update_memory',
          delete: 'delete_memory',
          used: 'report_memory_used',
        },
        procedure: { save: 'save_skill', delete: 'delete_skill' },
      };
      const operation = routes[String(args.kind)]?.[String(args.action)];
      if (!operation) throw new Error('unknown remember kind/action');
      return execute(operation);
    }
    case 'revise_thread': {
      if (args.action === 'metadata') return execute('rename_thread', addressed);
      if (args.action !== 'brief' && args.action !== 'install_brief')
        throw new Error('action must be metadata, install_brief or brief');
      const copied = asObject(args.brief);
      // Projection metadata is read-only. Keep revision and change from the call,
      // and let the server resolve the approval and attachment metadata again.
      const input = {
        ...addressed,
        spec: copied.spec,
        repositoryWork: copied.repositoryWork,
        approval:
          copied.approval === undefined
            ? undefined
            : {
                sourceMessageId: asObject(copied.approval).sourceMessageId,
              },
        attachments: Array.isArray(copied.attachments)
          ? copied.attachments.map((item) => {
              const file = asObject(item);
              return {
                ...(file.objectId !== undefined ? { objectId: file.objectId } : {}),
                ...(file.path !== undefined ? { path: file.path } : {}),
                purpose: file.purpose,
                required: file.required,
              };
            })
          : undefined,
      };
      if (args.action === 'install_brief') {
        const { spec, repositoryWork, approval, attachments } = input;
        return execute('rename_thread', {
          ...addressed,
          brief: { spec, repositoryWork, approval, attachments },
        });
      }
      return execute('revise_thread_brief', input);
    }
    case 'claim_thread':
      return execute(name, addressed);
    case 'report_feedback':
    case 'send_operator_system_dm':
    case 'read_operator_system_dm':
      return execute(name);
    case 'dispatch_release':
      return execute(name);
    case 'approve_merge':
    case 'set_thread_hold':
    case 'close_thread':
      return execute(name, addressed);
    case 'request_grant':
      if ((args.mode ?? args.action) === 'list') return execute('list_grants');
      if (args.mode !== undefined && args.mode !== 'request')
        throw new Error('mode must be request or list');
      return execute(name);
    case 'connect': {
      const builtin = builtinBeelineApp(
        String(args.service ?? args.query ?? ''),
        `${args.reason ?? ''} ${args.continuation ?? ''}`,
      );
      const capabilities =
        builtin || args.mode === 'discover' || args.mode === 'status'
          ? await availableCapabilities(!builtin || builtin === 'beeline:onboarding')
          : [];
      if (builtin === 'beeline:onboarding' && !capabilities.includes(builtin))
        return JSON.stringify({
          status: 'unavailable',
          app: builtin,
          next: 'Repository cards are unavailable on this surface. Use an active chat with current members and retry the repository card.',
        });
      if (
        builtin &&
        capabilities.includes(builtin) &&
        (args.mode === undefined || ['status', 'ensure', 'discover'].includes(String(args.mode)))
      )
        return JSON.stringify({
          status: 'ready',
          app: builtin,
          next: `Use app_tool(app:${builtin}) to discover its tools. Existing tool permissions still apply.`,
        });
      if (builtin && !capabilities.includes(builtin))
        return JSON.stringify({ status: 'unavailable', app: builtin, next: placeRefusal(builtin) });
      if (args.mode === 'status')
        return JSON.stringify({ readiness: await execute('connectors_status'), capabilities });
      if (args.mode === 'discover')
        return JSON.stringify({
          integrations: args.query ? JSON.parse(await execute('find_connectors')) : [],
          capabilities,
        });
      if (args.mode !== undefined && args.mode !== 'ensure')
        throw new Error('mode must be discover, status or ensure');
      return execute(name);
    }
    case 'app_tool': {
      const app = String(args.app ?? '');
      if (app.startsWith('registry-mcp:'))
        return execute('call_session_mcp', {
          app,
          tool: args.tool,
          args: args.args ?? args.arguments,
          query: args.query,
        });
      if (app.startsWith('beeline:')) {
        const capability = app.slice('beeline:'.length);
        if (!(await availableCapabilities(app === 'beeline:onboarding')).includes(app))
          throw new Error(placeRefusal(app));
        const routes = CAPABILITY_ROUTES[capability]!;
        if (args.tool === undefined)
          return JSON.stringify({
            app,
            tools: Object.entries(routes).map(([action]) => {
              const definition = CAPABILITY_TOOLS[capability]![action]!;
              return { ...definition, name: action, description: definition.description };
            }),
          });
        const operation = routes[String(args.tool)];
        if (!operation) throw new Error('unknown capability operation; discover its schema first');
        const input = { ...asObject(args.args ?? args.arguments) };
        const definition = CAPABILITY_TOOLS[capability]![String(args.tool)]!;
        validateToolInput(definition, input);
        if (capability === 'workflow' && args.tool === 'rebind') {
          input.agentId = input.agent;
          delete input.agent;
        }
        return execute(operation, input);
      }
      return args.tool === undefined
        ? execute('list_app_tools', { appId: app, query: args.query })
        : execute('execute_app_tool', {
            appId: app,
            tool: args.tool,
            arguments: args.args ?? args.arguments,
          });
    }
    case 'scratch_io': {
      if (process.env.BEELINE_NATIVE_IO_PROVEN === '1') throw new Error('native IO is available');
      const operation = SCRATCH_ROUTES[String(args.action)];
      if (!operation) throw new Error('unknown scratch_io action');
      return execute(operation);
    }
    case 'wake': {
      if (args.action === 'delete' && args.trigger === undefined && args.scheduleId !== undefined)
        args = { ...args, trigger: 'schedule' };
      // Explicit allowlist: no payload can select an arbitrary daemon operation or recipient.
      const allowed = new Set([
        'action',
        'trigger',
        'address',
        'scheduleId',
        'subscriptionId',
        'prompt',
        'cadence',
        'maxRuns',
        'title',
        'when',
        'workflowName',
        'source',
        'event',
        'filter',
        'repository',
        'channelId',
        'channelName',
        'kinds',
      ]);
      if (Object.keys(args).some((key) => !allowed.has(key)))
        throw new Error('wake only manages this agent’s own wake sources');
      const roomId = agentScheduleRoomId();
      const deps = { ...agentScheduleDepsFromEnv(), selfOnly: true, structured: true };
      if (args.action === 'pause' || args.action === 'resume') {
        return JSON.stringify(
          await daemonExecute('setAgentWakePaused', {
            roomId,
            scheduleId: args.scheduleId as string | undefined,
            subscriptionId: args.subscriptionId as string | undefined,
            paused: args.action === 'pause',
          }),
        );
      }
      if (args.action === 'list') {
        const [schedules, subscriptions, events] = await Promise.all([
          daemonExecute('listAgentSchedules', { roomId, selfOnly: true }),
          daemonExecute('listAgentSubscriptions', { roomId }),
          daemonExecute('listEventSubscriptions', { roomId }),
        ]);
        return JSON.stringify({ ...schedules, subscriptions, events });
      }
      if (args.action === 'events')
        return JSON.stringify({
          room: SUBSCRIBABLE_EVENT_KINDS,
          repository: REPOSITORY_SUBSCRIPTION_EVENTS,
          service: await daemonExecute('listServiceSubscriptionEvents', { roomId }),
        });
      if (args.action === 'replace_events') return subscribeEvents(args, deps);
      if (args.trigger === 'schedule') {
        if (args.action === 'create') return createSchedule(args, deps);
        if (args.action === 'update') return updateSchedule(args, deps);
        if (args.action === 'delete') return deleteSchedule(args, deps);
      }
      if (args.trigger === 'event') {
        if (args.action === 'update') throw new Error('event wakes support create and delete; delete it and create it again');
        if (args.action === 'create') return execute('create_subscription');
        if (args.action === 'delete') return execute('delete_subscription');
      }
      throw new Error('unknown wake action/trigger');
    }
    case 'open_thread': {
      try {
        return await execute(name);
      } catch (error) {
        if (!removed.length) throw error;
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('Removed:')) throw error;
        throw new Error(`${message}\nRemoved: ${removed.join(', ')}.`);
      }
    }
    case 'stop':
    case 'post_artifact':
    case 'run_granted_command':
    case 'workspace':
    case 'store_secret':
      return execute(name);
    default:
      throw new Error(`unknown tool: ${name}; use only tools/list names`);
  }
}

export async function availableCapabilities(checkOnboarding = true): Promise<string[]> {
  let onboarding = false;
  try {
    if (checkOnboarding) {
      const state = await daemonExecute('getRoomRepositoryState', {
        roomId: requiredEnv('BEELINE_DAEMON_ROOM_ID'),
      });
      onboarding = state.repositoryOnboarding === true;
    }
  } catch {
    /* Missing server eligibility always leaves the feature dark. */
  }

  const apps = placeBeelineApps(Boolean(process.env.BEELINE_DAEMON_CORNER_ID), onboarding);
  return process.env.BEELINE_FREE_AGENT_ID || process.env.BEELINE_FREE_AGENT_MODEL_TOKEN
    ? apps.filter((app) => app !== 'beeline:browser_share')
    : apps;
}

/** The refusal for a Beeline app that does not work here names the apps that do. */
export function placeRefusal(app: string): string {
  const here = placeBeelineApps(Boolean(process.env.BEELINE_DAEMON_CORNER_ID)).join(', ');
  return `${app} ${app.slice('beeline:'.length) in CAPABILITY_ROUTES ? 'is unavailable in this place' : 'is not a Beeline app'}. Beeline apps here: ${here}.`;
}
