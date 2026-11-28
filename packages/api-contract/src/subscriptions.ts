import { quoteOutsideData } from './outside-data.js';
import type { SystemEvent } from './system-events.js';

/** A standing, event-driven wake for one agent in one Room. */
export type SubscriptionSource = 'room' | 'repository' | 'service' | 'webhook';
export type RepositorySubscriptionFilter = {
  readonly prNumber?: number;
  readonly branch?: string;
  readonly workflow?: string;
  readonly conclusion?: string;
  readonly merged?: boolean;
};
export type SubscriptionFilter = RepositorySubscriptionFilter | { readonly threadId: string };

export const SUBSCRIPTION_FILTER_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    prNumber: { type: 'integer', minimum: 1 },
    branch: { type: 'string' }, workflow: { type: 'string' }, conclusion: { type: 'string' },
    merged: { type: 'boolean' }, threadId: { type: 'string' },
  },
} as const;

export type RoomSubscriptionView = {
  readonly paused?: boolean;
  readonly title?: string;
  readonly id: string;
  readonly roomId: string;
  readonly agentId: string;
  readonly source: SubscriptionSource;
  readonly event: string;
  readonly filter?: SubscriptionFilter;
  readonly maxRuns?: number;
  readonly webhook?: { readonly url: string; readonly tokenSuffix: string; readonly tokenCreatedAt: number };
  readonly recentCalls?: readonly WebhookCallView[];
  readonly repository?: string;
  readonly service?: 'Slack' | 'Linear' | 'Stripe';
  readonly channel?: string;
  /** Human-readable event grammar shared by the agent list and phone. */
  readonly when?: string;
  /** Provider hooks are installed by the agent's connected helper after creation. */
  readonly registrationStatus?: 'registering' | 'active' | 'retiring' | 'error';
  /** The action delivered on each event. Older Room subscriptions have no saved prompt. */
  readonly prompt?: string;
  readonly workflowSlug?: string;
  /** Absent for older Room event subscriptions whose earlier firings were not tracked. */
  readonly firedCount?: number;
  readonly createdAt: number;
  readonly lastFiredAt?: number;
  readonly corner?: { readonly id: string; readonly name: string };
  readonly receipt?: string;
};
export type RoomSubscriptionListResult = { readonly subscriptions: readonly RoomSubscriptionView[] };

/** These are the repository actions the installed app currently receives and dispatches. */
export const REPOSITORY_SUBSCRIPTION_EVENTS = [
  'issue.opened', 'issue.closed', 'issue.reopened',
  'pull_request.opened', 'pull_request.closed', 'pull_request.merged', 'pull_request.reopened',
  'push', 'workflow_run.completed', 'check_suite.completed', 'check_run.completed', 'release.published',
  'star.created', 'star.deleted',
] as const;
export type RepositorySubscriptionEvent = typeof REPOSITORY_SUBSCRIPTION_EVENTS[number];
/** Only events with a configured delivery path may appear in the agent catalog. */
export const SERVICE_SUBSCRIPTION_EVENTS = [
  { service: 'Slack', event: 'new_message', label: 'new message in a Slack channel' },
  { service: 'Linear', event: 'issue.created', label: 'new issue in Linear' },
  { service: 'Stripe', event: 'payment_intent.succeeded', label: 'payment succeeded in Stripe' },
] as const;
export type ServiceSubscriptionEvent = typeof SERVICE_SUBSCRIPTION_EVENTS[number];
export type SubscriptionEventCatalog = { readonly events: readonly ServiceSubscriptionEvent[] };
export function isRepositorySubscriptionEvent(value: unknown): value is typeof REPOSITORY_SUBSCRIPTION_EVENTS[number] {
  return (REPOSITORY_SUBSCRIPTION_EVENTS as readonly unknown[]).includes(value);
}
/** Trusted saved action followed by the outside event, visibly quoted as data. */
export function subscriptionActionPrompt(event: Pick<SystemEvent, 'subscriptionPrompt' | 'subscriptionWorkflowSlug' | 'payload'>): string {
  const action = event.subscriptionWorkflowSlug
    ? `Discover app_tool(app:beeline:workflow), then start the saved workflow ${event.subscriptionWorkflowSlug} in this chat with tool:start.\n${event.subscriptionPrompt ?? ''}`.trim()
    : event.subscriptionPrompt ?? 'React to this event.';
  return `${action}\n\n${quoteOutsideData('subscription event', event.payload)}`;
}

export type WebhookCallView = {
  readonly id: string;
  readonly at: number;
  readonly outcome: 'woke' | 'refused' | 'skipped';
  readonly reason?: string;
  readonly bytes: number;
  readonly runId?: string;
  readonly messageId?: string;
  readonly repeatAt?: number;
};
