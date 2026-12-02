import { afterEach, describe, expect, it } from 'vitest';

import { createTask, serviceClient } from './setup';

/**
 * v330 — one working calendar.
 *
 * Task reminders used to count Monday to Friday while Finding Management read
 * the organisation calendar, holidays included. Both read it now: a day the
 * calendar records as a holiday is not a working day for a task reminder.
 */

const ZONE = 'Asia/Kuala_Lumpur';
const today = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(new Date());
const createdTasks: string[] = [];

async function organisationId(): Promise<string> {
  const { data, error } = await serviceClient()
    .from('organizations')
    .select('id')
    .order('created_at')
    .limit(1)
    .single();
  if (error) throw new Error(error.message);
  return String(data.id);
}

afterEach(async () => {
  const admin = serviceClient();
  await admin
    .from('esh_working_calendar_exceptions')
    .delete()
    .eq('calendar_date', today)
    .eq('label', 'v330 fixture holiday');
  while (createdTasks.length) {
    const id = createdTasks.pop()!;
    await admin.from('notifications').delete().eq('task_id', id);
    await admin.from('tasks').delete().eq('id', id);
  }
});

describe('v330 — task reminders read the organisation calendar', () => {
  it('sends no quiet-work reminder on a recorded holiday', async () => {
    const task = await createTask('amer', {
      status: 'active',
      title: `v330 holiday fixture ${crypto.randomUUID().slice(0, 6)}`,
      due_at: new Date(Date.now() + 10 * 86_400_000).toISOString(),
      last_meaningful_update_at: new Date(Date.now() - 10 * 86_400_000).toISOString(),
    });
    createdTasks.push(task.id);

    const { error } = await serviceClient()
      .from('esh_working_calendar_exceptions')
      .insert({
        organization_id: await organisationId(),
        calendar_date: today,
        is_working_day: false,
        label: 'v330 fixture holiday',
      });
    expect(error).toBeNull();

    const { data } = await serviceClient().rpc('notify_stale_work', { p_task_ids: [task.id] });
    expect(data).toMatchObject({ notified: 0, skipped: 'not_a_working_day' });
  });
});
