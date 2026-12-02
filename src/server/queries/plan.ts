import 'server-only';

import { createSupabaseServerClient } from '@/lib/supabase/server';

/** A dated commitment on the Monthly Plan (section 17.2). */
export interface PlanEvent {
  taskId: string;
  title: string;
  primaryOwnerId: string;
  status: string;
  workClass: string;
  occursAt: string;
  dueIsDateOnly: boolean;
  /** `due`, `overdue`, `routine`, or `review`. */
  eventKind: 'due' | 'overdue' | 'routine' | 'review' | 'discussion' | 'step';
  /** Set on a booked discussion, so the calendar can link to the request. */
  eventId: string | null;
  barrierId: string | null;
  /**
   * v153 — the task's version, passed back as `expectedVersion` when the date
   * is moved on the calendar. Null on a meeting, which has no task version of
   * its own.
   */
  taskVersion: number | null;
  /**
   * v153 — whether this viewer may move this due date by dragging it. False
   * for routine occurrences, review deadlines, meetings, closed work, and
   * anything the viewer could not edit in the task drawer either. A courtesy
   * to the interface: `change_task_due_date` decides again on every call.
   */
  canReschedule: boolean;
  /** v156 — set on a step's row: the step, who owes it, and the work it is part of. */
  stepId: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  parentTitle: string | null;
  parentDueAt: string | null;
  /** v156 — whether a step's date is its own or its task's (v154). */
  stepHasOwnDate: boolean;
  /** v156 — on a task's own row: open steps due that same day. */
  stepsDueWithTask: number;
  /**
   * v191 — on Only me: work the viewer assigned to somebody else. The calendar
   * shows its due date and who owes it, and nothing else about it.
   */
  assignedByViewer: boolean;
}

/**
 * Whose dated work the Monthly Plan shows.
 *
 * `mine` is one person's calendar. `team` asks for everything the caller is
 * authorised to see, which for a manager or an administrator is their own work
 * plus the reporting line their visibility settings cover. It is not a wider
 * grant: `plan_events` is a `security_invoker` view, so the same RLS that
 * governs `tasks` decides which rows come back. Dropping the owner filter asks
 * the database the question; it does not answer it.
 */
export type PlanScope = 'mine' | 'team';

/**
 * Task IDs where this person is a collaborator or holds an assigned checklist
 * step — work that is shared with them but owned by somebody else.
 *
 * Section 13 makes shared work a first-class case: a contributor is committed
 * to a date they did not set, so the date has to reach them. Both tables are
 * RLS-scoped to rows the caller may already read, and both queries filter on
 * the caller's own id, so this can only ever return work they are part of.
 */
export async function getSharedTaskIds(userId: string): Promise<string[]> {
  const supabase = await createSupabaseServerClient();

  const [collaborations, checklistSteps] = await Promise.all([
    supabase.from('task_collaborators').select('task_id').eq('user_id', userId).limit(400),
    supabase.from('task_checklist_items').select('task_id').eq('assigned_to', userId).limit(400),
  ]);

  if (collaborations.error) console.error(`[getSharedTaskIds] ${collaborations.error.message}`);
  if (checklistSteps.error) console.error(`[getSharedTaskIds] ${checklistSteps.error.message}`);

  const ids = new Set<string>();
  for (const row of collaborations.data ?? []) ids.add(String(row.task_id));
  for (const row of checklistSteps.data ?? []) ids.add(String(row.task_id));
  return [...ids];
}

/**
 * v191 — open work this person assigned to somebody else.
 *
 * Handing work to a colleague does not end the assigner's interest in its date;
 * it is the date they are waiting on. RLS still decides: an assigner who can no
 * longer see the owner's work gets nothing back for it.
 */
export async function getAssignedTaskIds(userId: string): Promise<string[]> {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from('tasks')
    .select('id')
    .eq('assigned_by', userId)
    .neq('primary_owner_id', userId)
    .in('status', ['backlog', 'active', 'paused'])
    .is('deleted_at', null)
    .limit(400);
  if (error) {
    console.error(`[getAssignedTaskIds] ${error.message}`);
    return [];
  }
  return (data ?? []).map((row) => String(row.id));
}

/** Display names for a specific set of people, from the active directory. */
export async function getUserNames(userIds: readonly string[]): Promise<Map<string, string>> {
  if (userIds.length === 0) return new Map();

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from('team_directory')
    .select('id, full_name')
    .in('id', [...userIds]);

  if (error) {
    console.error(`[getUserNames] ${error.message}`);
    return new Map();
  }

  return new Map((data ?? []).map((row) => [String(row.id), String(row.full_name)]));
}

/**
 * Dated commitments inside a calendar month (section 17.2).
 *
 * Covers due dates, overdue work, routine occurrences, and review or selection
 * deadlines. The view already labels each row with its kind so the calendar and
 * the mobile agenda render from one source.
 */
export async function getPlanEvents(
  userId: string,
  monthStart: Date,
  monthEnd: Date,
  scope: PlanScope = 'mine',
): Promise<PlanEvent[]> {
  const supabase = await createSupabaseServerClient();

  let request = supabase.from('plan_events').select('*');
  let shared = new Set<string>();
  let assigned = new Set<string>();
  if (scope === 'mine') {
    // "Mine" means work this person is committed to, which includes work
    // somebody else owns but shares with them. A contributor who cannot see the
    // date cannot plan around it.
    //
    // v191 — and work they assigned to somebody else, whose date they are
    // waiting on. Until v191 it left the assigner's calendar the moment it was
    // assigned.
    const [sharedIds, assignedIds] = await Promise.all([
      getSharedTaskIds(userId),
      getAssignedTaskIds(userId),
    ]);
    shared = new Set(sharedIds);
    assigned = new Set(assignedIds);
    const others = [...new Set([...sharedIds, ...assignedIds])];
    request =
      others.length > 0
        ? request.or(`primary_owner_id.eq.${userId},task_id.in.(${others.join(',')})`)
        : request.eq('primary_owner_id', userId);
  }

  const { data, error } = await request
    .gte('occurs_at', monthStart.toISOString())
    .lte('occurs_at', monthEnd.toISOString())
    .order('occurs_at', { ascending: true })
    .limit(400);

  if (error) {
    console.error(`[getPlanEvents] ${error.message}`);
    throw new Error('PLAN_UNAVAILABLE');
  }

  const isAssignedByViewer = (row: { task_id: unknown; primary_owner_id: unknown }) =>
    scope === 'mine' && row.primary_owner_id !== userId && assigned.has(String(row.task_id));

  return (
    (data ?? [])
      // v191 — of work only assigned, its due date: the owner's review date,
      // steps and meetings are theirs to plan. Work also shared with the viewer
      // keeps the shared rules.
      .filter(
        (row) =>
          !isAssignedByViewer(row) ||
          shared.has(String(row.task_id)) ||
          row.event_kind === 'due' ||
          row.event_kind === 'overdue',
      )
      .map((row) => ({
        taskId: row.task_id as string,
        title: row.title as string,
        primaryOwnerId: row.primary_owner_id as string,
        status: row.status as string,
        workClass: row.work_class as string,
        occursAt: row.occurs_at as string,
        dueIsDateOnly: Boolean(row.due_is_date_only),
        eventKind: row.event_kind as PlanEvent['eventKind'],
        eventId: row.event_id ? String(row.event_id) : null,
        barrierId: row.barrier_id ? String(row.barrier_id) : null,
        /*
         * Read defensively, so the order of deployment does not matter. Until v153
         * reaches a database these columns are simply absent: the calendar then
         * offers no dragging at all, which is exactly the behaviour it had before.
         */
        taskVersion: typeof row.task_version === 'number' ? row.task_version : null,
        canReschedule: row.can_reschedule === true,
        // v156 — read defensively, like v153's: before the migration these are
        // absent, no step rows exist, and the calendar is what it was.
        stepId: row.step_id ? String(row.step_id) : null,
        assigneeId: row.assignee_id ? String(row.assignee_id) : null,
        assigneeName: row.assignee_name ? String(row.assignee_name) : null,
        parentTitle: row.parent_title ? String(row.parent_title) : null,
        parentDueAt: row.parent_due_at ? String(row.parent_due_at) : null,
        stepHasOwnDate: row.step_has_own_date === true,
        stepsDueWithTask: Number(row.steps_due_with_task ?? 0),
        assignedByViewer: isAssignedByViewer(row) && row.event_kind !== 'step',
      }))
  );
}

/** One person's row in Team Focus (section 18.3). */
export interface TeamLoadRow {
  userId: string;
  fullName: string;
  employeeId: string;
  availableWorkCount: number;
  overdueCount: number;
  staleCount: number;
  openBarrierCount: number;
  routinesThisWeek: number;
  routinesCompletedThisWeek: number;
  routinesOverdue: number;
  quickActionsCreatedThisWeek: number;
  operationalCreatedThisWeek: number;
  decisionsPending: number;
}
