import 'server-only';

import { cache } from 'react';
import { readAll } from '@/lib/read-all';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { barrierHref } from '@/domain/barriers';
import type { TaskOverview } from '@/domain/types';
import type { TeamLoadRow } from './plan';
import { toTaskOverview } from './shared';
import { OPEN_TASK_STATUSES } from './tasks';

export async function getVisiblePeopleCount(
  viewerId: string,
  reportingManagerId: string | null,
): Promise<number> {
  const supabase = await createSupabaseServerClient();

  /*
   * The viewer's own manager is excluded deliberately.
   *
   * `user_profiles_select` permits three things: your own row,
   * `focus.can_view_user(id)`, and your reporting manager's row — that last
   * one so the interface can name the person you report to. It is a licence to
   * read a name, not to see their work. Counting it as "somebody I can see"
   * gave every employee a My Team containing their own manager, which is both
   * wrong and unusable.
   */
  let request = supabase
    .from('user_profiles')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'active')
    .neq('id', viewerId);
  if (reportingManagerId) request = request.neq('id', reportingManagerId);

  const { count, error } = await request;

  if (error) {
    // Never hide a real team because a count failed.
    console.error(`[getVisiblePeopleCount] ${error.message}`);
    return 1;
  }
  return count ?? 0;
}

export async function getDirectReportCount(viewerId: string): Promise<number> {
  const supabase = await createSupabaseServerClient();

  const { count, error } = await supabase
    .from('user_profiles')
    .select('id', { count: 'exact', head: true })
    .eq('reporting_manager_id', viewerId)
    .eq('status', 'active');

  if (error) {
    // A failure here must not hide a real manager's team, so fall back to
    // showing the scope rather than silently removing their workspace.
    console.error(`[getDirectReportCount] ${error.message}`);
    return 1;
  }

  return count ?? 0;
}

async function getTeamLoadUncached(viewerId: string): Promise<TeamLoadRow[]> {
  const supabase = await createSupabaseServerClient();

  const { data, error } = await supabase
    .from('team_load_summary')
    .select('*')
    .neq('user_id', viewerId)
    .order('full_name', { ascending: true })
    .limit(200);

  if (error) {
    console.error(`[getTeamLoad] ${error.message}`);
    throw new Error('TEAM_LOAD_UNAVAILABLE');
  }

  return (data ?? []).map((row) => ({
    userId: row.user_id as string,
    fullName: row.full_name as string,
    employeeId: row.employee_id as string,
    availableWorkCount: Number(row.available_work_count ?? 0),
    overdueCount: Number(row.overdue_count ?? 0),
    staleCount: Number(row.stale_count ?? 0),
    openBarrierCount: Number(row.open_barrier_count ?? 0),
    routinesThisWeek: Number(row.routines_this_week ?? 0),
    routinesCompletedThisWeek: Number(row.routines_completed_this_week ?? 0),
    routinesOverdue: Number(row.routines_overdue ?? 0),
    quickActionsCreatedThisWeek: Number(row.quick_actions_created_this_week ?? 0),
    operationalCreatedThisWeek: Number(row.operational_created_this_week ?? 0),
    decisionsPending: Number(row.decisions_pending ?? 0),
  }));
}

/**
 * The Work page and Team Member drawer share this roster during one server
 * render. React cache is request-scoped, so the duplicate callers share the
 * same RLS-bound result without data crossing users or requests.
 */
export const getTeamLoad = cache(getTeamLoadUncached);

export interface MeetingQueueRow {
  id: string;
  taskId: string | null;
  taskTitle: string | null;
  barrierId: string | null;
  summary: string;
  source: string;
  status: string;
  createdAt: string;
  addedByName: string | null;
  requestedByName: string | null;
  scheduledEventId: string | null;
  scheduledAt: string | null;
  /** The one link that opens the request behind this topic (v47 §41). */
  href: string | null;
}

/**
 * Meeting Queue (section 19).
 *
 * Only what needs a decision, support, escalation, reprioritisation, or
 * clarification reaches a meeting. RLS decides whose items are returned, so
 * this query carries no visibility rule of its own.
 */
/**
 * The Meeting Queue, as the Plan drawer needs it (v47 sections 16-17).
 *
 * Enough per topic to decide what to schedule next: what is to be discussed,
 * which work it came from, who is waiting on the answer, who queued it, and
 * whether a time has already been agreed. Anything less and the drawer becomes
 * a list of sentences with no way to act on them.
 */
/**
 * Active colleagues, by name (v47 section 23).
 *
 * The same three-column projection the assignment picker reads. Anywhere the
 * application asks "who could I involve", it asks here, so the answer cannot
 * differ by screen.
 */
export async function getTeamDirectory(): Promise<Array<{ id: string; name: string }>> {
  const supabase = await createSupabaseServerClient();

  // Everybody, a page at a time: this was `.limit(200)` (v175).
  const { data, error } = await readAll((from, to) =>
    supabase
      .from('team_directory')
      .select('id, full_name')
      .order('full_name')
      .order('id')
      .range(from, to),
  );

  if (error) {
    console.error(`[getTeamDirectory] ${error.message}`);
    return [];
  }

  return data.map((row) => ({ id: String(row.id), name: String(row.full_name) }));
}

export async function getMeetingQueue(): Promise<MeetingQueueRow[]> {
  const supabase = await createSupabaseServerClient();

  const { data, error } = await supabase
    .from('meeting_queue_items')
    // One literal string: the client derives the row type from it, and a
    // concatenated expression is just `string`, which erases every column.
    .select(
      'id, task_id, barrier_id, summary, source, status, created_at, added_by, requested_by, calendar_events!meeting_queue_items_scheduled_event_id_fkey(id, starts_at)',
    )
    // RLS already limits this to work the caller may see; the status filter is
    // about relevance, not authority.
    .in('status', ['open', 'queued', 'scheduled'])
    .order('created_at', { ascending: true })
    .limit(100);

  if (error) {
    console.error(`[getMeetingQueue] ${error.message}`);
    return [];
  }

  const rows = data ?? [];
  const personIds = new Set<string>();
  for (const row of rows) {
    if (row.added_by) personIds.add(String(row.added_by));
    if (row.requested_by) personIds.add(String(row.requested_by));
  }

  const taskIds = [...new Set(rows.map((row) => row.task_id).filter(Boolean))] as string[];

  const [peopleResult, tasksResult] = await Promise.all([
    personIds.size
      ? supabase
          .from('team_directory')
          .select('id, full_name')
          .in('id', [...personIds])
      : Promise.resolve({ data: [] as Array<{ id: string; full_name: string }> }),
    taskIds.length
      ? supabase.from('tasks').select('id, title').in('id', taskIds)
      : Promise.resolve({ data: [] as Array<{ id: string; title: string }> }),
  ]);

  const names = new Map(
    (peopleResult.data ?? []).map((row) => [String(row.id), String(row.full_name)]),
  );
  const titles = new Map(
    (tasksResult.data ?? []).map((row) => [String(row.id), String(row.title)]),
  );

  return rows.map((row) => {
    const event = row.calendar_events as { id?: string; starts_at?: string } | null;
    return {
      id: String(row.id),
      taskId: row.task_id ? String(row.task_id) : null,
      taskTitle: row.task_id ? (titles.get(String(row.task_id)) ?? null) : null,
      barrierId: row.barrier_id ? String(row.barrier_id) : null,
      summary: String(row.summary),
      source: String(row.source),
      status: String(row.status),
      createdAt: String(row.created_at),
      addedByName: row.added_by ? (names.get(String(row.added_by)) ?? 'Team member') : null,
      requestedByName: row.requested_by
        ? (names.get(String(row.requested_by)) ?? 'Team member')
        : null,
      scheduledEventId: event?.id ? String(event.id) : null,
      scheduledAt: event?.starts_at ? String(event.starts_at) : null,
      href:
        row.task_id && row.barrier_id
          ? barrierHref(String(row.task_id), String(row.barrier_id))
          : null,
    };
  });
}

/** Active workload rows for people already authorised by task_overview RLS. */
export async function getVisibleTeamTasks(viewerId: string): Promise<TaskOverview[]> {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from('task_overview')
    .select('*')
    .neq('primary_owner_id', viewerId)
    .in('status', [...OPEN_TASK_STATUSES])
    .order('due_at', { ascending: true, nullsFirst: false })
    .limit(500);

  if (error) {
    console.error(`[getVisibleTeamTasks] ${error.message}`);
    throw new Error('TEAM_TASKS_UNAVAILABLE');
  }
  return (data ?? []).map(toTaskOverview);
}
