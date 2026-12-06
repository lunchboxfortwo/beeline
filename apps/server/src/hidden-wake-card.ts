// These daemon wakes and lifecycle records are kept out of the Room transcript.
// Choice settlements remain visible. The lifecycle type is retained for stored history.
export const CORNER_LIFECYCLE_CARD_TYPE = 'corner-workflow-handoff';

export const HIDDEN_WAKE_CARD_TYPES = [
  'grant-decision', 'connector-offer-decision', 'squire-approval-decision', CORNER_LIFECYCLE_CARD_TYPE, 'work-assignment',
] as const;

export function hiddenWakeCardSql(alias?: string): string {
  const column = alias ? `${alias}.card_type` : 'card_type';
  return HIDDEN_WAKE_CARD_TYPES.map(type => `${column} IS DISTINCT FROM '${type}'`).join(' AND ');
}
