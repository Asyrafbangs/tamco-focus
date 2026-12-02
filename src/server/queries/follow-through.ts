import 'server-only';

import { createSupabaseServerClient } from '@/lib/supabase/server';

// ---------------------------------------------------------------------------
// v329 — follow-through
// ---------------------------------------------------------------------------

/** Active departments, for "Requested by" and "Who was it for?". */
export async function getDepartmentOptions(): Promise<Array<{ id: string; name: string }>> {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from('departments')
    .select('id, name')
    .eq('status', 'active')
    .order('name');
  if (error) {
    console.error(`[getDepartmentOptions] ${error.message}`);
    return [];
  }
  return (data ?? []).map((row) => ({ id: String(row.id), name: String(row.name) }));
}

export interface WorkLogEntry {
  id: string;
  loggedBy: string;
  doneOn: string;
  title: string;
  note: string | null;
  requesterDepartmentId: string | null;
  requesterDepartmentName: string | null;
  requesterName: string | null;
  effortMinutes: number;
  createdAt: string;
}

/**
 * Logged small work, newest first. RLS decides whose rows come back: the
 * viewer's own, plus the people whose work they may see. `personId` narrows it.
 */
export async function getWorkLog(options: {
  personId?: string;
  sinceDays?: number;
  limit?: number;
}): Promise<WorkLogEntry[]> {
  const supabase = await createSupabaseServerClient();
  const since = new Date(Date.now() - (options.sinceDays ?? 30) * 86_400_000)
    .toISOString()
    .slice(0, 10);
  let query = supabase
    .from('work_log_entries')
    .select(
      'id, logged_by, done_on, title, note, requester_department_id, requester_name, effort_minutes, created_at, departments:requester_department_id(name)',
    )
    .is('removed_at', null)
    .gte('done_on', since)
    .order('done_on', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(options.limit ?? 200);
  if (options.personId) query = query.eq('logged_by', options.personId);

  const { data, error } = await query;
  if (error) {
    console.error(`[getWorkLog] ${error.message}`);
    return [];
  }
  return (data ?? []).map((row) => {
    const department = row.departments as { name?: string } | Array<{ name?: string }> | null;
    const departmentName = Array.isArray(department)
      ? (department[0]?.name ?? null)
      : (department?.name ?? null);
    return {
      id: String(row.id),
      loggedBy: String(row.logged_by),
      doneOn: String(row.done_on),
      title: String(row.title),
      note: (row.note as string | null) ?? null,
      requesterDepartmentId: (row.requester_department_id as string | null) ?? null,
      requesterDepartmentName: departmentName,
      requesterName: (row.requester_name as string | null) ?? null,
      effortMinutes: Number(row.effort_minutes ?? 0),
      createdAt: String(row.created_at),
    };
  });
}

export interface FollowThroughRow {
  personId: string;
  fullName: string;
  completedWithDue: number;
  completedOnTime: number;
  openOverdue: number;
  activeStale: number;
  activeNoDue: number;
  datesPushed: number;
  loggedJobs: number;
  loggedMinutes: number;
}

/** Per person the viewer may see, themselves included. Counts, never a score. */
export async function getFollowThroughSummary(days = 90): Promise<FollowThroughRow[]> {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.rpc('follow_through_summary', { p_days: days });
  if (error) {
    console.error(`[getFollowThroughSummary] ${error.message}`);
    return [];
  }
  return ((data ?? []) as Array<Record<string, unknown>>).map((row) => ({
    personId: String(row.person_id),
    fullName: String(row.full_name),
    completedWithDue: Number(row.completed_with_due ?? 0),
    completedOnTime: Number(row.completed_on_time ?? 0),
    openOverdue: Number(row.open_overdue ?? 0),
    activeStale: Number(row.active_stale ?? 0),
    activeNoDue: Number(row.active_no_due ?? 0),
    datesPushed: Number(row.dates_pushed ?? 0),
    loggedJobs: Number(row.logged_jobs ?? 0),
    loggedMinutes: Number(row.logged_minutes ?? 0),
  }));
}
