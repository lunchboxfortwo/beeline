type PlanItem = { step: string; status: 'pending' | 'in_progress' | 'completed' };

export function normalizePlanItems(
  entries: readonly unknown[],
  label: (entry: Record<string, unknown>) => string,
): PlanItem[] {
  const items: PlanItem[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const step = label(record);
    if (!step) continue;
    const rawStatus = typeof record.status === 'string' ? record.status.toLowerCase() : '';
    const status =
      rawStatus === 'completed' || rawStatus === 'done'
        ? 'completed'
        : rawStatus === 'in_progress' || rawStatus === 'in-progress' || rawStatus === 'working'
          ? 'in_progress'
          : 'pending';
    items.push({ step, status });
  }
  return items;
}
