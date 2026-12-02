import 'server-only';

import { createSupabaseServerClient } from '@/lib/supabase/server';
import { readCapabilities } from '@/domain/reads';
import type { TaskOverview } from '@/domain/types';
import { toTaskOverview } from './shared';

export interface TaskDetailChecklistItem {
  id: string;
  action: string;
  assignedTo: string | null;
  assignedName: string | null;
  evidenceRule: 'not_required' | 'optional' | 'required';
  dueAt: string | null;
  dependsOnItemId: string | null;
  state: 'waiting' | 'ready' | 'completed';
  /**
   * Whether this viewer may tick or untick this particular step. Task-wide
   * contribute authority is not enough: a step is a claim about one named
   * person's work, so it belongs to them and to whoever assigned it. Mirrors
   * `focus.can_complete_checklist_item`, which is the authority.
   */
  canComplete: boolean;
  /** Why the step is parked, when it is. Two unrelated rules put it there. */
  waitingReason: string | null;
  completedByName: string | null;
  completedAt: string | null;
  completionNote: string | null;
}

export interface TaskDetailAttachment {
  id: string;
  checklistItemId: string | null;
  updateId: string | null;
  fileName: string;
  mimeType: string;
  byteSize: number;
  isEvidence: boolean;
  virusScanState: string;
  uploadedByName: string;
  createdAt: string;
}

export interface TaskDetailUpdate {
  id: string;
  authorName: string;
  body: string | null;
  isEvidenceOnly: boolean;
  createdAt: string;
  mentionNames: string[];
}

/** v184 — somebody asked for an update on the work or a step, and is waiting. */
export interface TaskDetailUpdateRequest {
  id: string;
  /** Null when the request is about the work itself. */
  checklistItemId: string | null;
  requestedById: string;
  requestedByName: string;
  requestedOfId: string;
  requestedOfName: string;
  /** Who can answer it now: the step's assignee, or the work's owner. */
  answererId: string | null;
  message: string | null;
  lastAskedAt: string;
  timesAsked: number;
}

/**
 * v184 — something this viewer may ask about, and who would be asked.
 *
 * Decided in SQL (`focus.update_request_targets`) and only read here, so the
 * drawer offers exactly what `request_task_update` accepts.
 */
export interface UpdateRequestTarget {
  /** Null for the work itself. */
  checklistItemId: string | null;
  requestedOfId: string;
  requestedOfName: string;
  /** Set while the viewer's last ask is under a day old: when they may ask again. */
  againAt: string | null;
}

export interface TaskDetailBarrier {
  id: string;
  description: string;
  supportNeeded: string;
  impact: string;
  /** v44 section 17 — shapes the manager's primary control, nothing more. */
  actionType: 'decision' | 'approval' | 'support' | 'escalation' | 'other';
  /** Who was asked. A barrier addressed to nobody reaches nobody. */
  actionRequiredFromName: string | null;
  /** Whether that person still owes an answer (v45 sections 37-38). */
  actionPending: boolean;
  /** Already on the meeting agenda, so the control says so (v46 section 46). */
  inMeetingQueue: boolean;
  /** When the discussion is booked, if it is (v47 sections 14, 35). */
  scheduledDiscussionAt: string | null;
  /** True when the signed-in viewer is the one being asked. */
  actionRequiredFromViewer: boolean;
  /** Replies. A reply is never a resolution (section 16). */
  responses: Array<{
    id: string;
    authorName: string;
    message: string;
    createdAt: string;
    kind: 'answer' | 'approved' | 'changes_requested';
  }>;
  addToMeetingQueue: boolean;
  status: 'open' | 'resolved';
  raisedByName: string;
  raisedAt: string;
  resolvedAt: string | null;
  resolutionNote: string | null;
}

export interface TaskDetailActivity {
  id: string;
  eventType: string;
  actorName: string;
  occurredAt: string;
  detail: Record<string, unknown>;
}

export interface TaskDetail {
  task: TaskOverview;
  /**
   * v329 - follow-through facts kept on the task row and not in task_overview:
   * how many times the date has moved later, and who asked for the work.
   * `departments` feeds the "Requested by" picker.
   */
  followThrough: {
    duePushCount: number;
    requesterDepartmentId: string | null;
    requesterDepartmentName: string | null;
    requesterName: string | null;
  };
  departments: Array<{ id: string; name: string }>;
  capabilities: {
    canView: boolean;
    canContribute: boolean;
    canEdit: boolean;
    canReview: boolean;
    /** Owner or their manager. Excludes contributors, who finish steps not results. */
    canComplete: boolean;
    /** The creator only. Deleting says the task should never have existed. */
    canDelete: boolean;
    /** v52 — a manager act, never the owner's own (section 3.4). */
    canReassign: boolean;
    canCancel: boolean;
  };
  /** v184 — requests for an update still waiting, oldest first. */
  updateRequests: TaskDetailUpdateRequest[];
  /** v184 — what this viewer may ask for an update on. */
  updateRequestTargets: UpdateRequestTarget[];
  checklist: TaskDetailChecklistItem[];
  updates: TaskDetailUpdate[];
  attachments: TaskDetailAttachment[];
  barriers: TaskDetailBarrier[];
  collaborators: Array<{ id: string; fullName: string; employeeId: string }>;
  participants: Array<{ id: string; fullName: string }>;
  relatedWork: Array<{ id: string; title: string; relation: string }>;
  /**
   * v52 — findings recorded on this routine occurrence.
   *
   * Read back so recording one is not write-only: an inspection that noted a
   * problem should show that it did, and link to the work it raised.
   */
  routineFindings: Array<{
    id: string;
    severity: 'minor' | 'significant' | 'immediate_risk';
    description: string;
    recordedByName: string;
    recordedAt: string;
    createdTaskId: string | null;
  }>;
  /**
   * Routine occurrences only.
   *
   * The evidence rule belongs to the schedule, decided once by whoever set the
   * routine up, so the person doing it never has to work out whether this one
   * needs a photo. `exception` is the latest "not required" record, which is
   * what turns the drawer from a form into an answer.
   */
  routine: {
    evidenceRequired: boolean;
    evidenceInstruction: string | null;
    exception: {
      id: string;
      reasonCode: 'no_applicable_work' | 'activity_cancelled' | 'other';
      reasonNote: string | null;
      state: 'pending' | 'accepted' | 'returned' | 'withdrawn';
      /** §15 — only the person who raised it may take it back. */
      raisedBy: string;
      raisedByName: string;
      raisedAt: string;
      decidedByName: string | null;
      decidedAt: string | null;
      decisionNote: string | null;
    } | null;
  } | null;
  activity: TaskDetailActivity[];
}

/**
 * Complete task-detail read model. Each table is queried as the signed-in user,
 * so RLS remains the authority. The second-stage name lookup is presentation
 * only; missing profile visibility falls back to a neutral label.
 */
export async function getTaskDetail(taskId: string, viewerId: string): Promise<TaskDetail | null> {
  const supabase = await createSupabaseServerClient();
  /*
   * v195 — two rounds of reads, not five.
   *
   * Opening a task waited on five rounds, each starting only once the last had
   * finished: the task and its records, then its people and history, then the
   * mentions in its updates, then the titles of related work, then everybody's
   * names. The second round never needed the first — the task id is all any of
   * it filters on — and the mentions can be found through the task they belong
   * to instead of a list of update ids read beforehand. What is left is one
   * round for everything keyed by the task, and one for the names and titles
   * those rows point at.
   *
   * The price is a few reads wasted when the id names no task the viewer may
   * see, which still returns null exactly as before.
   */
  const [
    taskResult,
    checklistResult,
    exceptionResult,
    barriersResult,
    updatesResult,
    attachmentsResult,
    barrierResponsesResult,
    findingsResult,
    meetingQueueResult,
    collaboratorsResult,
    relationsResult,
    activityResult,
    capabilityResult,
    updateRequestsResult,
    mentionsResult,
    departmentsResult,
  ] = await Promise.all([
    supabase.from('task_overview').select('*').eq('id', taskId).maybeSingle(),
    supabase.from('task_checklist_items').select('*').eq('task_id', taskId).order('position'),
    // Latest first: a returned occurrence can be raised again, and it is the
    // most recent statement that describes where it stands.
    supabase
      .from('routine_occurrence_exceptions')
      .select('*')
      .eq('task_id', taskId)
      .order('raised_at', { ascending: false })
      .limit(1),
    supabase.from('barriers').select('*').eq('task_id', taskId).order('raised_at', {
      ascending: false,
    }),
    supabase.from('task_updates').select('*').eq('task_id', taskId).order('created_at', {
      ascending: false,
    }),
    supabase.from('attachments').select('*').eq('task_id', taskId).order('created_at', {
      ascending: false,
    }),
    // Fetched with the barriers rather than on demand: a manager about to
    // reply needs to see what has already been said. This task's replies only:
    // it read every reply the viewer could see, on every task, and kept the
    // few that matched (v195).
    supabase
      .from('barrier_responses')
      .select('id, barrier_id, author_id, message, created_at, kind, barriers!inner(task_id)')
      .eq('barriers.task_id', taskId)
      .order('created_at', { ascending: true }),
    // Read with the barriers so the Add to Meeting Queue control knows its own
    // state on first paint, rather than offering an action already taken.
    supabase
      .from('routine_findings')
      .select('id, severity, description, recorded_by, recorded_at, created_task_id')
      .eq('occurrence_task_id', taskId)
      .order('recorded_at', { ascending: false }),
    supabase
      .from('meeting_queue_items')
      .select(
        'barrier_id, status, calendar_events!meeting_queue_items_scheduled_event_id_fkey(starts_at)',
      )
      // A barrier's queue item carries the barrier's task (v195: this read the
      // whole queue).
      .eq('task_id', taskId)
      .in('status', ['open', 'queued', 'scheduled']),
    supabase.from('task_collaborators').select('user_id').eq('task_id', taskId),
    supabase
      .from('task_relations')
      .select('task_id,related_task_id,relation')
      .or(`task_id.eq.${taskId},related_task_id.eq.${taskId}`),
    supabase
      .from('audit_events')
      .select('id,event_type,actor_id,occurred_at,detail')
      .eq('task_id', taskId)
      .order('occurred_at', { ascending: false })
      .limit(500),
    supabase.rpc('get_task_capabilities', { p_task_id: taskId }),
    supabase.rpc('get_task_update_requests', { p_task_id: taskId }),
    // Through the update each mention belongs to, so no list of update ids has
    // to be read first.
    supabase
      .from('task_update_mentions')
      .select('update_id,user_id,task_updates!inner(task_id)')
      .eq('task_updates.task_id', taskId),
    // v329 - the "Requested by" picker. The task's own follow-through facts
    // come with the overview (v330).
    supabase.from('departments').select('id, name, status').order('name'),
  ]);

  const queuedBarrierIds = new Set(
    (meetingQueueResult.data ?? [])
      .map((row) => (row.barrier_id ? String(row.barrier_id) : null))
      .filter((value): value is string => value !== null),
  );

  // A booked discussion changes what the banner should say, so it travels with
  // the barrier rather than being fetched again by whoever renders it.
  const scheduledDiscussionByBarrier = new Map<string, string>();
  for (const row of meetingQueueResult.data ?? []) {
    const event = row.calendar_events as { starts_at?: string } | null;
    if (row.barrier_id && event?.starts_at) {
      scheduledDiscussionByBarrier.set(String(row.barrier_id), String(event.starts_at));
    }
  }

  if (taskResult.error || !taskResult.data) return null;

  const updates = updatesResult.data ?? [];
  const updateRequestModel = (updateRequestsResult.data ?? {}) as {
    open?: Array<{
      id: string;
      checklist_item_id: string | null;
      requested_by: string;
      requested_of: string;
      answerer: string | null;
      message: string | null;
      last_asked_at: string;
      times_asked: number;
    }>;
    targets?: Array<{
      checklist_item_id: string | null;
      requested_of: string;
      again_at: string | null;
    }>;
  };
  if (updateRequestsResult.error) {
    console.error(`[getTaskDetail:update_requests] ${updateRequestsResult.error.message}`);
  }
  const updateRequestRows = updateRequestModel.open ?? [];
  const updateRequestTargetRows = updateRequestModel.targets ?? [];
  const mentions = mentionsResult.data ?? [];

  const relatedIds = Array.from(
    new Set(
      (relationsResult.data ?? []).map((row) =>
        row.task_id === taskId ? (row.related_task_id as string) : (row.task_id as string),
      ),
    ),
  );

  const personIds = new Set<string>([
    taskResult.data.primary_owner_id as string,
    ...(collaboratorsResult.data ?? []).map((row) => row.user_id as string),
    ...(checklistResult.data ?? []).flatMap(
      (row) => [row.assigned_to, row.completed_by].filter(Boolean) as string[],
    ),
    ...(barriersResult.data ?? []).flatMap(
      (row) =>
        [row.raised_by, row.resolved_by, row.action_required_from].filter(Boolean) as string[],
    ),
    ...(barrierResponsesResult.data ?? []).map((row) => row.author_id as string),
    ...updates.map((row) => row.author_id as string),
    ...mentions.map((row) => row.user_id as string),
    ...(attachmentsResult.data ?? []).map((row) => row.uploaded_by as string),
    ...(activityResult.data ?? []).map((row) => row.actor_id as string).filter(Boolean),
    ...updateRequestRows.flatMap((row) => [row.requested_by, row.requested_of]),
    ...updateRequestTargetRows.map((row) => row.requested_of),
  ]);
  const overview = toTaskOverview(taskResult.data as Record<string, unknown>);

  // The second round: names, related titles and the routine's evidence rule,
  // together, since none of them waits on another.
  const [{ data: people }, { data: relatedTasks }, { data: template }] = await Promise.all([
    personIds.size
      ? supabase
          .from('team_directory')
          .select('id,full_name,employee_id')
          .in('id', Array.from(personIds))
      : Promise.resolve({ data: [] }),
    relatedIds.length
      ? supabase.from('task_overview').select('id,title').in('id', relatedIds)
      : Promise.resolve({ data: [] }),
    overview.routineTemplateId
      ? supabase
          .from('routine_template_overview')
          .select('evidence_required,evidence_instruction')
          .eq('id', overview.routineTemplateId)
          .maybeSingle()
      : Promise.resolve({ data: null }),
  ]);
  const relatedById = new Map((relatedTasks ?? []).map((row) => [row.id as string, row]));
  const peopleById = new Map((people ?? []).map((row) => [row.id as string, row]));
  const personName = (id: unknown): string => {
    if (typeof id !== 'string') return 'Team member';
    const fullName = peopleById.get(id)?.full_name;
    return typeof fullName === 'string' && fullName ? fullName : 'Team member';
  };
  const mentionNames = new Map<string, string[]>();
  for (const mention of mentions) {
    const names = mentionNames.get(mention.update_id as string) ?? [];
    names.push(personName(mention.user_id));
    mentionNames.set(mention.update_id as string, names);
  }

  const collaboratorIds = (collaboratorsResult.data ?? []).map((row) => row.user_id as string);
  const participantIds = Array.from(
    new Set([
      taskResult.data.primary_owner_id as string,
      ...collaboratorIds,
      ...(checklistResult.data ?? [])
        .map((row) => row.assigned_to as string | null)
        .filter((id): id is string => Boolean(id)),
    ]),
  );
  /*
   * What this person may do with this task, insisted upon.
   *
   * `capabilityResult.data ?? {}` turned a failed read into a complete set of
   * `false` capabilities, which the drawer cannot tell from a refusal: the
   * footer's one primary action is chosen by them, so an owner looking at her
   * own Active work got a drawer with nothing in it that she could do, and
   * nothing anywhere recorded why. It cost a gate run at 16/17 on 8 November
   * 2026, where `evidence-upload-v135` found no `Complete work` button on
   * mobile while the same test passed on desktop in the same run and six of
   * six passed in isolation. The local stack was answering some reads with a
   * gateway 502 under load throughout that run.
   *
   * `requireAnswer` is the rule this repository already stated for Finding
   * Management in v197 — a read that SAYS no is no, a read that FAILS is a
   * different fact — applied where it was missing.
   */
  const rawCapabilities = await readCapabilities<Record<string, unknown>>({
    read: () => supabase.rpc('get_task_capabilities', { p_task_id: taskId }),
    source: 'getTaskDetail:capabilities',
    reference: 'TASK_CAPABILITIES_UNAVAILABLE',
    first: capabilityResult,
  });

  let routine: TaskDetail['routine'] = null;
  if (overview.routineTemplateId) {
    const raw = (exceptionResult.data ?? [])[0] as Record<string, unknown> | undefined;
    routine = {
      evidenceRequired: Boolean(template?.evidence_required),
      evidenceInstruction: template?.evidence_instruction
        ? String(template.evidence_instruction)
        : null,
      exception: raw
        ? {
            id: String(raw.id),
            reasonCode: raw.reason_code as 'no_applicable_work' | 'activity_cancelled' | 'other',
            reasonNote: raw.reason_note ? String(raw.reason_note) : null,
            state: raw.state as 'pending' | 'accepted' | 'returned' | 'withdrawn',
            raisedBy: String(raw.raised_by),
            raisedByName: personName(raw.raised_by),
            raisedAt: String(raw.raised_at),
            decidedByName: raw.decided_by ? personName(raw.decided_by) : null,
            decidedAt: raw.decided_at ? String(raw.decided_at) : null,
            decisionNote: raw.decision_note ? String(raw.decision_note) : null,
          }
        : null,
    };
  }

  const departmentRows = (departmentsResult.data ?? []) as Array<{
    id: string;
    name: string;
    status: string;
  }>;
  const requesterDepartmentId = overview.requesterDepartmentId;

  return {
    task: overview,
    followThrough: {
      duePushCount: overview.duePushCount,
      requesterDepartmentId,
      requesterDepartmentName: overview.requesterDepartmentName,
      requesterName: overview.requesterName,
    },
    // Active departments, and whichever one this work already names even if it
    // has since been retired, so the picker never silently clears it.
    departments: departmentRows
      .filter(
        (department) => department.status === 'active' || department.id === requesterDepartmentId,
      )
      .map((department) => ({ id: department.id, name: department.name })),
    capabilities: {
      canView: Boolean(rawCapabilities.can_view),
      canContribute: Boolean(rawCapabilities.can_contribute),
      canEdit: Boolean(rawCapabilities.can_edit),
      canReview: Boolean(rawCapabilities.can_review),
      canComplete: Boolean(rawCapabilities.can_complete),
      canDelete: Boolean(rawCapabilities.can_delete),
      canReassign: Boolean(rawCapabilities.can_reassign),
      canCancel: Boolean(rawCapabilities.can_cancel),
    },
    updateRequests: updateRequestRows.map((row) => ({
      id: row.id,
      checklistItemId: row.checklist_item_id,
      requestedById: row.requested_by,
      requestedByName: personName(row.requested_by),
      requestedOfId: row.requested_of,
      requestedOfName: personName(row.requested_of),
      answererId: row.answerer,
      message: row.message,
      lastAskedAt: row.last_asked_at,
      timesAsked: row.times_asked,
    })),
    updateRequestTargets: updateRequestTargetRows.map((row) => ({
      checklistItemId: row.checklist_item_id,
      requestedOfId: row.requested_of,
      requestedOfName: personName(row.requested_of),
      againAt: row.again_at,
    })),
    checklist: (checklistResult.data ?? []).map((row) => {
      const assignedTo = (row.assigned_to as string) ?? null;
      const state = row.state as TaskDetailChecklistItem['state'];
      /*
       * The branches are in the order `focus.recalculate_checklist_readiness`
       * applies them, so the sentence names the rule that actually parked the
       * step. A contributor told "an earlier step must finish first" when the
       * truth is "the owner has not started" goes looking for a prerequisite
       * that does not exist.
       */
      const waitingReason =
        state !== 'waiting'
          ? null
          : overview.status !== 'active' && assignedTo && assignedTo !== overview.primaryOwnerId
            ? `${personName(taskResult.data.primary_owner_id)} has not started this work yet. Your step opens when they activate it.`
            : row.depends_on_item_id
              ? 'An earlier step must be completed first.'
              : 'This step is not ready to be completed yet.';
      return {
        id: row.id as string,
        action: row.action as string,
        assignedTo,
        assignedName: assignedTo ? personName(assignedTo) : null,
        evidenceRule: row.evidence_rule as TaskDetailChecklistItem['evidenceRule'],
        dueAt: (row.due_at as string) ?? null,
        dependsOnItemId: (row.depends_on_item_id as string) ?? null,
        state,
        canComplete: assignedTo === viewerId || Boolean(rawCapabilities.can_edit),
        waitingReason,
        completedByName: row.completed_by ? personName(row.completed_by) : null,
        completedAt: (row.completed_at as string) ?? null,
        completionNote: (row.completion_note as string) ?? null,
      };
    }),
    updates: updates.map((row) => ({
      id: row.id as string,
      authorName: personName(row.author_id),
      body: (row.body as string) ?? null,
      isEvidenceOnly: Boolean(row.is_evidence_only),
      createdAt: row.created_at as string,
      mentionNames: mentionNames.get(row.id as string) ?? [],
    })),
    attachments: (attachmentsResult.data ?? []).map((row) => ({
      id: row.id as string,
      checklistItemId: (row.checklist_item_id as string) ?? null,
      updateId: (row.update_id as string) ?? null,
      fileName: row.file_name as string,
      mimeType: row.mime_type as string,
      byteSize: Number(row.byte_size),
      isEvidence: Boolean(row.is_evidence),
      virusScanState: row.virus_scan_state as string,
      uploadedByName: personName(row.uploaded_by),
      createdAt: row.created_at as string,
    })),
    barriers: (barriersResult.data ?? []).map((row) => ({
      id: row.id as string,
      description: row.description as string,
      supportNeeded: row.support_needed as string,
      impact: row.impact as string,
      actionType: (row.action_type as TaskDetailBarrier['actionType']) ?? 'support',
      actionRequiredFromName: row.action_required_from
        ? personName(row.action_required_from)
        : null,
      actionPending: Boolean(row.action_pending),
      inMeetingQueue: queuedBarrierIds.has(String(row.id)),
      scheduledDiscussionAt: scheduledDiscussionByBarrier.get(String(row.id)) ?? null,
      actionRequiredFromViewer: row.action_required_from === viewerId,
      responses: (barrierResponsesResult.data ?? [])
        .filter((response) => response.barrier_id === row.id)
        .map((response) => ({
          id: String(response.id),
          authorName: personName(response.author_id),
          message: String(response.message),
          createdAt: String(response.created_at),
          kind: (response.kind ?? 'answer') as TaskDetailBarrier['responses'][number]['kind'],
        })),
      addToMeetingQueue: Boolean(row.add_to_meeting_queue),
      status: row.status as TaskDetailBarrier['status'],
      raisedByName: personName(row.raised_by),
      raisedAt: row.raised_at as string,
      resolvedAt: (row.resolved_at as string) ?? null,
      resolutionNote: (row.resolution_note as string) ?? null,
    })),
    collaborators: collaboratorIds.map((id) => ({
      id,
      fullName: personName(id),
      employeeId: (peopleById.get(id)?.employee_id as string) ?? '',
    })),
    participants: participantIds.map((id) => ({ id, fullName: personName(id) })),
    relatedWork: (relationsResult.data ?? []).flatMap((row) => {
      const relatedId = row.task_id === taskId ? row.related_task_id : row.task_id;
      const related = relatedById.get(relatedId as string);
      if (!related) return [];
      return [
        {
          id: relatedId as string,
          title: related.title as string,
          relation: row.relation as string,
        },
      ];
    }),
    routineFindings: (findingsResult.data ?? []).map((row) => ({
      id: String(row.id),
      severity: row.severity as TaskDetail['routineFindings'][number]['severity'],
      description: String(row.description),
      recordedByName: personName(row.recorded_by),
      recordedAt: String(row.recorded_at),
      createdTaskId: row.created_task_id ? String(row.created_task_id) : null,
    })),
    routine,
    activity: (activityResult.data ?? []).map((row) => ({
      id: row.id as string,
      eventType: row.event_type as string,
      actorName: row.actor_id ? personName(row.actor_id) : 'System',
      occurredAt: row.occurred_at as string,
      detail: (row.detail as Record<string, unknown>) ?? {},
    })),
  };
}
