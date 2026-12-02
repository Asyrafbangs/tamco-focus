import 'server-only';

import { cache } from 'react';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import type { ResolvedPeriod } from '@/domain/period';
import {
  resolveAttentionAction,
  type AttentionCtaType,
  type AttentionKind,
  type AttentionSourceType,
} from '@/domain/attention';
import type { WorkPurpose } from '@/domain/purpose';
import type { FocusBucket, TaskOverview } from '@/domain/types';
import { deadlineFor } from '@/domain/deadline';
import { ATTENTION_RANK, type TeamAttentionRow } from './attention';
import {
  type OpenContribution,
  getOpenContributions,
  getStepsOverdueByTask,
} from './contributions';
import { getDisplaySettings } from './records';
import { type TeamAttentionTask, toTeamAttentionTask, toTeamMemberTask } from './shared';
import { getTeamLoad } from './team';
import {
  type WeeklyCommitment,
  getCurrentWeekStart,
  getTeamCurrentFocus,
  getTeamNextAgreedResult,
  getWeeklyCommitments,
} from './week';

/**
 * One team member, as their manager needs to see them (v48 sections 37-44).
 *
 * Answers three questions in order — does this person need me, what are they
 * doing, what has actually changed — and then gets out of the way. It is
 * assembled entirely from records that already exist; there is no employee
 * dashboard behind it and no second source of truth about anybody's work.
 */
export interface TeamMemberDetail {
  person: { id: string; fullName: string };
  /** This week's priorities, proposed and agreed. */
  commitments: WeeklyCommitment[];
  attention: TeamAttentionRow['attention'][];
  activeWork: Array<{
    id: string;
    title: string;
    bucket: FocusBucket | null;
    /** §11 — why the work exists, shown where the bucket used to be. */
    workPurpose: WorkPurpose | null;
    progressPercent: number;
    dueAt: string | null;
    dueIsDateOnly: boolean;
    isOverdue: boolean;
    isMandatory: boolean;
    /** v185 — paused work is listed with the rest, and says so. */
    isPaused: boolean;
    /** Needed by any operation on this task; optimistic concurrency is not optional. */
    version: number;
    /** v159 — steps on it past their own date, whoever owes them. */
    stepsOverdue: number;
  }>;
  recentUpdates: Array<{ id: string; at: string; taskTitle: string; summary: string }>;
  /**
   * v157 - steps this person still owes on somebody else's work, from the
   * projection their own Shared list reads.
   */
  contributions: OpenContribution[];
  /**
   * What actually closed inside the chosen window, and what kind of work it was.
   *
   * Split three ways on purpose. A single completion count rewards whoever
   * closes the most small things: ten quick actions outscore one Major Project
   * that took the quarter, and a routine occurrence generated automatically
   * every week outscores both. Separating owned work, contributions to
   * somebody else's work, and routine occurrences lets a manager see what the
   * number is made of before drawing any conclusion from it.
   */
  recentDelivery: {
    windowKey: string;
    windowLabel: string;
    total: number;
    owned: number;
    shared: number;
    routine: number;
    /** The most recent few, as evidence a manager can open. */
    records: Array<{
      id: string;
      taskId: string;
      kind: 'owned' | 'shared' | 'routine';
      title: string;
      parentTitle: string | null;
      at: string | null;
    }>;
  };
  /**
   * Execution signals, deliberately not a score.
   *
   * "Efficiency 73%" would have to decide how a Major Project compares to a
   * PPE check, and any answer it gave would be wrong for somebody. These are
   * the observations a manager makes for themselves: what is late, what has
   * stopped moving, what is queued, and how the routine work is running.
   * Read together they show a pattern; read alone none of them is a verdict.
   */
  signals: {
    /** Commitments already past their date, of every kind. */
    openOverdue: number;
    /** Active work that has not changed state in a month. */
    agingActive: number;
    agingActiveDays: number;
    /** Queued, not failed: a planning signal. */
    availableCount: number;
    routine: { completed: number; overdue: number; notRequired: number };
  };
  otherWorkload: {
    available: Array<{
      id: string;
      title: string;
      workClass: TaskOverview['workClass'];
      dueAt: string | null;
      dueIsDateOnly: boolean;
      isOverdue: boolean;
    }>;
    routines: Array<{
      id: string;
      title: string;
      /** §14 — where it is recorded, so repeated titles are distinguishable. */
      area: string | null;
      status: TaskOverview['status'];
      occurrenceDate: string | null;
      dueAt: string | null;
      dueIsDateOnly: boolean;
      isOverdue: boolean;
      progressPercent: number;
      checklistTotal: number;
      checklistCompleted: number;
    }>;
    goals: Array<{
      id: string;
      title: string;
      status: 'draft' | 'pending_discussion' | 'active';
      health:
        'on_track' | 'at_risk' | 'off_track' | 'need_attention' | 'support_requested' | 'completed';
      targetDate: string;
      weightPercent: number;
      successMeasureCount: number;
      currentMilestoneTitle: string | null;
    }>;
  };
}

/**
 * What the whole team closed inside the window.
 *
 * Counted the same three ways the drawer counts one person — owned work,
 * contributions to somebody else's, and routine occurrences — so the headline
 * and the detail behind it cannot disagree. A manager who clicks into five
 * people should be able to add up roughly what the strip already said.
 */
export async function getTeamDeliveryCount(
  viewerId: string,
  period: ResolvedPeriod,
): Promise<number> {
  const supabase = await createSupabaseServerClient();
  const team = await getTeamLoad(viewerId);
  const ids = team.map((person) => person.userId);
  if (ids.length === 0) return 0;

  /*
   * A closed period has an upper bound as well as a lower one.
   *
   * The old window could only ever run up to now, so this read `since` alone.
   * "Last year" and a custom range both end somewhere, and without `until` the
   * figure would quietly include everything since — "Last year" would mean
   * "the last twenty months" and disagree with the list behind it.
   */
  const ownedQuery = supabase
    .from('task_overview')
    .select('id', { count: 'exact', head: true })
    .in('primary_owner_id', ids)
    .eq('status', 'completed')
    .gte('completed_at', period.since);
  const sharedQuery = supabase
    .from('completed_contributions')
    .select('checklist_item_id', { count: 'exact', head: true })
    .in('assignee_id', ids)
    .gte('completed_at', period.since);

  const [owned, shared] = await Promise.all([
    period.until ? ownedQuery.lte('completed_at', period.until) : ownedQuery,
    period.until ? sharedQuery.lte('completed_at', period.until) : sharedQuery,
  ]);

  // A count that cannot be read is reported as nothing rather than as zero:
  // "0 completed" is a claim about the team, and a failed query is not.
  if (owned.error) console.error(`[getTeamDeliveryCount:owned] ${owned.error.message}`);
  if (shared.error) console.error(`[getTeamDeliveryCount:shared] ${shared.error.message}`);
  return (owned.count ?? 0) + (shared.count ?? 0);
}

/** What one person closed inside the window, in the team-wide list. */
export interface TeamDeliveredGroup {
  ownerId: string;
  ownerName: string;
  records: Array<{
    id: string;
    taskId: string;
    kind: 'owned' | 'shared' | 'routine';
    title: string;
    parentTitle: string | null;
    at: string | null;
  }>;
}

/**
 * The work behind the team's Completed figure, grouped by who delivered it.
 *
 * The snapshot reported a number and stopped there — the other two figures
 * were links and this one was plain text, so "what has my team actually
 * delivered" was the one question of the four a manager could not follow.
 * Per-person delivery already existed inside the drawer, which answers it only
 * for somebody you have already decided to open.
 *
 * Reads exactly what `getTeamDeliveryCount` counts, over the same window, so
 * the strip and the list cannot disagree. Bounded by RLS on both sources.
 */
export async function getTeamDeliveredWork(
  viewerId: string,
  period: ResolvedPeriod,
): Promise<{ groups: TeamDeliveredGroup[]; failed: boolean }> {
  const team = await getTeamLoad(viewerId);
  const ownerNames = new Map(team.map((person) => [person.userId, person.fullName]));
  const ownerIds = [...ownerNames.keys()];
  if (ownerIds.length === 0) return { groups: [], failed: false };

  const supabase = await createSupabaseServerClient();

  const ownedQuery = supabase
    .from('task_overview')
    // §20 — grouped by who owned it at completion, not by who owns it today.
    .select('id,title,work_class,completed_at,completed_owner_id')
    .in('completed_owner_id', ownerIds)
    .eq('status', 'completed')
    .gte('completed_at', period.since)
    .order('completed_at', { ascending: false })
    .limit(500);
  const sharedQuery = supabase
    .from('completed_contributions')
    .select('checklist_item_id,task_id,title,parent_title,completed_at,assignee_id')
    .in('assignee_id', ownerIds)
    .gte('completed_at', period.since)
    .order('completed_at', { ascending: false })
    .limit(500);

  const [owned, shared] = await Promise.all([
    period.until ? ownedQuery.lte('completed_at', period.until) : ownedQuery,
    period.until ? sharedQuery.lte('completed_at', period.until) : sharedQuery,
  ]);

  if (owned.error || shared.error) {
    // Never rendered as "the team delivered nothing" — that is a claim about
    // people, and a failed query does not support it.
    const error = (owned.error ?? shared.error) as { message: string };
    console.error(`[getTeamDeliveredWork] ${error.message}`);
    return { groups: [], failed: true };
  }

  const byOwner = new Map<string, TeamDeliveredGroup>();
  for (const [ownerId, ownerName] of ownerNames) {
    byOwner.set(ownerId, { ownerId, ownerName, records: [] });
  }

  for (const row of owned.data ?? []) {
    byOwner.get(String(row.completed_owner_id))?.records.push({
      id: String(row.id),
      taskId: String(row.id),
      // A routine occurrence closes every week and a Major Project once a
      // quarter. Naming which is which stops the list reading as a ranking.
      kind: row.work_class === 'routine_occurrence' ? 'routine' : 'owned',
      title: String(row.title),
      parentTitle: null,
      at: row.completed_at ? String(row.completed_at) : null,
    });
  }

  for (const row of shared.data ?? []) {
    byOwner.get(String(row.assignee_id))?.records.push({
      id: String(row.checklist_item_id),
      taskId: String(row.task_id),
      kind: 'shared',
      title: String(row.title),
      parentTitle: row.parent_title ? String(row.parent_title) : null,
      at: row.completed_at ? String(row.completed_at) : null,
    });
  }

  for (const group of byOwner.values()) {
    group.records.sort((left, right) => (right.at ?? '').localeCompare(left.at ?? ''));
  }

  // Most delivered first. Everybody appears, including the people who closed
  // nothing in the window — an empty period is a fact about the period as
  // often as it is a fact about the person, and hiding the name hides both.
  return {
    failed: false,
    groups: [...byOwner.values()].sort(
      (a, b) => b.records.length - a.records.length || a.ownerName.localeCompare(b.ownerName),
    ),
  };
}

export async function getTeamMemberDetail(
  viewerId: string,
  personId: string,
  period: ResolvedPeriod,
): Promise<TeamMemberDetail | null> {
  const supabase = await createSupabaseServerClient();

  /*
   * §60-61 — the manager's scope is decided by the database, not by which rows
   * the page happened to render. Reaching this function with somebody else's id
   * returns nothing, because `team_load_summary` and `task_overview` are both
   * filtered by the same visibility rules the list uses.
   */
  const team = await getTeamLoad(viewerId);
  const person = team.find((row) => row.userId === personId);
  if (!person) return null;

  /*
   * The window the manager chose, defaulting to thirty days.
   *
   * It used to be a fixed month with no way to widen it, which meant a
   * quarterly conversation had no evidence in the product at all: somebody
   * who shipped a Major Project six weeks ago read as having delivered
   * nothing.
   */
  const completedSince = period.since;
  // A closed period ends somewhere. Without this, opening somebody while
  // "Last year" was chosen showed everything they had closed since.
  const completedUntil = period.until;

  const [
    attentionRows,
    tasksResult,
    goalsResult,
    completedResult,
    sharedResult,
    contributions,
    stepsOverdueByTask,
  ] = await Promise.all([
    getTeamAttention(viewerId),
    supabase
      .from('task_overview')
      .select(
        'id,title,next_action,status,work_class,focus_bucket,work_purpose,routine_area,is_mandatory,primary_owner_id,last_meaningful_update_at,due_at,due_is_date_only,progress_percent,version,is_overdue,is_stale,occurrence_date,checklist_total,checklist_completed,state_entered_at',
      )
      .eq('primary_owner_id', personId)
      .in('status', ['backlog', 'active', 'paused'])
      .order('last_meaningful_update_at', { ascending: false })
      .limit(200),
    supabase
      .from('goal_overview')
      .select(
        'id,title,status,health,target_date,weight_percent,success_measure_count,current_milestone_title',
      )
      .eq('owner_id', personId)
      .in('status', ['draft', 'pending_discussion', 'active'])
      .order('target_date', { ascending: true })
      .limit(100),
    /*
     * §20 — attributed to whoever owned it AT COMPLETION.
     *
     * Reading `primary_owner_id` meant a reassignment months later moved a
     * finished piece of work out of one person's history and into another's,
     * and last quarter's figures changed with it.
     */
    supabase
      .from('task_overview')
      .select('id,title,work_class,completed_at,occurrence_date,routine_area,evidence_count')
      .eq('completed_owner_id', personId)
      .eq('status', 'completed')
      .gte('completed_at', completedSince)
      .lte('completed_at', completedUntil ?? '9999-12-31T23:59:59.999Z')
      .order('completed_at', { ascending: false })
      .limit(200),
    /*
     * Steps this person finished on work somebody else owns.
     *
     * Invisible in a count of completed tasks, because the task belongs to
     * the owner — so a person who spends a fortnight unblocking three
     * colleagues appeared to have delivered nothing at all.
     */
    supabase
      .from('completed_contributions')
      .select('checklist_item_id,task_id,title,parent_title,completed_at')
      .eq('assignee_id', personId)
      .gte('completed_at', completedSince)
      .lte('completed_at', completedUntil ?? '9999-12-31T23:59:59.999Z')
      .order('completed_at', { ascending: false })
      .limit(200),
    // v157 - and the steps they still owe on it.
    getOpenContributions([personId]),
    // v159 - which of their active work has a step past its date.
    getStepsOverdueByTask(personId),
  ]);

  if (tasksResult.error) {
    console.error(`[getTeamMemberDetail:tasks] ${tasksResult.error.message}`);
    throw new Error('TEAM_MEMBER_UNAVAILABLE');
  }
  if (goalsResult.error) {
    console.error(`[getTeamMemberDetail:goals] ${goalsResult.error.message}`);
    throw new Error('TEAM_MEMBER_UNAVAILABLE');
  }
  if (completedResult.error) {
    console.error(`[getTeamMemberDetail:completed] ${completedResult.error.message}`);
    throw new Error('TEAM_MEMBER_UNAVAILABLE');
  }
  if (sharedResult.error) {
    console.error(`[getTeamMemberDetail:shared] ${sharedResult.error.message}`);
    throw new Error('TEAM_MEMBER_UNAVAILABLE');
  }

  const tasks = (tasksResult.data ?? []).map((row) =>
    toTeamMemberTask(row as Record<string, unknown>),
  );
  /*
   * v185 — paused work is carried work, as it is on the person's own Active
   * list. Leaving it out made it the one overdue item a manager could count on
   * the row ("7 overdue") and find nowhere in the panel beneath it.
   */
  const active = tasks.filter(
    (task) =>
      (task.status === 'active' || task.status === 'paused') &&
      task.workClass !== 'routine_occurrence',
  );
  const available = tasks.filter(
    (task) => task.status === 'backlog' && task.workClass !== 'routine_occurrence',
  );
  const routines = tasks
    // This number has always meant overdue occurrences in the Team summary.
    // Name and list the exact records instead of making zero read as "this
    // person has no routines" or mixing future work into an overdue count.
    .filter((task) => task.workClass === 'routine_occurrence' && task.isOverdue)
    .sort((left, right) =>
      (left.occurrenceDate ?? left.dueAt ?? '').localeCompare(
        right.occurrenceDate ?? right.dueAt ?? '',
      ),
    );

  // §43 — meaningful changes, from the records people actually wrote. Opening
  // a tab is not a change.
  const updatesResult =
    tasks.length > 0
      ? await supabase
          .from('task_updates')
          .select('id, task_id, body, created_at')
          .in(
            'task_id',
            tasks.map((task) => task.id),
          )
          .order('created_at', { ascending: false })
          .limit(5)
      : { data: [], error: null };

  if (updatesResult.error) {
    console.error(`[getTeamMemberDetail:updates] ${updatesResult.error.message}`);
    throw new Error('TEAM_MEMBER_UNAVAILABLE');
  }
  /*
   * An update with no text is not an update.
   *
   * `String(update.body)` turned a null body into the four characters "null",
   * which then appeared in a manager's drawer as somebody's most recent
   * meaningful change. Rows written by the system carry no body at all; they
   * belong to the audit trail, not to a list headed "what changed".
   */
  const updates = (updatesResult.data ?? []).filter(
    (update) => typeof update.body === 'string' && update.body.trim().length > 0,
  );

  const titles = new Map(tasks.map((task) => [task.id, task.title]));

  /*
   * Delivery, split by what kind of work it was.
   *
   * A routine occurrence is generated on a schedule and closed every week; a
   * Major Project closes once a quarter. Counting them together and calling
   * the result productivity would rank the person doing the smallest work
   * highest, which is the opposite of what a manager wants to see.
   */
  const completedRows = completedResult.data ?? [];
  const ownedCompleted = completedRows.filter((row) => row.work_class !== 'routine_occurrence');
  const routineCompleted = completedRows.filter((row) => row.work_class === 'routine_occurrence');
  const sharedCompleted = sharedResult.data ?? [];

  const deliveryRecords = [
    ...ownedCompleted.map((row) => ({
      id: String(row.id),
      taskId: String(row.id),
      kind: 'owned' as const,
      title: String(row.title),
      parentTitle: null,
      at: row.completed_at ? String(row.completed_at) : null,
    })),
    ...sharedCompleted.map((row) => ({
      id: String(row.checklist_item_id),
      taskId: String(row.task_id),
      kind: 'shared' as const,
      title: String(row.title),
      parentTitle: row.parent_title ? String(row.parent_title) : null,
      at: row.completed_at ? String(row.completed_at) : null,
    })),
    ...routineCompleted.map((row) => ({
      id: String(row.id),
      taskId: String(row.id),
      kind: 'routine' as const,
      title: String(row.title),
      parentTitle: null,
      at: row.completed_at ? String(row.completed_at) : null,
    })),
  ].sort((left, right) => (right.at ?? '').localeCompare(left.at ?? ''));

  /*
   * Routine execution, which needs its own three numbers.
   *
   * An accepted "not required" is neither a completion nor a failure — it is
   * a decision that the occurrence did not apply, and folding it into either
   * column misrepresents both the person and the schedule.
   */
  const routineOutcomes = await supabase
    .from('routine_occurrence_outcomes')
    .select('task_id,outcome,completed_at,occurrence_date')
    .eq('primary_owner_id', personId)
    .limit(500);
  if (routineOutcomes.error) {
    console.error(`[getTeamMemberDetail:routine outcomes] ${routineOutcomes.error.message}`);
    throw new Error('TEAM_MEMBER_UNAVAILABLE');
  }
  const outcomeRows = routineOutcomes.data ?? [];
  const routineSignals = {
    completed: outcomeRows.filter(
      (row) =>
        row.outcome === 'done' &&
        row.completed_at &&
        String(row.completed_at) >= completedSince &&
        (!completedUntil || String(row.completed_at) <= completedUntil),
    ).length,
    overdue: routines.length,
    notRequired: outcomeRows.filter(
      (row) =>
        row.outcome === 'not_required' &&
        String(row.occurrence_date ?? '') >= completedSince.slice(0, 10) &&
        (!completedUntil || String(row.occurrence_date ?? '') <= completedUntil.slice(0, 10)),
    ).length,
  };

  // Active work that has not changed state in a month. Not a failure on its
  // own; a question worth asking next to what has closed.
  const agingActiveDays = 30;
  const agingCutoff = new Date(Date.now() - agingActiveDays * 86_400_000).toISOString();
  const agingActive = active.filter(
    (task) => task.stateEnteredAt !== null && task.stateEnteredAt < agingCutoff,
  ).length;
  const row = attentionRows.find((candidate) => candidate.userId === personId);
  // The week this person has put forward, so the manager can agree it where
  // they are already reading the work rather than on another screen.
  const commitments = await getWeeklyCommitments(personId, await getCurrentWeekStart());

  return {
    person: { id: person.userId, fullName: person.fullName },
    commitments,
    // The list shows a person's single most costly exception; the drawer has
    // room for it in full. Both come from the same derivation.
    attention: row?.attention ? [row.attention] : [],
    activeWork: active.map((task) => ({
      id: task.id,
      title: task.title,
      bucket: task.focusBucket,
      workPurpose: task.workPurpose,
      progressPercent: task.progressPercent,
      dueAt: task.dueAt,
      dueIsDateOnly: task.dueIsDateOnly,
      isOverdue: task.isOverdue,
      isMandatory: task.isMandatory,
      isPaused: task.status === 'paused',
      version: task.version,
      stepsOverdue: stepsOverdueByTask.get(task.id) ?? 0,
    })),
    recentDelivery: {
      windowKey: period.key,
      windowLabel: period.label,
      total: deliveryRecords.length,
      owned: ownedCompleted.length,
      shared: sharedCompleted.length,
      routine: routineCompleted.length,
      // Enough to see what the number is made of without the drawer becoming
      // a history page; the rest is one link away.
      records: deliveryRecords.slice(0, 5),
    },
    signals: {
      openOverdue: tasks.filter((task) => task.isOverdue).length,
      agingActive,
      agingActiveDays,
      availableCount: available.length,
      routine: routineSignals,
    },
    contributions,
    recentUpdates: updates.map((update) => ({
      id: String(update.id),
      at: String(update.created_at),
      taskTitle: titles.get(String(update.task_id)) ?? 'Work',
      summary: String(update.body),
    })),
    otherWorkload: {
      available: available.map((task) => ({
        id: task.id,
        title: task.title,
        workClass: task.workClass,
        dueAt: task.dueAt,
        dueIsDateOnly: task.dueIsDateOnly,
        isOverdue: task.isOverdue,
      })),
      routines: routines.map((task) => ({
        id: task.id,
        title: task.title,
        area: task.routineArea,
        status: task.status,
        occurrenceDate: task.occurrenceDate,
        dueAt: task.dueAt,
        dueIsDateOnly: task.dueIsDateOnly,
        isOverdue: task.isOverdue,
        progressPercent: task.progressPercent,
        checklistTotal: task.checklistTotal,
        checklistCompleted: task.checklistCompleted,
      })),
      goals: (goalsResult.data ?? []).map((goal) => ({
        id: String(goal.id),
        title: String(goal.title),
        status: goal.status as TeamMemberDetail['otherWorkload']['goals'][number]['status'],
        health: goal.health as TeamMemberDetail['otherWorkload']['goals'][number]['health'],
        targetDate: String(goal.target_date),
        weightPercent: Number(goal.weight_percent ?? 0),
        successMeasureCount: Number(goal.success_measure_count ?? 0),
        currentMilestoneTitle: goal.current_milestone_title
          ? String(goal.current_milestone_title)
          : null,
      })),
    },
  };
}

/**
 * My Team's read model keeps semantic target identity beside each exception.
 * Exact task and barrier actions retain the team/filter return context without
 * adding the person layer, so clicking an action never opens Team Member Detail
 * before the requested record.
 */
async function getTeamAttentionUncached(viewerId: string): Promise<TeamAttentionRow[]> {
  const supabase = await createSupabaseServerClient();

  const [team, tasksResult, barriersResult, goalsResult, goalSupportResult] = await Promise.all([
    getTeamLoad(viewerId),
    supabase
      .from('task_overview')
      // Attention uses identity, state, owner and ageing only. The full view
      // also computes checklist/evidence/attachment aggregates for every
      // task, which made a 500-row Team read spend seconds on data it never
      // rendered.
      .select(
        'id,title,next_action,status,work_class,focus_bucket,is_mandatory,primary_owner_id,last_meaningful_update_at,is_overdue,is_stale,due_at,due_is_date_only',
      )
      .neq('primary_owner_id', viewerId)
      .in('status', ['backlog', 'active', 'paused'])
      .order('last_meaningful_update_at', { ascending: false })
      .limit(500),
    // Barriers addressed to this manager. This is the authoritative record —
    // My Team aggregates it, it does not copy it (section 18).
    // v45 §37 — Needs Attention is derived from `action_pending`, not `status`.
    // A manager who has already given their decision must drop off this list
    // even though the barrier stays open until the blocker is actually gone.
    supabase
      .from('barriers')
      .select('id, task_id, description, support_needed, action_type, raised_at')
      .eq('action_pending', true)
      .eq('action_required_from', viewerId)
      .order('raised_at', { ascending: false })
      .limit(100),
    supabase
      .from('goal_overview')
      .select(
        'id, owner_id, title, health, quarterly_requires_manager_action, manager_attention_reason',
      )
      .eq('status', 'active')
      .eq('manager_id', viewerId)
      .eq('manager_needs_attention', true)
      .limit(100),
    supabase
      .from('goal_support_requests')
      .select('goal_id, details, created_at')
      .eq('manager_id', viewerId)
      .eq('status', 'open')
      .order('created_at', { ascending: false })
      .limit(100),
  ]);

  const failed = [
    ['tasks', tasksResult.error],
    ['barriers', barriersResult.error],
    ['goals', goalsResult.error],
    ['goal support', goalSupportResult.error],
  ].find((entry) => entry[1]);
  if (failed) {
    const error = failed[1] as { message: string };
    console.error(`[getTeamAttention:${failed[0]}] ${error.message}`);
    throw new Error('TEAM_ATTENTION_UNAVAILABLE');
  }

  const tasks = (tasksResult.data ?? []).map((row) =>
    toTeamAttentionTask(row as Record<string, unknown>),
  );

  // One read each for the whole roster, rather than one per rendered row.
  const roster = team.map((person) => person.userId);
  const [currentFocus, nextAgreed, contributions, settings] = await Promise.all([
    getTeamCurrentFocus(roster),
    getCurrentWeekStart().then((week) => getTeamNextAgreedResult(roster, week)),
    getOpenContributions(roster),
    getDisplaySettings(),
  ]);
  // v189 — the attention window, as My Day and My Work count it.
  const now = new Date();
  const dueSoon = (dueAt: string | null, dueIsDateOnly: boolean) => {
    const deadline = deadlineFor(dueAt, {
      dueIsDateOnly,
      now,
      windowDays: settings.upcomingWindowDays,
    });
    return Boolean(deadline?.needsAttention) && deadline?.tone !== 'overdue';
  };
  const contributionsByAssignee = new Map<
    string,
    { open: number; overdue: number; dueSoon: number }
  >();
  for (const step of contributions) {
    const tally = contributionsByAssignee.get(step.assigneeId) ?? {
      open: 0,
      overdue: 0,
      dueSoon: 0,
    };
    tally.open += 1;
    if (step.isOverdue) tally.overdue += 1;
    else if (dueSoon(step.dueAt, step.dueIsDateOnly)) tally.dueSoon += 1;
    contributionsByAssignee.set(step.assigneeId, tally);
  }
  const barriers = barriersResult.data ?? [];
  const goals = goalsResult.data ?? [];

  // The old derivation scanned every task, focus bucket, barrier and Goal for
  // every person. Index once by owner so Team remains linear as either side
  // grows, and preserve source ordering inside each bucket.
  const tasksByOwner = new Map<string, TeamAttentionTask[]>();
  const taskOwner = new Map<string, string>();
  for (const task of tasks) {
    taskOwner.set(task.id, task.primaryOwnerId);
    const bucket = tasksByOwner.get(task.primaryOwnerId);
    if (bucket) bucket.push(task);
    else tasksByOwner.set(task.primaryOwnerId, [task]);
  }

  const barrierByOwner = new Map<string, (typeof barriers)[number]>();
  for (const barrier of barriers) {
    const ownerId = taskOwner.get(String(barrier.task_id));
    if (ownerId && !barrierByOwner.has(ownerId)) barrierByOwner.set(ownerId, barrier);
  }

  const goalsByOwner = new Map<string, typeof goals>();
  for (const goal of goals) {
    const ownerId = String(goal.owner_id);
    const existing = goalsByOwner.get(ownerId);
    if (existing) existing.push(goal);
    else goalsByOwner.set(ownerId, [goal]);
  }

  const goalSupportByGoal = new Map<string, string>();
  for (const request of goalSupportResult.data ?? []) {
    const goalId = String(request.goal_id);
    // The query is newest-first. Keep its first row so an older unresolved
    // request cannot silently replace the current reason in My Team.
    if (!goalSupportByGoal.has(goalId)) {
      goalSupportByGoal.set(goalId, String(request.details));
    }
  }

  return team.map((person) => {
    const theirs = tasksByOwner.get(person.userId) ?? [];
    const active = theirs.filter((task) => task.status === 'active');
    const theirBarrier = barrierByOwner.get(person.userId);
    const theirGoal = (goalsByOwner.get(person.userId) ?? []).sort((left, right) => {
      const rank = (goal: (typeof goals)[number]) => {
        if (goalSupportByGoal.has(String(goal.id)) || goal.health === 'support_requested') {
          return 0;
        }
        if (goal.quarterly_requires_manager_action) return 1;
        if (goal.health === 'off_track') return 2;
        return 3;
      };
      return rank(left) - rank(right);
    })[0];

    // Ordered by what costs most to ignore (section 32), and each branch
    // carries all three of reason / action / destination together — so a row
    // can never appear without being able to explain itself.
    const candidates: Array<{
      rank: number;
      /** v49 §55 — does the manager owe something, or merely need to know? */
      kind?: AttentionKind;
      sourceType: AttentionSourceType;
      sourceId: string;
      ctaType: AttentionCtaType;
      reasonCode: string;
      taskId?: string | null;
      actionType?: string | null;
      reason: string;
      severity: 'critical' | 'attention';
    }> = [];

    /*
     * v48 §9-13, §28 — mandatory work is not, by itself, manager attention.
     *
     * The old rule was `isMandatory → Needs Attention`, with the CTA "Review
     * controlled action". That failed the invariant in §52 on every count: it
     * could not say why the manager was being shown it, what they should do, or
     * where they would do it. Clicking through landed on an ordinary task with
     * no manager control on it, so the honest answer to "what now?" was
     * "nothing" — and a queue that cries wolf stops being read.
     *
     * Mandatory means the work could not wait for normal prioritisation. It has
     * already been decided; there is nothing to approve. It becomes the
     * manager's problem only when something else is true as well: a barrier
     * addressed to them, or work that is genuinely overdue.
     *
     * There used to be a third case — mandatory work that had pushed the person
     * over their focus target — and it was the loudest of them, ranked urgent.
     * v144 removed it along with the target: §3 says these ratios are not
     * reliable workload measures, and a critical row on somebody's manager's
     * list is the strongest claim this product can make about a number it has
     * just finished saying it does not trust.
     *
     * Mandatory work running normally stays visible under Everyone, where it is
     * information rather than an unanswered question.
     */
    if (theirBarrier) {
      // v46 §11, §24, §58 — the same wording and the same destination as My Day
      // and the notification, because they are the same request. A manager who
      // sees "Decision — Appoint alternative contractor" in one place and
      // "1 barrier" in another has to work out that they are one thing.
      const actionType = String(theirBarrier.action_type);
      candidates.push({
        rank: ATTENTION_RANK.barrier,
        sourceType: 'barrier',
        sourceId: String(theirBarrier.id),
        ctaType: 'barrier_action',
        reasonCode:
          actionType === 'decision'
            ? 'decision_required'
            : actionType === 'approval'
              ? 'approval_required'
              : actionType === 'escalation'
                ? 'escalation_required'
                : 'support_required',
        taskId: String(theirBarrier.task_id),
        actionType,
        reason: String(theirBarrier.support_needed),
        severity: 'critical',
      });
    }

    if (theirGoal) {
      const goalId = String(theirGoal.id);
      const supportDetails = goalSupportByGoal.get(goalId);
      const reasonCode =
        supportDetails || theirGoal.health === 'support_requested'
          ? 'goal_support_requested'
          : theirGoal.quarterly_requires_manager_action
            ? 'goal_quarterly_discussion'
            : theirGoal.health === 'off_track'
              ? 'goal_off_track'
              : 'goal_at_risk';
      const title = String(theirGoal.title);
      const reason = supportDetails
        ? String(supportDetails)
        : reasonCode === 'goal_quarterly_discussion'
          ? `${title} is ready for the quarterly discussion.`
          : reasonCode === 'goal_off_track'
            ? `${title} was reported Off track.`
            : `${title} was reported At risk.`;

      candidates.push({
        rank: ATTENTION_RANK.goal,
        sourceType: 'goal',
        sourceId: goalId,
        ctaType: 'review_goal',
        reasonCode,
        reason,
        severity: reasonCode === 'goal_off_track' ? 'critical' : 'attention',
      });
    }

    /*
     * v49 §13-16 — "Proposal to review" is gone.
     *
     * It counted rows in `work_proposals`, sent the manager to `/more/records`
     * and offered "Review proposal". There is no proposal review workflow: no
     * procedure decides one, no screen shows what is being proposed, and no
     * control approves or rejects it. So the manager arrived at a records page
     * and had to ask what they were reviewing — the exact failure §51 forbids.
     *
     * The honest fix is to stop showing it, not to invent the workflow. When a
     * real proposal object gains a real decision surface, it comes back with
     * its own source type and its own destination.
     */

    const overdue = theirs.find(
      (task) => task.isOverdue && task.workClass !== 'routine_occurrence',
    );
    if (overdue) {
      candidates.push({
        rank: ATTENTION_RANK.overdue,
        kind: 'exception',
        sourceType: 'task',
        sourceId: overdue.id,
        ctaType: 'open_task',
        reasonCode: 'overdue',
        taskId: overdue.id,
        reason: overdue.title,
        // §6-7, §23 — "Review with them" could mean open it, message them,
        // change the date, or arrange a meeting. Nobody could predict which,
        // so it named none of them. This opens the work.
        severity: 'critical',
      });
    }

    const overdueRoutine = theirs.find(
      (task) => task.isOverdue && task.workClass === 'routine_occurrence',
    );
    if (overdueRoutine) {
      candidates.push({
        rank: ATTENTION_RANK.routine,
        // §8, §11 — an overdue routine is abnormal, and it is the person's own
        // work to catch up on. Calling it "Needs you" would claim the manager
        // owes a response they do not.
        kind: 'exception',
        sourceType: 'routine_occurrence',
        sourceId: overdueRoutine.id,
        ctaType: 'open_routine',
        reasonCode: 'overdue',
        taskId: overdueRoutine.id,
        reason: overdueRoutine.title,
        severity: 'attention',
      });
    }

    const stale = theirs.find((task) => task.isStale && task.workClass !== 'routine_occurrence');
    if (stale) {
      candidates.push({
        rank: ATTENTION_RANK.stale,
        kind: 'exception',
        sourceType: 'task',
        sourceId: stale.id,
        ctaType: 'open_task',
        reasonCode: 'awareness',
        taskId: stale.id,
        reason: stale.title,
        // §23 — "Ask for an update" describes a conversation the product does
        // not have. Opening the work is what the button actually does.
        severity: 'attention',
      });
    }

    /*
     * v48 §52, §57 — the validity gate.
     *
     * An item may only reach Needs Attention if it can say why it is there,
     * what the manager should do, and where they would do it. Anything that
     * cannot answer all three is not an exception, it is noise wearing an
     * exception's clothes — and one useless card teaches people to skim the
     * whole list.
     *
     * Enforced here rather than trusted at each call site, because every branch
     * above was written believing it complied, and the one that did not was the
     * one that shipped.
     */
    const valid = candidates.flatMap((candidate) => {
      const action = resolveAttentionAction(candidate, { teamAttention: true });
      if (!candidate.reason.trim() || !action) {
        console.error(
          `[getTeamAttention] dropped an incomplete attention item for ${person.userId}: ` +
            JSON.stringify(candidate),
        );
        return [];
      }
      return [{ ...candidate, action }];
    });

    valid.sort((left, right) => left.rank - right.rank);
    const top = valid[0];

    const mostRecent = theirs[0];

    return {
      userId: person.userId,
      fullName: person.fullName,
      activeCount: active.length,
      // `theirs` holds backlog, active and paused work including routine
      // occurrences, so this is every overdue thing they are carrying.
      overdueCount: theirs.filter((task) => task.isOverdue).length,
      // The same definition the Available view and the drawer use: backlog
      // work that is not a generated occurrence. Three surfaces reporting one
      // person's waiting work must not each count it differently.
      availableCount: theirs.filter(
        (task) => task.status === 'backlog' && task.workClass !== 'routine_occurrence',
      ).length,
      routineDueCount: person.routinesOverdue,
      workingOn: currentFocus.get(person.userId) ?? null,
      nextAgreedResult: (() => {
        const next = nextAgreed.get(person.userId);
        if (!next) return null;
        return {
          id: next.id,
          taskId: next.taskId,
          expectedResult: next.expectedResult,
          targetDate: next.targetDate,
          outcome: next.outcome,
        };
      })(),
      otherActiveCount: Math.max(0, active.length - 1),
      sharedStepCount: contributionsByAssignee.get(person.userId)?.open ?? 0,
      sharedStepOverdueCount: contributionsByAssignee.get(person.userId)?.overdue ?? 0,
      // Not routine occurrences: a daily check is always due within the week,
      // and saying so on every row would drown the work that is actually close.
      // Late ones are already in `overdueCount`.
      dueSoonCount:
        theirs.filter(
          (task) =>
            task.workClass !== 'routine_occurrence' &&
            !task.isOverdue &&
            dueSoon(task.dueAt, task.dueIsDateOnly),
        ).length + (contributionsByAssignee.get(person.userId)?.dueSoon ?? 0),
      attention: top
        ? {
            // Anything that does not say otherwise is something owed: a branch
            // that forgets should over-report rather than hide a request.
            kind: top.kind ?? 'action_required',
            sourceType: top.sourceType,
            sourceId: top.sourceId,
            ctaType: top.ctaType,
            reasonCode: top.reasonCode,
            taskId: top.taskId ?? null,
            actionType: top.actionType ?? null,
            headline: top.action.badge,
            reason: top.reason,
            requiredAction: top.action.label,
            href: top.action.href,
            severity: top.severity,
          }
        : null,
      latestUpdate: mostRecent
        ? { summary: mostRecent.title, at: mostRecent.lastMeaningfulUpdateAt }
        : null,
    };
  });
}

export const getTeamAttention = cache(getTeamAttentionUncached);
