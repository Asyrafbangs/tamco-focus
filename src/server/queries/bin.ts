import 'server-only';

import { createSupabaseServerClient } from '@/lib/supabase/server';
import { describeRecurrence, patternFromRow } from '@/domain/routines';

export interface BinnedRoutine {
  id: string;
  title: string;
  ownerName: string;
  recurrence: string;
  deletedAt: string;
}

/**
 * Routines in the Bin.
 *
 * A schedule and a task are deleted for the same reason — it should not exist —
 * so they come back the same way. Kept as its own query rather than folded into
 * `getBinnedTasks` because restoring one is a different procedure with a
 * different consequence: a routine returns paused, so nothing is generated
 * until somebody decides it should be.
 */
export async function getBinnedRoutines(viewerId: string): Promise<{
  routines: BinnedRoutine[];
  failed: boolean;
}> {
  const supabase = await createSupabaseServerClient();
  // Scoped to the deleter for the same reason as tasks, and more urgently:
  // `routine_templates_select` grants every manager sight of every routine in
  // the organisation, so an unscoped Bin would show one manager the schedules
  // another had just removed.
  const { data, error } = await supabase
    .from('routine_template_overview')
    .select('*')
    .eq('deleted_by', viewerId)
    .not('deleted_at', 'is', null)
    // Emptied out of the Bin: retained in the database, gone from the app.
    .is('purged_at', null)
    .order('deleted_at', { ascending: false })
    .limit(100);

  if (error) {
    console.error(`[getBinnedRoutines] ${error.message}`);
    return { routines: [], failed: true };
  }

  return {
    failed: false,
    routines: (data ?? []).map((row) => ({
      id: String(row.id),
      title: String(row.title),
      ownerName: String(row.owner_name ?? ''),
      recurrence: describeRecurrence(
        patternFromRow({
          frequency: String(row.frequency),
          intervalCount: Number(row.interval_count ?? 1),
          weekdays: Array.isArray(row.weekdays) ? row.weekdays.map(Number) : null,
          weekday: row.weekday === null ? null : Number(row.weekday),
          monthlyMode: row.monthly_mode ? String(row.monthly_mode) : null,
          dayOfMonth: row.day_of_month === null ? null : Number(row.day_of_month),
          nthWeekday: row.nth_weekday === null ? null : Number(row.nth_weekday),
          nthWeekdayDow: row.nth_weekday_dow === null ? null : Number(row.nth_weekday_dow),
          monthOfYear: row.month_of_year === null ? null : Number(row.month_of_year),
          startDate: row.start_date ? String(row.start_date) : null,
          endsMode: row.ends_mode ? String(row.ends_mode) : null,
          endsAfterCount: row.ends_after_count === null ? null : Number(row.ends_after_count),
          endsOnDate: row.ends_on_date ? String(row.ends_on_date) : null,
        }),
      ),
      deletedAt: String(row.deleted_at),
    })),
  };
}

export interface BinnedTask {
  id: string;
  title: string;
  status: string;
  ownerName: string;
  deletedAt: string;
  deletedByName: string | null;
}

/**
 * What is in the Bin, bounded by what the reader could already see.
 *
 * `binned_tasks` is `security_invoker`, so RLS decides the rows; this only
 * orders and shapes them.
 */
/**
 * How many items are in this person's Bin, without loading them.
 *
 * The tab badge read 0 everywhere except on the Bin itself, because the list
 * was only fetched when that tab was already open — so the one number whose
 * job is to tell you whether it is worth opening was wrong until you opened
 * it. A HEAD count keeps the badge honest without paying for rows nobody is
 * about to render.
 */
export async function getBinnedTaskCount(viewerId: string): Promise<number> {
  const supabase = await createSupabaseServerClient();
  const { count, error } = await supabase
    .from('binned_tasks')
    .select('id', { count: 'exact', head: true })
    .eq('deleted_by', viewerId);

  if (error) {
    console.error(`[getBinnedTaskCount] ${error.message}`);
    return 0;
  }
  return count ?? 0;
}

export async function getBinnedTasks(
  viewerId: string,
): Promise<{ tasks: BinnedTask[]; failed: boolean }> {
  const supabase = await createSupabaseServerClient();

  /*
   * Only what this person deleted.
   *
   * `binned_tasks` is bounded by `focus.can_view_task`, which for a manager
   * covers their entire reporting line — so without this the Bin became a
   * shared list of everybody's deleted work rather than a way back from your
   * own mistake. Deleting is already restricted to the creator, so the person
   * who put something here is the only one who needs it back.
   */
  const { data, error } = await supabase
    .from('binned_tasks')
    .select('id, title, status, owner_name, deleted_at, deleted_by_name')
    .eq('deleted_by', viewerId)
    .order('deleted_at', { ascending: false })
    .limit(200);

  if (error) {
    // Returning an empty list here would render as "The Bin is empty", which
    // states as fact something we do not know. The caller reports the failure
    // instead, because telling somebody their deleted work is gone when the
    // query merely broke is the worst possible answer.
    console.error(`[getBinnedTasks] ${error.message}`);
    return { tasks: [], failed: true };
  }

  return {
    failed: false,
    tasks: (data ?? []).map((row) => ({
      id: String(row.id),
      title: String(row.title),
      status: String(row.status),
      ownerName: String(row.owner_name ?? ''),
      deletedAt: String(row.deleted_at),
      deletedByName: row.deleted_by_name ? String(row.deleted_by_name) : null,
    })),
  };
}
