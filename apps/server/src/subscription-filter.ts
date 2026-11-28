import {
  SUBSCRIPTION_FILTER_SCHEMA,
  type SubscriptionFilter,
  type SubscriptionSource,
} from '@beeline/api-contract/phone';

export type ThreadSubscriptionEvent = 'corner-opened' | 'merged' | 'corner-closed';

function isThreadEvent(event: string): event is ThreadSubscriptionEvent {
  return event === 'corner-opened' || event === 'merged' || event === 'corner-closed';
}

export function validateSubscriptionFilter(source: SubscriptionSource, event: string, value: unknown): SubscriptionFilter | null {
  if (value === undefined) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('filter must be an object');
  const filter = value as Record<string, unknown>;
  const rules = SUBSCRIPTION_FILTER_SCHEMA.properties;
  const entries: [string, unknown][] = [];
  for (const key of Object.keys(filter).sort()) {
    if (!Object.hasOwn(rules, key)) throw new Error(`unknown subscription filter key: ${key}`);
    if (key === 'threadId' ? source !== 'room' || !isThreadEvent(event) : source !== 'repository')
      throw new Error(`filter.${key} is not available for this subscription source or event`);
    const field = filter[key];
    switch (key) {
      case 'threadId':
        if (typeof field !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(field))
          throw new Error('filter.threadId must be a thread UUID');
        entries.push([key, field.toLowerCase()]);
        break;
      case 'prNumber':
        if (typeof field !== 'number' || !Number.isSafeInteger(field) || field < 1)
          throw new Error('filter.prNumber must be a positive integer');
        entries.push([key, field]);
        break;
      case 'merged':
        if (typeof field !== 'boolean') throw new Error('filter.merged must be a boolean');
        entries.push([key, field]);
        break;
      default:
        if (typeof field !== 'string' || !field.trim() || field.length > 500)
          throw new Error(`filter.${key} must be a nonempty string of at most 500 characters`);
        entries.push([key, key === 'branch' ? field : field.toLowerCase()]);
    }
  }
  return entries.length ? Object.fromEntries(entries) : null;
}
