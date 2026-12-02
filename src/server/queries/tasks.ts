import 'server-only';

import { createSupabaseServerClient } from '@/lib/supabase/server';
import type { TaskOverview } from '@/domain/types';
import { toTaskOverview } from './shared';
import { getTeamLoad } from './team';

/** Everything the caller may see that is still workable. */
export async function getWorkableTasks(): Promise<TaskOverview[]> {
  const supabase = await createSupabaseServerClient();

  const { data, error } = await supabase
    .from('task_overview')
    .select('*')
    .in('status', ['backlog', 'active', 'paused'])
    .order('due_at', { ascending: true, nullsFirst: false })
    .limit(500);

  if (error) {
    console.error(`[getWorkableTasks] ${error.message}`);
    throw new Error('TASKS_UNAVAILABLE');
  }

  return (data ?? []).map(toTaskOverview);
}

/**
 * How much Available work is waiting across the team, without loading it.
 *
 * Counted on every load rather than only when the tab is open. The Bin badge
 * was built the other way and read 0 everywhere until you clicked it, which is
 * the failure mode a badge exists to prevent.
 */
export async function getTeamAvailableCount(viewerId: string): Promise<number> {
  const team = await getTeamLoad(viewerId);
  const ownerIds = team.map((person) => person.userId);
  if (ownerIds.length === 0) return 0;

  const supabase = await createSupabaseServerClient();
  const { count, error } = await supabase
    .from('task_overview')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'backlog')
    // Task RLS also permits individual collaborations. My Team is a people
    // scope, so an unrelated peer must not enter it merely because one of
    // their tasks was shared with the viewer.
    .in('primary_owner_id', ownerIds)
    .neq('work_class', 'routine_occurrence');

  if (error) {
    console.error(`[getTeamAvailableCount] ${error.message}`);
    return 0;
  }
  return count ?? 0;
}

/** One person's Available work, for the team view. */
export interface TeamAvailableGroup {
  ownerId: string;
  ownerName: string;
  tasks: Array<{
    id: string;
    title: string;
    workClass: TaskOverview['workClass'];
    dueAt: string | null;
    dueIsDateOnly: boolean;
    /** v233 — the signals that decide whether this needs a manager. */
    urgency: string | null;
    createdAt: string;
    assignedByName: string | null;
    progressPercent: number;
  }>;
}

/**
 * Available work across everybody the caller may see, grouped by owner.
 *
 * A manager could see that a report had five Available items, but not what any
 * of them were — the number was on the My Team row and the list behind it was
 * `getMyTasks`, which is filtered to the caller. So the one question a manager
 * asks before assigning anything else ("what is already waiting on them?") had
 * no answer in the product.
 *
 * Bounded entirely by RLS: `task_overview` is `security_invoker`, so this
 * returns exactly the work the caller was already entitled to see and nothing
 * more. The caller's own Available work is excluded because My Work → Available
 * is where that lives; repeating it here would double-count the totals.
 */
export async function getTeamAvailableWork(
  viewerId: string,
): Promise<{ groups: TeamAvailableGroup[]; failed: boolean }> {
  const team = await getTeamLoad(viewerId);
  const ownerNames = new Map(team.map((person) => [person.userId, person.fullName]));
  const ownerIds = [...ownerNames.keys()];
  if (ownerIds.length === 0) return { groups: [], failed: false };

  const supabase = await createSupabaseServerClient();

  const { data, error } = await supabase
    .from('task_overview')
    // Team Waiting renders a few fields. Selecting the full projection also
    // calculated checklist, evidence, attachment and collaborator aggregates
    // for every row, then discarded them. v233 adds the four that decide
    // whether an item is an exception rather than ordinary queued work.
    .select(
      'id,title,work_class,primary_owner_id,due_at,due_is_date_only,urgency,created_at,assigned_by_name,progress_percent',
    )
    .eq('status', 'backlog')
    .in('primary_owner_id', ownerIds)
    // Excluded in the query, not afterwards. The count above filters routine
    // occurrences in SQL and this filtered them in JavaScript, so the 500-row
    // limit was applied to two different populations: a team carrying enough
    // generated occurrences would see a headline figure the list below it
    // could not reach.
    .neq('work_class', 'routine_occurrence')
    .order('due_at', { ascending: true, nullsFirst: false })
    .limit(500);

  if (error) {
    // Reported, never rendered as "nobody has anything waiting" — that is a
    // claim about the team, and a failed query does not support it.
    console.error(`[getTeamAvailableWork] ${error.message}`);
    return { groups: [], failed: true };
  }

  const rows = data ?? [];

  const byOwner = new Map<string, TeamAvailableGroup>();
  for (const row of rows) {
    const ownerId = String(row.primary_owner_id);
    let group = byOwner.get(ownerId);
    if (!group) {
      group = { ownerId, ownerName: ownerNames.get(ownerId) ?? 'Team member', tasks: [] };
      byOwner.set(ownerId, group);
    }
    group.tasks.push({
      id: String(row.id),
      title: String(row.title),
      workClass: row.work_class as TaskOverview['workClass'],
      dueAt: row.due_at ? String(row.due_at) : null,
      dueIsDateOnly: Boolean(row.due_is_date_only),
      urgency: row.urgency ? String(row.urgency) : null,
      createdAt: String(row.created_at),
      assignedByName: row.assigned_by_name ? String(row.assigned_by_name) : null,
      progressPercent: Number(row.progress_percent ?? 0),
    });
  }

  /*
   * Everybody the manager can see, including the people carrying nothing.
   *
   * The grouping was built from the task rows, so a person with an empty
   * backlog simply had no group and vanished from a view headed "Available
   * work". A manager reading five names on My Team and four here cannot tell
   * whether the fifth has nothing waiting or whether the page failed to show
   * them — and "nothing waiting" is an answer worth giving explicitly, because
   * it is who you assign the next thing to.
   */
  for (const [ownerId, ownerName] of ownerNames) {
    if (!byOwner.has(ownerId)) byOwner.set(ownerId, { ownerId, ownerName, tasks: [] });
  }

  // Busiest first: the person a manager most needs to think about before
  // handing out anything else.
  return {
    failed: false,
    groups: [...byOwner.values()].sort(
      (a, b) => b.tasks.length - a.tasks.length || a.ownerName.localeCompare(b.ownerName),
    ),
  };
}

/**
 * One person's finished work, owned and contributed, as a single history.
 *
 * Two records answer "what have I delivered": tasks this person owned through
 * to completion, and steps on somebody else's task that they were given and
 * finished. Splitting them across two screens meant remembering which kind a
 * thing had been in order to find it again, which is not something anybody
 * remembers. They are read together and merged here.
 *
 * Bounded by a period rather than paginated. The question is what was
 * delivered recently; an unbounded history is a search problem, and search
 * already exists.
 */
export interface CompletedRecord {
  /**
   * Owned work, a step this person delivered on somebody else's work, or a
   * step somebody else delivered on theirs.
   *
   * §10 keeps the third apart from the first two by name. Owning the parent is
   * not the same as doing the step, and a list that folded `received` into
   * `owned` would credit a manager with their team's contributions.
   */
  kind: 'owned' | 'contribution' | 'routine' | 'received';
  /** Stable per row: the task for owned work, the step for a contribution. */
  key: string;
  /** What opening the row leads to. A contribution opens its parent task. */
  taskId: string;
  title: string;
  workClass: TaskOverview['workClass'] | null;
  /** Contributions only: the work this step belonged to, and whose it was. */
  parentTitle: string | null;
  parentOwnerName: string | null;
  /** `received` only: the colleague whose work this was. */
  contributorName: string | null;
  /** Routine only: which occurrence, and where it was recorded (§20). */
  occurrenceDate: string | null;
  area: string | null;
  /** §20 — each record shows how much proof it carries. */
  evidenceCount: number;
  completedAt: string | null;
}

export async function getMyCompletedWork(
  userId: string,
  sinceIso: string,
  untilIso: string | null,
): Promise<{ records: CompletedRecord[]; failed: boolean }> {
  const supabase = await createSupabaseServerClient();

  let ownedQuery = supabase
    .from('task_overview')
    // §20 — whoever owned it at completion, and enough to describe the record:
    // its category, its evidence, and for a routine which occurrence it was.
    .select(
      'id,title,work_class,completed_at,occurrence_date,routine_area,evidence_count,completed_by',
    )
    .eq('completed_owner_id', userId)
    .eq('status', 'completed')
    .gte('completed_at', sinceIso);
  if (untilIso) ownedQuery = ownedQuery.lte('completed_at', untilIso);

  /*
   * `completed_contributions`, not `shared_contributions`. The latter ends at
   * `parent.status in ('backlog','active','paused')`, so a step disappeared
   * from the product the moment somebody else finished the task it belonged
   * to - taking the reader's own delivered work with it (v87).
   */
  let contributionQuery = supabase
    .from('completed_contributions')
    .select('checklist_item_id,task_id,title,parent_title,primary_owner_name,completed_at')
    .eq('assignee_id', userId)
    .gte('completed_at', sinceIso);
  if (untilIso) contributionQuery = contributionQuery.lte('completed_at', untilIso);

  /*
   * §10 — what colleagues finished on work this person owns.
   *
   * Context, not credit. It is read separately, labelled separately and named
   * with the person who actually did it, because the whole point of the
   * separation is that owning the parent is not doing the step.
   */
  let receivedQuery = supabase
    .from('completed_contributions')
    .select('checklist_item_id,task_id,title,parent_title,assignee_name,completed_at')
    .eq('primary_owner_id', userId)
    .neq('assignee_id', userId)
    .gte('completed_at', sinceIso);
  if (untilIso) receivedQuery = receivedQuery.lte('completed_at', untilIso);

  const [owned, contributed, received] = await Promise.all([
    ownedQuery.order('completed_at', { ascending: false }).limit(400),
    contributionQuery.order('completed_at', { ascending: false }).limit(400),
    receivedQuery.order('completed_at', { ascending: false }).limit(400),
  ]);

  if (owned.error || contributed.error || received.error) {
    console.error(
      `[getMyCompletedWork] ${owned.error?.message ?? ''} ${contributed.error?.message ?? ''} ${received.error?.message ?? ''}`.trim(),
    );
    return { records: [], failed: true };
  }

  const records: CompletedRecord[] = [
    ...(owned.data ?? []).map((row) => ({
      /*
       * §20 counts three delivery types, and a routine occurrence is one of
       * them. It used to be folded into owned work, so ten scheduled checks
       * and one Major Project were the same kind of thing in the same list.
       */
      kind: (row.work_class === 'routine_occurrence' ? 'routine' : 'owned') as 'owned' | 'routine',
      key: `task:${String(row.id)}`,
      taskId: String(row.id),
      title: String(row.title),
      workClass: row.work_class as TaskOverview['workClass'],
      parentTitle: null,
      parentOwnerName: null,
      contributorName: null,
      // §20 — an occurrence is identified by its date and where it was
      // recorded, because the title repeats every week.
      occurrenceDate: row.occurrence_date ? String(row.occurrence_date) : null,
      area: row.routine_area ? String(row.routine_area) : null,
      evidenceCount: Number(row.evidence_count ?? 0),
      completedAt: row.completed_at ? String(row.completed_at) : null,
    })),
    ...(contributed.data ?? []).map((row) => ({
      kind: 'contribution' as const,
      key: `step:${String(row.checklist_item_id)}`,
      taskId: String(row.task_id),
      title: String(row.title),
      workClass: null,
      parentTitle: row.parent_title ? String(row.parent_title) : null,
      parentOwnerName: row.primary_owner_name ? String(row.primary_owner_name) : null,
      contributorName: null,
      occurrenceDate: null,
      area: null,
      evidenceCount: 0,
      completedAt: row.completed_at ? String(row.completed_at) : null,
    })),
    ...(received.data ?? []).map((row) => ({
      kind: 'received' as const,
      key: `received:${String(row.checklist_item_id)}`,
      taskId: String(row.task_id),
      title: String(row.title),
      workClass: null,
      parentTitle: row.parent_title ? String(row.parent_title) : null,
      parentOwnerName: null,
      contributorName: row.assignee_name ? String(row.assignee_name) : null,
      occurrenceDate: null,
      area: null,
      evidenceCount: 0,
      completedAt: row.completed_at ? String(row.completed_at) : null,
    })),
  ];

  // Newest first, across both kinds. Anything without a completion time sorts
  // last rather than being dropped: it is still finished work.
  records.sort((left, right) => {
    if (!left.completedAt) return 1;
    if (!right.completedAt) return -1;
    return right.completedAt.localeCompare(left.completedAt);
  });

  return { records, failed: false };
}

/**
 * What "open work" means, in one place.
 *
 * `getMyTasks`, `getVisibleTeamTasks` and `listOpenTasksComplete` must agree
 * on it exactly, or a brief and the screen it was taken from would disagree
 * about what the week contains.
 */
export const OPEN_TASK_STATUSES = ['backlog', 'active', 'paused'] as const;

/** The caller's own workable tasks, for My Day and the focus tabs. */
export async function getMyTasks(userId: string): Promise<TaskOverview[]> {
  const supabase = await createSupabaseServerClient();

  const { data, error } = await supabase
    .from('task_overview')
    .select('*')
    .eq('primary_owner_id', userId)
    .in('status', [...OPEN_TASK_STATUSES])
    .order('due_at', { ascending: true, nullsFirst: false })
    .limit(300);

  if (error) {
    console.error(`[getMyTasks] ${error.message}`);
    throw new Error('TASKS_UNAVAILABLE');
  }

  return (data ?? []).map(toTaskOverview);
}
