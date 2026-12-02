import 'server-only';

import { createSupabaseServerClient } from '@/lib/supabase/server';
import type { TaskOverview } from '@/domain/types';

/**
 * How many people this viewer may see, other than themselves.
 *
 * My Team used to be gated on the manager role plus a direct-report count, so
 * an explicit visibility grant bought the recipient nothing: an administrator
 * could tick "Amer may view Izzah and Ajmal", the rule would take effect in
 * every RLS check, and Amer would still have no screen on which to look at
 * them. Granting sight of somebody and giving nowhere to see them is not a
 * setting, it is a dead end.
 *
 * `user_profiles` SELECT is bounded by `focus.can_view_user`, so this count is
 * the visibility rule itself rather than a second opinion about it — reporting
 * line, administrator scope and explicit grants all included, by construction.
 */
/** One of this week's priorities, as the screens read it. */
export interface WeeklyCommitment {
  id: string;
  employeeId: string;
  weekStart: string;
  rank: number;
  taskId: string;
  checklistItemId: string | null;
  expectedResult: string;
  targetDate: string | null;
  state: 'proposed' | 'agreed' | 'declined' | 'withdrawn' | 'superseded';
  /** Read from the referenced work, never stored. */
  outcome: 'due' | 'delivered' | 'missed' | 'closed';
  referenceTitle: string;
  taskTitle: string;
  isStep: boolean;
  /**
   * The state of the work being referenced, and who owns it.
   *
   * §9 — a weekly reference to Available or Shared work has to say so. Putting
   * something forward as this week's result does not start it and does not
   * make it yours, and a list that showed all three the same way would be
   * telling the employee they had four things running when they had two.
   */
  taskStatus: TaskOverview['status'];
  taskOwnerId: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  carriedFromId: string | null;
  openChangeCount: number;
}

function toWeeklyCommitment(row: Record<string, unknown>): WeeklyCommitment {
  return {
    id: String(row.id),
    employeeId: String(row.employee_id),
    weekStart: String(row.week_start),
    rank: Number(row.rank ?? 0),
    taskId: String(row.task_id),
    checklistItemId: row.checklist_item_id ? String(row.checklist_item_id) : null,
    expectedResult: String(row.expected_result),
    targetDate: row.target_date ? String(row.target_date) : null,
    state: row.state as WeeklyCommitment['state'],
    outcome: row.delivery_outcome as WeeklyCommitment['outcome'],
    referenceTitle: String(row.reference_title),
    taskTitle: String(row.task_title),
    isStep: Boolean(row.is_step),
    taskStatus: row.task_status as TaskOverview['status'],
    taskOwnerId: String(row.primary_owner_id ?? ''),
    decidedBy: row.decided_by ? String(row.decided_by) : null,
    decidedAt: row.decided_at ? String(row.decided_at) : null,
    decisionNote: row.decision_note ? String(row.decision_note) : null,
    carriedFromId: row.carried_from_id ? String(row.carried_from_id) : null,
    openChangeCount: Number(row.open_change_count ?? 0),
  };
}

/**
 * The Monday of the current week, in the organisation's calendar.
 *
 * Asked of the database rather than computed here, so the screen and the
 * procedures cannot disagree about which week "this week" is — the boundary
 * moves eight hours earlier than UTC, and a Monday morning proposal must not
 * land in the week before.
 */
export async function getCurrentWeekStart(): Promise<string> {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.rpc('current_week_start');
  if (error || !data) {
    console.error(`[getCurrentWeekStart] ${error?.message ?? 'no value'}`);
    // A wrong week is worse than none, so fall back to the local Monday rather
    // than to today.
    const now = new Date();
    const monday = new Date(now);
    monday.setUTCDate(now.getUTCDate() - ((now.getUTCDay() + 6) % 7));
    return monday.toISOString().slice(0, 10);
  }
  return String(data);
}

/** One person's priorities for a week, ranked, live states only. */
export async function getWeeklyCommitments(
  employeeId: string,
  weekStart: string,
): Promise<WeeklyCommitment[]> {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from('weekly_commitment_overview')
    .select('*')
    .eq('employee_id', employeeId)
    .eq('week_start', weekStart)
    .in('state', ['proposed', 'agreed'])
    .order('rank', { ascending: true })
    .limit(50);

  if (error) {
    console.error(`[getWeeklyCommitments] ${error.message}`);
    return [];
  }
  return (data ?? []).map((row) => toWeeklyCommitment(row as Record<string, unknown>));
}

/**
 * The next agreed result for each person on the roster.
 *
 * The manager's row asks a narrow question: of what this person has agreed for
 * this week, what is the highest-ranked thing still unfinished. Proposals are
 * excluded deliberately — section 8 forbids calling a proposal an agreement.
 */
export async function getTeamNextAgreedResult(
  userIds: readonly string[],
  weekStart: string,
): Promise<Map<string, WeeklyCommitment>> {
  const found = new Map<string, WeeklyCommitment>();
  if (userIds.length === 0) return found;

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from('weekly_commitment_overview')
    .select('*')
    .in('employee_id', [...userIds])
    .eq('week_start', weekStart)
    .eq('state', 'agreed')
    .order('rank', { ascending: true })
    .limit(500);

  if (error) {
    console.error(`[getTeamNextAgreedResult] ${error.message}`);
    return found;
  }

  for (const row of data ?? []) {
    const commitment = toWeeklyCommitment(row as Record<string, unknown>);
    // Ranked order, so the first unfinished one wins and later ones are skipped.
    if (commitment.outcome === 'delivered') continue;
    if (!found.has(commitment.employeeId)) found.set(commitment.employeeId, commitment);
  }
  return found;
}

/** What somebody says they are working on, and when they said it. */
export interface CurrentFocusReference {
  taskId: string;
  checklistItemId: string | null;
  /** The step when a step was chosen, otherwise the task. */
  title: string;
  taskTitle: string;
  isStep: boolean;
  selectedAt: string;
  confirmedAt: string;
}

/**
 * One person's explicit current focus, or null when they have not set one.
 *
 * Null is a real answer and the screens say so: "Not set" is the honest state
 * for somebody who has not chosen, and inventing a selection from recent
 * activity is exactly what v140 removed.
 */
export async function getCurrentFocus(userId: string): Promise<CurrentFocusReference | null> {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from('current_focus_overview')
    .select('task_id,checklist_item_id,focus_title,task_title,is_step,selected_at,confirmed_at')
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    console.error(`[getCurrentFocus] ${error.message}`);
    return null;
  }
  if (!data) return null;

  return {
    taskId: String(data.task_id),
    checklistItemId: data.checklist_item_id ? String(data.checklist_item_id) : null,
    title: String(data.focus_title),
    taskTitle: String(data.task_title),
    isStep: Boolean(data.is_step),
    selectedAt: String(data.selected_at),
    confirmedAt: String(data.confirmed_at),
  };
}

/**
 * The current focus of everybody the viewer may see, keyed by person.
 *
 * One read for the whole team rather than one per row: My Team renders a
 * column of these, and a query per person is how a list of ten people becomes
 * eleven round trips.
 */
export async function getTeamCurrentFocus(
  userIds: readonly string[],
): Promise<Map<string, CurrentFocusReference>> {
  const found = new Map<string, CurrentFocusReference>();
  if (userIds.length === 0) return found;

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from('current_focus_overview')
    .select(
      'user_id,task_id,checklist_item_id,focus_title,task_title,is_step,selected_at,confirmed_at',
    )
    .in('user_id', [...userIds]);

  if (error) {
    console.error(`[getTeamCurrentFocus] ${error.message}`);
    return found;
  }

  for (const row of data ?? []) {
    found.set(String(row.user_id), {
      taskId: String(row.task_id),
      checklistItemId: row.checklist_item_id ? String(row.checklist_item_id) : null,
      title: String(row.focus_title),
      taskTitle: String(row.task_title),
      isStep: Boolean(row.is_step),
      selectedAt: String(row.selected_at),
      confirmedAt: String(row.confirmed_at),
    });
  }
  return found;
}
