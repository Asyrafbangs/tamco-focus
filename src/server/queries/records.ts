import 'server-only';

import { createSupabaseServerClient } from '@/lib/supabase/server';
import type { TaskOverview } from '@/domain/types';
import { toTaskOverview } from './shared';

/** Manager-configurable values the interface needs in order to render. */
export async function getDisplaySettings(): Promise<{
  staleThresholdDays: number;
  upcomingWindowDays: number;
}> {
  const supabase = await createSupabaseServerClient();

  const { data } = await supabase
    .from('org_settings')
    .select('key, value')
    .in('key', ['focus.stale_update_threshold_days', 'day.upcoming_window_days']);

  const byKey = new Map((data ?? []).map((row) => [row.key as string, row.value]));

  return {
    staleThresholdDays: Number(byKey.get('focus.stale_update_threshold_days') ?? 7),
    // v187 — the attention window. Five days unless the organisation says otherwise.
    upcomingWindowDays: Number(byKey.get('day.upcoming_window_days') ?? 5),
  };
}

// ---------------------------------------------------------------------------
// Records and settings (sections 21, 22, and 31B)
// ---------------------------------------------------------------------------

export interface RecordFilters {
  query?: string;
  state?: 'all' | 'completed' | 'cancelled';
  review?: 'all' | 'pending' | 'accepted' | 'changes_requested' | 'not_required';
  ownerId?: string;
  workClass?: TaskOverview['workClass'] | 'all';
  attachment?: 'all' | 'with' | 'without';
  dateFrom?: string;
  dateTo?: string;
}

export interface CompletionRecord {
  task: TaskOverview;
  submittedAt: string | null;
  decidedAt: string | null;
  decision: 'accepted' | 'changes_requested' | null;
  decisionNote: string | null;
}

export async function getCompletionRecords(
  filters: RecordFilters = {},
): Promise<CompletionRecord[]> {
  const supabase = await createSupabaseServerClient();
  let taskQuery = supabase
    .from('task_overview')
    .select('*')
    .in('status', ['completed', 'cancelled'])
    .order('completed_at', { ascending: false, nullsFirst: false })
    .limit(500);

  if (filters.query?.trim()) taskQuery = taskQuery.ilike('title', `%${filters.query.trim()}%`);
  if (filters.state && filters.state !== 'all') taskQuery = taskQuery.eq('status', filters.state);
  if (filters.review && filters.review !== 'all')
    taskQuery = taskQuery.eq('review_status', filters.review);
  if (filters.ownerId) taskQuery = taskQuery.eq('primary_owner_id', filters.ownerId);
  if (filters.workClass && filters.workClass !== 'all')
    taskQuery = taskQuery.eq('work_class', filters.workClass);
  if (filters.attachment === 'with') taskQuery = taskQuery.gt('attachment_count', 0);
  if (filters.attachment === 'without') taskQuery = taskQuery.eq('attachment_count', 0);

  const { data: taskRows, error: taskError } = await taskQuery;
  if (taskError) {
    console.error(`[getCompletionRecords] ${taskError.message}`);
    throw new Error('RECORDS_UNAVAILABLE');
  }

  const from = filters.dateFrom ? new Date(`${filters.dateFrom}T00:00:00`).getTime() : null;
  const to = filters.dateTo ? new Date(`${filters.dateTo}T23:59:59.999`).getTime() : null;
  const tasks = (taskRows ?? []).map(toTaskOverview).filter((task) => {
    if (from === null && to === null) return true;
    const closedAt = task.completedAt ?? task.cancelledAt;
    if (!closedAt) return false;
    const instant = new Date(closedAt).getTime();
    return (from === null || instant >= from) && (to === null || instant <= to);
  });
  const ids = tasks.map((task) => task.id);
  if (ids.length === 0) return [];

  const { data: reviews, error: reviewError } = await supabase
    .from('completion_reviews')
    .select('task_id,submitted_at,decided_at,decision,decision_note')
    .in('task_id', ids)
    .order('submitted_at', { ascending: false });
  if (reviewError) console.error(`[getCompletionRecords:reviews] ${reviewError.message}`);

  const byTask = new Map((reviews ?? []).map((row) => [row.task_id as string, row]));
  return tasks.map((task) => {
    const review = byTask.get(task.id);
    return {
      task,
      submittedAt: (review?.submitted_at as string) ?? null,
      decidedAt: (review?.decided_at as string) ?? null,
      decision: (review?.decision as CompletionRecord['decision']) ?? null,
      decisionNote: (review?.decision_note as string) ?? null,
    };
  });
}

export interface AttachmentLibraryItem {
  id: string;
  taskId: string;
  taskTitle: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
  isEvidence: boolean;
  uploadedByName: string;
  createdAt: string;
  viewCount: number;
}

export async function getAttachmentLibrary(query = ''): Promise<AttachmentLibraryItem[]> {
  const supabase = await createSupabaseServerClient();
  let attachmentQuery = supabase
    .from('attachments')
    .select('id,task_id,file_name,mime_type,byte_size,is_evidence,uploaded_by,created_at')
    .order('created_at', { ascending: false })
    .limit(500);
  if (query.trim()) attachmentQuery = attachmentQuery.ilike('file_name', `%${query.trim()}%`);

  const { data: attachments, error } = await attachmentQuery;
  if (error) {
    console.error(`[getAttachmentLibrary] ${error.message}`);
    throw new Error('ATTACHMENTS_UNAVAILABLE');
  }
  if (!attachments?.length) return [];

  const taskIds = [...new Set(attachments.map((row) => row.task_id as string))];
  const userIds = [...new Set(attachments.map((row) => row.uploaded_by as string))];
  const attachmentIds = attachments.map((row) => row.id as string);
  const [tasksResult, usersResult, viewsResult] = await Promise.all([
    supabase.from('task_overview').select('id,title').in('id', taskIds),
    supabase.from('team_directory').select('id,full_name').in('id', userIds),
    supabase.from('attachment_views').select('attachment_id').in('attachment_id', attachmentIds),
  ]);

  const taskNames = new Map((tasksResult.data ?? []).map((row) => [row.id, row.title]));
  const userNames = new Map((usersResult.data ?? []).map((row) => [row.id, row.full_name]));
  const viewCounts = new Map<string, number>();
  for (const row of viewsResult.data ?? []) {
    const id = row.attachment_id as string;
    viewCounts.set(id, (viewCounts.get(id) ?? 0) + 1);
  }

  return attachments.map((row) => ({
    id: row.id as string,
    taskId: row.task_id as string,
    taskTitle: (taskNames.get(row.task_id as string) as string) ?? 'Authorised work item',
    fileName: row.file_name as string,
    mimeType: row.mime_type as string,
    byteSize: Number(row.byte_size),
    isEvidence: Boolean(row.is_evidence),
    uploadedByName: (userNames.get(row.uploaded_by as string) as string) ?? 'Team member',
    createdAt: row.created_at as string,
    viewCount: viewCounts.get(row.id as string) ?? 0,
  }));
}

export interface AuditHistoryItem {
  id: string;
  eventType: string;
  occurredAt: string;
  actorName: string;
  taskId: string | null;
  taskTitle: string | null;
  previousStatus: string | null;
  newStatus: string | null;
  detail: Record<string, unknown>;
  isReversal: boolean;
}

export async function getAuditHistory(query = ''): Promise<AuditHistoryItem[]> {
  const supabase = await createSupabaseServerClient();
  const { data: events, error } = await supabase
    .from('audit_events')
    .select(
      'id,event_type,occurred_at,actor_id,task_id,previous_status,new_status,detail,reversal_of_event_id',
    )
    .order('occurred_at', { ascending: false })
    .limit(500);
  if (error) {
    console.error(`[getAuditHistory] ${error.message}`);
    throw new Error('AUDIT_UNAVAILABLE');
  }

  const actorIds = [
    ...new Set((events ?? []).flatMap((row) => (row.actor_id ? [row.actor_id] : []))),
  ];
  const taskIds = [...new Set((events ?? []).flatMap((row) => (row.task_id ? [row.task_id] : [])))];
  const [usersResult, tasksResult] = await Promise.all([
    actorIds.length
      ? supabase.from('team_directory').select('id,full_name').in('id', actorIds)
      : Promise.resolve({ data: [] }),
    taskIds.length
      ? supabase.from('task_overview').select('id,title').in('id', taskIds)
      : Promise.resolve({ data: [] }),
  ]);
  const names = new Map((usersResult.data ?? []).map((row) => [row.id, row.full_name]));
  const titles = new Map((tasksResult.data ?? []).map((row) => [row.id, row.title]));
  const needle = query.trim().toLowerCase();

  return (events ?? [])
    .map((row) => ({
      id: row.id as string,
      eventType: row.event_type as string,
      occurredAt: row.occurred_at as string,
      actorName: row.actor_id
        ? ((names.get(row.actor_id as string) as string) ?? 'Authorised user')
        : 'System',
      taskId: (row.task_id as string) ?? null,
      taskTitle: row.task_id ? ((titles.get(row.task_id as string) as string) ?? null) : null,
      previousStatus: (row.previous_status as string) ?? null,
      newStatus: (row.new_status as string) ?? null,
      detail: (row.detail as Record<string, unknown>) ?? {},
      isReversal: Boolean(row.reversal_of_event_id),
    }))
    .filter(
      (row) =>
        !needle ||
        row.eventType.toLowerCase().includes(needle) ||
        row.actorName.toLowerCase().includes(needle) ||
        row.taskTitle?.toLowerCase().includes(needle),
    );
}

export interface PersonalSettingsData {
  alerts: {
    barrierInvolvingMe: boolean;
    assignmentChanges: boolean;
    collaborationHandoff: boolean;
    dueTodayAndDeadlines: boolean;
    routineUpcoming: boolean;
  };
  organisation: Array<{
    key: string;
    value: unknown;
    description: string;
    managerEditable: boolean;
  }>;
  recentDeliveries: Array<{
    id: string;
    type: 'Weekly summary' | 'Notification';
    subject: string;
    status: string;
    queuedAt: string;
    sentAt: string | null;
    lastError: string | null;
  }>;
}

export async function getSettingsData(userId: string): Promise<PersonalSettingsData> {
  const supabase = await createSupabaseServerClient();
  const [alertsResult, orgResult, weeklyDeliveriesResult, notificationDeliveriesResult] =
    await Promise.all([
      supabase.from('user_alert_preferences').select('*').eq('user_id', userId).maybeSingle(),
      supabase.from('org_settings').select('key,value,description,manager_editable').order('key'),
      supabase
        .from('email_deliveries')
        .select('id,subject,status,queued_at,sent_at,last_error')
        .eq('recipient_id', userId)
        .order('queued_at', { ascending: false })
        .limit(8),
      supabase
        .from('notification_email_deliveries')
        .select('id,subject,status,queued_at,sent_at,last_error')
        .eq('recipient_id', userId)
        .order('queued_at', { ascending: false })
        .limit(8),
    ]);
  const alerts = alertsResult.data;
  return {
    alerts: {
      barrierInvolvingMe: alerts?.barrier_involving_me ?? true,
      assignmentChanges: alerts?.assignment_changes ?? true,
      collaborationHandoff: alerts?.collaboration_handoff ?? true,
      dueTodayAndDeadlines: alerts?.due_today_and_deadlines ?? true,
      routineUpcoming: alerts?.routine_upcoming ?? true,
    },
    organisation: (orgResult.data ?? []).map((row) => ({
      key: row.key as string,
      value: row.value,
      description: row.description as string,
      managerEditable: Boolean(row.manager_editable),
    })),
    recentDeliveries: [
      ...(weeklyDeliveriesResult.data ?? []).map((row) => ({
        id: row.id as string,
        type: 'Weekly summary' as const,
        subject: row.subject as string,
        status: row.status as string,
        queuedAt: row.queued_at as string,
        sentAt: (row.sent_at as string) ?? null,
        lastError: (row.last_error as string) ?? null,
      })),
      ...(notificationDeliveriesResult.data ?? []).map((row) => ({
        id: row.id as string,
        type: 'Notification' as const,
        subject: (row.subject as string | null) ?? 'Notification email queued',
        status: row.status as string,
        queuedAt: row.queued_at as string,
        sentAt: (row.sent_at as string) ?? null,
        lastError: (row.last_error as string) ?? null,
      })),
    ]
      .sort((left, right) => right.queuedAt.localeCompare(left.queuedAt))
      .slice(0, 8),
  };
}
