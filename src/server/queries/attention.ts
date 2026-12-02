import 'server-only';

import { createSupabaseServerClient } from '@/lib/supabase/server';
import { notificationHref } from '@/domain/notification-link';
import {
  attentionPriority,
  resolveAttentionAction,
  type AttentionCtaType,
  type AttentionKind,
  type AttentionSourceType,
} from '@/domain/attention';

/** One entry in the notification bell (v42 sections M, N, P). */
export interface NotificationEntry {
  id: string;
  kind: string;
  title: string;
  body: string;
  requiresAction: boolean;
  readAt: string | null;
  createdAt: string;
  /** Where clicking goes. Resolved from the entity pair, RLS-checked on open. */
  href: string;
}

/**
 * Notifications for the bell.
 *
 * Returns unread actionable items first, then recent read ones for context.
 * The count shown on the bell is deliberately narrower than this list — see
 * `getActionRequiredCount`, which counts only unread AND actionable, so the
 * badge means "things waiting on me" rather than "things that happened".
 */
export async function getNotifications(userId: string): Promise<NotificationEntry[]> {
  const supabase = await createSupabaseServerClient();

  const { data, error } = await supabase
    .from('notifications')
    .select(
      'id, kind, title, body, requires_action, read_at, created_at, task_id, goal_id, entity_type, entity_id',
    )
    .eq('recipient_id', userId)
    .order('read_at', { ascending: true, nullsFirst: true })
    .order('created_at', { ascending: false })
    .limit(20);

  if (error) {
    console.error(`[getNotifications] ${error.message}`);
    return [];
  }

  return (data ?? []).map((row) => ({
    id: String(row.id),
    kind: String(row.kind),
    title: String(row.title),
    body: String(row.body),
    requiresAction: Boolean(row.requires_action),
    readAt: (row.read_at as string) ?? null,
    createdAt: String(row.created_at),
    href: notificationHref(row),
  }));
}

/**
 * One person's row in My Team (v44 sections 19, 20, 30, 33, 34).
 *
 * Every field answers one of the three questions a manager actually has: what
 * is this person working on, where do they need me, and what changed.
 *
 * `attention` is null when nothing genuinely needs the manager. That is the
 * point of the exception model — a row that says "nothing needs you" is more
 * useful than an invented reason, and section 19 is explicit that anything
 * appearing as actionable must be able to say why, what to do, and where.
 */
export interface TeamAttentionRow {
  userId: string;
  fullName: string;
  activeCount: number;
  /** Overdue items of every kind, so an exception can be stated before a volume. */
  overdueCount: number;
  /**
   * What is waiting to be picked up, on the row rather than behind a view.
   *
   * "Who may be overloaded" cannot be answered from Active alone: somebody
   * with two Active items and eleven waiting is carrying more than somebody
   * with four and none. This lived only in the Available view, which replaces
   * the people list — so reading it meant leaving the person you were reading.
   */
  availableCount: number;
  /**
   * The highest-ranked agreed result still unfinished this week, or null.
   *
   * Agreed only. Section 8: if no agreement exists say so, and never dress a
   * proposal up as one.
   */
  nextAgreedResult: {
    id: string;
    taskId: string;
    expectedResult: string;
    targetDate: string | null;
    outcome: 'due' | 'delivered' | 'missed' | 'closed';
  } | null;
  routineDueCount: number;
  /**
   * The work this person says they are on, or null when they have not said.
   *
   * It used to be the Active item with the most recent
   * `last_meaningful_update_at` — a defensible guess, and still a guess:
   * opening a task to read it, or an automated touch, could make something
   * look chosen. v140 §8 makes it a statement, so null now means "Not set"
   * rather than "we could not work it out".
   */
  workingOn: {
    taskId: string;
    checklistItemId: string | null;
    title: string;
    /** The task around the step, when a step was chosen. */
    taskTitle: string;
    isStep: boolean;
    selectedAt: string;
    confirmedAt: string;
  } | null;
  /** The rest of their Active work, so the one title above does not imply it is all. */
  otherActiveCount: number;
  /**
   * v157 - steps this person owes on work somebody else owns, and how many of
   * those are past their date. Their own list cannot show them, because the
   * work belongs to its owner; without these a person carrying three
   * colleagues' steps read, from here, as carrying nothing more.
   */
  sharedStepCount: number;
  sharedStepOverdueCount: number;
  /**
   * v189 — what falls due inside the attention window and is not yet late:
   * their own open work and the steps they owe on anybody else's.
   */
  dueSoonCount: number;
  attention: {
    /**
     * The state, in three words: "Decision needed", "Overdue routine".
     * v46 §23 — a generic "Needs you" makes every row look the same, so a
     * manager has to read all of them to find the one that is theirs.
     */
    headline: string;
    sourceType: AttentionSourceType;
    sourceId: string;
    ctaType: AttentionCtaType;
    reasonCode: string;
    taskId: string | null;
    actionType: string | null;
    /** v49 §55-57 — "Needs you" versus "worth knowing". */
    kind: AttentionKind;
    /** Why this is here, in words a manager can act on. */
    reason: string;
    /** What the manager is being asked to do. */
    requiredAction: string;
    /** Where to do it — the exact record, never a landing page. */
    href: string;
    severity: 'critical' | 'attention';
  } | null;
  latestUpdate: { summary: string; at: string } | null;
}

/**
 * Ranking from section 32. Lower sorts first.
 *
 * Deliberately reuses the conditions the product already treats as
 * exceptional rather than inventing a second severity system.
 */
/**
 * v46 sections 12-17, 22-25 — one derivation of "somebody needs me to act".
 *
 * Notifications, My Day and My Team all ask the same question and must answer
 * it identically, so it is answered once. Three copies of this predicate would
 * become three different definitions of "still waiting on you" — and the one a
 * person trusts is whichever they happened to look at.
 *
 * Deliberately derived, never stored (section 8). A `needs_attention` table
 * would be a second record of a fact the barrier already holds, and the two
 * would disagree the first time a write half-succeeded.
 */
/**
 * v48 §20 — semantic fields, never a pre-joined display string.
 *
 * This used to carry `reason: "Decision — <the entire request>"`, which the
 * card then used as its heading. A barrier request is free prose, so the
 * heading was however long somebody's sentence happened to be, and the layout
 * was only ever as good as the shortest test fixture. Sending the parts
 * separately lets the card decide what is a label, what is a heading and what
 * is a preview — and lets the detail view show the whole thing.
 */
export interface AttentionRequest {
  sourceType: AttentionSourceType;
  sourceId: string;
  ctaType: AttentionCtaType;
  kind: AttentionKind;
  /** Why this exists, in a code the ranking and the wording both read. */
  reasonCode: string;
  /** Null when the request was raised against a Goal rather than a Task (v53 §21). */
  taskId: string | null;
  /** The Goal a Goal request belongs to; null for Task requests. */
  goalId: string | null;
  /** The stable heading. Predictable in a way a free-text request never is. */
  taskTitle: string;
  requestedActionType: string;
  /** The full original text. The card previews it; nothing truncates it here. */
  requestedAction: string;
  requestedByName: string;
  headline: string;
  requiredAction: string;
  href: string;
  createdAt: string;
  /** Booked for discussion, if it is (v47 sections 30-31). */
  scheduledAt: string | null;
  isOverdue: boolean;
}
/**
 * Everything currently waiting on this person (sections 9, 19).
 *
 * The condition is exactly "the barrier is open, this person was asked, and
 * they have not answered yet". Reading the notification is not answering it
 * (section 18), so `read_at` is deliberately absent from this query.
 */
export async function getMyAttention(userId: string): Promise<AttentionRequest[]> {
  const supabase = await createSupabaseServerClient();

  /*
   * v53 §21 — one request engine, read through one projection.
   *
   * A request now hangs off a Task *or* a Goal, and this used to read the table
   * directly and then look the titles up by `task_id`. A Goal request has none,
   * so a single one of them put the literal string "null" into the `in(...)`
   * list, Postgres rejected the whole lookup as an invalid uuid, and every card
   * on the screen — Task requests included — silently fell back to the heading
   * "Work". The same null then produced a CTA pointing at `/work?task=null`.
   *
   * The view resolves the subject and the requester in one read, so there is no
   * second query to poison and no id to stringify.
   */
  const { data, error } = await supabase
    .from('action_requests_overview')
    .select(
      'id, source_type, task_id, goal_id, source_title, support_needed, action_type, raised_at, raised_by_name',
    )
    .eq('status', 'open')
    // v47 §30 — a booked discussion does NOT remove the row. The answer is
    // still owed; only its urgency changes. Filtering on a scheduled meeting
    // here would let a date in the diary quietly discharge an obligation.
    .eq('action_pending', true)
    // v53 §2, §5 — a cancelled parent stops asking. The record is kept; only
    // its claim on somebody's attention ends.
    .eq('source_active', true)
    .eq('action_required_from', userId)
    .order('raised_at', { ascending: false })
    .limit(50);

  if (error) {
    console.error(`[getMyAttention] ${error.message}`);
    return [];
  }

  const rows = data ?? [];
  if (rows.length === 0) return [];

  const scheduledResult = await supabase
    .from('meeting_queue_items')
    .select('barrier_id, calendar_events!meeting_queue_items_scheduled_event_id_fkey(starts_at)')
    .eq('status', 'scheduled')
    .in('barrier_id', [...new Set(rows.map((row) => String(row.id)))]);

  const scheduledByBarrier = new Map<string, string>();
  for (const row of scheduledResult.data ?? []) {
    const event = row.calendar_events as { starts_at?: string } | null;
    if (row.barrier_id && event?.starts_at) {
      scheduledByBarrier.set(String(row.barrier_id), String(event.starts_at));
    }
  }

  const items: AttentionRequest[] = rows.flatMap((row) => {
    const actionType = String(row.action_type ?? 'support');
    const scheduledAt = scheduledByBarrier.get(String(row.id)) ?? null;
    const isGoalRequest = row.source_type === 'goal' && Boolean(row.goal_id);

    /*
     * A Goal request keeps its own identity — two can be open on one Goal — and
     * names the Goal it opens separately. Its reason is what the Goal side of
     * the product calls it, so My Day, My Team and the Goal drawer agree.
     */
    const target = isGoalRequest
      ? {
          sourceType: 'goal' as const,
          sourceId: String(row.id),
          ctaType: 'review_goal' as const,
          reasonCode: 'goal_support_requested',
          taskId: null,
          goalId: String(row.goal_id),
          actionType,
        }
      : {
          sourceType: 'barrier' as const,
          sourceId: String(row.id),
          ctaType: 'barrier_action' as const,
          // The barrier's own request type is the reason; nothing is inferred.
          reasonCode:
            actionType === 'decision'
              ? 'decision_required'
              : actionType === 'approval'
                ? 'approval_required'
                : actionType === 'escalation'
                  ? 'escalation_required'
                  : 'support_required',
          taskId: row.task_id ? String(row.task_id) : null,
          goalId: null,
          actionType,
        };

    // A request whose subject the viewer cannot resolve has no honest
    // destination, so it is not drawn as a control that leads nowhere.
    if (!target.taskId && !target.goalId) return [];

    const action = resolveAttentionAction(target);
    if (!action) return [];

    return [
      {
        ...target,
        kind: 'action_required' as const,
        taskTitle: String(row.source_title ?? 'Work request'),
        requestedActionType: actionType,
        requestedAction: String(row.support_needed),
        requestedByName: String(row.raised_by_name ?? 'Team member'),
        headline: action.badge,
        requiredAction: action.label,
        href: action.href,
        createdAt: String(row.raised_at),
        scheduledAt,
        isOverdue: false,
      },
    ];
  });

  // §7-8 — ordered once, here. A surface that re-sorted would be a second
  // definition of "most important", and the two would disagree.
  const now = new Date();
  return items.sort((left, right) => attentionPriority(left, now) - attentionPriority(right, now));
}

export const ATTENTION_RANK = {
  urgent: 0,
  barrier: 1,
  goal: 2,
  overdue: 3,
  routine: 4,
  stale: 5,
} as const;
