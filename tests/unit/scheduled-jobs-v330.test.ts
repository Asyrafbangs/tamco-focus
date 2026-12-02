import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DATABASE_JOBS,
  procedureJob,
  runScheduledJob,
  type CronClient,
} from '@/server/workers/scheduled-jobs';

/**
 * v330 — the daily jobs are one ordered list and one runner.
 *
 * The order is the contract: notices are raised before the mail drain, and
 * Finding Management's digests gather what its follow-up raised. The runner is
 * the other half: a failure is a result, and it never stops the jobs after it.
 */

function fakeClient(answers: Record<string, { data?: unknown; error?: { message: string } }>) {
  const calls: string[] = [];
  const client = {
    rpc: async (name: string) => {
      calls.push(name);
      const answer = answers[name] ?? { data: { ok: true } };
      return { data: answer.data ?? null, error: answer.error ?? null };
    },
  } as unknown as CronClient;
  return { client, calls };
}

afterEach(() => vi.restoreAllMocks());

describe('DATABASE_JOBS', () => {
  it('keeps the order the daily run depends on', () => {
    expect(DATABASE_JOBS.map((job) => job.worker)).toEqual([
      'routine_occurrences',
      'overdue_contributions',
      'steps_due_tomorrow',
      'overdue_work',
      'work_due_soon',
      'stale_work',
      'esh_followups',
      'esh_scan',
      'esh_public_intake',
      'esh_orphans',
      'esh_effectiveness_due',
      'esh_digests',
      'esh_weekly_reports',
    ]);
  });

  it('names every job once', () => {
    const names = DATABASE_JOBS.map((job) => job.worker);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('runScheduledJob', () => {
  it('reports a procedure result as its detail', async () => {
    const { client, calls } = fakeClient({
      notify_stale_work: { data: { ok: true, notified: 2 } },
    });
    const result = await runScheduledJob(
      procedureJob('stale_work', 'notify_stale_work', 'stale work reminders'),
      client,
    );
    expect(calls).toEqual(['notify_stale_work']);
    expect(result).toEqual({
      worker: 'stale_work',
      ok: true,
      detail: JSON.stringify({ ok: true, notified: 2 }),
    });
  });

  it('turns an error into a failed result with the message only, and never throws', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { client } = fakeClient({
      notify_stale_work: { error: { message: 'permission denied' } },
    });
    const result = await runScheduledJob(
      procedureJob('stale_work', 'notify_stale_work', 'stale work reminders'),
      client,
    );
    expect(result).toEqual({ worker: 'stale_work', ok: false, detail: 'permission denied' });
    expect(log).toHaveBeenCalledWith('[cron] stale work reminders failed: permission denied');
  });

  it('treats ok:false as a failure only where the job asks for it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { client } = fakeClient({
      esh_generate_weekly_reports: { data: { ok: false, message: 'no calendar' } },
      notify_overdue_work: { data: { ok: false } },
    });
    const strict = await runScheduledJob(
      procedureJob('esh_weekly_reports', 'esh_generate_weekly_reports', 'weekly reports', {
        requireOk: true,
      }),
      client,
    );
    expect(strict).toMatchObject({ ok: false, detail: 'no calendar' });

    const lenient = await runScheduledJob(
      procedureJob('overdue_work', 'notify_overdue_work', 'overdue work notices'),
      client,
    );
    expect(lenient.ok).toBe(true);
  });
});
