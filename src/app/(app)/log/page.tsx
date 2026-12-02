import Link from 'next/link';

import { formatEffort, requesterLabel } from '@/domain/follow-through';
import { requireProfile } from '@/lib/supabase/server';
import { getDepartmentOptions, getWorkLog } from '@/server/queries';

import { LogDoneWorkForm } from './LogDoneWorkForm';
import { RemoveLoggedWork } from './RemoveLoggedWork';

/**
 * v329 — Log done work.
 *
 * The audit of 2 December 2026 found the team doing small support jobs, for
 * their own department and others, that never reached the record because the
 * only way in was to create a task, start it and complete it. This is the way
 * in for work that is already finished: what, when, how long, for whom.
 *
 * Below the form, the person's own log for the last 30 days, so they can see
 * it count. Their manager sees the same entries on My Team.
 */

const LOG_WINDOW_DAYS = 30;

function shiftDays(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function dayLabel(isoDate: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  }).format(new Date(`${isoDate}T00:00:00Z`));
}

export default async function LogPage() {
  const profile = await requireProfile();
  const timeZone = profile.timezone ?? 'Asia/Kuala_Lumpur';
  const today = new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date());

  const [departments, entries] = await Promise.all([
    getDepartmentOptions(),
    getWorkLog({ personId: profile.id, sinceDays: LOG_WINDOW_DAYS }),
  ]);

  const totalMinutes = entries.reduce((sum, entry) => sum + entry.effortMinutes, 0);

  return (
    <>
      <div className="pagehead">
        <div>
          <h1>Log done work</h1>
          <p>
            Small jobs you have already finished: help for another department, a quick fix, an
            ad-hoc request. It takes a minute, and it counts.
          </p>
        </div>
        <div className="actions">
          <Link href="/today" className="btn ghost">
            My Day
          </Link>
        </div>
      </div>

      <section className="card log-card" aria-labelledby="log-form-heading">
        <div className="sectionhead">
          <div>
            <h3 id="log-form-heading">What did you finish?</h3>
            <p>Still to do, or more than one sitting? Use New Work instead, so it has a date.</p>
          </div>
        </div>
        <LogDoneWorkForm today={today} earliest={shiftDays(today, -60)} departments={departments} />
      </section>

      <section className="card log-card" aria-labelledby="log-list-heading">
        <div className="sectionhead">
          <div>
            <h3 id="log-list-heading">
              Your log, last {LOG_WINDOW_DAYS} days{' '}
              <span className="day-section-count">{entries.length}</span>
            </h3>
            <p>
              {entries.length > 0
                ? `${formatEffort(totalMinutes)} in total. Your manager sees this on My Team.`
                : 'Nothing logged yet. Your manager sees what you log here on My Team.'}
            </p>
          </div>
        </div>
        {entries.length > 0 ? (
          <ul className="log-list">
            {entries.map((entry) => {
              const forWhom = requesterLabel(entry.requesterDepartmentName, entry.requesterName);
              return (
                <li key={entry.id} className="log-row">
                  <div className="log-row-copy">
                    <strong>{entry.title}</strong>
                    <span>
                      {dayLabel(entry.doneOn)} · {formatEffort(entry.effortMinutes)}
                      {forWhom ? ` · For ${forWhom}` : ''}
                    </span>
                    {entry.note ? <span className="log-row-note">{entry.note}</span> : null}
                  </div>
                  <RemoveLoggedWork entryId={entry.id} title={entry.title} />
                </li>
              );
            })}
          </ul>
        ) : null}
      </section>
    </>
  );
}
