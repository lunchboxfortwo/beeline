import {
  GRANT_PUSH_ACTIONS,
  PUSH_ACTION_CATEGORIES,
  REPLY_PUSH_ACTION,
  grantDecisionForPushAction,
  type AgentGrantDecision,
} from '@beeline/api-contract/phone';

/**
 * Inline notification actions: a grant card's No / Once / Always and a Reply
 * field, answered from the notification without opening the app.
 *
 * The server names the category on the push (`push-actions.ts` in the
 * contract); this file registers the matching categories and turns one tapped
 * action into the SAME phone operation the in-app control calls
 * (`decideAgentGrant`, `sendRoomReply`), then rewrites the notification with
 * the outcome. The phone never decides anything the server would refuse.
 *
 * Android keeps the notification and rewrites it in place. iOS closes a
 * notification the moment an action is tapped and offers no way to edit a
 * delivered one, so its outcome is a new notification: quiet (passive, no
 * sound) on success, ordinary on failure because the person must act.
 *
 * Every function here takes its platform effects as arguments so the whole
 * path is testable without a device.
 */

export const NOTIFICATION_ACTION_TASK = 'beeline-notification-action';
/** Low-importance Android channel for rewritten outcomes, so they never re-alert. */
export const NOTIFICATION_OUTCOME_CHANNEL = 'beeline-notification-outcomes';

type Platform = 'android' | 'ios';

export interface CategoryAction {
  identifier: string;
  buttonTitle: string;
  textInput?: { submitButtonTitle: string; placeholder: string };
  options: {
    opensAppToForeground: false;
    isDestructive?: boolean;
    /** iOS only: Face ID / passcode before the action runs (captain decision D2). */
    isAuthenticationRequired?: boolean;
  };
}

/**
 * The categories, in each platform's order. Android reads left to right like
 * the in-app card (No · Once · Always) and has no unlock flag at all; iOS lists
 * the destructive choice last and asks for Face ID first, because the sign-in
 * token is only readable while the iPhone is unlocked.
 */
export function notificationActionCategories(
  platform: Platform,
): { identifier: string; actions: CategoryAction[] }[] {
  const ios = platform === 'ios';
  const options = (isDestructive = false): CategoryAction['options'] => ({
    opensAppToForeground: false,
    ...(isDestructive ? { isDestructive: true } : {}),
    ...(ios ? { isAuthenticationRequired: true } : {}),
  });
  const deny: CategoryAction = {
    identifier: GRANT_PUSH_ACTIONS.deny,
    buttonTitle: 'No',
    options: options(true),
  };
  const once: CategoryAction = {
    identifier: GRANT_PUSH_ACTIONS.once,
    buttonTitle: 'Once',
    options: options(),
  };
  const always: CategoryAction = {
    identifier: GRANT_PUSH_ACTIONS.always,
    buttonTitle: 'Always',
    options: options(),
  };
  return [
    {
      identifier: PUSH_ACTION_CATEGORIES.grant,
      actions: ios ? [always, once, deny] : [deny, once, always],
    },
    {
      identifier: PUSH_ACTION_CATEGORIES.reply,
      actions: [
        {
          identifier: REPLY_PUSH_ACTION,
          buttonTitle: 'Reply',
          textInput: { submitButtonTitle: 'Send', placeholder: 'Reply' },
          options: options(),
        },
      ],
    },
  ];
}

/** The fields of an expo notification response this path reads. */
export interface ActionResponseLike {
  actionIdentifier?: unknown;
  userText?: unknown;
  notification?: {
    request?: {
      identifier?: unknown;
      content?: { title?: unknown; body?: unknown; data?: unknown; dataString?: unknown };
    };
  };
}

type Data = Record<string, string>;

export type NotificationActionRequest =
  | {
      kind: 'grant';
      /** Notification identifier + action: a response is answered at most once. */
      key: string;
      notificationId: string;
      decision: AgentGrantDecision;
      grantId: string;
      body: string;
      data: Data;
    }
  | {
      kind: 'reply';
      key: string;
      notificationId: string;
      roomId: string;
      parentMessageId: string;
      text: string;
      body: string;
      data: Data;
    };

function stringData(value: unknown): Data {
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const data: Data = {};
  for (const [key, entry] of Object.entries(parsed))
    if (typeof entry === 'string') data[key] = entry;
  return data;
}

const MENTION_TOKEN = /@([\p{L}\p{M}\p{N}_]+(?:[.-][\p{L}\p{M}\p{N}_]+)*)/gu;
const MENTION_TOKEN_CHARACTER = /[\p{L}\p{M}\p{N}_.-]/u;
const FORWARD_CAPTION = /\n\nFORWARDED FROM #[^\n]+$/;
const FENCED_CODE = /```[\s\S]*?(?:```|$)/g;
const INLINE_CODE = /`[^`\n]*`/g;
const DOUBLE_QUOTES = /"[^"\n]*"|“[^”\n]*”/g;

function codePointBefore(text: string, offset: number): string | undefined {
  if (offset <= 0) return undefined;
  return [...text.slice(0, offset)].at(-1);
}

function codePointAt(text: string, offset: number): string | undefined {
  return [...text.slice(offset)][0];
}

/** Whether the reply already carries a live standalone `@handle` outside code, quotes, and forward captions. */
function hasTypedMentionToken(message: string): boolean {
  const text = message
    .replace(FORWARD_CAPTION, '')
    .replace(FENCED_CODE, (block) => block.replace(/[^\n]/g, ' '))
    .replace(INLINE_CODE, (span) => ' '.repeat(span.length))
    .replace(DOUBLE_QUOTES, (span) => ' '.repeat(span.length));
  for (const match of text.matchAll(MENTION_TOKEN)) {
    const offset = match.index ?? 0;
    const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
    if (/^\s*>/.test(text.slice(lineStart, offset))) continue;
    const before = codePointBefore(text, offset);
    const punctuation = text.slice(offset + match[0].length).match(/^[.-]+/u)?.[0];
    const afterPunctuation = punctuation
      ? codePointAt(text, offset + match[0].length + punctuation.length)
      : undefined;
    if (
      (!before || !MENTION_TOKEN_CHARACTER.test(before)) &&
      (!afterPunctuation || !MENTION_TOKEN_CHARACTER.test(afterPunctuation))
    )
      return true;
  }
  return false;
}

/**
 * Tag the pushed agent visibly on an inline notification reply unless the user
 * already wrote an explicit `@handle`. Keeps the visible-tag rule intact.
 */
export function formatNotificationReplyText(text: string, agentHandle?: string): string {
  const handle = agentHandle?.trim().replace(/^@/, '');
  if (!handle || !text || hasTypedMentionToken(text)) return text;
  // Preserve leading blockquote syntax so a quoted `@handle` stays quoted.
  return /^\s*>/.test(text) ? `@${handle}\n${text}` : `@${handle} ${text}`;
}

/** Accepts a notification response or the Android task payload wrapping one. */
export function readNotificationAction(payload: unknown): NotificationActionRequest | null {
  if (!payload || typeof payload !== 'object') return null;
  const response = payload as ActionResponseLike;
  const actionId = typeof response.actionIdentifier === 'string' ? response.actionIdentifier : '';
  const request = response.notification?.request;
  const notificationId = typeof request?.identifier === 'string' ? request.identifier : '';
  if (!actionId || !notificationId) return null;
  // Expo maps dataString for listeners/getLastResponse, but Android tasks
  // receive the native serializer's bundle directly (including local outcomes).
  const data = stringData(request?.content?.data ?? request?.content?.dataString);
  const body =
    typeof request?.content?.body === 'string' && request.content.body
      ? request.content.body
      : (data.message ?? '');
  // `attempt` is bumped each time a failure re-offers the action, so a retry
  // on the same notification is a new response to the at-most-once memory.
  const delivery = data.deliveryId || data.messageId || notificationId;
  const key = `${delivery}:${actionId}:${data.attempt ?? '0'}`;
  const decision = grantDecisionForPushAction(actionId);
  if (decision) {
    if (data.categoryId !== PUSH_ACTION_CATEGORIES.grant || !data.grantId) return null;
    return { kind: 'grant', key, notificationId, decision, grantId: data.grantId, body, data };
  }
  if (actionId === REPLY_PUSH_ACTION) {
    const rawText = typeof response.userText === 'string' ? response.userText.trim() : '';
    const roomId = data.cornerId ?? data.channelId;
    if (data.categoryId !== PUSH_ACTION_CATEGORIES.reply || !roomId || !data.messageId || !rawText)
      return null;
    return {
      kind: 'reply',
      key,
      notificationId,
      roomId,
      parentMessageId: data.messageId,
      text: formatNotificationReplyText(rawText, data.agentHandle),
      body,
      data,
    };
  }
  return null;
}

export type NotificationActionOutcome = 'done' | 'settled' | 'failed';

/** Shown in place of the tapped notification (Android) or as a new one (iOS). */
export interface OutcomeNotification {
  /** Android rewrites the tapped notification; iOS posts a new one. */
  identifier: string;
  title: string;
  body: string;
  subtitle?: string;
  data: Data;
  categoryIdentifier?: string;
  quiet: boolean;
}

const GRANT_DONE: Readonly<Record<AgentGrantDecision, string>> = {
  once: 'Accepted',
  always: 'Accepted',
  thread: 'Accepted',
  machine: 'Accepted',
  deny: 'Denied',
};

function withoutAction(data: Data): Data {
  const { categoryId: _categoryId, ...rest } = data;
  return rest;
}

/**
 * Marks an Android rewrite in its data. Android keeps an inline reply spinning
 * until the tapped notification is updated, so the foreground display policy
 * must post the rewrite even while the app is active.
 */
export const ACTION_OUTCOME_DATA_KEY = 'actionOutcome';

export function outcomeNotification(
  request: NotificationActionRequest,
  outcome: NotificationActionOutcome,
  platform: Platform,
): OutcomeNotification {
  const notification = platformOutcomeNotification(request, outcome, platform);
  if (platform !== 'android') return notification;
  return { ...notification, data: { ...notification.data, [ACTION_OUTCOME_DATA_KEY]: 'true' } };
}

function platformOutcomeNotification(
  request: NotificationActionRequest,
  outcome: NotificationActionOutcome,
  platform: Platform,
): OutcomeNotification {
  const android = platform === 'android';
  // A failure re-offers the action. Android rewrites the same notification: one
  // whose inline reply is still spinning cannot be taken down, only updated.
  // iOS already closed it, so its retry is a new notification.
  const attempt = String(Number(request.data.attempt ?? '0') + 1);
  const retryId = android
    ? request.notificationId
    : `${request.notificationId.replace(/#.*$/, '')}#retry-${attempt}`;
  if (request.kind === 'grant') {
    if (outcome === 'done')
      return android
        ? {
            identifier: request.notificationId,
            title: 'Beeline',
            body: GRANT_DONE[request.decision],
            data: withoutAction(request.data),
            quiet: true,
          }
        : {
            identifier: `${request.notificationId}#done`,
            title: 'Beeline',
            body: GRANT_DONE[request.decision],
            data: withoutAction(request.data),
            quiet: true,
          };
    if (outcome === 'settled')
      return android
        ? {
            identifier: request.notificationId,
            title: 'Beeline',
            body: request.body,
            subtitle: 'Already answered · tap to open',
            data: withoutAction(request.data),
            quiet: true,
          }
        : {
            identifier: `${request.notificationId}#done`,
            title: 'Beeline',
            body: `Already answered · ${request.body} · tap to open`,
            data: withoutAction(request.data),
            quiet: false,
          };
    return android
      ? {
          identifier: retryId,
          title: 'Beeline',
          body: request.body,
          subtitle: "Couldn't send · tap to open",
          data: { ...request.data, attempt },
          categoryIdentifier: PUSH_ACTION_CATEGORIES.grant,
          quiet: true,
        }
      : {
          identifier: retryId,
          title: 'Beeline',
          body: `Couldn't answer · ${request.body} · tap to open`,
          data: { ...request.data, attempt },
          categoryIdentifier: PUSH_ACTION_CATEGORIES.grant,
          quiet: false,
        };
  }
  if (outcome === 'done') {
    const author = request.data.authorName || 'them';
    return android
      ? {
          identifier: request.notificationId,
          title: 'Beeline',
          body: `${request.body}\nYou: ${request.text}`,
          subtitle: 'Replied',
          data: withoutAction(request.data),
          quiet: true,
        }
      : {
          identifier: `${request.notificationId}#done`,
          title: 'Beeline',
          body: `Replied to ${author} · ${request.text}`,
          data: withoutAction(request.data),
          quiet: true,
        };
  }
  // A failed reply keeps Reply so it can be retried from the notification, and
  // carries the typed text so a tap opens the Room with it in the composer.
  const data = { ...request.data, replyDraft: request.text, attempt };
  return android
    ? {
        identifier: retryId,
        title: 'Beeline',
        body: request.body,
        subtitle: "Couldn't send · tap to open",
        data,
        categoryIdentifier: PUSH_ACTION_CATEGORIES.reply,
        quiet: true,
      }
    : {
        identifier: retryId,
        title: 'Beeline',
        body: `Couldn't send your reply to ${request.data.authorName || 'them'} · tap to open`,
        data,
        categoryIdentifier: PUSH_ACTION_CATEGORIES.reply,
        quiet: false,
      };
}

/** Durable at-most-once memory for tapped actions (a response can reach JS twice). */
export interface HandledActionStore {
  claim(key: string): Promise<boolean>;
}

const HANDLED_ACTIONS_KEY = '@beeline/push/handled-notification-actions';
const HANDLED_ACTIONS_LIMIT = 200;

export function createHandledActionStore(storage: {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}): HandledActionStore {
  function parse(raw: string | null): string[] {
    try {
      const parsed: unknown = JSON.parse(raw ?? '[]');
      return Array.isArray(parsed) ? parsed.filter((key) => typeof key === 'string') : [];
    } catch {
      return [];
    }
  }
  let writes = Promise.resolve();
  return {
    claim(key) {
      const claim = writes.then(async () => {
        const keys = parse(await storage.getItem(HANDLED_ACTIONS_KEY));
        if (keys.includes(key)) return false;
        await storage.setItem(
          HANDLED_ACTIONS_KEY,
          JSON.stringify([...keys, key].slice(-HANDLED_ACTIONS_LIMIT)),
        );
        return true;
      });
      writes = claim.then(() => undefined, () => undefined);
      return claim;
    },
  };
}

export interface NotificationActionDeps {
  platform: Platform;
  decideGrant(grantId: string, decision: AgentGrantDecision): Promise<unknown>;
  sendReply(input: {
    roomId: string;
    parentMessageId: string;
    text: string;
    messageId: string;
  }): Promise<unknown>;
  newMessageId(): string;
  present(notification: OutcomeNotification): Promise<void>;
  handled: HandledActionStore;
  /**
   * Responses being answered right now in this JS runtime, with the work that
   * answers each. A second delivery of the same tap waits for that work.
   */
  inFlight: Map<string, Promise<unknown>>;
  log?(message: string): void;
}

/** HTTP 409 is the server's "this grant was already decided" answer. */
function isSettledGrant(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'status' in error &&
    (error as { status: unknown }).status === 409,
  );
}

/**
 * Answer one tapped action. Returns null when the payload is not one of ours
 * or this response was already answered (the Android task and a live listener
 * can both see the same tap).
 */
export async function handleNotificationAction(
  payload: unknown,
  deps: NotificationActionDeps,
): Promise<NotificationActionOutcome | null> {
  const request = readNotificationAction(payload);
  if (!request) return null;
  // Claimed synchronously, before any await, so two deliveries of the same
  // tap in one runtime cannot both pass the check. The second delivery still
  // waits for the first to finish: on Android a closed app runs the tap as a
  // headless task AND hands it to the response listener, and Android may
  // freeze the process as soon as the task returns. A task that returned
  // early left the reply posted but the notification spinning, never
  // rewritten.
  const running = deps.inFlight.get(request.key);
  if (running) {
    await running.catch(() => undefined);
    return null;
  }
  const work = answerNotificationAction(request, deps);
  deps.inFlight.set(request.key, work);
  try {
    return await work;
  } finally {
    deps.inFlight.delete(request.key);
  }
}

async function answerNotificationAction(
  request: NotificationActionRequest,
  deps: NotificationActionDeps,
): Promise<NotificationActionOutcome | null> {
  let outcome: NotificationActionOutcome;
  try {
    // Spend the action before the call so a process restart cannot replay it.
    if (!(await deps.handled.claim(request.key))) return null;
    if (request.kind === 'grant') await deps.decideGrant(request.grantId, request.decision);
    else
      await deps.sendReply({
        roomId: request.roomId,
        parentMessageId: request.parentMessageId,
        text: request.text,
        messageId: deps.newMessageId(),
      });
    outcome = 'done';
  } catch (error) {
    outcome = request.kind === 'grant' && isSettledGrant(error) ? 'settled' : 'failed';
    deps.log?.(
      `[PUSH ACTION] ${request.kind} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  await deps.present(outcomeNotification(request, outcome, deps.platform));
  return outcome;
}

/** The failed reply's text, for the composer the tap opens. */
export function replyDraftFromResponse(payload: unknown): { roomId: string; text: string } | null {
  if (!payload || typeof payload !== 'object') return null;
  const data = stringData((payload as ActionResponseLike).notification?.request?.content?.data);
  const roomId = data.cornerId ?? data.channelId;
  return roomId && data.replyDraft ? { roomId, text: data.replyDraft } : null;
}
