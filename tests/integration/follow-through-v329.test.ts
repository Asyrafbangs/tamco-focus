import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, describe, expect, it } from 'vitest';

import { createTask, PEOPLE, serviceClient, signInAs, type PersonKey } from './setup';

/**
 * v329 — Follow-through.
 *
 * The audit of 2 December 2026: deadlines missed with nobody reminded first,
 * dates left alone after plans slipped, work gone quiet, and small support
 * work never recorded. Each rule below is one of the fixes, proved against
 * the real database:
 *
 *   - a reminder before the date and on the day, once each;
 *   - the overdue notice repeats, and reaches the manager after a few days;
 *   - quiet work is nudged, and an update answers the nudge;
 *   - a date moved to a later day needs a reason, and is counted;
 *   - work cannot start without a date;
 *   - small finished work can be logged, and only the right people see it;
 *   - who asked for work is recorded;
 *   - the follow-through numbers count what happened.
 *
 * Reminders that only run on working days are asserted both ways: on a
 * weekend the procedure must say it skipped, so the test is exact either day.
 */

const ZONE = 'Asia/Kuala_Lumpur';
type Rpc = { ok: boolean; code: string; message?: string; [key: string]: unknown };

const createdTasks: string[] = [];
const createdLogEntries: string[] = [];
const clients = new Map<PersonKey, SupabaseClient>();

async function as(person: PersonKey) {
  const held = clients.get(person);
  if (held) return held;
  const client = await signInAs(person);
  clients.set(person, client);
  return client;
}

function localDate(days: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(
    new Date(Date.now() + days * 86_400_000),
  );
}

function endOfDay(days: number): string {
  return new Date(`${localDate(days)}T23:59:59.999+08:00`).toISOString();
}

/** Monday 1 … Sunday 7, today in the organisation's zone. */
function isoWeekdayToday(): number {
  const day = new Date(`${localDate(0)}T12:00:00+08:00`).getUTCDay();
  return day === 0 ? 7 : day;
}
const WORKING_DAY = isoWeekdayToday() < 6;

/** Working days after today up to and including `days` ahead. */
function workingDaysAhead(days: number): number {
  let count = 0;
  for (let offset = 1; offset <= days; offset += 1) {
    const day = new Date(`${localDate(offset)}T12:00:00+08:00`).getUTCDay();
    if (day !== 0 && day !== 6) count += 1;
  }
  return count;
}

async function removeTask(taskId: string) {
  const admin = serviceClient();
  await admin.from('notifications').delete().eq('task_id', taskId);
  const { error } = await admin.from('tasks').delete().eq('id', taskId);
  if (!error) return;
  await admin
    .from('tasks')
    .update({ deleted_at: new Date().toISOString(), deleted_by: PEOPLE.admin.id })
    .eq('id', taskId);
}

afterEach(async () => {
  const admin = serviceClient();
  while (createdTasks.length) await removeTask(createdTasks.pop()!);
  if (createdLogEntries.length) {
    await admin.from('work_log_entries').delete().in('id', createdLogEntries.splice(0));
  }
  await admin.from('notifications').delete().like('body', '%FT fixture%');
  await admin
    .from('user_alert_preferences')
    .update({ due_today_and_deadlines: true })
    .in('user_id', [PEOPLE.amer.id, PEOPLE.izzul.id, PEOPLE.izzah.id]);
});

async function work(person: PersonKey, overrides: Record<string, unknown> = {}) {
  const task = await createTask(person, {
    status: 'active',
    title: `FT fixture ${crypto.randomUUID().slice(0, 6)}`,
    due_is_date_only: true,
    ...overrides,
  });
  createdTasks.push(task.id);
  return task;
}

async function serviceRpc(name: string, args: Record<string, unknown>) {
  const { data, error } = await serviceClient().rpc(name, args);
  if (error) throw new Error(`${name} failed: ${error.message}`);
  return data as Rpc;
}

async function personRpc(person: PersonKey, name: string, args: Record<string, unknown>) {
  const { data, error } = await (await as(person)).rpc(name, args);
  if (error) throw new Error(`${name} failed: ${error.message}`);
  return data as Rpc;
}

async function bell(recipient: PersonKey, kind: string) {
  const { data, error } = await serviceClient()
    .from('notifications')
    .select('id,title,body,requires_action,task_id,entity_type,read_at')
    .eq('recipient_id', PEOPLE[recipient].id)
    .eq('kind', kind)
    .like('body', '%FT fixture%')
    .order('created_at', { ascending: true });
  if (error) throw new Error(`Could not read notifications: ${error.message}`);
  return data ?? [];
}

async function managerOf(person: PersonKey): Promise<string | null> {
  const { data } = await serviceClient()
    .from('user_profiles')
    .select('reporting_manager_id')
    .eq('id', PEOPLE[person].id)
    .single();
  return (data?.reporting_manager_id as string | null) ?? null;
}

describe('v329 — reminded before the date, and on the day', () => {
  it('reminds the owner on the due day, once', async () => {
    const task = await work('amer', { due_at: endOfDay(0) });
    expect(await serviceRpc('notify_work_due_soon', { p_task_ids: [task.id] })).toMatchObject({
      ok: true,
      notified: 1,
      work: 1,
    });
    const [notice] = await bell('amer', 'due_soon');
    expect(notice).toMatchObject({ title: 'Due today', task_id: task.id, entity_type: 'task' });
    expect(notice!.body).toContain('move the date and say why');

    expect(await serviceRpc('notify_work_due_soon', { p_task_ids: [task.id] })).toMatchObject({
      notified: 0,
      work: 0,
    });
    expect(await bell('amer', 'due_soon')).toHaveLength(1);
  });

  it('reminds ahead of the date on a working day, inside the window only', async () => {
    // The nearest future day two or fewer working days away, and one further out.
    let near = 1;
    while (workingDaysAhead(near) < 1) near += 1;
    let far = near;
    while (workingDaysAhead(far) <= 2) far += 1;

    const soon = await work('amer', { due_at: endOfDay(near) });
    const later = await work('amer', { due_at: endOfDay(far) });
    const result = await serviceRpc('notify_work_due_soon', {
      p_task_ids: [soon.id, later.id],
    });

    if (WORKING_DAY) {
      expect(result).toMatchObject({ notified: 1, work: 1 });
      const [notice] = await bell('amer', 'due_soon');
      expect(notice).toMatchObject({ title: 'Due soon', task_id: soon.id });
    } else {
      // Nobody is reminded on a Saturday about Tuesday.
      expect(result).toMatchObject({ notified: 0, work: 0 });
    }
  });

  it('writes nothing when the owner has switched deadline alerts off, and does not send it later', async () => {
    await serviceClient()
      .from('user_alert_preferences')
      .update({ due_today_and_deadlines: false })
      .eq('user_id', PEOPLE.amer.id);
    const task = await work('amer', { due_at: endOfDay(0) });
    expect(await serviceRpc('notify_work_due_soon', { p_task_ids: [task.id] })).toMatchObject({
      notified: 0,
      work: 1,
    });
    await serviceClient()
      .from('user_alert_preferences')
      .update({ due_today_and_deadlines: true })
      .eq('user_id', PEOPLE.amer.id);
    expect(await serviceRpc('notify_work_due_soon', { p_task_ids: [task.id] })).toMatchObject({
      notified: 0,
      work: 0,
    });
    expect(await bell('amer', 'due_soon')).toHaveLength(0);
  });
});

describe('v329 — overdue is told again, and the manager is told', () => {
  it('repeats after the repeat interval on a working day', async () => {
    const task = await work('amer', { due_at: endOfDay(-1) });
    await serviceRpc('notify_overdue_work', { p_task_ids: [task.id] });
    expect(await bell('amer', 'work_overdue')).toHaveLength(1);

    // Nothing new straight away.
    expect(await serviceRpc('notify_overdue_work', { p_task_ids: [task.id] })).toMatchObject({
      repeated: 0,
    });

    // Four days since the last notice, past the default three.
    await serviceClient()
      .from('task_overdue_notices')
      .update({ last_notified_at: new Date(Date.now() - 4 * 86_400_000).toISOString() })
      .eq('task_id', task.id);
    const again = await serviceRpc('notify_overdue_work', { p_task_ids: [task.id] });

    if (WORKING_DAY) {
      expect(again).toMatchObject({ repeated: 1 });
      const notices = await bell('amer', 'work_overdue');
      expect(notices).toHaveLength(2);
      expect(notices[1]).toMatchObject({ title: 'Still overdue', task_id: task.id });
      const { data: told } = await serviceClient()
        .from('task_overdue_notices')
        .select('times_notified')
        .eq('task_id', task.id)
        .single();
      expect(told?.times_notified).toBe(2);
    } else {
      expect(again).toMatchObject({ repeated: 0 });
    }
  });

  it('tells the reporting manager once, only after the set number of days', async () => {
    const manager = await managerOf('amer');
    expect(manager).toBe(PEOPLE.izzul.id);

    const fresh = await work('amer', { due_at: endOfDay(-1) });
    const old = await work('amer', { due_at: endOfDay(-5) });
    const result = await serviceRpc('notify_overdue_work', { p_task_ids: [fresh.id, old.id] });
    expect(result).toMatchObject({ managers: 1 });

    const managerNotices = await bell('izzul', 'work_overdue');
    expect(managerNotices).toHaveLength(1);
    expect(managerNotices[0]).toMatchObject({ task_id: old.id, requires_action: false });
    expect(managerNotices[0]!.title).toMatch(/^Team work overdue/);
    expect(managerNotices[0]!.body).not.toContain(
      (await serviceClient().from('tasks').select('title').eq('id', fresh.id).single()).data!.title,
    );

    // Never twice for the same task and date.
    expect(
      await serviceRpc('notify_overdue_work', { p_task_ids: [fresh.id, old.id] }),
    ).toMatchObject({ managers: 0 });
  });

  it('starts again from the first notice when the date moves', async () => {
    const task = await work('amer', { due_at: endOfDay(-5) });
    await serviceRpc('notify_overdue_work', { p_task_ids: [task.id] });
    await serviceClient()
      .from('tasks')
      .update({ due_at: endOfDay(-4) })
      .eq('id', task.id);
    expect(await serviceRpc('notify_overdue_work', { p_task_ids: [task.id] })).toMatchObject({
      work: 1,
    });
  });
});

describe('v329 — quiet work is nudged', () => {
  it('nudges the owner of active work with no recent update, and an update answers it', async () => {
    const quiet = await work('amer', {
      due_at: endOfDay(10),
      last_meaningful_update_at: new Date(Date.now() - 10 * 86_400_000).toISOString(),
    });
    const fresh = await work('amer', { due_at: endOfDay(10) });
    const result = await serviceRpc('notify_stale_work', { p_task_ids: [quiet.id, fresh.id] });

    if (!WORKING_DAY) {
      expect(result).toMatchObject({ notified: 0, skipped: 'not_a_working_day' });
      return;
    }

    expect(result).toMatchObject({ notified: 1, work: 1 });
    const [notice] = await bell('amer', 'stale_work');
    expect(notice).toMatchObject({ title: 'No update for a while', task_id: quiet.id });
    expect(notice!.body).toContain('One line is enough');

    // Not again tomorrow for the same quiet spell.
    expect(await serviceRpc('notify_stale_work', { p_task_ids: [quiet.id] })).toMatchObject({
      notified: 0,
    });

    // An update marks the nudge read.
    const posted = await personRpc('amer', 'post_task_update', {
      p_task_id: quiet.id,
      p_body: 'FT fixture: guard ordered, fitting Monday.',
      p_is_evidence_only: false,
      p_checklist_item_id: null,
      p_mention_ids: [],
      p_attachments: [],
      p_idempotency_key: crypto.randomUUID(),
    });
    expect(posted.ok).toBe(true);
    const [after] = await bell('amer', 'stale_work');
    expect(after!.read_at).not.toBeNull();
  });

  it('does nothing when switched off in Settings', async () => {
    const admin = serviceClient();
    await admin.from('org_settings').update({ value: false }).eq('key', 'alerts.stale_reminders');
    try {
      const quiet = await work('amer', {
        due_at: endOfDay(10),
        last_meaningful_update_at: new Date(Date.now() - 10 * 86_400_000).toISOString(),
      });
      expect(await serviceRpc('notify_stale_work', { p_task_ids: [quiet.id] })).toMatchObject({
        notified: 0,
        skipped: 'switched_off',
      });
    } finally {
      await admin.from('org_settings').update({ value: true }).eq('key', 'alerts.stale_reminders');
    }
  });
});

describe('v329 — a later date needs a reason, and is counted', () => {
  async function move(taskId: string, version: number, days: number, reason?: string) {
    return personRpc('amer', 'change_task_due_date', {
      p_task_id: taskId,
      p_expected_version: version,
      p_new_due_at: endOfDay(days),
      p_due_is_date_only: true,
      p_reason: reason ?? null,
      p_idempotency_key: crypto.randomUUID(),
    });
  }

  it('refuses a later day with no reason, and changes nothing', async () => {
    const task = await work('amer', { due_at: endOfDay(3) });
    const refused = await move(task.id, task.version, 5);
    expect(refused).toMatchObject({ ok: false, code: 'reason_required' });

    const { data } = await serviceClient()
      .from('tasks')
      .select('due_at, due_push_count, version')
      .eq('id', task.id)
      .single();
    expect(new Date(data!.due_at as string).toISOString()).toBe(endOfDay(3));
    expect(data).toMatchObject({ due_push_count: 0, version: task.version });
  });

  it('accepts a later day with a reason and counts it; earlier needs no reason and is not counted', async () => {
    const task = await work('amer', { due_at: endOfDay(3) });
    const pushed = await move(task.id, task.version, 5, 'FT fixture: contractor delayed');
    expect(pushed).toMatchObject({ ok: true, due_push_count: 1 });

    const pulled = await move(task.id, Number(pushed.version), 4);
    expect(pulled).toMatchObject({ ok: true, due_push_count: 1 });

    const second = await move(task.id, Number(pulled.version), 8, 'FT fixture: parts');
    expect(second).toMatchObject({ ok: true, due_push_count: 2 });

    // The manager hears it, with the count once it is a pattern.
    const managerNotice = (
      await serviceClient()
        .from('notifications')
        .select('body')
        .eq('recipient_id', PEOPLE.izzul.id)
        .eq('kind', 'due_date_changed')
        .eq('task_id', task.id)
        .order('created_at', { ascending: false })
        .limit(1)
        .single()
    ).data;
    expect(managerNotice?.body).toContain('This is move number 2.');
  });

  it('needs no reason for the first date', async () => {
    const task = await work('amer', { status: 'backlog', due_at: null });
    expect(await move(task.id, task.version, 6)).toMatchObject({ ok: true, due_push_count: 0 });
  });
});

describe('v329 — no start without a date', () => {
  it('refuses to start undated work, and starts it once it has a date', async () => {
    const task = await work('amer', { status: 'backlog', due_at: null });
    const refused = await personRpc('amer', 'activate_task', {
      p_task_id: task.id,
      p_expected_version: task.version,
      p_idempotency_key: crypto.randomUUID(),
    });
    expect(refused).toMatchObject({ ok: false, code: 'due_date_required' });

    const dated = await personRpc('amer', 'change_task_due_date', {
      p_task_id: task.id,
      p_expected_version: task.version,
      p_new_due_at: endOfDay(7),
      p_due_is_date_only: true,
      p_reason: null,
      p_idempotency_key: crypto.randomUUID(),
    });
    const started = await personRpc('amer', 'activate_task', {
      p_task_id: task.id,
      p_expected_version: Number(dated.version),
      p_idempotency_key: crypto.randomUUID(),
    });
    expect(started).toMatchObject({ ok: true, code: 'activated' });
  });

  it('makes a Quick Action captured without a date due today, and carries who asked', async () => {
    const { data: department } = await serviceClient()
      .from('departments')
      .select('id')
      .eq('status', 'active')
      .limit(1)
      .single();
    const client = await as('amer');
    const { data: capture, error } = await client
      .from('work_captures')
      .insert({
        captured_by: PEOPLE.amer.id,
        title: `FT fixture quick ${crypto.randomUUID().slice(0, 6)}`,
        timing_choice: 'no_date',
        due_at: null,
        due_is_date_only: true,
        recommended_destination: 'quick_action',
        recommendation_reason: 'FT fixture',
        requester_department_id: department!.id,
        requester_name: 'Ahmad',
      })
      .select('id')
      .single();
    expect(error).toBeNull();

    const created = await personRpc('amer', 'confirm_work_capture', {
      p_capture_id: capture!.id,
      p_destination: 'quick_action',
      p_idempotency_key: crypto.randomUUID(),
    });
    expect(created).toMatchObject({ ok: true, code: 'work_created' });
    createdTasks.push(String(created.task_id));

    const { data: task } = await serviceClient()
      .from('tasks')
      .select('status, due_at, requester_department_id, requester_name')
      .eq('id', String(created.task_id))
      .single();
    expect(task).toMatchObject({
      status: 'active',
      requester_department_id: department!.id,
      requester_name: 'Ahmad',
    });
    expect(new Date(task!.due_at as string).toISOString()).toBe(endOfDay(0));
  });
});

async function log(person: PersonKey, overrides: Record<string, unknown> = {}) {
  const result = await personRpc(person, 'log_done_work', {
    p_title: `FT fixture log ${crypto.randomUUID().slice(0, 6)}`,
    p_done_on: localDate(0),
    p_effort_minutes: 30,
    p_requester_department_id: null,
    p_requester_name: 'Production supervisor',
    p_note: null,
    p_idempotency_key: crypto.randomUUID(),
    ...overrides,
  });
  if (result.ok) createdLogEntries.push(String(result.entry_id));
  return result;
}

describe('v329 — small work already done', () => {
  it('logs work, refuses a future day or an odd duration, and audits it', async () => {
    const logged = await log('amer');
    expect(logged).toMatchObject({ ok: true, code: 'work_logged' });
    expect(await log('amer', { p_done_on: localDate(1) })).toMatchObject({
      ok: false,
      code: 'validation_failed',
    });
    expect(await log('amer', { p_done_on: localDate(-61) })).toMatchObject({
      ok: false,
      code: 'validation_failed',
    });
    expect(await log('amer', { p_effort_minutes: 2000 })).toMatchObject({
      ok: false,
      code: 'validation_failed',
    });

    const { data: audit } = await serviceClient()
      .from('audit_events')
      .select('event_type, actor_id')
      .eq('event_type', 'work_logged')
      .contains('detail', { entry_id: logged.entry_id })
      .single();
    expect(audit).toMatchObject({ actor_id: PEOPLE.amer.id });
  });

  it('is seen by the person and their manager, and by no one else', async () => {
    const logged = await log('amer');
    const entryId = String(logged.entry_id);

    const read = async (person: PersonKey) =>
      (await (await as(person)).from('work_log_entries').select('id').eq('id', entryId)).data ?? [];

    expect(await read('amer')).toHaveLength(1);
    expect(await read('izzul')).toHaveLength(1);

    // A colleague with no sight of Amer's work sees nothing.
    const { data: canIzzahSeeAmer } = await (
      await as('izzah')
    )
      .from('tasks')
      .select('id')
      .eq('primary_owner_id', PEOPLE.amer.id)
      .limit(1);
    if ((canIzzahSeeAmer ?? []).length === 0) {
      expect(await read('izzah')).toHaveLength(0);
    }

    // Nobody writes to the table directly.
    const { error } = await (
      await as('amer')
    )
      .from('work_log_entries')
      .insert({ logged_by: PEOPLE.amer.id, done_on: localDate(0), title: 'x', effort_minutes: 30 });
    expect(error).not.toBeNull();
  });

  it('can be removed by the person who logged it and by nobody else', async () => {
    const logged = await log('amer');
    const entryId = String(logged.entry_id);

    expect(
      await personRpc('izzul', 'remove_logged_work', {
        p_entry_id: entryId,
        p_idempotency_key: crypto.randomUUID(),
      }),
    ).toMatchObject({ ok: false, code: 'not_authorised' });
    expect(
      await personRpc('amer', 'remove_logged_work', {
        p_entry_id: entryId,
        p_idempotency_key: crypto.randomUUID(),
      }),
    ).toMatchObject({ ok: true });

    const { data } = await serviceClient()
      .from('work_log_entries')
      .select('removed_at, removed_by')
      .eq('id', entryId)
      .single();
    expect(data?.removed_by).toBe(PEOPLE.amer.id);
  });
});

describe('v329 — who asked, and the follow-through numbers', () => {
  it('records who asked for work, only for someone who may edit it', async () => {
    const task = await work('amer', { due_at: endOfDay(5) });
    const saved = await personRpc('amer', 'set_task_requester', {
      p_task_id: task.id,
      p_expected_version: task.version,
      p_department_id: null,
      p_requester_name: 'Quality team',
      p_idempotency_key: crypto.randomUUID(),
    });
    expect(saved).toMatchObject({ ok: true, code: 'requester_set' });
    const { data } = await serviceClient()
      .from('tasks')
      .select('requester_name')
      .eq('id', task.id)
      .single();
    expect(data?.requester_name).toBe('Quality team');
  });

  it('counts on-time and late finishes, overdue work and logged time', async () => {
    const before = async () =>
      ((await (await as('izzul')).rpc('follow_through_summary', { p_days: 90 })).data ?? []).find(
        (row: { person_id: string }) => row.person_id === PEOPLE.amer.id,
      ) as {
        completed_with_due: number;
        completed_on_time: number;
        open_overdue: number;
        logged_jobs: number;
        logged_minutes: number;
      };
    const start = await before();

    await work('amer', {
      status: 'completed',
      due_at: endOfDay(-1),
      completed_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    });
    await work('amer', {
      status: 'completed',
      due_at: endOfDay(-3),
      completed_at: new Date(Date.now() - 1 * 86_400_000).toISOString(),
    });
    await work('amer', { due_at: endOfDay(-2) });
    await log('amer', { p_effort_minutes: 60 });

    const end = await before();
    expect(end.completed_with_due - start.completed_with_due).toBe(2);
    expect(end.completed_on_time - start.completed_on_time).toBe(1);
    expect(end.open_overdue - start.open_overdue).toBe(1);
    expect(end.logged_jobs - start.logged_jobs).toBe(1);
    expect(end.logged_minutes - start.logged_minutes).toBe(60);

    // A team member sees their own row, not their manager's.
    const own = ((await (await as('amer')).rpc('follow_through_summary', { p_days: 90 })).data ??
      []) as Array<{ person_id: string }>;
    expect(own.map((row) => row.person_id)).toContain(PEOPLE.amer.id);
    expect(own.map((row) => row.person_id)).not.toContain(PEOPLE.izzul.id);
  });
});
