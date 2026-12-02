-- ============================================================================
-- TAMCO Focus v330 — Shared foundations
--
-- From the architecture audit of 3 December 2026. v329 added three reminder
-- procedures and found the same three things written out by hand in each of
-- them, and in the procedures before them:
--
--   1. Working days. v329 counted Monday to Friday. Finding Management already
--      keeps the organisation's working calendar, public holidays included
--      (v201), so a task reminder could fall on a holiday that a finding
--      reminder correctly skips. `focus.is_working_day` now asks that one
--      calendar, and `focus.working_days_between` counts with it.
--   2. "Tell this person about these pieces of work." Each procedure grouped
--      work by recipient, wrote "N pieces of work …", listed the first three
--      with "; and N more.", and linked the notice to the work only when there
--      was one piece. `focus.notify_about_work` is that, once.
--   3. The alert switch. Each joined user_alert_preferences itself; they now
--      ask `focus.alert_is_on` (v186), the one reading of My Alerts.
--
-- The three v329 reminder procedures are replaced to use all three; what they
-- send, to whom and when is unchanged except that a configured holiday is
-- now not a working day.
--
-- And the task read model: v329's follow-through columns join `task_overview`,
-- appended so that no existing column moves, so the drawer and the lists read
-- them where they read everything else.
-- ============================================================================


-- ===========================================================================
-- 1. One working calendar
-- ===========================================================================

-- The organisation's calendar: an exception for the day when one is recorded,
-- otherwise its working weekdays. Monday to Friday when no calendar exists,
-- so a fresh database behaves as v329 did.
create or replace function focus.is_working_day(p_day date)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with organisation as (
    select id from public.organizations order by created_at limit 1
  )
  select coalesce(
    (select exception.is_working_day
       from public.esh_working_calendar_exceptions exception, organisation
      where exception.organization_id = organisation.id
        and exception.calendar_date = p_day),
    (select extract(isodow from p_day)::smallint = any (calendar.working_weekdays)
       from public.esh_working_calendars calendar, organisation
      where calendar.organization_id = organisation.id),
    extract(isodow from p_day) < 6);
$$;

comment on function focus.is_working_day(date) is
  'v330 - the organisation working calendar (esh_working_calendars and its exceptions), shared by tasks and Finding Management. Monday to Friday when no calendar is recorded.';

-- Working days after `p_from`, up to and including `p_to`.
create or replace function focus.working_days_between(p_from date, p_to date)
returns integer
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select count(*)::integer
    from generate_series(p_from + 1, p_to, interval '1 day') as day
   where focus.is_working_day(day::date);
$$;

revoke all on function focus.is_working_day(date) from public, anon;
grant execute on function focus.is_working_day(date) to authenticated, service_role;
revoke all on function focus.working_days_between(date, date) from public, anon;
grant execute on function focus.working_days_between(date, date) to authenticated, service_role;


-- ===========================================================================
-- 2. One way to tell somebody about several pieces of work
-- ===========================================================================

-- One notice to one person about one or more pieces of work.
--
--   p_title_one / p_title_many   "Due today" / "%s pieces of work due today";
--                                p_title_many has one %s for the count
--   p_lines                      one phrase per piece of work, already worded
--   p_tail                       the sentence after the list, or null
--
-- The first three lines are listed, then "and N more". One piece of work
-- links the notice to it; several link to nothing, so the notice opens My Day,
-- which lists them. Returns the notification id.
create or replace function focus.notify_about_work(
  p_recipient uuid,
  p_kind public.notification_kind,
  p_requires_action boolean,
  p_title_one text,
  p_title_many text,
  p_lines text[],
  p_task_ids uuid[],
  p_tail text default null
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  n integer := coalesce(cardinality(p_task_ids), 0);
  body text;
  notice_id uuid;
begin
  if n = 0 then
    return null;
  end if;

  select string_agg(line, '; ' order by position)
    into body
    from unnest(p_lines) with ordinality as listed (line, position)
   where position <= 3;
  body := body
    || case when n > 3 then format('; and %s more.', n - 3) else '.' end
    || coalesce(' ' || nullif(btrim(p_tail), ''), '');

  insert into public.notifications (
    recipient_id, kind, channel, requires_action, title, body,
    task_id, entity_type, entity_id
  ) values (
    p_recipient,
    p_kind,
    'immediate',
    p_requires_action,
    case when n = 1 then p_title_one else format(p_title_many, n) end,
    body,
    case when n = 1 then p_task_ids[1] end,
    case when n = 1 then 'task' end,
    case when n = 1 then p_task_ids[1] end
  )
  returning id into notice_id;

  return notice_id;
end;
$$;

comment on function focus.notify_about_work(uuid, public.notification_kind, boolean, text, text, text[], uuid[], text) is
  'v330 - one notice about one or more pieces of work: titled by count, the first three listed, linked to the work when there is one. Used by the reminder procedures.';

revoke all on function focus.notify_about_work(uuid, public.notification_kind, boolean, text, text, text[], uuid[], text)
  from public, anon, authenticated;


-- ===========================================================================
-- 3. The v329 reminders, through the shared pieces
-- ===========================================================================

create or replace function public.notify_work_due_soon(p_task_ids uuid[] default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  zone text := focus.org_time_zone();
  today date := (now() at time zone focus.org_time_zone())::date;
  ahead_days integer := focus.setting_int('alerts.due_reminder_working_days', 2);
  working_day boolean := focus.is_working_day((now() at time zone focus.org_time_zone())::date);
  batch record;
  notice_id uuid;
  people integer := 0;
  work_count integer := 0;
begin
  perform pg_advisory_xact_lock(hashtextextended('notify_work_due_soon', 0));

  for batch in
    with due as (
      select
        t.id,
        t.title,
        t.due_at,
        t.primary_owner_id as owner_id,
        focus.alert_is_on(t.primary_owner_id, 'due_today_and_deadlines') or t.is_mandatory as wants,
        case when (t.due_at at time zone zone)::date = today then 'today' else 'ahead' end as stage
      from public.tasks t
      join public.user_profiles owner
        on owner.id = t.primary_owner_id
       and owner.status = 'active'
      where t.status in ('active', 'paused', 'backlog')
        and t.deleted_at is null
        and t.work_class <> 'routine_occurrence'
        and t.due_at is not null
        and t.due_at >= now()
        and (
              (t.due_at at time zone zone)::date = today
           or (
                ahead_days > 0
                and working_day
                and (t.due_at at time zone zone)::date > today
                and focus.working_days_between(today, (t.due_at at time zone zone)::date) <= ahead_days
              )
        )
        and (p_task_ids is null or t.id = any (p_task_ids))
    )
    select
      due.owner_id,
      due.stage,
      due.wants,
      count(*)::integer as n,
      array_agg(due.id order by due.due_at, due.id) as task_ids,
      array_agg(due.due_at order by due.due_at, due.id) as due_ats,
      array_agg(format('"%s" is due %s', due.title, focus.short_org_date(due.due_at))
                order by due.due_at, due.id) as lines
    from due
    where not exists (
      select 1
        from public.task_due_reminders told
       where told.task_id = due.id
         and told.due_at = due.due_at
         and told.stage = due.stage
    )
    group by due.owner_id, due.stage, due.wants
  loop
    notice_id := null;

    if batch.wants then
      notice_id := focus.notify_about_work(
        batch.owner_id,
        'due_soon',
        false,
        case when batch.stage = 'today' then 'Due today' else 'Due soon' end,
        case when batch.stage = 'today' then '%s pieces of work due today' else '%s pieces of work due soon' end,
        batch.lines,
        batch.task_ids,
        case
          when batch.stage = 'today' then 'Finish it, or move the date and say why before the day ends.'
          else 'If it will not be ready, move the date now and say why.'
        end
      );
      people := people + 1;
    end if;

    insert into public.task_due_reminders (task_id, due_at, stage, recipient_id, notification_id)
    select batch.task_ids[i], batch.due_ats[i], batch.stage, batch.owner_id, notice_id
      from generate_subscripts(batch.task_ids, 1) as i
    on conflict (task_id, due_at, stage) do nothing;

    work_count := work_count + batch.n;
  end loop;

  return jsonb_build_object('ok', true, 'notified', people, 'work', work_count);
end;
$$;

create or replace function public.notify_overdue_work(p_task_ids uuid[] default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  zone text := focus.org_time_zone();
  today date := (now() at time zone focus.org_time_zone())::date;
  working_day boolean := focus.is_working_day((now() at time zone focus.org_time_zone())::date);
  repeat_days integer := focus.setting_int('alerts.overdue_repeat_days', 3);
  manager_after integer := focus.setting_int('alerts.overdue_manager_after_days', 3);
  batch record;
  notice_id uuid;
  people integer := 0;
  work_count integer := 0;
  repeated integer := 0;
  managers integer := 0;
begin
  perform pg_advisory_xact_lock(hashtextextended('notify_overdue_work', 0));

  -- First notice: v185.
  for batch in
    select
      t.primary_owner_id as owner_id,
      focus.alert_is_on(t.primary_owner_id, 'due_today_and_deadlines') or t.is_mandatory as wants,
      count(*)::integer as n,
      array_agg(t.id order by t.due_at, t.id) as task_ids,
      array_agg(t.due_at order by t.due_at, t.id) as due_ats,
      array_agg(t.title order by t.due_at, t.id) as titles,
      array_agg(format('"%s" was due %s', t.title, focus.short_org_date(t.due_at))
                order by t.due_at, t.id) as lines
    from public.tasks t
    join public.user_profiles owner
      on owner.id = t.primary_owner_id
     and owner.status = 'active'
    where t.status in ('active', 'paused', 'backlog')
      and t.deleted_at is null
      and t.work_class <> 'routine_occurrence'
      and t.due_at is not null
      and t.due_at < now()
      and (p_task_ids is null or t.id = any (p_task_ids))
      and not exists (
        select 1
          from public.task_overdue_notices told
         where told.task_id = t.id
           and told.due_at = t.due_at
      )
    group by 1, 2
  loop
    notice_id := null;

    if batch.wants then
      if batch.n = 1 then
        -- v185's wording for a single piece of work, kept exactly.
        insert into public.notifications (
          recipient_id, kind, channel, requires_action, title, body,
          task_id, entity_type, entity_id
        ) values (
          batch.owner_id, 'work_overdue', 'immediate', true, 'Work overdue',
          format('%s · It was due %s.', batch.titles[1], focus.short_org_date(batch.due_ats[1])),
          batch.task_ids[1], 'task', batch.task_ids[1]
        )
        returning id into notice_id;
      else
        notice_id := focus.notify_about_work(
          batch.owner_id, 'work_overdue', true,
          'Work overdue', '%s pieces of work overdue',
          batch.lines, batch.task_ids);
      end if;
      people := people + 1;
    end if;

    insert into public.task_overdue_notices (
      task_id, due_at, recipient_id, notification_id, last_notified_at
    )
    select batch.task_ids[i], batch.due_ats[i], batch.owner_id, notice_id, now()
      from generate_subscripts(batch.task_ids, 1) as i
    on conflict (task_id, due_at) do nothing;

    work_count := work_count + batch.n;
  end loop;

  -- v329: still late, told again every `repeat_days`, on working days.
  if repeat_days > 0 and working_day then
    for batch in
      select
        t.primary_owner_id as owner_id,
        focus.alert_is_on(t.primary_owner_id, 'due_today_and_deadlines') or t.is_mandatory as wants,
        array_agg(t.id order by t.due_at, t.id) as task_ids,
        array_agg(t.due_at order by t.due_at, t.id) as due_ats,
        array_agg(format('"%s" was due %s (%s days ago)',
                         t.title, focus.short_org_date(t.due_at),
                         today - (t.due_at at time zone zone)::date)
                  order by t.due_at, t.id) as lines
      from public.task_overdue_notices told
      join public.tasks t
        on t.id = told.task_id
       and t.due_at = told.due_at
      join public.user_profiles owner
        on owner.id = t.primary_owner_id
       and owner.status = 'active'
      where t.status in ('active', 'paused', 'backlog')
        and t.deleted_at is null
        and t.work_class <> 'routine_occurrence'
        and t.due_at < now()
        and told.last_notified_at < now() - make_interval(days => repeat_days)
        and (p_task_ids is null or t.id = any (p_task_ids))
      group by 1, 2
    loop
      if batch.wants then
        perform focus.notify_about_work(
          batch.owner_id, 'work_overdue', true,
          'Still overdue', '%s pieces of work still overdue',
          batch.lines, batch.task_ids,
          'Finish it, or agree a new date and record why.');
        repeated := repeated + 1;
      end if;

      update public.task_overdue_notices told
         set last_notified_at = now(),
             times_notified = told.times_notified + 1
       where told.task_id = any (batch.task_ids)
         and told.due_at = any (batch.due_ats);
    end loop;
  end if;

  -- v329: the reporting manager, once per task and due date, after
  -- `manager_after` days late.
  if manager_after > 0 then
    for batch in
      select
        owner.reporting_manager_id as manager_id,
        focus.alert_is_on(owner.reporting_manager_id, 'due_today_and_deadlines')
          or bool_or(t.is_mandatory) as wants,
        array_agg(t.id order by t.due_at, t.id) as task_ids,
        array_agg(t.due_at order by t.due_at, t.id) as due_ats,
        array_agg(owner.full_name order by t.due_at, t.id) as owners,
        array_agg(format('"%s" (%s) was due %s, %s days ago',
                         t.title, owner.full_name, focus.short_org_date(t.due_at),
                         today - (t.due_at at time zone zone)::date)
                  order by t.due_at, t.id) as lines
      from public.task_overdue_notices told
      join public.tasks t
        on t.id = told.task_id
       and t.due_at = told.due_at
      join public.user_profiles owner
        on owner.id = t.primary_owner_id
      join public.user_profiles manager
        on manager.id = owner.reporting_manager_id
       and manager.status = 'active'
      where t.status in ('active', 'paused', 'backlog')
        and t.deleted_at is null
        and t.work_class <> 'routine_occurrence'
        and t.due_at < now()
        and told.manager_notified_at is null
        and owner.reporting_manager_id is not null
        and owner.reporting_manager_id <> t.primary_owner_id
        and today - (t.due_at at time zone zone)::date >= manager_after
        and (p_task_ids is null or t.id = any (p_task_ids))
      group by owner.reporting_manager_id
    loop
      notice_id := null;

      if batch.wants then
        notice_id := focus.notify_about_work(
          batch.manager_id, 'work_overdue', false,
          format('Team work overdue: %s', left(batch.owners[1], 80)),
          '%s pieces of team work overdue',
          batch.lines, batch.task_ids,
          'Ask what is in the way and agree a date.');
        managers := managers + 1;
      end if;

      update public.task_overdue_notices told
         set manager_id = batch.manager_id,
             manager_notified_at = now(),
             manager_notification_id = notice_id
       where told.task_id = any (batch.task_ids)
         and told.due_at = any (batch.due_ats);
    end loop;
  end if;

  return jsonb_build_object(
    'ok', true,
    'notified', people,
    'work', work_count,
    'repeated', repeated,
    'managers', managers
  );
end;
$$;

create or replace function public.notify_stale_work(p_task_ids uuid[] default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  threshold integer := focus.stale_threshold_days();
  enabled boolean := coalesce((focus.setting('alerts.stale_reminders'))::boolean, true);
  working_day boolean := focus.is_working_day((now() at time zone focus.org_time_zone())::date);
  batch record;
  notice_id uuid;
  people integer := 0;
  work_count integer := 0;
begin
  if not enabled or not working_day then
    return jsonb_build_object('ok', true, 'notified', 0, 'work', 0,
      'skipped', case when not enabled then 'switched_off' else 'not_a_working_day' end);
  end if;

  perform pg_advisory_xact_lock(hashtextextended('notify_stale_work', 0));

  for batch in
    select
      t.primary_owner_id as owner_id,
      count(*)::integer as n,
      array_agg(t.id order by t.last_meaningful_update_at, t.id) as task_ids,
      array_agg(t.last_meaningful_update_at order by t.last_meaningful_update_at, t.id) as quiet_sinces,
      array_agg(format('"%s", last updated %s', t.title, focus.short_org_date(t.last_meaningful_update_at))
                order by t.last_meaningful_update_at, t.id) as lines
    from public.tasks t
    join public.user_profiles owner
      on owner.id = t.primary_owner_id
     and owner.status = 'active'
    where t.status = 'active'
      and t.deleted_at is null
      and t.work_class <> 'routine_occurrence'
      and t.last_meaningful_update_at < now() - make_interval(days => threshold)
      and (p_task_ids is null or t.id = any (p_task_ids))
      and not exists (
        select 1
          from public.task_stale_notices told
         where told.task_id = t.id
           and told.quiet_since = t.last_meaningful_update_at
           and told.last_notified_at >= now() - make_interval(days => threshold)
      )
    group by t.primary_owner_id
  loop
    notice_id := focus.notify_about_work(
      batch.owner_id, 'stale_work', false,
      'No update for a while', '%s pieces of work need an update',
      batch.lines, batch.task_ids,
      'One line is enough: what changed, and what happens next.');
    people := people + 1;

    insert into public.task_stale_notices (task_id, quiet_since, recipient_id, notification_id)
    select batch.task_ids[i], batch.quiet_sinces[i], batch.owner_id, notice_id
      from generate_subscripts(batch.task_ids, 1) as i
    on conflict (task_id, quiet_since) do update
      set last_notified_at = now(),
          notification_id = excluded.notification_id;

    work_count := work_count + batch.n;
  end loop;

  return jsonb_build_object('ok', true, 'notified', people, 'work', work_count);
end;
$$;


-- ===========================================================================
-- 4. The task read model carries the follow-through facts
-- ===========================================================================

create or replace view public.task_overview
with (security_invoker = true) as
  SELECT t.id,
    t.title,
    t.description,
    t.next_action,
    t.status,
    t.work_class,
    t.focus_bucket,
    t.origin,
    t.urgency,
    t.is_mandatory,
    t.progress_percent,
    t.over_focus_target,
    t.activation_reason_code,
    t.activation_reason_note,
    t.review_status,
    t.reviewer_id,
    t.version,
    t.primary_owner_id,
    coalesce(owner.full_name, owner_dir.full_name) AS owner_name,
    coalesce(owner.employee_id, owner_dir.employee_id) AS owner_employee_id,
    owner.department_id AS owner_department_id,
    t.assigned_by,
    coalesce(assigner.full_name, assigner_dir.full_name) AS assigned_by_name,
    t.assignment_batch_id,
    t.classification_rule_code,
    t.classification_rule_text,
    t.routine_template_id,
    t.occurrence_date,
    t.created_at,
    t.state_entered_at,
    t.last_meaningful_update_at,
    t.due_at,
    t.due_is_date_only,
    t.review_at,
    t.completed_at,
    t.cancelled_at,
    t.due_at IS NOT NULL AND (t.status = ANY (ARRAY['backlog'::task_status, 'active'::task_status, 'paused'::task_status])) AND now() > t.due_at AS is_overdue,
    t.status = 'active'::task_status AND t.last_meaningful_update_at < (now() - make_interval(days => focus.stale_threshold_days())) AS is_stale,
    ( SELECT count(*) AS count
           FROM barriers b
          WHERE b.task_id = t.id AND b.status = 'open'::barrier_status) AS open_barrier_count,
    ( SELECT count(*) AS count
           FROM task_checklist_items ci
          WHERE ci.task_id = t.id) AS checklist_total,
    ( SELECT count(*) AS count
           FROM task_checklist_items ci
          WHERE ci.task_id = t.id AND ci.state = 'completed'::checklist_item_state) AS checklist_completed,
    ( SELECT count(*) AS count
           FROM task_checklist_items ci
          WHERE ci.task_id = t.id AND ci.state = 'ready'::checklist_item_state) AS checklist_ready,
    ( SELECT count(*) AS count
           FROM task_checklist_items ci
          WHERE ci.task_id = t.id AND ci.evidence_rule = 'required'::evidence_rule AND NOT (EXISTS ( SELECT 1
                   FROM attachments a
                  WHERE a.checklist_item_id = ci.id))) AS missing_evidence_count,
    ( SELECT count(*) AS count
           FROM attachments a
          WHERE a.task_id = t.id) AS attachment_count,
    ( SELECT count(*) AS count
           FROM task_collaborators c
          WHERE c.task_id = t.id) AS collaborator_count,
    t.completion_evidence_rule,
    t.completion_evidence_instruction,
    ( SELECT count(*) AS count
           FROM attachments a
          WHERE a.task_id = t.id AND a.is_evidence) AS evidence_count,
    t.work_purpose,
    t.routine_area,
    t.routine_completion_opens_on,
    -- v150 §20 — who this delivery belongs to, decided once and not moved by a
    -- later reassignment.
    coalesce(t.completed_owner_id, t.primary_owner_id) AS completed_owner_id,
    t.completed_by,
    -- v155 - the steps this work has handed to other people, and how they
    -- stand. A step with no date of its own is due when its task is (v154),
    -- so "overdue" reads the step's own date first and the task's after it.
    ( SELECT count(*) AS count
           FROM task_checklist_items ci
          WHERE ci.task_id = t.id
            AND ci.assigned_to IS NOT NULL
            AND ci.assigned_to <> t.primary_owner_id
            AND ci.state <> 'completed'::checklist_item_state) AS delegated_open_count,
    ( SELECT count(*) AS count
           FROM task_checklist_items ci
          WHERE ci.task_id = t.id
            AND ci.assigned_to IS NOT NULL
            AND ci.assigned_to <> t.primary_owner_id
            AND ci.state <> 'completed'::checklist_item_state
            AND COALESCE(ci.due_at, t.due_at) < now()) AS delegated_overdue_count,
    ( SELECT min(COALESCE(ci.due_at, t.due_at)) AS min
           FROM task_checklist_items ci
          WHERE ci.task_id = t.id
            AND ci.assigned_to IS NOT NULL
            AND ci.assigned_to <> t.primary_owner_id
            AND ci.state <> 'completed'::checklist_item_state) AS next_delegated_due_at,
    -- v159 - the owner's own steps: assigned to them, or to nobody, with a date
    -- of their own. An undated one is due when the work is, and the work's own
    -- overdue flag already says when that has passed.
    ( SELECT count(*) AS count
           FROM task_checklist_items ci
          WHERE ci.task_id = t.id
            AND (ci.assigned_to IS NULL OR ci.assigned_to = t.primary_owner_id)
            AND ci.state <> 'completed'::checklist_item_state
            AND ci.due_at IS NOT NULL
            AND ci.due_at < now()) AS own_step_overdue_count,
    ( SELECT min(ci.due_at) AS min
           FROM task_checklist_items ci
          WHERE ci.task_id = t.id
            AND (ci.assigned_to IS NULL OR ci.assigned_to = t.primary_owner_id)
            AND ci.state <> 'completed'::checklist_item_state
            AND ci.due_at IS NOT NULL) AS next_own_step_due_at,
    -- v330 - the follow-through facts (v329), appended so no column moves.
    t.due_push_count,
    t.requester_department_id,
    ( SELECT d.name FROM departments d WHERE d.id = t.requester_department_id) AS requester_department_name,
    t.requester_name
   FROM tasks t
     LEFT JOIN user_profiles owner ON owner.id = t.primary_owner_id
     LEFT JOIN public.person_display owner_dir ON owner_dir.id = t.primary_owner_id
     LEFT JOIN user_profiles assigner ON assigner.id = t.assigned_by
     LEFT JOIN public.person_display assigner_dir ON assigner_dir.id = t.assigned_by
  WHERE t.deleted_at IS NULL;
