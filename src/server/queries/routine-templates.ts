import 'server-only';

import { createSupabaseServerClient } from '@/lib/supabase/server';

/**
 * Team Focus (section 18).
 *
 * Returns only the people the caller is authorised to see — RLS on the
 * underlying view does the filtering, so a manager sees their reporting line
 * and an administrator sees everyone, without this query knowing the rule.
 * The caller's own row is excluded: Team Focus is about other people's load.
 */
/**
 * How many active people report to this person.
 *
 * The My Team scope used to appear for anybody holding the manager role, which
 * meant a manager with nobody reporting to them was offered a workspace that
 * could only ever be empty. The role says what somebody is permitted to do;
 * this says whether there is anything to do it to, and the control is worth
 * showing only when both are true.
 */
export interface RoutineTemplateRow {
  id: string;
  title: string;
  description: string | null;
  ownerId: string;
  ownerName: string;
  frequency: 'daily' | 'weekly' | 'monthly' | 'yearly';
  intervalCount: number;
  weekday: number | null;
  weekdays: number[] | null;
  monthlyMode: string | null;
  dayOfMonth: number | null;
  nthWeekday: number | null;
  nthWeekdayDow: number | null;
  monthOfYear: number | null;
  startDate: string | null;
  endsMode: string | null;
  endsAfterCount: number | null;
  endsOnDate: string | null;
  dueTime: string;
  evidenceRequired: boolean;
  /** What to attach, when the schedule requires evidence. */
  evidenceInstruction: string | null;
  requiresCompletionReview: boolean;
  isActive: boolean;
  createdBy: string;
  occurrenceCount: number;
  /** The soonest occurrence that already exists as a task. */
  nextOccurrenceDate: string | null;
  /**
   * What the schedule says is next, whether or not a task exists for it.
   *
   * Generation only runs a fortnight ahead, so a routine due next month has
   * nothing generated and used to read "nothing scheduled yet" — which is what
   * a broken routine reads like too. The schedule always knows its next date;
   * this is it.
   */
  scheduledNextDate: string | null;
}

/**
 * The routines somebody can see, bounded by the existing SELECT policy: a
 * manager sees their team's, everybody sees their own.
 */
export async function getRoutineTemplates(): Promise<{
  templates: RoutineTemplateRow[];
  failed: boolean;
}> {
  const supabase = await createSupabaseServerClient();

  const { data, error } = await supabase
    .from('routine_template_overview')
    .select('*')
    // Binned routines live in the Bin, not in the list they were removed from.
    .is('deleted_at', null)
    .order('is_active', { ascending: false })
    .order('title', { ascending: true })
    .limit(200);

  if (error) {
    // Reported rather than shown as "no routines", which would read as a fact
    // about the team's work instead of a failed query.
    console.error(`[getRoutineTemplates] ${error.message}`);
    return { templates: [], failed: true };
  }

  return {
    failed: false,
    templates: (data ?? []).map((row) => ({
      id: String(row.id),
      title: String(row.title),
      description: row.description ? String(row.description) : null,
      ownerId: String(row.default_owner_id),
      ownerName: String(row.owner_name ?? ''),
      frequency: row.frequency as RoutineTemplateRow['frequency'],
      intervalCount: Number(row.interval_count ?? 1),
      weekday: row.weekday === null ? null : Number(row.weekday),
      weekdays: Array.isArray(row.weekdays) ? row.weekdays.map(Number) : null,
      monthlyMode: row.monthly_mode ? String(row.monthly_mode) : null,
      dayOfMonth: row.day_of_month === null ? null : Number(row.day_of_month),
      nthWeekday: row.nth_weekday === null ? null : Number(row.nth_weekday),
      nthWeekdayDow: row.nth_weekday_dow === null ? null : Number(row.nth_weekday_dow),
      monthOfYear: row.month_of_year === null ? null : Number(row.month_of_year),
      startDate: row.start_date ? String(row.start_date) : null,
      endsMode: row.ends_mode ? String(row.ends_mode) : null,
      endsAfterCount: row.ends_after_count === null ? null : Number(row.ends_after_count),
      endsOnDate: row.ends_on_date ? String(row.ends_on_date) : null,
      dueTime: String(row.due_time ?? '17:00'),
      evidenceRequired: Boolean(row.evidence_required),
      evidenceInstruction: row.evidence_instruction ? String(row.evidence_instruction) : null,
      requiresCompletionReview: Boolean(row.requires_completion_review),
      isActive: Boolean(row.is_active),
      createdBy: String(row.created_by ?? ''),
      occurrenceCount: Number(row.occurrence_count ?? 0),
      nextOccurrenceDate: row.next_occurrence_date ? String(row.next_occurrence_date) : null,
      scheduledNextDate: row.scheduled_next_date ? String(row.scheduled_next_date) : null,
    })),
  };
}
