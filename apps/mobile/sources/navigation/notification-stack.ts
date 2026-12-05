import type { NotificationNavigator, NotificationStackRoute } from '@/utils/notificationRouting';

/**
 * Replace the app stack with a notification's fixed ancestry in one reset.
 *
 * A `navigate` would stack the notified screen on top of whatever history the
 * reader had — another Workspace's screens, or a copy of the same Room pulled
 * out of the middle of the stack — and back would walk into it. A reset
 * leaves exactly the screens in `notificationStackRoutes`.
 */

type StackRoute = { key: string; name: string; params?: object; state?: unknown };
type StackState = { key: string; index?: number; routeNames?: string[]; routes: StackRoute[] };

/** React Navigation's `CommonActions.reset` action, optionally aimed at one navigator. */
export type NotificationResetAction = {
  type: 'RESET';
  payload: { index: number; routes: object[]; stale?: false; routeNames?: string[] };
  target?: string;
};

export type NotificationNavigationAction = NotificationResetAction | {
  type: 'PUSH' | 'REPLACE';
  payload: { name: string; params?: object };
  target: string;
};

export type NotificationNavigationRef = {
  getRootState: () => unknown;
  dispatch: (action: NotificationNavigationAction) => void;
};

/** The Expo Router group that owns the app stack. */
const APP_GROUP_ROUTE = '(app)';

function isStackState(value: unknown): value is StackState {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as StackState).key === 'string' &&
    Array.isArray((value as StackState).routes)
  );
}

/** The mounted navigator that can show `routeName`, searched depth-first. */
export function findStackFor(state: unknown, routeName: string): StackState | undefined {
  if (!isStackState(state)) return undefined;
  if (state.routeNames?.includes(routeName)) return state;
  for (const route of state.routes) {
    const found = findStackFor(route.state, routeName);
    if (found) return found;
  }
  return undefined;
}

function screenIdentity(name: string, params: object | undefined): string {
  const value = (params ?? {}) as Record<string, unknown>;
  if (name === 'beeline/channels') return `${name}:${String(value.communityId ?? '')}`;
  if (name === 'beeline/chat/[channelId]') return `${name}:${String(value.channelId ?? '')}`;
  return name;
}

function matchesWorkspaceDeck(
  current: StackRoute,
  workspaceId: string,
  activeWorkspaceId: string | null | undefined,
): boolean {
  if (current.name !== 'index' && current.name !== 'beeline/channels') return false;
  const params = (current.params ?? {}) as Record<string, unknown>;
  // Expo Router copies the linked Room's path parameter onto the initial index
  // route. The deck consumes the Workspace and its own action parameters only.
  return (params.communityId ?? activeWorkspaceId) === workspaceId && Object.keys(params).every(
    (key) => key === 'communityId' || (current.name === 'index' && key === 'channelId'),
  );
}

/**
 * Keep an already mounted screen only where it already sits, so the Room list
 * the reader was on is not rebuilt. A screen is never moved to another slot:
 * reordering a mounted native screen is what can leave it frozen or blank.
 */
function keepMountedInPlace(
  routes: NotificationStackRoute[],
  existing: readonly StackRoute[],
  activeWorkspaceId: string | null | undefined,
): Array<StackRoute | NotificationStackRoute> {
  return routes.map((route, index) => {
    const current = existing[index];
    const previousParams = (current?.params ?? {}) as Record<string, unknown>;
    // Both deck URLs render the same list. An omitted Workspace means the
    // selected one. Keep that deck's key and scroll position on a same-Workspace push.
    if (current &&
      route.name === 'beeline/channels' && Object.keys(route.params).length === 1 &&
      route.params.communityId && matchesWorkspaceDeck(current, route.params.communityId, activeWorkspaceId)) return current;
    if (!current || screenIdentity(current.name, current.params) !== screenIdentity(route.name, route.params)) {
      return route;
    }
    const nextParams = (route.params ?? {}) as Record<string, unknown>;
    // A push keeps its unchanged Room-list ancestor just as a normal push
    // would. Replacing its route object makes the mounted list render again.
    if (
      Object.keys(previousParams).length === Object.keys(nextParams).length &&
      Object.keys(nextParams).every((key) => Object.is(previousParams[key], nextParams[key]))
    ) {
      return current;
    }
    return { ...route, key: current.key };
  });
}

export function createNotificationNavigator(
  ref: NotificationNavigationRef,
  activeWorkspaceId: () => string | null | undefined = () => undefined,
): NotificationNavigator {
  return {
    openStack(routes) {
      const deck = routes[0]!;
      const stack = findStackFor(ref.getRootState(), deck.name);
      if (stack) {
        const retained = keepMountedInPlace(routes, stack.routes, activeWorkspaceId());
        const destinationIndex = routes.length - 1;
        const destination = routes[destinationIndex]!;
        const mountedAncestors = retained.slice(0, destinationIndex).every((route, index) => route === stack.routes[index]);
        if (mountedAncestors) {
          if (stack.routes.length === destinationIndex && stack.index === destinationIndex - 1) {
            ref.dispatch({ type: 'PUSH', payload: destination, target: stack.key });
            return;
          }
          if (stack.routes.length === routes.length && stack.index === destinationIndex) {
            if (retained[destinationIndex] === stack.routes[destinationIndex]) return;
            // The Back screens are already correct. Change only the route at
            // the top when the target does not reuse that screen's key.
            if (destinationIndex > 0 && retained[destinationIndex] === destination) {
              ref.dispatch({ type: 'REPLACE', payload: destination, target: stack.key });
              return;
            }
          }
        }
        ref.dispatch({
          type: 'RESET',
          payload: {
            ...stack,
            stale: false,
            routeNames: stack.routeNames!,
            index: routes.length - 1,
            routes: retained,
          },
          target: stack.key,
        });
        return;
      }
      // The app stack is not mounted yet: open it, holding the ancestry.
      ref.dispatch({
        type: 'RESET',
        payload: {
          index: 0,
          routes: [{ name: APP_GROUP_ROUTE, state: { index: routes.length - 1, routes } }],
        },
      });
    },
  };
}
