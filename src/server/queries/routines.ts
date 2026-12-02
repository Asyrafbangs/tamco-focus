import 'server-only';

import { createSupabaseServerClient } from '@/lib/supabase/server';
import type { TaskOverview } from '@/domain/types';
import { toTaskOverview } from './shared';

/**
 * Routine occurrences for the caller (section 16.3).
 *
 * Only current and near-term cycles, so future occurrences do not flood the
 * interface. Completed ones from the recent past are included so a person can
 * see what they have already done this week.
 */
/**
 * A routine occurrence has two honest outcomes, and this reads both.
 *
 * `done` is a completion, with its steps and evidence already recorded.
 * `not_required` is the other one: the work genuinely did not apply, said once
 * by the person it belonged to and accepted by their manager. Both belong in
 * the same history, because "what happened to the September Gemba Walk" is one
 * question, not two.
 */
export interface RoutineOutcome {
  taskId: string;
  title: string;
  /** Which schedule produced it, so a history can be read one routine at a time. */
  templateId: string | null;
  occurrenceDate: string | null;
  outcome: 'done' | 'not_required' | 'awaiting_decision' | 'open';
  completedAt: string | null;
  exceptionId: string | null;
  reasonCode: 'no_applicable_work' | 'activity_cancelled' | 'other' | null;
  reasonNote: string | null;
  raisedByName: string | null;
  decidedByName: string | null;
  decisionNote: string | null;
  raisedAt: string | null;
}

function toRoutineOutcome(row: Record<string, unknown>): RoutineOutcome {
  return {
    taskId: String(row.task_id),
    title: String(row.title),
    templateId: row.routine_template_id ? String(row.routine_template_id) : null,
    occurrenceDate: row.occurrence_date ? String(row.occurrence_date) : null,
    outcome: row.outcome as RoutineOutcome['outcome'],
    completedAt: row.completed_at ? String(row.completed_at) : null,
    exceptionId: row.exception_id ? String(row.exception_id) : null,
    reasonCode: (row.reason_code as RoutineOutcome['reasonCode']) ?? null,
    reasonNote: row.reason_note ? String(row.reason_note) : null,
    raisedByName: row.raised_by_name ? String(row.raised_by_name) : null,
    decidedByName: row.decided_by_name ? String(row.decided_by_name) : null,
    decisionNote: row.decision_note ? String(row.decision_note) : null,
    raisedAt: row.raised_at ? String(row.raised_at) : null,
  };
}

/**
 * A manager's routine view, one row per person rather than one per occurrence.
 *
 * With four people a mixed list of occurrences is untidy; with forty it is
 * unusable, and the manager's actual question is never "show me everything" -
 * it is "who needs me". So the shape of this is people, with the counts that
 * decide whether anybody has to be opened at all, and problems sorted to the
 * top rather than left to be found alphabetically.
 *
 * Bounded by `focus.visible_user_ids` through the view's `security_invoker`,
 * so it lists the people this manager can already see and nobody else.
 */
export interface TeamRoutineRow {
  userId: string;
  fullName: string;
  scheduled: number;
  completed: number;
  notRequired: number;
  overdue: number;
  awaitingReview: number;
  /** True when anything on this row is somebody's problem right now. */
  needsAttention: boolean;
}

export async function getTeamRoutineSummary(
  viewerId: string,
  sinceIso: string,
  untilIso: string | null,
): Promise<{ rows: TeamRoutineRow[]; failed: boolean }> {
  const supabase = await createSupabaseServerClient();
  const since = sinceIso.slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);

  let query = supabase
    .from('routine_occurrence_outcomes')
    .select('task_id,primary_owner_id,outcome,occurrence_date')
    .gte('occurrence_date', since)
    .limit(4000);
  if (untilIso) query = query.lte('occurrence_date', untilIso.slice(0, 10));

  const { data, error } = await query;
  if (error) {
    console.error(`[getTeamRoutineSummary] ${error.message}`);
    return { rows: [], failed: true };
  }

  const occurrences = (data ?? []).filter((row) => String(row.primary_owner_id) !== viewerId);
  const ownerIds = Array.from(new Set(occurrences.map((row) => String(row.primary_owner_id))));
  const names = new Map<string, string>();
  if (ownerIds.length) {
    const { data: people } = await supabase
      .from('team_directory')
      .select('id,full_name')
      .in('id', ownerIds);
    for (const person of people ?? []) names.set(String(person.id), String(person.full_name));
  }

  const rows = new Map<string, TeamRoutineRow>();
  for (const occurrence of occurrences) {
    const id = String(occurrence.primary_owner_id);
    const row = rows.get(id) ?? {
      userId: id,
      fullName: names.get(id) ?? 'Team member',
      scheduled: 0,
      completed: 0,
      notRequired: 0,
      overdue: 0,
      awaitingReview: 0,
      needsAttention: false,
    };
    row.scheduled += 1;
    const outcome = String(occurrence.outcome);
    const date = occurrence.occurrence_date ? String(occurrence.occurrence_date) : null;
    if (outcome === 'done') row.completed += 1;
    else if (outcome === 'not_required') row.notRequired += 1;
    else if (outcome === 'awaiting_decision') row.awaitingReview += 1;
    else if (date && date < today) row.overdue += 1;
    rows.set(id, row);
  }

  const ordered = [...rows.values()].map((row) => ({
    ...row,
    needsAttention: row.awaitingReview > 0 || row.overdue > 0,
  }));

  /*
   * Exception-first, then alphabetical. A decision somebody is waiting on
   * outranks work that is merely late, because the late work is already the
   * employee's to finish and the decision is nobody's until the manager makes
   * it. With forty people and three problems, those three are at the top.
   */
  ordered.sort((left, right) => {
    if (left.awaitingReview !== right.awaitingReview) {
      return right.awaitingReview - left.awaitingReview;
    }
    if (left.overdue !== right.overdue) return right.overdue - left.overdue;
    return left.fullName.localeCompare(right.fullName);
  });

  return { rows: ordered, failed: false };
}

/**
 * The same team, read down the other axis: one row per schedule.
 *
 * People is the primary question, because that is how a team is managed. This
 * is the secondary one - "how is Gemba Walk doing across everybody" - which is
 * a compliance question rather than a management one, and is asked far less
 * often. Same records, same visibility, grouped differently.
 */
export interface RoutineComplianceRow {
  templateId: string;
  title: string;
  scheduled: number;
  completed: number;
  notRequired: number;
  overdue: number;
  awaitingReview: number;
  needsAttention: boolean;
}

/** One person's standing on one schedule, for the period being read. */
export interface RoutinePersonStanding {
  userId: string;
  fullName: string;
  scheduled: number;
  completed: number;
  notRequired: number;
  overdue: number;
  awaitingReview: number;
  /**
   * The outcome word, when the period holds exactly one occurrence for this
   * person. A monthly routine over a month reads "Completed"; a weekly one
   * over the same month has four, where a single word would be a lie and the
   * counts are the honest answer.
   */
  singleOutcome: RoutineOutcome['outcome'] | null;
  singleTaskId: string | null;
}

interface OutcomeTally {
  scheduled: number;
  completed: number;
  notRequired: number;
  overdue: number;
  awaitingReview: number;
}

function blankTally(): OutcomeTally {
  return { scheduled: 0, completed: 0, notRequired: 0, overdue: 0, awaitingReview: 0 };
}

function addOutcome(tally: OutcomeTally, outcome: string, date: string | null, today: string) {
  tally.scheduled += 1;
  if (outcome === 'done') tally.completed += 1;
  else if (outcome === 'not_required') tally.notRequired += 1;
  else if (outcome === 'awaiting_decision') tally.awaitingReview += 1;
  else if (date && date < today) tally.overdue += 1;
}

async function readTeamOccurrences(
  viewerId: string,
  sinceIso: string,
  untilIso: string | null,
  templateId?: string,
) {
  const supabase = await createSupabaseServerClient();
  let query = supabase
    .from('routine_occurrence_outcomes')
    .select('task_id,title,routine_template_id,primary_owner_id,outcome,occurrence_date')
    .gte('occurrence_date', sinceIso.slice(0, 10))
    .limit(4000);
  if (untilIso) query = query.lte('occurrence_date', untilIso.slice(0, 10));
  if (templateId) query = query.eq('routine_template_id', templateId);

  const { data, error } = await query;
  if (error) return { rows: null, error };
  // The viewer's own routine work is the other tab, not their team's.
  return {
    rows: (data ?? []).filter((row) => String(row.primary_owner_id) !== viewerId),
    error: null,
  };
}

export async function getTeamRoutineCompliance(
  viewerId: string,
  sinceIso: string,
  untilIso: string | null,
): Promise<{ rows: RoutineComplianceRow[]; failed: boolean }> {
  const { rows: occurrences, error } = await readTeamOccurrences(viewerId, sinceIso, untilIso);
  if (error || !occurrences) {
    console.error(`[getTeamRoutineCompliance] ${error?.message ?? 'unavailable'}`);
    return { rows: [], failed: true };
  }

  const today = new Date().toISOString().slice(0, 10);
  const byTemplate = new Map<string, RoutineComplianceRow>();
  for (const occurrence of occurrences) {
    const id = occurrence.routine_template_id ? String(occurrence.routine_template_id) : null;
    if (!id) continue;
    const row =
      byTemplate.get(id) ??
      ({
        templateId: id,
        title: String(occurrence.title),
        ...blankTally(),
        needsAttention: false,
      } as RoutineComplianceRow);
    addOutcome(
      row,
      String(occurrence.outcome),
      occurrence.occurrence_date ? String(occurrence.occurrence_date) : null,
      today,
    );
    byTemplate.set(id, row);
  }

  const rows = [...byTemplate.values()].map((row) => ({
    ...row,
    needsAttention: row.awaitingReview > 0 || row.overdue > 0,
  }));
  rows.sort((left, right) => {
    if (left.awaitingReview !== right.awaitingReview) {
      return right.awaitingReview - left.awaitingReview;
    }
    if (left.overdue !== right.overdue) return right.overdue - left.overdue;
    return left.title.localeCompare(right.title);
  });
  return { rows, failed: false };
}

export async function getRoutineTeamStanding(
  viewerId: string,
  templateId: string,
  sinceIso: string,
  untilIso: string | null,
): Promise<{ title: string; people: RoutinePersonStanding[]; failed: boolean }> {
  const { rows: occurrences, error } = await readTeamOccurrences(
    viewerId,
    sinceIso,
    untilIso,
    templateId,
  );
  if (error || !occurrences) {
    console.error(`[getRoutineTeamStanding] ${error?.message ?? 'unavailable'}`);
    return { title: 'Routine', people: [], failed: true };
  }

  const supabase = await createSupabaseServerClient();
  const ownerIds = Array.from(new Set(occurrences.map((row) => String(row.primary_owner_id))));
  const names = new Map<string, string>();
  if (ownerIds.length) {
    const { data: people } = await supabase
      .from('team_directory')
      .select('id,full_name')
      .in('id', ownerIds);
    for (const person of people ?? []) names.set(String(person.id), String(person.full_name));
  }

  const today = new Date().toISOString().slice(0, 10);
  const byPerson = new Map<string, RoutinePersonStanding>();
  for (const occurrence of occurrences) {
    const id = String(occurrence.primary_owner_id);
    const person =
      byPerson.get(id) ??
      ({
        userId: id,
        fullName: names.get(id) ?? 'Team member',
        ...blankTally(),
        singleOutcome: null,
        singleTaskId: null,
      } as RoutinePersonStanding);
    addOutcome(
      person,
      String(occurrence.outcome),
      occurrence.occurrence_date ? String(occurrence.occurrence_date) : null,
      today,
    );
    person.singleOutcome = occurrence.outcome as RoutineOutcome['outcome'];
    person.singleTaskId = String(occurrence.task_id);
    byPerson.set(id, person);
  }

  const people = [...byPerson.values()].map((person) =>
    person.scheduled === 1 ? person : { ...person, singleOutcome: null, singleTaskId: null },
  );
  people.sort((left, right) => {
    if (left.awaitingReview !== right.awaitingReview) {
      return right.awaitingReview - left.awaitingReview;
    }
    if (left.overdue !== right.overdue) return right.overdue - left.overdue;
    return left.fullName.localeCompare(right.fullName);
  });

  return {
    title: occurrences[0] ? String(occurrences[0].title) : 'Routine',
    people,
    failed: false,
  };
}

/**
 * What a routine has actually produced, counted rather than typed.
 *
 * Every figure here already exists in the occurrence records: how many were
 * scheduled, how many were done, how many were genuinely not needed, how many
 * are still outstanding. Nobody enters them, and nobody should - a number a
 * person types about their own work is a number nobody can rely on at year
 * end. Counting them instead is what makes the evidence free.
 */
export interface RoutineTally {
  templateId: string | null;
  title: string;
  scheduled: number;
  done: number;
  notRequired: number;
  /**
   * Past its date and not settled. Kept apart from `outstanding` because over
   * a year they are the same number and over this month they are not - one is
   * a failure, the other is simply work that has not come round yet.
   */
  overdue: number;
  outstanding: number;
  attachments: number;
  stepsCompleted: number;
}

export async function getRoutineTally(
  userId: string,
  sinceIso: string,
  untilIso: string | null = null,
): Promise<{ tallies: RoutineTally[]; total: RoutineTally | null; failed: boolean }> {
  const supabase = await createSupabaseServerClient();
  const since = sinceIso.slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);

  let scoped = supabase
    .from('routine_occurrence_outcomes')
    .select('task_id,title,routine_template_id,outcome,occurrence_date')
    .eq('primary_owner_id', userId)
    .gte('occurrence_date', since);
  // Without this, "last year" quietly included this one.
  if (untilIso) scoped = scoped.lte('occurrence_date', untilIso.slice(0, 10));

  const { data, error } = await scoped.limit(1000);

  if (error) {
    console.error(`[getRoutineTally] ${error.message}`);
    return { tallies: [], total: null, failed: true };
  }

  const rows = data ?? [];
  const taskIds = rows.map((row) => String(row.task_id));

  // Counted from the records, so "96 attachments" is the number of files that
  // exist rather than a claim about them.
  const [attachments, steps] = await Promise.all([
    taskIds.length
      ? supabase.from('attachments').select('task_id').in('task_id', taskIds).limit(2000)
      : Promise.resolve({ data: [] as Array<{ task_id: unknown }> }),
    taskIds.length
      ? supabase
          .from('task_checklist_items')
          .select('task_id')
          .in('task_id', taskIds)
          .eq('state', 'completed')
          .limit(4000)
      : Promise.resolve({ data: [] as Array<{ task_id: unknown }> }),
  ]);

  const countBy = (list: Array<{ task_id: unknown }> | null) => {
    const map = new Map<string, number>();
    for (const row of list ?? []) {
      const key = String(row.task_id);
      map.set(key, (map.get(key) ?? 0) + 1);
    }
    return map;
  };
  const attachmentsByTask = countBy(attachments.data);
  const stepsByTask = countBy(steps.data);

  const blank = (templateId: string | null, title: string): RoutineTally => ({
    templateId,
    title,
    scheduled: 0,
    done: 0,
    notRequired: 0,
    overdue: 0,
    outstanding: 0,
    attachments: 0,
    stepsCompleted: 0,
  });

  const byTemplate = new Map<string, RoutineTally>();
  const total = blank(null, 'All routines');

  for (const row of rows) {
    const key = row.routine_template_id ? String(row.routine_template_id) : 'unscheduled';
    const tally =
      byTemplate.get(key) ?? blank(key === 'unscheduled' ? null : key, String(row.title));
    const taskId = String(row.task_id);
    const files = attachmentsByTask.get(taskId) ?? 0;
    const stepsDone = stepsByTask.get(taskId) ?? 0;

    for (const target of [tally, total]) {
      target.scheduled += 1;
      target.attachments += files;
      target.stepsCompleted += stepsDone;
      if (row.outcome === 'done') target.done += 1;
      else if (row.outcome === 'not_required') target.notRequired += 1;
      else {
        target.outstanding += 1;
        const date = row.occurrence_date ? String(row.occurrence_date) : null;
        if (date && date < today) target.overdue += 1;
      }
    }
    byTemplate.set(key, tally);
  }

  return {
    tallies: [...byTemplate.values()].sort((left, right) => right.scheduled - left.scheduled),
    total: rows.length ? total : null,
    failed: false,
  };
}

/** One person's finished routine occurrences, both outcomes, newest first. */
export async function getRoutineOutcomes(
  userId: string,
  sinceIso: string,
  untilIso: string | null,
  /*
   * Which endings to include. The employee's own Completed view wants the two
   * settled ones; a manager reading somebody's history also wants what is
   * still open, because "what has Amer not done" is half the question.
   */
  outcomes: Array<RoutineOutcome['outcome']> = ['done', 'not_required'],
): Promise<{ outcomes: RoutineOutcome[]; failed: boolean }> {
  const supabase = await createSupabaseServerClient();
  const since = sinceIso.slice(0, 10);
  let query = supabase
    .from('routine_occurrence_outcomes')
    .select('*')
    .eq('primary_owner_id', userId)
    .in('outcome', outcomes)
    .gte('occurrence_date', since);
  if (untilIso) query = query.lte('occurrence_date', untilIso.slice(0, 10));

  const { data, error } = await query.order('occurrence_date', { ascending: false }).limit(400);

  if (error) {
    console.error(`[getRoutineOutcomes] ${error.message}`);
    return { outcomes: [], failed: true };
  }
  return { outcomes: (data ?? []).map(toRoutineOutcome), failed: false };
}

/**
 * What a manager has been asked to decide.
 *
 * Bounded by `focus.visible_user_ids` through the view's `security_invoker`,
 * so it lists only people this manager can already see. The decision itself is
 * checked again in the procedure; this is the queue, not the authority.
 */
export async function getRoutineExceptionQueue(
  managerId: string,
): Promise<{ pending: Array<RoutineOutcome & { ownerName: string }>; failed: boolean }> {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from('routine_occurrence_outcomes')
    .select('*')
    .eq('outcome', 'awaiting_decision')
    .neq('raised_by', managerId)
    .order('raised_at', { ascending: true })
    .limit(100);

  if (error) {
    console.error(`[getRoutineExceptionQueue] ${error.message}`);
    return { pending: [], failed: true };
  }
  const rows = data ?? [];
  const ownerIds = Array.from(new Set(rows.map((row) => String(row.primary_owner_id))));
  const names = new Map<string, string>();
  if (ownerIds.length) {
    const { data: people } = await supabase
      .from('team_directory')
      .select('id,full_name')
      .in('id', ownerIds);
    for (const person of people ?? []) {
      names.set(String(person.id), String(person.full_name));
    }
  }
  return {
    pending: rows.map((row) => ({
      ...toRoutineOutcome(row),
      ownerName: names.get(String(row.primary_owner_id)) ?? 'Team member',
    })),
    failed: false,
  };
}

export async function getRoutineOccurrences(
  userId: string,
  leadDays = 14,
): Promise<TaskOverview[]> {
  const supabase = await createSupabaseServerClient();

  const horizon = new Date(Date.now() + leadDays * 86_400_000).toISOString().slice(0, 10);
  const lookBack = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);

  const { data, error } = await supabase
    .from('task_overview')
    .select('*')
    .eq('work_class', 'routine_occurrence')
    .eq('primary_owner_id', userId)
    .gte('occurrence_date', lookBack)
    .lte('occurrence_date', horizon)
    .order('occurrence_date', { ascending: true })
    .limit(100);

  if (error) {
    console.error(`[getRoutineOccurrences] ${error.message}`);
    throw new Error('ROUTINES_UNAVAILABLE');
  }

  return (data ?? []).map(toTaskOverview);
}
