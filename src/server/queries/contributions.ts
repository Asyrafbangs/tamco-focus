import 'server-only';

import { readAll } from '@/lib/read-all';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import type { DelegatedStep } from '@/domain/my-day';

/**
 * One person's contribution to somebody else's result (v41 sections 9, 10, 23).
 *
 * This is the ORIGINAL checklist item, not a copy. Shared is a view over
 * `task_checklist_items`, so completing a contribution updates the one record
 * the primary owner is also looking at, and the two can never disagree.
 */
export interface SharedContribution {
  checklistItemId: string;
  taskId: string;
  title: string;
  evidenceRule: string;
  itemDueAt: string | null;
  state: 'waiting' | 'ready' | 'completed';
  completedAt: string | null;
  parentTitle: string;
  parentStatus: string;
  parentWorkClass: string;
  parentDueAt: string | null;
  parentDueIsDateOnly: boolean;
  primaryOwnerId: string;
  primaryOwnerName: string;
  /**
   * §10 — who asked for this contribution.
   *
   * Null for steps assigned before v146. The row omits the line rather than
   * naming a plausible person, because provenance that might be wrong is worse
   * than provenance that is missing.
   */
  assignedByName: string | null;
  prerequisiteTitle: string | null;
  /** Why this is or is not startable. Derived in SQL so it is worded once. */
  readiness:
    | 'completed'
    | 'waiting_for_owner'
    | 'waiting_parent_paused'
    | 'waiting_prerequisite'
    | 'ready'
    | 'waiting';
}

export async function getSharedContributions(userId: string): Promise<SharedContribution[]> {
  const supabase = await createSupabaseServerClient();

  const { data, error } = await supabase
    .from('shared_contributions')
    .select('*')
    .eq('assignee_id', userId)
    .order('state', { ascending: true })
    .order('position', { ascending: true })
    .limit(200);

  if (error) {
    console.error(`[getSharedContributions] ${error.message}`);
    return [];
  }

  return (data ?? []).map((row) => ({
    checklistItemId: String(row.checklist_item_id),
    taskId: String(row.task_id),
    title: String(row.title),
    evidenceRule: String(row.evidence_rule),
    itemDueAt: (row.item_due_at as string) ?? null,
    state: row.state as SharedContribution['state'],
    completedAt: (row.completed_at as string) ?? null,
    parentTitle: String(row.parent_title),
    parentStatus: String(row.parent_status),
    parentWorkClass: String(row.parent_work_class),
    parentDueAt: (row.parent_due_at as string) ?? null,
    parentDueIsDateOnly: Boolean(row.parent_due_is_date_only),
    primaryOwnerId: String(row.primary_owner_id),
    primaryOwnerName: String(row.primary_owner_name),
    assignedByName: (row.assigned_by_name as string) ?? null,
    prerequisiteTitle: (row.prerequisite_title as string) ?? null,
    readiness: row.readiness as SharedContribution['readiness'],
  }));
}

/** v155 — a step this person handed to somebody else that is now past its date. */
/**
 * v188 — the steps other people owe on this person's work, with a date: the
 * owner's side of the same step record the assignee reads in Shared.
 *
 * All of them, not only the late ones (v155's Waiting on others). My Day
 * decides which are overdue or inside the attention window and folds those
 * into the card of the work they belong to.
 */
export async function getStepsOthersOwe(userId: string): Promise<DelegatedStep[]> {
  const supabase = await createSupabaseServerClient();

  const { data, error } = await supabase
    .from('shared_contributions')
    .select(
      'checklist_item_id,task_id,title,assignee_name,item_due_at,parent_due_at,parent_due_is_date_only',
    )
    .eq('primary_owner_id', userId)
    .limit(500);

  if (error) {
    console.error(`[getStepsOthersOwe] ${error.message}`);
    return [];
  }

  const steps: DelegatedStep[] = [];
  for (const row of data ?? []) {
    const own = (row.item_due_at as string | null) ?? null;
    const dueAt = own ?? (row.parent_due_at as string | null) ?? null;
    if (!dueAt) continue;
    steps.push({
      stepId: String(row.checklist_item_id),
      taskId: String(row.task_id),
      title: String(row.title),
      assigneeName: row.assignee_name ? String(row.assignee_name) : 'A colleague',
      dueAt,
      dueIsDateOnly: own ? true : Boolean(row.parent_due_is_date_only),
    });
  }
  return steps.sort((a, b) => new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime());
}

/** v157 - a step somebody owes on work another person owns, as My Team reads it. */
export interface OpenContribution {
  checklistItemId: string;
  taskId: string;
  assigneeId: string;
  title: string;
  parentTitle: string;
  ownerName: string;
  /** The step's own date, or its task's when it has none (v154). */
  dueAt: string | null;
  dueIsDateOnly: boolean;
  isOverdue: boolean;
  readiness: SharedContribution['readiness'];
  prerequisiteTitle: string | null;
}

/**
 * v157 - the steps these people still owe on other people's work.
 *
 * The projection the assignee's Shared list reads and the owner's Waiting on
 * others reads: one step record, seen from a third side. It is read as the
 * viewer, so it holds what the viewer may see - a step on work outside the
 * viewer's visibility is not counted, the rule My Team's Completed split has
 * followed for shared contributions since v87. Late first, then by date, so the
 * list opens on what is worth asking about.
 *
 * A failed read counts nothing rather than taking My Team down with it, as the
 * current-focus read beside it does.
 */
export async function getOpenContributions(
  assigneeIds: readonly string[],
  now: Date = new Date(),
): Promise<OpenContribution[]> {
  if (assigneeIds.length === 0) return [];
  const supabase = await createSupabaseServerClient();

  const { data, error } = await supabase
    .from('shared_contributions')
    .select(
      'checklist_item_id,task_id,assignee_id,title,parent_title,primary_owner_name,item_due_at,parent_due_at,parent_due_is_date_only,readiness,prerequisite_title',
    )
    .in('assignee_id', [...assigneeIds])
    .limit(1000);

  if (error) {
    console.error(`[getOpenContributions] ${error.message}`);
    return [];
  }

  const steps: OpenContribution[] = (data ?? []).map((row) => {
    const own = (row.item_due_at as string | null) ?? null;
    const dueAt = own ?? (row.parent_due_at as string | null) ?? null;
    return {
      checklistItemId: String(row.checklist_item_id),
      taskId: String(row.task_id),
      assigneeId: String(row.assignee_id),
      title: String(row.title),
      parentTitle: String(row.parent_title),
      ownerName: String(row.primary_owner_name),
      dueAt,
      dueIsDateOnly: own ? true : Boolean(row.parent_due_is_date_only),
      isOverdue: dueAt !== null && new Date(dueAt).getTime() < now.getTime(),
      readiness: row.readiness as SharedContribution['readiness'],
      prerequisiteTitle: (row.prerequisite_title as string | null) ?? null,
    };
  });

  return steps.sort((left, right) => {
    if (left.isOverdue !== right.isOverdue) return left.isOverdue ? -1 : 1;
    if (left.dueAt === right.dueAt) return left.title.localeCompare(right.title);
    if (left.dueAt === null) return 1;
    if (right.dueAt === null) return -1;
    return new Date(left.dueAt).getTime() - new Date(right.dueAt).getTime();
  });
}

/**
 * v159 — how many steps on each of this person's active tasks are past their
 * own date, whoever owes them.
 *
 * A read of its own rather than two more columns on the panel's task read: if
 * the application reaches a database before the migration does, the missing
 * column costs this one signal and not the whole panel.
 */
export async function getStepsOverdueByTask(personId: string): Promise<Map<string, number>> {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from('task_overview')
    .select('id,own_step_overdue_count,delegated_overdue_count')
    .eq('primary_owner_id', personId)
    .eq('status', 'active')
    .limit(200);
  if (error) {
    console.error(`[getStepsOverdueByTask] ${error.message}`);
    return new Map();
  }
  return new Map(
    (data ?? []).map((row) => [
      String(row.id),
      Number(row.own_step_overdue_count ?? 0) + Number(row.delegated_overdue_count ?? 0),
    ]),
  );
}

/**
 * People a checklist step may be assigned to (v45 §1-2).
 *
 * Any active member of the team, and deliberately not a manager hierarchy.
 *
 * This previously returned the primary owner plus whoever the viewer could
 * "see" through reporting-line visibility, which for an ordinary employee is
 * roughly their manager and themselves. Collaboration was therefore impossible
 * between peers: Izzah could not ask Fadli to do a step, which is most of what
 * a checklist is for. Visibility rules answer "whose work may I read"; that is
 * a different question from "who may I work with".
 *
 * Authority still lives on the server. RLS on `user_profiles` bounds the
 * directory, and the checklist insert/update policies independently verify the
 * caller may manage this task — the picker cannot grant anything.
 */
export async function getAssignablePeople(
  taskId: string,
  viewerId: string,
): Promise<Array<{ id: string; name: string; isPrimaryOwner: boolean; directReport: boolean }>> {
  const supabase = await createSupabaseServerClient();

  // The viewer comes from the caller, which has already established it. This
  // asked the auth server again, and was cheap only because Next happened to
  // reuse the page's identical request for it (v195).
  const [taskResult, peopleResult, reportsResult] = await Promise.all([
    supabase
      .from('task_overview')
      .select('primary_owner_id, owner_name')
      .eq('id', taskId)
      .maybeSingle(),
    // `team_directory` is the names-only projection: it answers "who is here"
    // without widening who may read anybody's work (v45 sections 1-2). All of
    // it, a page at a time: this was `.limit(200)` (v175).
    readAll((from, to) =>
      supabase
        .from('team_directory')
        .select('id, full_name')
        .order('full_name')
        .order('id')
        .range(from, to),
    ),
    /*
     * Who reports to the viewer, so a reassignment offers their own team first
     * (v175). Read from the profiles the viewer can already see, which include
     * their reports; `team_directory` deliberately carries no reporting line.
     */
    readAll((from, to) =>
      supabase
        .from('user_profiles')
        .select('id')
        .eq('reporting_manager_id', viewerId)
        .eq('status', 'active')
        .order('id')
        .range(from, to),
    ),
  ]);

  if (!taskResult.data) return [];

  const ownerId = String(taskResult.data.primary_owner_id);
  const reports = new Set(reportsResult.data.map((row) => String(row.id)));
  const ordered: Array<{
    id: string;
    name: string;
    isPrimaryOwner: boolean;
    directReport: boolean;
  }> = [];

  // The owner leads and stays labelled — a step is theirs unless somebody
  // deliberately says otherwise — but is no longer the only choice.
  ordered.push({
    id: ownerId,
    name: String(taskResult.data.owner_name),
    isPrimaryOwner: true,
    directReport: reports.has(ownerId),
  });

  for (const row of peopleResult.data) {
    const id = String(row.id);
    if (id === ownerId) continue;
    ordered.push({
      id,
      name: String(row.full_name),
      isPrimaryOwner: false,
      directReport: reports.has(id),
    });
  }

  return ordered;
}
