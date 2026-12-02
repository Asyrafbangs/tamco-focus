/**
 * v329 — follow-through.
 *
 * The small rules the follow-through screens share, kept in one place so the
 * drawer, the Monthly Plan, My Day and the weekly email all say the same thing.
 * The database decides; these only describe its decisions ahead of time, so a
 * form can ask for a reason before the server has to refuse one.
 */

import { dueInputValue } from './duration';

/**
 * Whether `newValue` (an `<input type="date">` or `datetime-local` value) is a
 * later calendar day than the current due date, in the organisation's zone.
 *
 * Mirrors `change_task_due_date`: a later DAY needs a reason. Setting the first
 * date, bringing it forward, or moving the time within the same day does not.
 */
export function isLaterDay(currentDueAt: string | null, newValue: string, timeZone: string) {
  if (!currentDueAt || !newValue) return false;
  const current = dueInputValue(currentDueAt, true, timeZone);
  const next = newValue.slice(0, 10);
  return current !== '' && next > current;
}

/** "Moved later 3 times", or nothing for a date that has held. */
export function duePushLabel(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  if (count === 1) return 'Moved later once';
  return `Moved later ${count} times`;
}

/** How long a piece of logged work took, chosen from a short list. */
export const EFFORT_OPTIONS: ReadonlyArray<{ minutes: number; label: string }> = [
  { minutes: 15, label: '15 minutes' },
  { minutes: 30, label: '30 minutes' },
  { minutes: 60, label: '1 hour' },
  { minutes: 120, label: '2 hours' },
  { minutes: 240, label: 'Half a day' },
  { minutes: 480, label: 'A full day' },
];

/** "1 h 30 min", "45 min", "2 h". */
export function formatEffort(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return '0 min';
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest} min`;
  if (rest === 0) return `${hours} h`;
  return `${hours} h ${rest} min`;
}

/**
 * Share finished on or before the due day, as a whole percentage, or null when
 * nothing with a date was finished — "0%" would claim a failure that did not
 * happen.
 */
export function onTimeRate(completedWithDue: number, completedOnTime: number): number | null {
  if (!Number.isFinite(completedWithDue) || completedWithDue <= 0) return null;
  const onTime = Math.min(Math.max(completedOnTime, 0), completedWithDue);
  return Math.round((onTime / completedWithDue) * 100);
}

/** Who asked, in one phrase: "Production — Ahmad", "Production", "Ahmad". */
export function requesterLabel(
  departmentName: string | null,
  requesterName: string | null,
): string | null {
  const parts = [departmentName, requesterName].filter(
    (part): part is string => typeof part === 'string' && part.trim().length > 0,
  );
  return parts.length ? parts.join(' — ') : null;
}
