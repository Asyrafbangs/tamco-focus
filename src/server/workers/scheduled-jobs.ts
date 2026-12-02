import type { SupabaseClient } from '@supabase/supabase-js';

import type { Database } from '@/lib/database.types';

/**
 * v330 — the daily database jobs, as one ordered list and one runner.
 *
 * `/api/cron` used to spell each job out as its own try/catch block — thirteen
 * near-identical copies, each with its own way of naming itself, logging a
 * failure and reporting a result. Adding a reminder meant copying a block, and
 * nothing held the order together except the order of the paragraphs.
 *
 * The interface is now two things: the list, and `runScheduledJob`. The list
 * is the order — notices are raised before the mail drain so this morning's
 * leave this morning, and that rule is visible here as a sequence rather than
 * as prose spread across a route. The runner is the one place that decides
 * what a failed job looks like: the error message, never the payload (a
 * failure must not spill work content into a platform log, instruction
 * section 42), and never a thrown exception that would stop the jobs after it.
 *
 * The mail transport jobs stay in the route: they share a resolved transport
 * and fail together when it is missing, which is a different shape.
 */

export type CronClient = SupabaseClient<Database, 'public'>;

export interface JobResult {
  worker: string;
  ok: boolean;
  detail: string;
}

export interface ScheduledJob {
  /** The name the run record, the log line and the response use. */
  worker: string;
  /** Says what failed, in the platform log. */
  label: string;
  run: (client: CronClient) => Promise<{ ok: boolean; detail: string }>;
}

/**
 * A job that is one database procedure. `requireOk` treats a procedure that
 * answers `{ ok: false }` as a failure, for procedures that report a refusal
 * in their result rather than by raising.
 */
export function procedureJob(
  worker: string,
  procedure: string,
  label: string,
  options: { requireOk?: boolean } = {},
): ScheduledJob {
  return {
    worker,
    label,
    async run(client) {
      // The procedure names are checked by the list's own test against the
      // database, not by the client's generated types, so the call is loose.
      const { data, error } = await (
        client.rpc as unknown as (
          name: string,
          args: Record<string, never>,
        ) => Promise<{ data: unknown; error: { message: string } | null }>
      )(procedure, {});
      if (error) throw new Error(error.message);
      if (options.requireOk) {
        const outcome = (data ?? {}) as { ok?: boolean; message?: string };
        if (!outcome.ok) throw new Error(outcome.message ?? `${procedure} reported a failure`);
      }
      return { ok: true, detail: JSON.stringify(data ?? {}) };
    },
  };
}

/** Runs one job. Never throws: a failure is a result like any other. */
export async function runScheduledJob(job: ScheduledJob, client: CronClient): Promise<JobResult> {
  try {
    const outcome = await job.run(client);
    return { worker: job.worker, ok: outcome.ok, detail: outcome.detail };
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    console.error(`[cron] ${job.label} failed: ${detail}`);
    return { worker: job.worker, ok: false, detail };
  }
}

/**
 * Everything the daily run does before the mail drain, in the order it must
 * happen. Each line is a job; the comment beside it is why it is here.
 */
export const DATABASE_JOBS: readonly ScheduledJob[] = [
  // Idempotent per date, so a late or repeated run catches up. No horizon
  // argument: the procedure's default is the configured lead, and passing
  // `today` once collapsed it to nothing.
  procedureJob(
    'routine_occurrences',
    'generate_routine_occurrences',
    'routine occurrence generation',
  ),
  // v158 - steps past their date, told to whoever owes them.
  procedureJob(
    'overdue_contributions',
    'notify_overdue_contributions',
    'overdue contribution notices',
  ),
  // v190 - steps due tomorrow.
  procedureJob('steps_due_tomorrow', 'notify_steps_due_tomorrow', 'step due-tomorrow reminders'),
  // v185, v329 - the owner's late work; repeated; the manager after a few days.
  procedureJob('overdue_work', 'notify_overdue_work', 'overdue work notices'),
  // v329 - the owner's work coming due, ahead and on the day.
  procedureJob('work_due_soon', 'notify_work_due_soon', 'due-soon reminders'),
  // v329 - active work that has gone quiet.
  procedureJob('stale_work', 'notify_stale_work', 'stale work reminders'),
  // v201 - Finding Management follow-up; records each trigger before mail.
  procedureJob('esh_followups', 'esh_run_followups', 'Finding Management follow-up'),
  // v270 - evidence scanning, when a scanner is configured.
  {
    worker: 'esh_scan',
    label: 'Finding Management evidence scan',
    async run(client) {
      const { runEshScanWorker } = await import('@/server/esh/scan');
      const scan = await runEshScanWorker(client);
      return {
        ok: true,
        detail: scan.skipped ? 'no scanner configured' : JSON.stringify(scan),
      };
    },
  },
  // v288 - the public channel's rate-limit counters and expired photo windows.
  procedureJob('esh_public_intake', 'esh_public_intake_sweep', 'public intake sweep'),
  // v286 - uploads that never finished.
  {
    worker: 'esh_orphans',
    label: 'evidence orphan sweep',
    async run(client) {
      const { runEshOrphanWorker } = await import('@/server/esh/orphans');
      const swept = await runEshOrphanWorker(client);
      return { ok: true, detail: JSON.stringify(swept) };
    },
  },
  // v268 - effectiveness checks that fell due.
  procedureJob('esh_effectiveness_due', 'esh_run_effectiveness_due', 'effectiveness reminders'),
  // v207 - gather the routine notices raised above into one letter each.
  procedureJob('esh_digests', 'esh_build_digests', 'Finding Management digests'),
  // v204 - capture each due weekly Finding report; refuses rather than raises.
  procedureJob(
    'esh_weekly_reports',
    'esh_generate_weekly_reports',
    'Finding Management weekly reports',
    {
      requireOk: true,
    },
  ),
];
