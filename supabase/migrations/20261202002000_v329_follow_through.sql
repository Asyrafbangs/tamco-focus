-- ============================================================================
-- TAMCO Focus v329 — Follow-through
--
-- A Product Owner audit on 2 December 2026 found that the team still missed
-- deadlines, left dates unchanged after plans slipped, went weeks without an
-- update, and did small support work for their own and other departments
-- that was never recorded. The application saw most of this and said little:
--
--   * nobody was reminded before a date, only told once the morning after;
--   * that one overdue notice never repeated and never reached the manager;
--   * a due date was optional, so work could be started with none at all;
--   * a date could be pushed later with no reason, and nothing counted how
--     often it had been;
--   * "No update" was shown and never sent: `stale_work` was never written;
--   * small finished jobs had nowhere to go, and nothing said who asked.
--
-- This migration closes each of those, in the database where the rules live:
--
--   1. Settings for the new reminders, editable by a manager in Settings.
--   2. A reminder before the date and on the day (notify_work_due_soon).
--   3. The overdue notice repeats, and the manager is told after a few days
--      (notify_overdue_work, replaced).
--   4. A nudge for work that has gone quiet (notify_stale_work).
--   5. A reason is required to push a date later, and every push is counted
--      (change_task_due_date, replaced; tasks.due_push_count).
--   6. Work cannot be started without a due date (activate_task, replaced);
--      a Quick Action captured without one is due today, and an urgent
--      safety report is never refused for want of a date
--      (confirm_work_capture, replaced).
--   7. Who asked for a piece of work (tasks.requester_*; set_task_requester).
--   8. A log of small work already done (work_log_entries; log_done_work,
--      remove_logged_work).
--   9. The follow-through numbers for a person and their team
--      (follow_through_summary).
--
-- Every reminder honours "Due-today and selection deadlines" in My Alerts
-- exactly as v185 and v186 do: switched off, nothing is written, except for
-- mandatory work, which no switch silences.
-- ============================================================================


-- ===========================================================================
-- 1. Settings
-- ===========================================================================

insert into public.org_settings (key, value, description, manager_editable) values
  ('alerts.due_reminder_working_days', '2'::jsonb,
   'Remind the owner this many working days before work is due, and again on the day. 0 sends only the on-the-day reminder.', true),
  ('alerts.overdue_repeat_days', '3'::jsonb,
   'Remind the owner again every this many days while work stays overdue. 0 tells them once only.', true),
  ('alerts.overdue_manager_after_days', '3'::jsonb,
   'Tell the owner''s manager once work has been overdue this many days. 0 never tells the manager.', true),
  ('alerts.stale_reminders', 'true'::jsonb,
   'Remind the owner when active work has had no update for the stale threshold.', true)
on conflict (key) do nothing;


-- ===========================================================================
-- Shared helpers
-- ===========================================================================

-- Monday to Friday between two days: after `p_from`, up to and including
-- `p_to`. Zero when `p_to` is not after `p_from`. Public holidays are not
-- known to the task side of the application; the ESH working calendar is a
-- Finding Management record and is deliberately not borrowed here.
create or replace function focus.working_days_between(p_from date, p_to date)
returns integer
language sql
immutable
set search_path = public, pg_temp
as $$
  select count(*)::integer
    from generate_series(p_from + 1, p_to, interval '1 day') as day
   where extract(isodow from day) < 6;
$$;

-- A whole-number setting, with a default when it is missing or malformed.
create or replace function focus.setting_int(p_key text, p_default integer)
returns integer
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  raw jsonb := focus.setting(p_key);
begin
  if raw is null or jsonb_typeof(raw) <> 'number' then
    return p_default;
  end if;
  return greatest((raw)::numeric::integer, 0);
end;
$$;

revoke all on function focus.working_days_between(date, date) from public, anon;
revoke all on function focus.setting_int(text, integer) from public, anon, authenticated;
grant execute on function focus.working_days_between(date, date) to authenticated, service_role;


-- ===========================================================================
-- 2. Before the date, and on the day
-- ===========================================================================

create table public.task_due_reminders (
  task_id uuid not null references public.tasks (id) on delete cascade,
  due_at timestamptz not null,
  stage text not null,
  recipient_id uuid not null references public.user_profiles (id),
  notification_id uuid references public.notifications (id) on delete set null,
  notified_at timestamptz not null default now(),
  primary key (task_id, due_at, stage),
  constraint task_due_reminders_stage check (stage in ('ahead', 'today'))
);

comment on table public.task_due_reminders is
  'v329 - which owners have been reminded that work is coming due, per task, due date and stage (ahead, today). Written only by notify_work_due_soon, also when the owner has the alert switched off, so switching it back on does not send a backlog.';

alter table public.task_due_reminders enable row level security;
revoke all on public.task_due_reminders from anon, authenticated;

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
  working_day boolean := extract(isodow from (now() at time zone focus.org_time_zone())::date) < 6;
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
        coalesce(pref.due_today_and_deadlines, true) or t.is_mandatory as wants,
        case when (t.due_at at time zone zone)::date = today then 'today' else 'ahead' end as stage
      from public.tasks t
      join public.user_profiles owner
        on owner.id = t.primary_owner_id
       and owner.status = 'active'
      left join public.user_alert_preferences pref
        on pref.user_id = t.primary_owner_id
      where t.status in ('active', 'paused', 'backlog')
        and t.deleted_at is null
        and t.work_class <> 'routine_occurrence'
        and t.due_at is not null
        -- Not yet late: late work is notify_overdue_work's.
        and t.due_at >= now()
        and (
              (t.due_at at time zone zone)::date = today
           or (
                -- Ahead of the date: on working days only, so nobody is
                -- reminded on a Saturday about Tuesday.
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
      array_agg(due.title order by due.due_at, due.id) as titles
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
      insert into public.notifications (
        recipient_id, kind, channel, requires_action, title, body,
        task_id, entity_type, entity_id
      ) values (
        batch.owner_id,
        'due_soon',
        'immediate',
        false,
        case
          when batch.stage = 'today' and batch.n = 1 then 'Due today'
          when batch.stage = 'today' then format('%s pieces of work due today', batch.n)
          when batch.n = 1 then 'Due soon'
          else format('%s pieces of work due soon', batch.n)
        end,
        (
          select string_agg(
                   format('"%s" is due %s', batch.titles[i], focus.short_org_date(batch.due_ats[i])),
                   '; '
                   order by i
                 )
            from generate_subscripts(batch.titles, 1) as i
           where i <= 3
        )
        || case when batch.n > 3 then format('; and %s more.', batch.n - 3) else '.' end
        || case
             when batch.stage = 'today' then ' Finish it, or move the date and say why before the day ends.'
             else ' If it will not be ready, move the date now and say why.'
           end,
        case when batch.n = 1 then batch.task_ids[1] end,
        case when batch.n = 1 then 'task' end,
        case when batch.n = 1 then batch.task_ids[1] end
      )
      returning id into notice_id;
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

comment on function public.notify_work_due_soon(uuid[]) is
  'v329 - reminds owners of work coming due: alerts.due_reminder_working_days working days ahead, and on the day. One notice per owner and stage per run, once per task, due date and stage. Run by /api/cron.';

revoke all on function public.notify_work_due_soon(uuid[]) from public, anon, authenticated;
grant execute on function public.notify_work_due_soon(uuid[]) to service_role;


-- ===========================================================================
-- 3. Overdue: told again, and the manager told
-- ===========================================================================

alter table public.task_overdue_notices
  add column last_notified_at timestamptz,
  add column times_notified integer not null default 1,
  add column manager_id uuid references public.user_profiles (id),
  add column manager_notified_at timestamptz,
  add column manager_notification_id uuid references public.notifications (id) on delete set null;

update public.task_overdue_notices
   set last_notified_at = notified_at
 where last_notified_at is null;

alter table public.task_overdue_notices
  alter column last_notified_at set not null,
  alter column last_notified_at set default now();

comment on table public.task_overdue_notices is
  'v185 - late work the owner has been told about, one row per task and due date. v329 - repeated every alerts.overdue_repeat_days while still late (last_notified_at, times_notified), and the manager told once after alerts.overdue_manager_after_days (manager_notified_at). Written only by notify_overdue_work.';

create or replace function public.notify_overdue_work(p_task_ids uuid[] default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  zone text := focus.org_time_zone();
  today date := (now() at time zone focus.org_time_zone())::date;
  working_day boolean := extract(isodow from (now() at time zone focus.org_time_zone())::date) < 6;
  repeat_days integer := focus.setting_int('alerts.overdue_repeat_days', 3);
  manager_after integer := focus.setting_int('alerts.overdue_manager_after_days', 3);
  batch record;
  notice_id uuid;
  people integer := 0;
  work_count integer := 0;
  repeated integer := 0;
  managers integer := 0;
begin
  -- One run at a time: two firings together would each find the same work
  -- untold.
  perform pg_advisory_xact_lock(hashtextextended('notify_overdue_work', 0));

  -- -------------------------------------------------------------------------
  -- First notice: v185, unchanged in what it says and to whom.
  -- -------------------------------------------------------------------------
  for batch in
    select
      t.primary_owner_id as owner_id,
      coalesce(pref.due_today_and_deadlines, true) or t.is_mandatory as wants,
      count(*)::integer as n,
      array_agg(t.id order by t.due_at, t.id) as task_ids,
      array_agg(t.due_at order by t.due_at, t.id) as due_ats,
      array_agg(t.title order by t.due_at, t.id) as titles
    from public.tasks t
    join public.user_profiles owner
      on owner.id = t.primary_owner_id
     and owner.status = 'active'
    left join public.user_alert_preferences pref
      on pref.user_id = t.primary_owner_id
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
    group by t.primary_owner_id, coalesce(pref.due_today_and_deadlines, true) or t.is_mandatory
  loop
    notice_id := null;

    if batch.wants then
      insert into public.notifications (
        recipient_id, kind, channel, requires_action, title, body,
        task_id, entity_type, entity_id
      ) values (
        batch.owner_id,
        'work_overdue',
        'immediate',
        true,
        case
          when batch.n = 1 then 'Work overdue'
          else format('%s pieces of work overdue', batch.n)
        end,
        case
          when batch.n = 1 then
            format('%s · It was due %s.', batch.titles[1], focus.short_org_date(batch.due_ats[1]))
          else
            (
              select string_agg(
                       format('"%s" was due %s', batch.titles[i], focus.short_org_date(batch.due_ats[i])),
                       '; '
                       order by i
                     )
                from generate_subscripts(batch.titles, 1) as i
               where i <= 3
            )
            || case when batch.n > 3 then format('; and %s more.', batch.n - 3) else '.' end
        end,
        case when batch.n = 1 then batch.task_ids[1] end,
        case when batch.n = 1 then 'task' end,
        case when batch.n = 1 then batch.task_ids[1] end
      )
      returning id into notice_id;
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

  -- -------------------------------------------------------------------------
  -- v329 - still late: told again every `repeat_days`, on working days, for
  -- as long as the same due date stands. A new date is a new commitment and
  -- starts from the first notice again.
  -- -------------------------------------------------------------------------
  if repeat_days > 0 and working_day then
    for batch in
      select
        t.primary_owner_id as owner_id,
        coalesce(pref.due_today_and_deadlines, true) or t.is_mandatory as wants,
        count(*)::integer as n,
        array_agg(t.id order by t.due_at, t.id) as task_ids,
        array_agg(t.due_at order by t.due_at, t.id) as due_ats,
        array_agg(t.title order by t.due_at, t.id) as titles
      from public.task_overdue_notices told
      join public.tasks t
        on t.id = told.task_id
       and t.due_at = told.due_at
      join public.user_profiles owner
        on owner.id = t.primary_owner_id
       and owner.status = 'active'
      left join public.user_alert_preferences pref
        on pref.user_id = t.primary_owner_id
      where t.status in ('active', 'paused', 'backlog')
        and t.deleted_at is null
        and t.work_class <> 'routine_occurrence'
        and t.due_at < now()
        and told.last_notified_at < now() - make_interval(days => repeat_days)
        and (p_task_ids is null or t.id = any (p_task_ids))
      group by t.primary_owner_id, coalesce(pref.due_today_and_deadlines, true) or t.is_mandatory
    loop
      if batch.wants then
        insert into public.notifications (
          recipient_id, kind, channel, requires_action, title, body,
          task_id, entity_type, entity_id
        ) values (
          batch.owner_id,
          'work_overdue',
          'immediate',
          true,
          case
            when batch.n = 1 then 'Still overdue'
            else format('%s pieces of work still overdue', batch.n)
          end,
          (
            select string_agg(
                     format('"%s" was due %s (%s days ago)',
                            batch.titles[i],
                            focus.short_org_date(batch.due_ats[i]),
                            today - (batch.due_ats[i] at time zone zone)::date),
                     '; '
                     order by i
                   )
              from generate_subscripts(batch.titles, 1) as i
             where i <= 3
          )
          || case when batch.n > 3 then format('; and %s more.', batch.n - 3) else '.' end
          || ' Finish it, or agree a new date and record why.',
          case when batch.n = 1 then batch.task_ids[1] end,
          case when batch.n = 1 then 'task' end,
          case when batch.n = 1 then batch.task_ids[1] end
        );
        repeated := repeated + 1;
      end if;

      update public.task_overdue_notices told
         set last_notified_at = now(),
             times_notified = told.times_notified + 1
       where told.task_id = any (batch.task_ids)
         and told.due_at = any (batch.due_ats);
    end loop;
  end if;

  -- -------------------------------------------------------------------------
  -- v329 - the manager, once per task and due date, after `manager_after`
  -- days late. One notice per manager per run, however many people and
  -- pieces of work it covers. The owner's reporting manager; nobody is told
  -- about their own work.
  -- -------------------------------------------------------------------------
  if manager_after > 0 then
    for batch in
      select
        owner.reporting_manager_id as manager_id,
        coalesce(pref.due_today_and_deadlines, true) or bool_or(t.is_mandatory) as wants,
        count(*)::integer as n,
        array_agg(t.id order by t.due_at, t.id) as task_ids,
        array_agg(t.due_at order by t.due_at, t.id) as due_ats,
        array_agg(t.title order by t.due_at, t.id) as titles,
        array_agg(owner.full_name order by t.due_at, t.id) as owners
      from public.task_overdue_notices told
      join public.tasks t
        on t.id = told.task_id
       and t.due_at = told.due_at
      join public.user_profiles owner
        on owner.id = t.primary_owner_id
      join public.user_profiles manager
        on manager.id = owner.reporting_manager_id
       and manager.status = 'active'
      left join public.user_alert_preferences pref
        on pref.user_id = owner.reporting_manager_id
      where t.status in ('active', 'paused', 'backlog')
        and t.deleted_at is null
        and t.work_class <> 'routine_occurrence'
        and t.due_at < now()
        and told.manager_notified_at is null
        and owner.reporting_manager_id is not null
        and owner.reporting_manager_id <> t.primary_owner_id
        and today - (t.due_at at time zone zone)::date >= manager_after
        and (p_task_ids is null or t.id = any (p_task_ids))
      group by owner.reporting_manager_id, pref.due_today_and_deadlines
    loop
      notice_id := null;

      if batch.wants then
        insert into public.notifications (
          recipient_id, kind, channel, requires_action, title, body,
          task_id, entity_type, entity_id
        ) values (
          batch.manager_id,
          'work_overdue',
          'immediate',
          false,
          case
            when batch.n = 1 then format('Team work overdue: %s', left(batch.owners[1], 80))
            else format('%s pieces of team work overdue', batch.n)
          end,
          (
            select string_agg(
                     format('"%s" (%s) was due %s, %s days ago',
                            batch.titles[i],
                            batch.owners[i],
                            focus.short_org_date(batch.due_ats[i]),
                            today - (batch.due_ats[i] at time zone zone)::date),
                     '; '
                     order by i
                   )
              from generate_subscripts(batch.titles, 1) as i
             where i <= 3
          )
          || case when batch.n > 3 then format('; and %s more.', batch.n - 3) else '.' end
          || ' Ask what is in the way and agree a date.',
          case when batch.n = 1 then batch.task_ids[1] end,
          case when batch.n = 1 then 'task' end,
          case when batch.n = 1 then batch.task_ids[1] end
        )
        returning id into notice_id;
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

comment on function public.notify_overdue_work(uuid[]) is
  'v185 - tells the owner of late work, once per task and due date. v329 - again every alerts.overdue_repeat_days on working days, and the reporting manager once after alerts.overdue_manager_after_days. Run by /api/cron.';

revoke all on function public.notify_overdue_work(uuid[]) from public, anon, authenticated;
grant execute on function public.notify_overdue_work(uuid[]) to service_role;


-- ===========================================================================
-- 4. Work that has gone quiet
-- ===========================================================================

create table public.task_stale_notices (
  task_id uuid not null references public.tasks (id) on delete cascade,
  -- The last meaningful update the notice was about. A new update starts a
  -- new quiet spell, and a new row.
  quiet_since timestamptz not null,
  recipient_id uuid not null references public.user_profiles (id),
  notification_id uuid references public.notifications (id) on delete set null,
  notified_at timestamptz not null default now(),
  last_notified_at timestamptz not null default now(),
  primary key (task_id, quiet_since)
);

comment on table public.task_stale_notices is
  'v329 - active work whose owner was reminded it has had no update, one row per task and quiet spell; repeated every stale threshold while it stays quiet. Written only by notify_stale_work.';

alter table public.task_stale_notices enable row level security;
revoke all on public.task_stale_notices from anon, authenticated;

create or replace function public.notify_stale_work(p_task_ids uuid[] default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  threshold integer := focus.stale_threshold_days();
  enabled boolean := coalesce((focus.setting('alerts.stale_reminders'))::boolean, true);
  working_day boolean := extract(isodow from (now() at time zone focus.org_time_zone())::date) < 6;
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
      array_agg(t.title order by t.last_meaningful_update_at, t.id) as titles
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
    insert into public.notifications (
      recipient_id, kind, channel, requires_action, title, body,
      task_id, entity_type, entity_id
    ) values (
      batch.owner_id,
      'stale_work',
      'immediate',
      false,
      case
        when batch.n = 1 then 'No update for a while'
        else format('%s pieces of work need an update', batch.n)
      end,
      (
        select string_agg(
                 format('"%s", last updated %s', batch.titles[i], focus.short_org_date(batch.quiet_sinces[i])),
                 '; '
                 order by i
               )
          from generate_subscripts(batch.titles, 1) as i
         where i <= 3
      )
      || case when batch.n > 3 then format('; and %s more.', batch.n - 3) else '.' end
      || ' One line is enough: what changed, and what happens next.',
      case when batch.n = 1 then batch.task_ids[1] end,
      case when batch.n = 1 then 'task' end,
      case when batch.n = 1 then batch.task_ids[1] end
    )
    returning id into notice_id;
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

comment on function public.notify_stale_work(uuid[]) is
  'v329 - reminds owners of active work with no meaningful update for focus.stale_update_threshold_days, on working days, again every threshold while it stays quiet. Switched off by alerts.stale_reminders. Run by /api/cron.';

revoke all on function public.notify_stale_work(uuid[]) from public, anon, authenticated;
grant execute on function public.notify_stale_work(uuid[]) to service_role;

-- An update answers the reminder: the unread "no update" notice about that
-- work is marked read as soon as the work moves again.
create or replace function focus.clear_stale_notices()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.notifications
     set read_at = now()
   where kind = 'stale_work'
     and task_id = new.id
     and read_at is null;
  return new;
end;
$$;

revoke all on function focus.clear_stale_notices() from public, anon, authenticated;

create trigger tasks_clear_stale_notices
  after update of last_meaningful_update_at, status, deleted_at on public.tasks
  for each row
  when (old.last_meaningful_update_at is distinct from new.last_meaningful_update_at
        or old.status is distinct from new.status
        or old.deleted_at is distinct from new.deleted_at)
  execute function focus.clear_stale_notices();


-- ===========================================================================
-- 5. Pushing a date later: a reason, and a count
-- ===========================================================================

alter table public.tasks
  add column due_push_count integer not null default 0;

comment on column public.tasks.due_push_count is
  'v329 - how many times the due date has been moved to a later day. Counted by change_task_due_date; backfilled from task_due_date_changed audit events.';

-- History counts too: every recorded change to a later day before today.
update public.tasks t
   set due_push_count = pushed.n
  from (
    select e.task_id, count(*)::integer as n
      from public.audit_events e
     where e.event_type = 'task_due_date_changed'
       and e.task_id is not null
       and e.detail ? 'previous_due_at'
       and e.detail ->> 'previous_due_at' is not null
       and ((e.detail ->> 'new_due_at')::timestamptz at time zone focus.org_time_zone())::date
           > ((e.detail ->> 'previous_due_at')::timestamptz at time zone focus.org_time_zone())::date
     group by e.task_id
  ) pushed
 where pushed.task_id = t.id;

CREATE OR REPLACE FUNCTION public.change_task_due_date(p_task_id uuid, p_expected_version integer, p_new_due_at timestamp with time zone, p_due_is_date_only boolean, p_reason text DEFAULT NULL::text, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  actor uuid := auth.uid();
  task record;
  replayed jsonb;
  clean_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  event_id uuid;
  result jsonb;
  blocking_step record;
  -- v185
  zone text := focus.org_time_zone();
  postponed boolean;
  late_days integer;
  actor_name text;
  owner_manager uuid;
  from_text text;
  to_text text;
  reason_text text;
  -- v190
  moved_day boolean;
  -- v329
  pushed_later boolean;
begin
  if actor is null or not focus.is_active_account() then
    return focus.error('not_authorised', 'Sign in with an active account to change the due date.');
  end if;

  replayed := focus.replay_operation(actor, p_idempotency_key);
  if replayed is not null then return replayed; end if;

  select id, title, primary_owner_id, assigned_by, due_at, due_is_date_only, status, version,
         is_mandatory, due_push_count
    into task
    from public.tasks
   where id = p_task_id
   for update;

  if not found then
    return focus.error('not_found', 'This work no longer exists.');
  end if;
  if not focus.can_edit_task(p_task_id) then
    return focus.error('not_authorised', 'Only an authorised task editor can change the due date.');
  end if;
  if task.status in ('completed', 'cancelled') then
    return focus.error('invalid_state', 'Completed or cancelled work cannot receive a new due date.');
  end if;
  if task.version <> p_expected_version then
    return focus.error('version_conflict', 'This work changed while it was open. Refresh and try again.');
  end if;
  if p_new_due_at is null then
    return focus.error('validation_failed', 'Choose a new due date.');
  end if;

  -- v154 - the work cannot fall due before one of its own open steps.
  select ci.action, ci.due_at
    into blocking_step
    from public.task_checklist_items ci
   where ci.task_id = p_task_id
     and ci.state <> 'completed'
     and ci.due_at is not null
     and (ci.due_at at time zone focus.org_time_zone())::date
         > (p_new_due_at at time zone focus.org_time_zone())::date
   order by ci.due_at desc
   limit 1;
  if found then
    return focus.error('validation_failed', format(
      'The step "%s" is due %s, after that date. Move the step first, or choose a later deadline.',
      blocking_step.action,
      to_char(blocking_step.due_at at time zone focus.org_time_zone(), 'FMDD Mon YYYY')));
  end if;
  if clean_reason is not null and length(clean_reason) > 1000 then
    return focus.error('validation_failed', 'Keep the reason to 1,000 characters or fewer.');
  end if;

  if task.due_at is not distinct from p_new_due_at
     and task.due_is_date_only is not distinct from p_due_is_date_only then
    return jsonb_build_object(
      'ok', true,
      'code', 'due_date_unchanged',
      'due_at', task.due_at,
      'due_is_date_only', task.due_is_date_only,
      'version', task.version,
      'changed', false
    );
  end if;

  -- v329 - a later day is a commitment that slipped, and says why. Bringing a
  -- date forward, setting the first date, or moving the time within the same
  -- day needs no reason. The Monthly Plan's drag reaches here too, so the
  -- calendar cannot be the way around it.
  pushed_later := task.due_at is not null
                  and (p_new_due_at at time zone zone)::date > (task.due_at at time zone zone)::date;
  if pushed_later and clean_reason is null then
    return focus.error('reason_required',
      'Say why the date is moving later. One line is enough, and it is shared with whoever is waiting on this work.');
  end if;

  update public.tasks
     set due_at = p_new_due_at,
         due_is_date_only = p_due_is_date_only,
         last_meaningful_update_at = now(),
         due_push_count = due_push_count + case when pushed_later then 1 else 0 end,
         version = version + 1
   where id = p_task_id;

  event_id := focus.write_audit(
    p_event_type := 'task_due_date_changed',
    p_actor_id := actor,
    p_task_id := p_task_id,
    p_task_version := task.version + 1,
    p_detail := jsonb_build_object(
      'previous_due_at', task.due_at,
      'previous_due_is_date_only', task.due_is_date_only,
      'new_due_at', p_new_due_at,
      'new_due_is_date_only', p_due_is_date_only,
      'reason', clean_reason,
      'pushed_later', pushed_later,
      'push_number', case when pushed_later then task.due_push_count + 1 end
    )
  );

  -- v185 - who hears about it.
  postponed := task.due_at is not null and p_new_due_at > task.due_at;
  late_days := case
    when task.due_at is not null and task.due_at < now()
      then (now() at time zone zone)::date - (task.due_at at time zone zone)::date
  end;
  select full_name into actor_name from public.user_profiles where id = actor;
  actor_name := coalesce(actor_name, 'A colleague');
  select reporting_manager_id into owner_manager
    from public.user_profiles
   where id = task.primary_owner_id;
  from_text := coalesce(focus.short_org_date(task.due_at), 'no date');
  to_text := focus.short_org_date(p_new_due_at);
  reason_text := case when clean_reason is null then '' else format(' Reason: "%s".', clean_reason) end
    -- v329 - the manager sees a pattern, not just the latest move.
    || case when pushed_later and task.due_push_count + 1 >= 2
         then format(' This is move number %s.', task.due_push_count + 1) else '' end;

  insert into public.notifications (
    recipient_id, kind, channel, requires_action, title, body,
    task_id, actor_id, entity_type, entity_id
  )
  select
    recipient.id,
    'due_date_changed',
    'immediate',
    false,
    case
      when recipient.is_owner then format('Due date changed: %s', left(task.title, 120))
      else format('Due date moved: %s', left(task.title, 120))
    end,
    case
      when recipient.is_owner then
        format('%s changed it from %s to %s.%s', actor_name, from_text, to_text, reason_text)
      else
        format(
          '%s moved it from %s to %s.%s%s',
          actor_name,
          from_text,
          to_text,
          case
            when late_days is null then ''
            when late_days <= 0 then ' It was already overdue.'
            when late_days = 1 then ' It was 1 day overdue.'
            else format(' It was %s days overdue.', late_days)
          end,
          reason_text
        )
    end,
    p_task_id,
    actor,
    'task',
    p_task_id
  from (
    select candidate.id, bool_or(candidate.is_owner) as is_owner
      from (
        values
          (task.primary_owner_id, true),
          (owner_manager, false),
          (task.assigned_by, false)
      ) as candidate (id, is_owner)
     where candidate.id is not null
       and candidate.id <> actor
     group by candidate.id
  ) recipient
  join public.user_profiles person
    on person.id = recipient.id
   and person.status = 'active'
  left join public.user_alert_preferences pref
    on pref.user_id = recipient.id
  where (coalesce(pref.due_today_and_deadlines, true) or task.is_mandatory)
    and (recipient.is_owner or postponed);

  -- v190 - steps due with the work moved too.
  moved_day := (task.due_at at time zone zone)::date
               is distinct from (p_new_due_at at time zone zone)::date;
  if moved_day then
    insert into public.notifications (
      recipient_id, kind, channel, requires_action, title, body,
      task_id, actor_id, entity_type, entity_id
    )
    select
      owed.assigned_to,
      'due_date_changed',
      'immediate',
      false,
      'Contribution due date changed',
      format('%s · Part of "%s". %s moved the work from %s to %s, and your %s with it.',
             owed.actions, task.title, actor_name, from_text, to_text,
             case when owed.steps = 1 then 'step' else 'steps' end),
      p_task_id,
      actor,
      'checklist_item',
      owed.first_step
    from (
      select
        item.assigned_to,
        string_agg(item.action, '; ' order by item.position) as actions,
        count(*) as steps,
        (array_agg(item.id order by item.position))[1] as first_step
      from public.task_checklist_items item
      where item.task_id = p_task_id
        and item.due_at is null
        and item.state <> 'completed'
        and item.assigned_to is not null
        and item.assigned_to <> actor
        and item.assigned_to <> task.primary_owner_id
        and not (postponed and item.assigned_to in (
          coalesce(owner_manager, '00000000-0000-0000-0000-000000000000'::uuid),
          coalesce(task.assigned_by, '00000000-0000-0000-0000-000000000000'::uuid)))
      group by item.assigned_to
    ) owed
    join public.user_profiles person
      on person.id = owed.assigned_to
     and person.status = 'active'
    left join public.user_alert_preferences pref
      on pref.user_id = owed.assigned_to
    where coalesce(pref.due_today_and_deadlines, true) or task.is_mandatory;
  end if;

  -- A date back in the future answers the owner's overdue notice.
  if p_new_due_at > now() then
    update public.notifications
       set read_at = now()
     where kind = 'work_overdue'
       and task_id = p_task_id
       and read_at is null;

    update public.notifications notice
       set read_at = now()
      from public.task_checklist_items item
     where item.task_id = p_task_id
       and item.due_at is null
       and notice.entity_id = item.id
       and notice.dedupe_key like 'step_overdue:%'
       and notice.read_at is null;
  end if;

  result := jsonb_build_object(
    'ok', true,
    'code', 'task_due_date_changed',
    'due_at', p_new_due_at,
    'due_is_date_only', p_due_is_date_only,
    'version', task.version + 1,
    'audit_event_id', event_id,
    'changed', true,
    'due_push_count', task.due_push_count + case when pushed_later then 1 else 0 end
  );
  return focus.remember_operation(actor, p_idempotency_key, 'change_task_due_date', result);
end;
$function$;


-- ===========================================================================
-- 6. No start without a date
-- ===========================================================================

create or replace function public.activate_task(
  p_task_id uuid,
  p_expected_version integer,
  p_reason_code public.activation_reason default null,
  p_reason_note text default null,
  p_idempotency_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  actor uuid := auth.uid();
  task record;
  count_before integer;
  count_after integer;
  target integer;
  event_id uuid;
  replayed jsonb;
  result jsonb;
begin
  if actor is null or not focus.is_active_account() then
    return focus.error('not_authorised', 'Sign in with an active account to activate work.');
  end if;

  replayed := focus.replay_operation(actor, p_idempotency_key);
  if replayed is not null then
    return replayed;
  end if;

  select * into task from public.tasks where id = p_task_id for update;

  if not found then
    return focus.error('not_found', 'This work no longer exists.');
  end if;

  if not focus.can_edit_task(p_task_id) then
    return focus.error('not_authorised',
      'You can view this work but you are not authorised to activate it.');
  end if;

  if task.status = 'active' then
    return jsonb_build_object(
      'ok', true, 'code', 'already_active', 'task', focus.task_snapshot(p_task_id));
  end if;

  if task.status not in ('backlog', 'paused') then
    return focus.error('invalid_state',
      'Only Available Work or paused work can be activated.');
  end if;

  if p_expected_version is not null and task.version <> p_expected_version then
    return focus.error('version_conflict',
      'This task was updated by another user. Review the latest information before continuing.',
      jsonb_build_object('current_version', task.version));
  end if;

  -- v329 - work in hand has a date. Without one nothing can remind the owner
  -- before it is late, nothing can call it late, and nobody can plan around
  -- it. Routine occurrences carry the date of their schedule.
  if task.due_at is null and task.work_class <> 'routine_occurrence' then
    return focus.error('due_date_required',
      'Give this work a due date before you start it. The date is what lets the app remind you before it is late.');
  end if;

  count_before := coalesce(focus.active_focus_count(task.primary_owner_id, task.focus_bucket), 0);
  target := coalesce(focus.effective_focus_target(task.primary_owner_id, task.focus_bucket), 0);
  count_after := count_before + 1;

  update public.tasks
     set status = 'active',
         activated_by = actor,
         activated_at = now(),
         over_focus_target = false,
         last_meaningful_update_at = now(),
         version = version + 1
   where id = p_task_id;

  event_id := focus.write_audit(
    p_event_type := 'task_activated'::public.audit_event_type,
    p_actor_id := actor,
    p_task_id := p_task_id,
    p_previous_status := task.status,
    p_new_status := 'active',
    p_bucket := task.focus_bucket,
    p_count_before := count_before,
    p_count_after := count_after,
    p_target := target,
    p_over_target := false,
    p_task_version := task.version + 1,
    p_detail := jsonb_build_object('mandatory', task.is_mandatory)
  );

  result := jsonb_build_object(
    'ok', true,
    'code', 'activated',
    'task', focus.task_snapshot(p_task_id),
    'audit_event_id', event_id,
    'count_before', count_before,
    'count_after', count_after,
    'target', target,
    'over_target', false
  );

  return focus.remember_operation(actor, p_idempotency_key, 'activate_task', result);
end;
$$;

comment on function public.activate_task(uuid, integer, public.activation_reason, text, text) is
  'Move work to Active. v144: the focus target is recorded and gates nothing. '
  'v329: refuses work with no due date (due_date_required), except routine occurrences. '
  'p_reason_code and p_reason_note are accepted and ignored.';


-- ===========================================================================
-- 7. Who asked for it
-- ===========================================================================

alter table public.tasks
  add column requester_department_id uuid references public.departments (id),
  add column requester_name text;

alter table public.tasks
  add constraint tasks_requester_name_length
  check (requester_name is null or length(btrim(requester_name)) between 1 and 120);

comment on column public.tasks.requester_department_id is
  'v329 - the department that asked for this work, when somebody else asked. Null for work the owner started themselves.';
comment on column public.tasks.requester_name is
  'v329 - who asked, in their own words: a name, or a department not in the list.';

alter table public.work_captures
  add column requester_department_id uuid references public.departments (id),
  add column requester_name text;

alter table public.work_captures
  add constraint work_captures_requester_name_length
  check (requester_name is null or length(btrim(requester_name)) between 1 and 120);

create or replace function public.set_task_requester(
  p_task_id uuid,
  p_expected_version integer,
  p_department_id uuid,
  p_requester_name text,
  p_idempotency_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  actor uuid := auth.uid();
  task record;
  replayed jsonb;
  clean_name text := nullif(btrim(coalesce(p_requester_name, '')), '');
  result jsonb;
begin
  if actor is null or not focus.is_active_account() then
    return focus.error('not_authorised', 'Sign in with an active account to change this work.');
  end if;

  replayed := focus.replay_operation(actor, p_idempotency_key);
  if replayed is not null then return replayed; end if;

  select id, version, requester_department_id, requester_name, status
    into task
    from public.tasks
   where id = p_task_id
   for update;

  if not found then
    return focus.error('not_found', 'This work no longer exists.');
  end if;
  if not focus.can_edit_task(p_task_id) then
    return focus.error('not_authorised', 'Only an authorised task editor can say who asked for this work.');
  end if;
  if task.version <> p_expected_version then
    return focus.error('version_conflict', 'This work changed while it was open. Refresh and try again.');
  end if;
  if clean_name is not null and length(clean_name) > 120 then
    return focus.error('validation_failed', 'Keep the name to 120 characters or fewer.');
  end if;
  if p_department_id is not null and not exists (
    select 1 from public.departments where id = p_department_id
  ) then
    return focus.error('validation_failed', 'Choose a department from the list.');
  end if;

  if task.requester_department_id is not distinct from p_department_id
     and task.requester_name is not distinct from clean_name then
    return jsonb_build_object('ok', true, 'code', 'unchanged', 'version', task.version);
  end if;

  update public.tasks
     set requester_department_id = p_department_id,
         requester_name = clean_name,
         version = version + 1
   where id = p_task_id;

  perform focus.write_audit(
    p_event_type := 'task_requester_set',
    p_actor_id := actor,
    p_task_id := p_task_id,
    p_task_version := task.version + 1,
    p_detail := jsonb_build_object(
      'previous_department_id', task.requester_department_id,
      'previous_name', task.requester_name,
      'department_id', p_department_id,
      'name', clean_name
    )
  );

  result := jsonb_build_object('ok', true, 'code', 'requester_set', 'version', task.version + 1);
  return focus.remember_operation(actor, p_idempotency_key, 'set_task_requester', result);
end;
$$;

revoke all on function public.set_task_requester(uuid, integer, uuid, text, text) from public, anon;
grant execute on function public.set_task_requester(uuid, integer, uuid, text, text) to authenticated;


-- confirm_work_capture: v148's definition with three changes, marked v329.
--   * A Quick Action captured with no date is due at the end of today: it is,
--     by its own definition, work that finishes in one go.
--   * Urgent mandatory work with no date is due today, so a safety report is
--     never refused for want of one.
--   * A contribution with no date is due with the work it supports.
--   * Who asked travels from the capture to the task.
CREATE OR REPLACE FUNCTION public.confirm_work_capture(p_capture_id uuid, p_destination capture_destination, p_parent_task_id uuid DEFAULT NULL::uuid, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  actor uuid := auth.uid();
  capture public.work_captures%rowtype;
  profile public.user_profiles%rowtype;
  parent public.tasks%rowtype;
  new_task_id uuid;
  new_proposal_id uuid;
  task_class public.work_class;
  task_bucket public.focus_bucket;
  task_status public.task_status;
  task_origin public.work_origin := 'self_initiated';
  count_before integer := 0;
  count_after integer := 0;
  target integer := 0;
  exceeds_target boolean := false;
  replayed jsonb;
  result jsonb;
  -- v329
  task_due_at timestamptz;
  task_due_is_date_only boolean;
begin
  if actor is null or not focus.is_active_account() then
    return focus.error('not_authorised', 'Sign in with an active account to create work.');
  end if;

  replayed := focus.replay_operation(actor, p_idempotency_key);
  if replayed is not null then return replayed; end if;

  select * into profile from public.user_profiles where id = actor for update;
  select * into capture from public.work_captures where id = p_capture_id for update;

  if not found then
    return focus.error('not_found', 'This captured work no longer exists.');
  end if;
  if capture.captured_by <> actor then
    return focus.error('not_authorised', 'You can confirm only work you captured.');
  end if;
  if capture.status = 'confirmed' then
    return jsonb_build_object('ok', true, 'code', 'already_confirmed',
      'task_id', capture.created_task_id, 'proposal_id', capture.created_proposal_id);
  end if;
  if capture.status <> 'pending_confirmation' then
    return focus.error('invalid_state', 'This capture is no longer awaiting confirmation.');
  end if;
  if p_destination = 'mandatory_operational_action'
     and not (capture.urgency_question_asked and capture.urgency_question_answer is true) then
    return focus.error('invalid_state',
      'Mandatory work requires an explicit yes to the urgent controlled-action question.');
  end if;

  if p_destination in ('major_project_request', 'routine_template_request') then
    insert into public.work_proposals (kind, title, rationale, proposed_by, payload)
    values (
      case when p_destination = 'major_project_request' then 'major_project' else 'routine_template' end,
      capture.title,
      capture.description,
      actor,
      jsonb_build_object('capture_id', capture.id, 'timing_choice', capture.timing_choice,
        'due_at', capture.due_at, 'due_is_date_only', capture.due_is_date_only,
        'recommended_destination', capture.recommended_destination,
        'success_measure', capture.success_measure,
        'expected_months', capture.expected_months,
        'requester_department_id', capture.requester_department_id,
        'requester_name', capture.requester_name)
    ) returning id into new_proposal_id;

    update public.work_captures
       set chosen_destination = p_destination, status = 'confirmed', resolved_at = now(),
           created_proposal_id = new_proposal_id
     where id = capture.id;

    perform focus.write_audit(
      p_event_type := 'task_classified', p_actor_id := actor,
      p_detail := jsonb_build_object('capture_id', capture.id, 'proposal_id', new_proposal_id,
        'recommended_destination', capture.recommended_destination,
        'chosen_destination', p_destination));

    perform focus.notify(profile.reporting_manager_id, 'manager_decision_required', 'immediate', true,
      'Work proposal needs review', format('%s proposed "%s".', profile.full_name, capture.title),
      null, null, actor);

    result := jsonb_build_object('ok', true, 'code', 'proposal_created',
      'proposal_id', new_proposal_id, 'destination', p_destination);
    return focus.remember_operation(actor, p_idempotency_key, 'confirm_work_capture', result);
  end if;

  case p_destination
    when 'quick_action' then
      task_class := 'quick_action'; task_bucket := null; task_status := 'active';
    when 'operational_available_work' then
      task_class := 'operational_action'; task_bucket := 'operational'; task_status := 'backlog';
    when 'self_development_plan' then
      task_class := 'self_development'; task_bucket := 'self_development'; task_status := 'backlog';
    when 'collaborative_contribution' then
      task_class := 'collaborative_contribution'; task_bucket := null; task_status := 'active';
      if p_parent_task_id is null then
        return focus.error('validation_failed', 'Choose the existing task this contribution supports.');
      end if;
      select * into parent from public.tasks where id = p_parent_task_id for update;
      if not found or not focus.can_view_task(p_parent_task_id) or parent.primary_owner_id = actor
         or parent.status in ('completed', 'cancelled') then
        return focus.error('invalid_state', 'Choose active work owned by someone else.');
      end if;
      task_origin := 'collaborative';
    when 'mandatory_operational_action' then
      task_class := 'operational_action'; task_bucket := 'operational'; task_status := 'active';
      count_before := focus.active_focus_count(actor, 'operational');
      target := focus.effective_focus_target(actor, 'operational');
      count_after := count_before + 1;
      exceeds_target := count_after > target;
    else
      return focus.error('validation_failed', 'Choose a supported work type.');
  end case;

  -- v329 - work that starts now has a date.
  task_due_at := capture.due_at;
  task_due_is_date_only := capture.due_is_date_only;
  if task_status = 'active' and task_due_at is null then
    if p_destination = 'collaborative_contribution' and parent.due_at is not null then
      task_due_at := parent.due_at;
      task_due_is_date_only := parent.due_is_date_only;
    else
      task_due_at := ((((now() at time zone focus.org_time_zone())::date + 1)::timestamp
                       - interval '1 millisecond') at time zone focus.org_time_zone());
      task_due_is_date_only := true;
    end if;
  end if;

  insert into public.tasks (
    title, description, next_action, status, work_class, focus_bucket, origin, urgency,
    primary_owner_id, created_by, due_at, due_is_date_only, is_mandatory,
    mandatory_justification, activated_by, activated_at, over_focus_target,
    classification_rule_code, classification_rule_text,
    completion_evidence_rule, completion_evidence_instruction,
    requester_department_id, requester_name
  ) values (
    capture.title, capture.description,
    case when p_destination = 'mandatory_operational_action'
      then 'Apply immediate control and update the manager'
      when task_status = 'active' then 'Complete this action'
      else 'Review and activate when ready' end,
    task_status, task_class, task_bucket, task_origin,
    case when p_destination = 'mandatory_operational_action'
      then 'critical'::public.urgency_level else 'normal'::public.urgency_level end,
    actor, actor, task_due_at, task_due_is_date_only,
    p_destination = 'mandatory_operational_action',
    case when p_destination = 'mandatory_operational_action' then capture.recommendation_reason else null end,
    case when task_status = 'active' then actor else null end,
    case when task_status = 'active' then now() else null end,
    exceeds_target,
    capture.classification_rule_code, capture.classification_rule_text,
    coalesce(capture.completion_evidence_rule, 'optional'),
    nullif(btrim(coalesce(capture.completion_evidence_instruction, '')), ''),
    capture.requester_department_id, capture.requester_name
  ) returning id into new_task_id;

  if p_destination = 'collaborative_contribution' then
    insert into public.task_collaborators (task_id, user_id, added_by)
    values (p_parent_task_id, actor, actor) on conflict (task_id, user_id) do nothing;
    insert into public.task_relations (task_id, related_task_id, relation, created_by)
    values (new_task_id, p_parent_task_id, 'related', actor);
  end if;

  insert into public.attachments (
    task_id, storage_bucket, storage_path, file_name, mime_type, byte_size, uploaded_by
  )
  select new_task_id, storage_bucket, storage_path, file_name, mime_type, byte_size, actor
    from public.work_capture_attachments where capture_id = capture.id;
  delete from public.work_capture_attachments where capture_id = capture.id;

  update public.work_captures
     set chosen_destination = p_destination, parent_task_id = p_parent_task_id,
         status = 'confirmed', resolved_at = now(), created_task_id = new_task_id
   where id = capture.id;

  perform focus.write_audit(p_event_type := 'task_created', p_actor_id := actor,
    p_task_id := new_task_id, p_new_status := task_status, p_bucket := task_bucket,
    p_task_version := 1, p_detail := jsonb_build_object(
      'capture_id', capture.id,
      'due_defaulted', capture.due_at is null and task_due_at is not null));
  perform focus.write_audit(p_event_type := 'task_classified', p_actor_id := actor,
    p_task_id := new_task_id, p_new_status := task_status, p_bucket := task_bucket,
    p_task_version := 1, p_detail := jsonb_build_object(
      'capture_id', capture.id, 'recommended_destination', capture.recommended_destination,
      'chosen_destination', p_destination));

  if p_destination = 'mandatory_operational_action' then
    perform focus.write_audit(
      p_event_type := 'task_activated'::public.audit_event_type,
      p_actor_id := actor, p_task_id := new_task_id, p_new_status := 'active',
      p_bucket := 'operational', p_count_before := count_before, p_count_after := count_after,
      p_target := target, p_over_target := exceeds_target, p_task_version := 1,
      p_detail := jsonb_build_object('mandatory', true, 'capture_id', capture.id));
    perform focus.notify(profile.reporting_manager_id, 'mandatory_action', 'immediate', true,
      'Mandatory action created', format('%s created mandatory work: "%s".', profile.full_name, capture.title),
      new_task_id, null, actor);
  end if;

  result := jsonb_build_object('ok', true, 'code', 'work_created', 'task_id', new_task_id,
    'destination', p_destination, 'over_target', exceeds_target);
  return focus.remember_operation(actor, p_idempotency_key, 'confirm_work_capture', result);
end;
$function$;


-- ===========================================================================
-- 8. Small work already done
-- ===========================================================================

create table public.work_log_entries (
  id uuid primary key default extensions.gen_random_uuid(),
  logged_by uuid not null references public.user_profiles (id),
  done_on date not null,
  title text not null,
  note text,
  requester_department_id uuid references public.departments (id),
  requester_name text,
  effort_minutes integer not null,
  created_at timestamptz not null default now(),
  removed_at timestamptz,
  removed_by uuid references public.user_profiles (id),

  constraint work_log_entries_title_length check (length(btrim(title)) between 1 and 200),
  constraint work_log_entries_note_length check (note is null or length(note) <= 2000),
  constraint work_log_entries_requester_name_length
    check (requester_name is null or length(btrim(requester_name)) between 1 and 120),
  constraint work_log_entries_effort check (effort_minutes between 5 and 960),
  constraint work_log_entries_removed_consistent
    check ((removed_at is null) = (removed_by is null))
);

comment on table public.work_log_entries is
  'v329 - small work somebody has already done and wants on the record: support for another department or their own, a quick fix, an ad-hoc request. Not a task: it has no lifecycle, only who did it, when, for whom and how long it took. Written only by log_done_work and remove_logged_work.';

create index work_log_entries_person_idx
  on public.work_log_entries (logged_by, done_on desc)
  where removed_at is null;

alter table public.work_log_entries enable row level security;
revoke all on public.work_log_entries from anon, authenticated;
grant select on public.work_log_entries to authenticated;
grant select, insert, update, delete on public.work_log_entries to service_role;

-- Seen by the person who logged it and by whoever may see that person's
-- work: the same reporting tree and grants as their tasks.
create policy work_log_entries_read on public.work_log_entries
  for select to authenticated
  using (
        logged_by = (select auth.uid())
     or (select focus.is_admin())
     or logged_by = any ((select focus.visible_user_id_array())::uuid[])
  );

create or replace function public.log_done_work(
  p_title text,
  p_done_on date,
  p_effort_minutes integer,
  p_requester_department_id uuid default null,
  p_requester_name text default null,
  p_note text default null,
  p_idempotency_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  actor uuid := auth.uid();
  replayed jsonb;
  today date := (now() at time zone focus.org_time_zone())::date;
  clean_title text := nullif(btrim(coalesce(p_title, '')), '');
  clean_name text := nullif(btrim(coalesce(p_requester_name, '')), '');
  clean_note text := nullif(btrim(coalesce(p_note, '')), '');
  new_id uuid;
  result jsonb;
begin
  if actor is null or not focus.is_active_account() then
    return focus.error('not_authorised', 'Sign in with an active account to log work.');
  end if;

  replayed := focus.replay_operation(actor, p_idempotency_key);
  if replayed is not null then return replayed; end if;

  if clean_title is null then
    return focus.error('validation_failed', 'Say what you did.');
  end if;
  if length(clean_title) > 200 then
    return focus.error('validation_failed', 'Keep it to 200 characters or fewer.');
  end if;
  if p_done_on is null or p_done_on > today then
    return focus.error('validation_failed', 'Choose the day you did it. It cannot be in the future.');
  end if;
  if p_done_on < today - 60 then
    return focus.error('validation_failed', 'Only work from the last 60 days can be logged.');
  end if;
  if p_effort_minutes is null or p_effort_minutes < 5 or p_effort_minutes > 960 then
    return focus.error('validation_failed', 'Choose how long it took.');
  end if;
  if clean_name is not null and length(clean_name) > 120 then
    return focus.error('validation_failed', 'Keep the name to 120 characters or fewer.');
  end if;
  if clean_note is not null and length(clean_note) > 2000 then
    return focus.error('validation_failed', 'Keep the note to 2,000 characters or fewer.');
  end if;
  if p_requester_department_id is not null and not exists (
    select 1 from public.departments where id = p_requester_department_id
  ) then
    return focus.error('validation_failed', 'Choose a department from the list.');
  end if;

  insert into public.work_log_entries (
    logged_by, done_on, title, note, requester_department_id, requester_name, effort_minutes
  ) values (
    actor, p_done_on, clean_title, clean_note, p_requester_department_id, clean_name, p_effort_minutes
  )
  returning id into new_id;

  perform focus.write_audit(
    p_event_type := 'work_logged',
    p_actor_id := actor,
    p_subject_user_id := actor,
    p_detail := jsonb_build_object(
      'entry_id', new_id,
      'done_on', p_done_on,
      'effort_minutes', p_effort_minutes,
      'requester_department_id', p_requester_department_id
    )
  );

  result := jsonb_build_object('ok', true, 'code', 'work_logged', 'entry_id', new_id);
  return focus.remember_operation(actor, p_idempotency_key, 'log_done_work', result);
end;
$$;

revoke all on function public.log_done_work(text, date, integer, uuid, text, text, text) from public, anon;
grant execute on function public.log_done_work(text, date, integer, uuid, text, text, text) to authenticated;

create or replace function public.remove_logged_work(
  p_entry_id uuid,
  p_idempotency_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  actor uuid := auth.uid();
  replayed jsonb;
  entry public.work_log_entries%rowtype;
  result jsonb;
begin
  if actor is null or not focus.is_active_account() then
    return focus.error('not_authorised', 'Sign in with an active account to change your log.');
  end if;

  replayed := focus.replay_operation(actor, p_idempotency_key);
  if replayed is not null then return replayed; end if;

  select * into entry from public.work_log_entries where id = p_entry_id for update;
  if not found or entry.removed_at is not null then
    return focus.error('not_found', 'This entry is no longer in your log.');
  end if;
  if entry.logged_by <> actor then
    return focus.error('not_authorised', 'Only the person who logged this work can remove it.');
  end if;

  update public.work_log_entries
     set removed_at = now(), removed_by = actor
   where id = p_entry_id;

  perform focus.write_audit(
    p_event_type := 'work_log_removed',
    p_actor_id := actor,
    p_subject_user_id := actor,
    p_detail := jsonb_build_object('entry_id', p_entry_id, 'title', entry.title, 'done_on', entry.done_on)
  );

  result := jsonb_build_object('ok', true, 'code', 'work_log_removed');
  return focus.remember_operation(actor, p_idempotency_key, 'remove_logged_work', result);
end;
$$;

revoke all on function public.remove_logged_work(uuid, text) from public, anon;
grant execute on function public.remove_logged_work(uuid, text) to authenticated;


-- ===========================================================================
-- 9. The follow-through numbers
-- ===========================================================================

-- One row per person the caller may see (themselves included), over the last
-- `p_days`. Counts, never a score: the conversation is the manager's to have.
--
--   completed_with_due   finished in the window and had a due date
--   completed_on_time    of those, finished on or before the due day
--   open_overdue         open now and past the due date
--   active_stale         active with no update for the stale threshold
--   active_no_due        active with no due date (started before v329)
--   dates_pushed         moves of a due date to a later day in the window
--   logged_jobs          small finished jobs logged in the window
--   logged_minutes       their total time
create or replace function public.follow_through_summary(p_days integer default 90)
returns table (
  person_id uuid,
  full_name text,
  completed_with_due integer,
  completed_on_time integer,
  open_overdue integer,
  active_stale integer,
  active_no_due integer,
  dates_pushed integer,
  logged_jobs integer,
  logged_minutes integer
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with params as (
    select
      greatest(1, least(coalesce(p_days, 90), 366)) as days,
      focus.org_time_zone() as zone,
      focus.stale_threshold_days() as stale_days
  ),
  people as (
    select p.id, p.full_name
      from public.user_profiles p
     where p.status = 'active'
       and (select focus.is_active_account())
       and (
             p.id = (select auth.uid())
          or (select focus.is_admin())
          or p.id = any ((select focus.visible_user_id_array())::uuid[])
       )
  )
  select
    people.id,
    people.full_name,
    coalesce(done.with_due, 0),
    coalesce(done.on_time, 0),
    coalesce(open_work.overdue, 0),
    coalesce(open_work.stale, 0),
    coalesce(open_work.no_due, 0),
    coalesce(pushes.n, 0),
    coalesce(logged.jobs, 0),
    coalesce(logged.minutes, 0)
  from people
  cross join params
  left join lateral (
    select
      count(*)::integer as with_due,
      count(*) filter (
        where (t.completed_at at time zone params.zone)::date <= (t.due_at at time zone params.zone)::date
      )::integer as on_time
    from public.tasks t
    where coalesce(t.completed_owner_id, t.primary_owner_id) = people.id
      and t.status = 'completed'
      and t.deleted_at is null
      and t.work_class <> 'routine_occurrence'
      and t.due_at is not null
      and t.completed_at >= now() - make_interval(days => params.days)
  ) done on true
  left join lateral (
    select
      count(*) filter (where t.due_at is not null and t.due_at < now())::integer as overdue,
      count(*) filter (
        where t.status = 'active'
          and t.last_meaningful_update_at < now() - make_interval(days => params.stale_days)
      )::integer as stale,
      count(*) filter (where t.status = 'active' and t.due_at is null)::integer as no_due
    from public.tasks t
    where t.primary_owner_id = people.id
      and t.status in ('active', 'paused', 'backlog')
      and t.deleted_at is null
      and t.work_class <> 'routine_occurrence'
  ) open_work on true
  left join lateral (
    select count(*)::integer as n
      from public.audit_events e
      join public.tasks t on t.id = e.task_id
     where e.event_type = 'task_due_date_changed'
       and t.primary_owner_id = people.id
       and e.occurred_at >= now() - make_interval(days => params.days)
       and e.detail ->> 'previous_due_at' is not null
       and ((e.detail ->> 'new_due_at')::timestamptz at time zone params.zone)::date
           > ((e.detail ->> 'previous_due_at')::timestamptz at time zone params.zone)::date
  ) pushes on true
  left join lateral (
    select count(*)::integer as jobs, coalesce(sum(w.effort_minutes), 0)::integer as minutes
      from public.work_log_entries w
     where w.logged_by = people.id
       and w.removed_at is null
       and w.done_on >= (now() at time zone params.zone)::date - params.days
  ) logged on true
  order by people.full_name;
$$;

comment on function public.follow_through_summary(integer) is
  'v329 - per person the caller may see: on-time completion, overdue, quiet and undated work, dates pushed later, and logged small work, over the last p_days. Counts only.';

revoke all on function public.follow_through_summary(integer) from public, anon;
grant execute on function public.follow_through_summary(integer) to authenticated, service_role;
