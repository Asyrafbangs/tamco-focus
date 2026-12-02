import 'server-only';

import { toWorkPurpose } from '@/domain/purpose';
import type { FocusBucket, TaskOverview } from '@/domain/types';

/**
 * v330 — the row mappers more than one read model uses. RLS still decides
 * every row; these only translate what comes back.
 */

/** PostgREST returns snake_case; the domain layer speaks camelCase. Mapping
 * happens once, here, rather than in every component. */
export function toTaskOverview(row: Record<string, unknown>): TaskOverview {
  return {
    id: row.id as string,
    title: row.title as string,
    description: (row.description as string) ?? null,

    status: row.status as TaskOverview['status'],
    workClass: row.work_class as TaskOverview['workClass'],
    focusBucket: (row.focus_bucket as FocusBucket) ?? null,
    origin: row.origin as TaskOverview['origin'],
    urgency: row.urgency as TaskOverview['urgency'],
    isMandatory: Boolean(row.is_mandatory),

    workPurpose: toWorkPurpose(row.work_purpose),
    progressPercent: Number(row.progress_percent ?? 0),

    reviewStatus: row.review_status as TaskOverview['reviewStatus'],
    reviewerId: (row.reviewer_id as string) ?? null,
    version: Number(row.version ?? 1),

    primaryOwnerId: row.primary_owner_id as string,
    ownerName: row.owner_name as string,
    ownerEmployeeId: row.owner_employee_id as string,

    assignedById: (row.assigned_by as string) ?? null,
    assignedByName: (row.assigned_by_name as string) ?? null,
    assignmentBatchId: (row.assignment_batch_id as string) ?? null,
    classificationRuleCode: (row.classification_rule_code as string) ?? null,
    classificationRuleText: (row.classification_rule_text as string) ?? null,

    routineTemplateId: (row.routine_template_id as string) ?? null,
    occurrenceDate: (row.occurrence_date as string) ?? null,

    createdAt: row.created_at as string,
    stateEnteredAt: row.state_entered_at as string,
    lastMeaningfulUpdateAt: row.last_meaningful_update_at as string,
    dueAt: (row.due_at as string) ?? null,
    dueIsDateOnly: Boolean(row.due_is_date_only),
    reviewAt: (row.review_at as string) ?? null,
    completedAt: (row.completed_at as string) ?? null,
    cancelledAt: (row.cancelled_at as string) ?? null,

    isOverdue: Boolean(row.is_overdue),
    isStale: Boolean(row.is_stale),

    // v330 - on task_overview since the follow-through columns joined it.
    duePushCount: Number(row.due_push_count ?? 0),
    requesterDepartmentId: (row.requester_department_id as string | null) ?? null,
    requesterDepartmentName: (row.requester_department_name as string | null) ?? null,
    requesterName: (row.requester_name as string | null) ?? null,

    openBarrierCount: Number(row.open_barrier_count ?? 0),
    checklistTotal: Number(row.checklist_total ?? 0),
    checklistCompleted: Number(row.checklist_completed ?? 0),
    checklistReady: Number(row.checklist_ready ?? 0),
    missingEvidenceCount: Number(row.missing_evidence_count ?? 0),
    // v155 — read defensively: until the migration reaches a database these
    // columns are absent, and the card says exactly what it said before.
    delegatedOpenCount: Number(row.delegated_open_count ?? 0),
    delegatedOverdueCount: Number(row.delegated_overdue_count ?? 0),
    nextDelegatedDueAt: row.next_delegated_due_at ? String(row.next_delegated_due_at) : null,
    // v159 — read defensively, like v155's.
    ownStepOverdueCount: Number(row.own_step_overdue_count ?? 0),
    nextOwnStepDueAt: row.next_own_step_due_at ? String(row.next_own_step_due_at) : null,
    completionEvidenceRule: (row.completion_evidence_rule ??
      'optional') as TaskOverview['completionEvidenceRule'],
    routineArea: row.routine_area ? String(row.routine_area) : null,
    routineCompletionOpensOn: row.routine_completion_opens_on
      ? String(row.routine_completion_opens_on)
      : null,
    completionEvidenceInstruction: row.completion_evidence_instruction
      ? String(row.completion_evidence_instruction)
      : null,
    evidenceCount: Number(row.evidence_count ?? 0),
    attachmentCount: Number(row.attachment_count ?? 0),
    collaboratorCount: Number(row.collaborator_count ?? 0),
  };
}

export type TeamAttentionTask = Pick<
  TaskOverview,
  | 'id'
  | 'title'
  | 'status'
  | 'workClass'
  | 'focusBucket'
  | 'isMandatory'
  | 'primaryOwnerId'
  | 'lastMeaningfulUpdateAt'
  | 'isOverdue'
  | 'isStale'
  | 'dueAt'
  | 'dueIsDateOnly'
>;

export function toTeamAttentionTask(row: Record<string, unknown>): TeamAttentionTask {
  return {
    id: String(row.id),
    title: String(row.title),
    status: row.status as TaskOverview['status'],
    workClass: row.work_class as TaskOverview['workClass'],
    focusBucket: (row.focus_bucket as FocusBucket | null) ?? null,
    isMandatory: Boolean(row.is_mandatory),
    primaryOwnerId: String(row.primary_owner_id),
    lastMeaningfulUpdateAt: String(row.last_meaningful_update_at),
    isOverdue: Boolean(row.is_overdue),
    isStale: Boolean(row.is_stale),
    dueAt: (row.due_at as string | null) ?? null,
    dueIsDateOnly: row.due_is_date_only !== false,
  };
}

type TeamMemberTask = TeamAttentionTask &
  Pick<
    TaskOverview,
    | 'progressPercent'
    | 'dueAt'
    | 'dueIsDateOnly'
    | 'version'
    | 'occurrenceDate'
    | 'checklistTotal'
    | 'checklistCompleted'
    | 'workPurpose'
    | 'routineArea'
  > & {
    /** Null where a row predates the column being populated. */
    stateEnteredAt: string | null;
  };

export function toTeamMemberTask(row: Record<string, unknown>): TeamMemberTask {
  return {
    ...toTeamAttentionTask(row),
    workPurpose: toWorkPurpose(row.work_purpose),
    routineArea: row.routine_area ? String(row.routine_area) : null,
    progressPercent: Number(row.progress_percent ?? 0),
    dueAt: row.due_at ? String(row.due_at) : null,
    dueIsDateOnly: Boolean(row.due_is_date_only),
    version: Number(row.version ?? 1),
    occurrenceDate: row.occurrence_date ? String(row.occurrence_date) : null,
    checklistTotal: Number(row.checklist_total ?? 0),
    checklistCompleted: Number(row.checklist_completed ?? 0),
    // How long it has been in its current state. Active work that has not
    // moved in a month is the signal a completion count cannot give.
    stateEnteredAt: row.state_entered_at ? String(row.state_entered_at) : null,
  };
}
