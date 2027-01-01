export const EASTERN_TIME_ZONE = 'America/New_York';
const easternFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: EASTERN_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
});
export const easternDate = (instant: string) => easternFormatter.format(new Date(instant));

const dayMs = 86_400_000;
export const shiftDate = (date: string, days: number) =>
  new Date(Date.parse(date) + days * dayMs).toISOString().slice(0, 10);
export const trailingDates = (through: string, length: number) =>
  Array.from({ length }, (_, i) => shiftDate(through, i - (length - 1)));

export function trailingWeeks<Point extends { date: string }, Value>(
  points: readonly Point[],
  aggregate: (group: Point[]) => Value,
) {
  const result: { date: string; value: Value }[] = [];
  // Work back from the last point so any partial week stays at the start.
  for (let end = points.length; end > 0; end -= 7) {
    const group = points.slice(Math.max(0, end - 7), end);
    result.unshift({ date: group.at(-1)!.date, value: aggregate(group) });
  }
  return result;
}
