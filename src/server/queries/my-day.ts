import 'server-only';

import { createSupabaseServerClient } from '@/lib/supabase/server';
import type { OwedStep } from '@/domain/prioritisation';

/**
 * v160 — the steps this person owes, from the calendar's step rows (v159):
 * their own dated steps on their own work, and contributions on anybody's, up
 * to `horizonDays` ahead and including late ones. Read defensively: a failure
 * costs My Day these lines, not the page.
 */
export async function getStepsIOwe(userId: string, horizonDays: number): Promise<OwedStep[]> {
  const until = new Date(Date.now() + horizonDays * 86_400_000);
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from('plan_events')
    .select(
      'task_id,title,primary_owner_id,occurs_at,due_is_date_only,step_id,parent_title,parent_due_at,step_has_own_date',
    )
    .eq('event_kind', 'step')
    .eq('assignee_id', userId)
    .lte('occurs_at', until.toISOString())
    .order('occurs_at', { ascending: true })
    .limit(200);

  if (error) {
    console.error(`[getStepsIOwe] ${error.message}`);
    return [];
  }

  return (data ?? []).map((row) => ({
    stepId: String(row.step_id),
    taskId: String(row.task_id),
    title: String(row.title),
    parentTitle: row.parent_title ? String(row.parent_title) : '',
    dueAt: String(row.occurs_at),
    dueIsDateOnly: Boolean(row.due_is_date_only),
    ownWork: row.primary_owner_id === userId,
    stepHasOwnDate: row.step_has_own_date === true,
    parentDueAt: row.parent_due_at ? String(row.parent_due_at) : null,
  }));
}

/**
 * v184 — what somebody has asked this person for an update on: the work, by
 * id, and the steps, by id, so a Shared row can say so as well as My Work.
 *
 * Only requests still asked of them: one left open after the work or the step
 * moved to somebody else is not theirs to answer.
 */
export async function getUpdateRequestsForMe(
  userId: string,
): Promise<{ taskIds: Set<string>; stepIds: Set<string> }> {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from('task_update_requests')
    .select('task_id,checklist_item_id')
    .eq('requested_of', userId)
    .is('resolved_at', null);

  if (error) {
    console.error(`[getUpdateRequestsForMe] ${error.message}`);
    return { taskIds: new Set(), stepIds: new Set() };
  }
  return {
    taskIds: new Set((data ?? []).map((row) => row.task_id)),
    stepIds: new Set(
      (data ?? []).flatMap((row) => (row.checklist_item_id ? [row.checklist_item_id] : [])),
    ),
  };
}

/** Unread notifications that genuinely require action, for the red indicator. */
export async function getActionRequiredCount(userId: string): Promise<number> {
  const supabase = await createSupabaseServerClient();

  const { count, error } = await supabase
    .from('notifications')
    .select('id', { count: 'exact', head: true })
    .eq('recipient_id', userId)
    .eq('requires_action', true)
    .is('read_at', null);

  if (error) {
    console.error(`[getActionRequiredCount] ${error.message}`);
    return 0;
  }

  return count ?? 0;
}
