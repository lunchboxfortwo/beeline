import {
  getBuzzNotificationTargetFromData,
  navigateToBuzzTargetFromNotification,
  notificationStackRoutes,
  type BuzzNotificationTarget,
  type NotificationNavigator,
} from '@/utils/notificationRouting';

/**
 * Routing a tapped push, independent of React so the whole rule is testable.
 *
 * The root layout owns the two delivery paths (the warm listener and the
 * cold-start replay) and hands both to this function. Everything a tap can
 * turn on lives here: the once-per-process guard, the durable leftover-id skip
 * (Expo Android synthesizes a DEFAULT response from `google.message_id` extras
 * on Activity onCreate, including a launcher reopen), the default-action check,
 * the suppression of a pending landing replace, and navigation after the
 * root navigator is ready. A message tap never waits for the Room deck or a
 * destination read to finish.
 */

export type TappedNotificationResponse = {
  actionIdentifier?: string;
  notification?: { request?: {
    identifier?: string;
    content?: { data?: unknown };
    trigger?: { type?: string; payload?: unknown; channelId?: string } | null;
  } };
};

export type NotificationEntryPath = 'cold' | 'background' | 'foreground';

export type ConsumedNotificationResponseStore = {
  has(id: string): Promise<boolean>;
  add(id: string): Promise<void>;
};

export type NotificationResponseIdStorage = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
};

export const CONSUMED_NOTIFICATION_RESPONSE_IDS_KEY =
  '@beeline/push/consumed-notification-response-ids';
const MAX_CONSUMED_NOTIFICATION_RESPONSE_IDS = 32;

export type NotificationResponseEntries = {
  addResponseListener: (listener: (response: TappedNotificationResponse) => void) => {
    remove(): void;
  };
  getLastResponse: () => Promise<TappedNotificationResponse | null>;
  getAppState: () => string;
  route: (response: TappedNotificationResponse, entry: NotificationEntryPath) => Promise<unknown>;
  /** Durably remembered response ids; a leftover cold replay of one already routed is not a tap. */
  consumedResponses?: ConsumedNotificationResponseStore;
  log?: (message: string, error?: unknown) => void;
};

function parseConsumedResponseIds(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === 'string' && id.length > 0);
  } catch {
    return [];
  }
}

export function getTappedNotificationTarget(response: TappedNotificationResponse): BuzzNotificationTarget | null {
  const request = response.notification?.request;
  // Expo iOS exposes the top-level APNs fields on the trigger. It only copies
  // the APNs `body` dictionary into content.data.
  const payload = request?.trigger?.type === 'push' ? request.trigger.payload : undefined;
  return getBuzzNotificationTargetFromData(request?.content?.data) ?? getBuzzNotificationTargetFromData(payload);
}

/**
 * Use the same decoded payload for deduplication, prefetch and navigation.
 * Expo's request identifier may be a reused Android notification slot.
 */
export function getNotificationResponseId(response: TappedNotificationResponse): string | undefined {
  const target = getTappedNotificationTarget(response);
  if (target?.deliveryId) return target.deliveryId;
  const identifier = response.notification?.request?.identifier;
  if (identifier && target?.messageId) return JSON.stringify([identifier, target.messageId]);
  return identifier || target?.messageId;
}

/** Persist routed Expo response ids so a later process cannot replay the same leftover extras. */
export function createConsumedNotificationResponseStore(
  storage: NotificationResponseIdStorage,
): ConsumedNotificationResponseStore {
  let loaded: Promise<string[]> | undefined;
  let writes = Promise.resolve();
  function load() {
    loaded ??= storage.getItem(CONSUMED_NOTIFICATION_RESPONSE_IDS_KEY).then(parseConsumedResponseIds)
      .catch(error => { loaded = undefined; throw error; });
    return loaded;
  }
  return {
    async has(id) {
      const ids = await load();
      if (ids.includes(id)) return true;
      // Older installations stored the bare message id for the same leftover intent.
      if (!id.startsWith('[')) return false;
      try {
        const pair: unknown = JSON.parse(id);
        return Array.isArray(pair) && pair.length === 2 && ids.includes(pair[1]);
      } catch {
        return false;
      }
    },
    add(id) {
      const write = writes.then(async () => {
        const ids = await load();
        if (ids.includes(id)) return;
        const next = [...ids, id].slice(-MAX_CONSUMED_NOTIFICATION_RESPONSE_IDS);
        await storage.setItem(CONSUMED_NOTIFICATION_RESPONSE_IDS_KEY, JSON.stringify(next));
        loaded = Promise.resolve(next);
      });
      writes = write.catch(() => {});
      return write;
    },
  };
}

async function dispatchNotificationResponse(
  entries: NotificationResponseEntries,
  response: TappedNotificationResponse,
  entry: NotificationEntryPath,
  active: () => boolean,
): Promise<void> {
  const id = getNotificationResponseId(response);
  if (id && entries.consumedResponses && (await entries.consumedResponses.has(id))) {
    entries.log?.(`[PUSH ROUTING] Skipping leftover ${entry} notification response: ${id}`);
    return;
  }
  if (!active()) return;
  await entries.route(response, entry);
}

/** Wire every Expo response entry path to the same payload resolver. */
export function startNotificationResponseEntries(entries: NotificationResponseEntries): () => void {
  let active = true;
  let receivedLiveResponse = false;
  const stillActive = () => active;
  const subscription = entries.addResponseListener((response) => {
    receivedLiveResponse = true;
    const entry = entries.getAppState() === 'active' ? 'foreground' : 'background';
    void dispatchNotificationResponse(entries, response, entry, stillActive).catch((error) =>
      entries.log?.('Failed to route notification response:', error),
    );
  });
  void entries
    .getLastResponse()
    .then((response) => {
      // The native getter may have captured an older response before a live
      // tap arrived. That replay must never overwrite the newer destination.
      if (!active || receivedLiveResponse) return;
      if (!response) {
        entries.log?.('[PUSH ROUTING] cold getLastResponse is null');
        return;
      }
      return dispatchNotificationResponse(entries, response, 'cold', () => active && !receivedLiveResponse);
    })
    .catch((error) => entries.log?.('Failed to read last notification response:', error));
  return () => {
    active = false;
    subscription.remove();
  };
}

export type NotificationResponseRouting = {
  /** Opens the target on top of its fixed ancestry (see `notificationStackRoutes`). */
  navigator: NotificationNavigator;
  /** Response ids already routed in this process; each is acted on once. */
  handled: Set<string>;
  /** expo-notifications' identifier for a tap on the notification body. */
  defaultActionIdentifier: string;
  /** Route only after the root navigator has rendered; prefetch may run sooner. */
  waitForRootReady?: () => Promise<void>;
  /** Claims the destination for this push: the app root's pending landing replace must not run. */
  suppressPendingInitialLanding: () => void;
  /** Clears the retained native "last response" once it has been routed. */
  clearLastResponse: () => Promise<void>;
  resolveTarget: (target: BuzzNotificationTarget) => Promise<BuzzNotificationTarget>;
  /** Optional read started before landing; it never gates navigation. */
  prefetchRoom?: (responseId: string, roomId: string, messageId?: string) => void;
  /** Same durable ids the entry adapter consults; a leftover replay is not a new tap. */
  consumedResponses?: ConsumedNotificationResponseStore;
  log?: (message: string) => void;
};

function prefetchNotificationRoom(
  target: BuzzNotificationTarget,
  responseId: string | undefined,
  prefetch: NotificationResponseRouting['prefetchRoom'],
  log?: (message: string) => void,
): void {
  if (!responseId || !prefetch || target.target === 'workspace' || !target.workspaceId) return;
  try {
    const messageId = target.messageId ?? target.eventId;
    if (messageId) prefetch(responseId, target.channelId, messageId);
    else prefetch(responseId, target.channelId);
  } catch (error) {
    log?.(`Could not prefetch pushed Room: ${String(error)}`);
  }
}

function stringifyNotificationPayload(value: unknown): string {
  try {
    const serialized = JSON.stringify(value, null, 2);
    return serialized ?? String(value);
  } catch (error) {
    return `[unserializable notification payload: ${error instanceof Error ? error.message : 'Unknown error'}]`;
  }
}

/**
 * Route one notification response. Returns the target it opened, or null when
 * the response was a duplicate, a non-default action, or carried no Room.
 */
export async function routeBuzzNotificationResponse(
  response: TappedNotificationResponse | null | undefined,
  routing: NotificationResponseRouting,
): Promise<BuzzNotificationTarget | null> {
  const log = routing.log ?? ((message: string) => console.log(message));
  if (!response) {
    log('[PUSH ROUTING] Notification response is null');
    return null;
  }

  log('[PUSH ROUTING] Full notification response:\n' + stringifyNotificationPayload(response));

  // Inline actions belong to the action runtime. They must neither claim the
  // body's message id nor clear the native response it may still be reading.
  if (response.actionIdentifier !== routing.defaultActionIdentifier) {
    log(`[PUSH ROUTING] Ignoring non-default action: ${response.actionIdentifier}`);
    return null;
  }

  const responseId = getNotificationResponseId(response);
  if (responseId) {
    if (routing.handled.has(responseId)) {
      log(`[PUSH ROUTING] Duplicate notification response ignored: ${responseId}`);
      return null;
    }
    routing.handled.add(responseId);
    if (routing.consumedResponses && (await routing.consumedResponses.has(responseId))) {
      log(`[PUSH ROUTING] Skipping leftover notification response: ${responseId}`);
      try {
        await routing.clearLastResponse();
      } catch (error) {
        log(`Failed to clear last notification response: ${String(error)}`);
      }
      return null;
    }
  }

  try {
    log(
      '[PUSH ROUTING] notification.request.content.data:\n' +
        stringifyNotificationPayload(response.notification?.request?.content?.data),
    );

    const buzzTarget = getTappedNotificationTarget(response);
    if (buzzTarget) {
      // Claim the destination before any startup wait. The deck's local
      // restoration must not send an onboarding/invite replace over this tap.
      routing.suppressPendingInitialLanding();
      prefetchNotificationRoom(buzzTarget, responseId, routing.prefetchRoom, log);
      await routing.waitForRootReady?.();
      navigateToBuzzTargetFromNotification(routing.navigator, buzzTarget, responseId!);
      // The payload names the destination. Workspace persistence and legacy
      // Workspace discovery must not keep the reader on the Room list.
      void routing.resolveTarget(buzzTarget).catch((error) =>
        log(`Could not persist pushed Workspace selection: ${String(error)}`),
      );
      if (responseId) await routing.consumedResponses?.add(responseId);
      log(`[PUSH ROUTING] Navigating to Beeline ${buzzTarget.target}: ${buzzTarget.channelId ?? buzzTarget.workspaceId}`);
      return buzzTarget;
    }
    log('[PUSH ROUTING] No supported route found in the notification payload');
    return null;
  } finally {
    try {
      await routing.clearLastResponse();
    } catch (error) {
      log(`Failed to clear last notification response: ${String(error)}`);
    }
  }
}

/**
 * Seed Expo Router before its first screen mounts. Waiting for the root layout
 * to replay a cold notification lets the saved Room deck paint in between.
 * Explicit links keep their own destination, and consumed native leftovers
 * still open the ordinary deck.
 */
export async function initialNotificationPath(
  path: string,
  entries: Pick<NotificationResponseEntries, 'getLastResponse' | 'consumedResponses'> & {
    defaultActionIdentifier: string;
    prefetchRoom?: NotificationResponseRouting['prefetchRoom'];
  },
): Promise<string> {
  if (path !== '' && path !== '/') {
    try {
      const url = new URL(path);
      if (url.protocol !== 'beeline:' || url.host || (url.pathname && url.pathname !== '/') || url.search || url.hash)
        return path;
    } catch {
      return path;
    }
  }
  try {
    const response = await entries.getLastResponse();
    if (!response || response.actionIdentifier !== entries.defaultActionIdentifier) return path;
    const target = getTappedNotificationTarget(response);
    const id = getNotificationResponseId(response);
    if (!target || !id || await entries.consumedResponses?.has(id)) return path;
    prefetchNotificationRoom(target, id, entries.prefetchRoom);
    const route = notificationStackRoutes(target, id).at(-1)!;
    const { channelId, ...params } = route.params;
    const destination = route.name === 'beeline/channels'
      ? '/beeline/channels'
      : `/beeline/chat/${encodeURIComponent(channelId!)}`;
    return `${destination}?${new URLSearchParams(params)}`;
  } catch {
    // A runtime without the native getter still has the root response listener.
    return path;
  }
}
