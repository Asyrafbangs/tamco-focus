/**
 * Read helpers (v330: split by read model).
 *
 * Every query runs as the signed-in person through the request-scoped client,
 * so RLS decides what comes back. Nothing here filters by owner "for security" —
 * that would imply the database was not already doing it, and would drift.
 *
 * This file was one 6,000-line module of 63 reads. Each read model now lives in
 * its own file under `./queries/`, next to the helpers only it uses; this file
 * re-exports exactly what it exported before, so no caller changes.
 */
import 'server-only';

export {
  OPEN_TASK_STATUSES,
  getMyCompletedWork,
  getMyTasks,
  getTeamAvailableCount,
  getTeamAvailableWork,
  getWorkableTasks,
} from './queries/tasks';
export type { CompletedRecord, TeamAvailableGroup } from './queries/tasks';
export { getTaskDetail } from './queries/task-detail';
export type {
  TaskDetail,
  TaskDetailActivity,
  TaskDetailAttachment,
  TaskDetailBarrier,
  TaskDetailChecklistItem,
  TaskDetailUpdate,
  TaskDetailUpdateRequest,
  UpdateRequestTarget,
} from './queries/task-detail';
export {
  getRoutineExceptionQueue,
  getRoutineOccurrences,
  getRoutineOutcomes,
  getRoutineTally,
  getRoutineTeamStanding,
  getTeamRoutineCompliance,
  getTeamRoutineSummary,
} from './queries/routines';
export type {
  RoutineComplianceRow,
  RoutineOutcome,
  RoutinePersonStanding,
  RoutineTally,
  TeamRoutineRow,
} from './queries/routines';
export { getActionRequiredCount, getStepsIOwe, getUpdateRequestsForMe } from './queries/my-day';
export { getAssignedTaskIds, getPlanEvents, getSharedTaskIds, getUserNames } from './queries/plan';
export type { PlanEvent, PlanScope, TeamLoadRow } from './queries/plan';
export { getRoutineTemplates } from './queries/routine-templates';
export type { RoutineTemplateRow } from './queries/routine-templates';
export { getBinnedRoutines, getBinnedTaskCount, getBinnedTasks } from './queries/bin';
export type { BinnedRoutine, BinnedTask } from './queries/bin';
export {
  getCurrentFocus,
  getCurrentWeekStart,
  getTeamCurrentFocus,
  getTeamNextAgreedResult,
  getWeeklyCommitments,
} from './queries/week';
export type { CurrentFocusReference, WeeklyCommitment } from './queries/week';
export {
  getDirectReportCount,
  getMeetingQueue,
  getTeamDirectory,
  getTeamLoad,
  getVisiblePeopleCount,
  getVisibleTeamTasks,
} from './queries/team';
export type { MeetingQueueRow } from './queries/team';
export {
  getLatestTaskUpdates,
  getLatestTaskUpdatesComplete,
  listOpenTasksComplete,
} from './queries/updates';
export type { CompleteTaskRead, CompleteUpdateRead, LatestTaskUpdate } from './queries/updates';
export {
  getAttachmentLibrary,
  getAuditHistory,
  getCompletionRecords,
  getDisplaySettings,
  getSettingsData,
} from './queries/records';
export type {
  AttachmentLibraryItem,
  AuditHistoryItem,
  CompletionRecord,
  PersonalSettingsData,
  RecordFilters,
} from './queries/records';
export {
  findOrganisationPeople,
  getDirectoryData,
  getOrganisationBranch,
  getOrganisationIssues,
  getOrganisationOverview,
  getReportingHistory,
  getVisibilityData,
} from './queries/organisation';
export type {
  DirectoryData,
  DirectoryDepartment,
  DirectoryUser,
  OrganisationDepartment,
  OrganisationIssueDepartment,
  OrganisationIssuePerson,
  OrganisationIssues,
  OrganisationMatch,
  OrganisationOverview,
  OrganisationPerson,
  ReportingHistoryEntry,
  VisibilityData,
} from './queries/organisation';
export {
  getAssignablePeople,
  getOpenContributions,
  getSharedContributions,
  getStepsOthersOwe,
} from './queries/contributions';
export type { OpenContribution, SharedContribution } from './queries/contributions';
export { getMyAttention, getNotifications } from './queries/attention';
export type { AttentionRequest, NotificationEntry, TeamAttentionRow } from './queries/attention';
export {
  getTeamAttention,
  getTeamDeliveredWork,
  getTeamDeliveryCount,
  getTeamMemberDetail,
} from './queries/team-detail';
export type { TeamDeliveredGroup, TeamMemberDetail } from './queries/team-detail';
export { getMajorProjectProposalDetail, getMajorProjectProposals } from './queries/proposals';
export type {
  MajorProjectProposal,
  MajorProjectProposalDetail,
  WorkProposalStatus,
} from './queries/proposals';
export {
  getDepartmentOptions,
  getFollowThroughSummary,
  getWorkLog,
} from './queries/follow-through';
export type { FollowThroughRow, WorkLogEntry } from './queries/follow-through';
