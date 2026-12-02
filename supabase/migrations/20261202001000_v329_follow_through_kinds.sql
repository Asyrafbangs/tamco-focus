-- ============================================================================
-- TAMCO Focus v329 — Follow-through: vocabulary
--
-- The audit events the v329 follow-through migration writes. An enum value
-- cannot be added and used in the same transaction, so they arrive first and
-- on their own (the pattern of v184 and v185).
--
--   work_logged           somebody recorded small work they had already done
--   work_log_removed      they took an entry back out
--   task_requester_set    who asked for a piece of work was recorded or changed
--
-- The notices v329 sends need no new vocabulary: `due_soon`, `work_overdue`
-- and `stale_work` are all in notification_kind already. `stale_work` has been
-- there since the first migration and was never written until now.
-- ============================================================================

alter type public.audit_event_type add value if not exists 'work_logged';
alter type public.audit_event_type add value if not exists 'work_log_removed';
alter type public.audit_event_type add value if not exists 'task_requester_set';
