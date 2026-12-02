import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

import type { Database } from '@/lib/database.types';
import { orgConfig } from '@/lib/env';

/**
 * Scheduled work, run by the platform rather than by a developer's PC.
 *
 * Three things have to happen whether or not anybody is looking at the website:
 * routine occurrences have to be generated, or a routine simply never appears;
 * notification-email retries have to drain; and the weekly summary has to be
 * sent. These jobs cannot depend on a developer's machine remaining switched
 * on (assessment section D).
 *
 * This endpoint is that work, reachable by a scheduler. It is deliberately one
 * endpoint rather than two: free scheduling tiers are measured in jobs per day,
 * and the weekly worker already decides for itself whether this is its day, so
 * one daily call covers all three without pretending to a cadence we do not have.
 *
 * WHEN it runs matters, and for one reason that is easy to miss. `vercel.json`
 * schedules this in UTC; `weeklyWindow` decides the summary is due from a local
 * day and hour onwards, and the summary is sent on the first firing after that
 * moment. So a firing EARLIER in the day than the weekly threshold is never the
 * one that sends — Monday's run is not yet due, and the send slips to Tuesday,
 * every week, with both runs reporting success. It ran at 22:00 UTC (06:00 in
 * Kuala Lumpur) against a Monday 08:00 threshold and did exactly that for as
 * long as mail worked at all. 01:00 UTC is 09:00 local, an hour clear of the
 * threshold, which also absorbs the platform triggering within the hour rather
 * than on the minute. `tests/unit/cron-weekly-alignment.test.ts` holds the two
 * schedules together, because either can be changed without seeing the other.
 *
 * Authorisation is a shared secret, not a session. There is no user here, so
 * there is nothing for RLS to check — which is exactly why the endpoint has to
 * refuse anything that cannot present the secret. An unauthenticated caller
 * gets 401 and no hint about what runs behind it.
 */

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

interface RunResult {
  worker: string;
  ok: boolean;
  detail: string;
}

function unauthorised() {
  // Deliberately terse: a scheduled endpoint should not describe itself to
  // whoever is probing it.
  return NextResponse.json({ error: 'not_authorised' }, { status: 401 });
}

export async function GET(request: Request) {
  const expected = process.env.CRON_SECRET;
  if (!expected) {
    console.error('[cron] CRON_SECRET is not configured; refusing to run scheduled work.');
    return NextResponse.json({ error: 'not_configured' }, { status: 503 });
  }

  const presented = request.headers.get('authorization');
  if (presented !== `Bearer ${expected}`) return unauthorised();

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceRoleKey) {
    console.error('[cron] Supabase service credentials are missing.');
    return NextResponse.json({ error: 'not_configured' }, { status: 503 });
  }

  const client = createClient<Database, 'public'>(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const results: RunResult[] = [];
  /* Named outside the try, because a run that could not resolve a transport
     still has to say so. */
  let transportName = 'unresolved';

  /*
   * Routine occurrences.
   *
   * `generate_routine_occurrences` is idempotent for a given date, so running
   * it twice in a day is harmless and running it late still catches up. That
   * property is what makes a once-daily schedule safe.
   */
  try {
    /*
     * No horizon argument.
     *
     * This used to pass `p_through: today`, which overrode the procedure's own
     * default of `current_date + 14` and collapsed the lead to nothing. An
     * occurrence could then only be created on the morning it was already due:
     * the Upcoming tab was permanently empty, the calendar showed a routine
     * for the first time on the day itself, and a schedule set up for next
     * month read "nothing scheduled yet" right up until it was late.
     *
     * The default is the configured lead, so this asks for it by not asking.
     */
    const { data, error } = await client.rpc('generate_routine_occurrences', {});
    if (error) throw new Error(error.message);
    results.push({
      worker: 'routine_occurrences',
      ok: true,
      detail: JSON.stringify(data ?? {}),
    });
  } catch (error) {
    // The message, never the payload: a failure here must not spill work
    // content into a platform log (instruction section 42).
    const detail = error instanceof Error ? error.message : 'unknown error';
    console.error(`[cron] routine occurrence generation failed: ${detail}`);
    results.push({ worker: 'routine_occurrences', ok: false, detail });
  }

  /*
   * v158 - steps past their date, told to the person who owes them.
   *
   * Before the email drain below, so a notice raised this morning goes out in
   * this run rather than tomorrow's. Once per step and day it was due: the
   * procedure keys every notice, so a second firing adds nothing for a step
   * already told.
   */
  try {
    const { data, error } = await client.rpc('notify_overdue_contributions', {});
    if (error) throw new Error(error.message);
    results.push({
      worker: 'overdue_contributions',
      ok: true,
      detail: JSON.stringify(data ?? {}),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown error';
    console.error(`[cron] overdue contribution notices failed: ${detail}`);
    results.push({ worker: 'overdue_contributions', ok: false, detail });
  }

  /*
   * v190 - steps due tomorrow, reminded to the person who owes them, by bell
   * and email. Once per step and due date, so a second firing adds nothing.
   * Also before the email drain.
   */
  try {
    const { data, error } = await client.rpc('notify_steps_due_tomorrow', {});
    if (error) throw new Error(error.message);
    results.push({ worker: 'steps_due_tomorrow', ok: true, detail: JSON.stringify(data ?? {}) });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown error';
    console.error(`[cron] step due-tomorrow reminders failed: ${detail}`);
    results.push({ worker: 'steps_due_tomorrow', ok: false, detail });
  }

  /*
   * v185 - the owner's own late work, told once per due date. Several at once
   * are one notice. Also before the email drain, for the same reason.
   */
  try {
    const { data, error } = await client.rpc('notify_overdue_work', {});
    if (error) throw new Error(error.message);
    results.push({ worker: 'overdue_work', ok: true, detail: JSON.stringify(data ?? {}) });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown error';
    console.error(`[cron] overdue work notices failed: ${detail}`);
    results.push({ worker: 'overdue_work', ok: false, detail });
  }

  /*
   * v329 - the owner's work coming due: a reminder a set number of working
   * days ahead, and on the day itself. Before the email drain, so this
   * morning's reminders leave this morning. Once per task, due date and stage.
   */
  try {
    const { data, error } = await client.rpc('notify_work_due_soon', {});
    if (error) throw new Error(error.message);
    results.push({ worker: 'work_due_soon', ok: true, detail: JSON.stringify(data ?? {}) });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown error';
    console.error(`[cron] due-soon reminders failed: ${detail}`);
    results.push({ worker: 'work_due_soon', ok: false, detail });
  }

  /*
   * v329 - active work that has gone quiet. On working days only, again every
   * stale threshold while it stays quiet. Also before the email drain.
   */
  try {
    const { data, error } = await client.rpc('notify_stale_work', {});
    if (error) throw new Error(error.message);
    results.push({ worker: 'stale_work', ok: true, detail: JSON.stringify(data ?? {}) });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown error';
    console.error(`[cron] stale work reminders failed: ${detail}`);
    results.push({ worker: 'stale_work', ok: false, detail });
  }

  /*
   * v201 - Finding Management follow-up. The procedure records each trigger
   * before it queues mail, so reruns and recovery after downtime are safe.
   * It runs before the mail drain below so today's reminders can leave in
   * this invocation.
   */
  try {
    const { data, error } = await client.rpc('esh_run_followups', {});
    if (error) throw new Error(error.message);
    results.push({ worker: 'esh_followups', ok: true, detail: JSON.stringify(data ?? {}) });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown error';
    console.error(`[cron] Finding Management follow-up failed: ${detail}`);
    results.push({ worker: 'esh_followups', ok: false, detail });
  }

  /*
   * v207 - gather the routine notices raised above into one letter each. It
   * runs between the follow-up pass and the mail drain, so what was raised
   * this morning leaves this morning, consolidated. Nothing urgent is gathered:
   * assignments, replies and decisions were never queued as routine.
   */
  try {
    const { runEshScanWorker } = await import('@/server/esh/scan');
    const scan = await runEshScanWorker(client);
    results.push({
      worker: 'esh_scan',
      ok: true,
      detail: scan.skipped ? 'no scanner configured' : JSON.stringify(scan),
    });
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    results.push({ worker: 'esh_scan', ok: false, detail });
  }

  /*
   * v286 - the uploads that never finished. Agreed, half-arrived, never
   * recorded: a row stuck in `uploading` and a private object nothing points
   * at. Two hours is long enough that nothing in flight is touched and short
   * enough that the bucket does not accumulate.
   */
  /*
   * v288 - the public channel's own housekeeping: yesterday's rate-limit
   * counters and any photo window that has expired. Both are authorisation or
   * counters rather than records, and neither should outlive its purpose.
   */
  try {
    const { data, error } = await client.rpc('esh_public_intake_sweep');
    if (error) throw new Error(error.message);
    results.push({ worker: 'esh_public_intake', ok: true, detail: JSON.stringify(data ?? {}) });
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    results.push({ worker: 'esh_public_intake', ok: false, detail });
  }

  try {
    const { runEshOrphanWorker } = await import('@/server/esh/orphans');
    const swept = await runEshOrphanWorker(client);
    results.push({ worker: 'esh_orphans', ok: true, detail: JSON.stringify(swept) });
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    results.push({ worker: 'esh_orphans', ok: false, detail });
  }

  try {
    const { data, error } = await client.rpc('esh_run_effectiveness_due');
    if (error) throw new Error(error.message);
    results.push({
      worker: 'esh_effectiveness_due',
      ok: true,
      detail: JSON.stringify(data ?? {}),
    });
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    results.push({ worker: 'esh_effectiveness_due', ok: false, detail });
  }

  try {
    const { data, error } = await client.rpc('esh_build_digests', {});
    if (error) throw new Error(error.message);
    results.push({ worker: 'esh_digests', ok: true, detail: JSON.stringify(data ?? {}) });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown error';
    console.error(`[cron] Finding Management digests failed: ${detail}`);
    results.push({ worker: 'esh_digests', ok: false, detail });
  }

  /*
   * v204 - capture each due weekly Finding report before draining mail. The
   * procedure owns local-day/time evaluation and a run uniqueness key, so a
   * repeated scheduler invocation cannot produce a second snapshot or email.
   */
  try {
    const { data, error } = await client.rpc('esh_generate_weekly_reports', {});
    if (error) throw new Error(error.message);
    const outcome = (data ?? {}) as { ok?: boolean; message?: string };
    if (!outcome.ok) throw new Error(outcome.message ?? 'report capture failed');
    results.push({ worker: 'esh_weekly_reports', ok: true, detail: JSON.stringify(data ?? {}) });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown error';
    console.error(`[cron] Finding Management weekly reports failed: ${detail}`);
    results.push({ worker: 'esh_weekly_reports', ok: false, detail });
  }

  /*
   * Weekly summary.
   *
   * The worker owns its own schedule — it checks the configured day and hour
   * and does nothing on the other six days — so calling it daily is correct
   * rather than wasteful. The transport comes from `EMAIL_TRANSPORT`: `log`
   * where no relay is configured, `smtp` where one is, and an error rather
   * than a silent downgrade if the configuration is half-finished.
   */
  try {
    const { runWeeklySummaryWorker } = await import('@/server/workers/weekly-summary');
    const { resolveEmailTransport } = await import('@/server/workers/email-transport');

    /*
     * This is the path that runs in Production, and it used to pass no
     * transport at all — so the worker fell back to writing messages nowhere
     * and reporting success. A misconfigured transport now fails the run
     * loudly instead, because a summary marked sent is never retried.
     */
    const transport = resolveEmailTransport();
    if ('error' in transport) throw new Error(transport.error);
    transportName = transport.name;

    /*
     * Notification email.
     *
     * Server Actions attempt this promptly after their response, but the
     * transactional outbox is the guarantee. This scheduled drain retries any
     * message left behind by a process restart, transport outage, database
     * operation outside the UI, or an abandoned processing claim.
     */
    try {
      const { runNotificationEmailWorker } = await import('@/server/workers/notification-email');
      const notificationSummary = await runNotificationEmailWorker(client, {
        appBaseUrl: orgConfig.appBaseUrl,
        transport: transport.name,
        send: transport.send,
      });
      results.push({
        worker: 'notification_email',
        ok: notificationSummary.failed === 0,
        detail: JSON.stringify({ transport: transport.name, ...notificationSummary }),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'unknown error';
      console.error(`[cron] notification email failed: ${detail}`);
      results.push({ worker: 'notification_email', ok: false, detail });
    }

    /*
     * v198 - Finding Management email. The same drain for the ESH outbox:
     * whatever a Server Action's after-commit send left behind, retries that
     * are due, and abandoned claims. The worker re-checks the rollout and
     * each contact's access before it sends anything, and links point only
     * at an approved origin.
     */
    try {
      const { eshLinkOrigin, runEshOutboxWorker } = await import('@/server/esh/dispatch');
      const eshSummary = await runEshOutboxWorker(client, {
        appBaseUrl: eshLinkOrigin(null),
        transport: transport.name,
        send: transport.send,
      });
      results.push({
        worker: 'esh_email',
        ok: eshSummary.failed === 0,
        detail: JSON.stringify({ transport: transport.name, ...eshSummary }),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'unknown error';
      console.error(`[cron] Finding Management email failed: ${detail}`);
      results.push({ worker: 'esh_email', ok: false, detail });
    }

    /*
     * One message, to one address, to prove this deployment can reach the
     * relay.
     *
     * Resolving the transport only proves the five variables are present and
     * well shaped. It says nothing about whether Vercel's egress can open a
     * connection to the mail host, or whether the tenant accepts mail from
     * these addresses - and the difference between those is a run at 06:00
     * that silently sends nothing.
     *
     * Deliberately not a query parameter: an address supplied in the URL turns
     * an authenticated endpoint into a way of sending mail to anybody. The
     * recipient comes from an environment variable, so choosing it is the same
     * privilege as changing any other part of the configuration. Remove the
     * variable when the check has passed; it fires on every run while it is
     * set.
     */
    const probeTo = process.env.EMAIL_PROBE_TO?.trim();
    if (probeTo && probeTo.includes('@')) {
      /*
       * `send` is optional on the resolved transport: the log transport has
       * none. The first version of this simply skipped the probe in that case,
       * which produced a run indistinguishable from one where the variable had
       * never been set - so the check meant to answer "can this deployment send
       * mail" answered nothing at all. The skip is now recorded, and it fails
       * the run, because a probe that was asked for and could not be performed
       * is not a success.
       */
      if (!transport.send) {
        results.push({
          worker: 'mail_probe',
          ok: false,
          detail: `the ${transport.name} transport sends nothing; set EMAIL_TRANSPORT=smtp`,
        });
      } else {
        await transport.send({
          to: probeTo,
          subject: 'TAMCO Focus production mail check',
          text: 'Sent by /api/cron from the deployed application. Nothing was stored.',
          html: '<p>Sent by <code>/api/cron</code> from the deployed application. Nothing was stored.</p>',
        });
        results.push({
          worker: 'mail_probe',
          ok: true,
          detail: `sent one message via ${transport.name}`,
        });
      }
    }

    const summary = await runWeeklySummaryWorker(client, {
      now: new Date(),
      timeZone: orgConfig.timeZone,
      appBaseUrl: orgConfig.appBaseUrl,
      transport: transport.name,
      send: transport.send,
    });
    results.push({
      worker: 'weekly_summary',
      ok: true,
      detail: JSON.stringify({ transport: transport.name, ...(summary ?? {}) }),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown error';
    console.error(`[cron] weekly summary failed: ${detail}`);
    results.push({ worker: 'weekly_summary', ok: false, detail });
  }

  /*
   * One line per run, on success as well as failure.
   *
   * A scheduled endpoint nobody is watching has to say what it did, or the
   * only evidence of a run is an HTTP status — and 200 covers both "sent the
   * summary" and "decided today was not the day". Worker names and outcomes
   * only: the details carry counts and addresses, and those do not belong in
   * a platform log (instruction section 42).
   */
  console.info(
    `[cron] ran transport=${transportName} ${results.map((result) => `${result.worker}=${result.ok ? 'ok' : 'failed'}`).join(' ')}`,
  );

  const failed = results.filter((result) => !result.ok);

  /*
   * v210 - and one row in the database, so the Overview can say when the
   * scheduler last ran (§27). A console line is invisible to ESH; a daily job
   * that quietly stops is not something anybody notices from inside the app.
   */
  try {
    const { error } = await client.rpc('esh_record_worker_run', {
      p_worker: 'cron',
      p_ok: failed.length === 0,
      p_detail: {
        workers: results.map((result) => ({ worker: result.worker, ok: result.ok })),
      },
    });
    // Recording the run must never decide whether the run succeeded, but a
    // failure to record it is exactly the silence this was built to end.
    if (error) {
      console.error(
        `[cron] could not record this run: ${error.code ?? 'unknown'} ${error.message}`,
      );
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown error';
    console.error(`[cron] could not record this run: ${detail}`);
  }

  return NextResponse.json(
    { ranAt: new Date().toISOString(), results },
    { status: failed.length ? 500 : 200 },
  );
}
