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
 * v331 — the form and the log side by side on a wide screen, so the entry
 * just made appears beside the form that made it; stacked on a phone, form
 * first. The log is grouped by day, because people read it as "what did I do
 * on Tuesday", and each day carries its own total.
 */

const LOG_WINDOW_DAYS = 30;

function shiftDays(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function dayHeading(isoDate: string, today: string): string {
  if (isoDate === today) return 'Today';
  if (isoDate === shiftDays(today, -1)) return 'Yesterday';
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'long',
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
  const days: Array<{ day: string; minutes: number; items: typeof entries }> = [];
  for (const entry of entries) {
    const last = days[days.length - 1];
    if (last && last.day === entry.doneOn) {
      last.items.push(entry);
      last.minutes += entry.effortMinutes;
    } else {
      days.push({ day: entry.doneOn, minutes: entry.effortMinutes, items: [entry] });
    }
  }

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
          <Link href="/today" className="btn log-page-back">
            Back to My Day
          </Link>
        </div>
      </div>

      <div className="log-layout">
        <section className="card log-card" aria-labelledby="log-form-heading">
          <div className="sectionhead">
            <div>
              <h3 id="log-form-heading">What did you finish?</h3>
              <p>
                Still to do, or more than one sitting? Use <Link href="/capture">New Work</Link>{' '}
                instead, so it has a due date.
              </p>
            </div>
          </div>
          <div className="log-card-body">
            <LogDoneWorkForm
              today={today}
              earliest={shiftDays(today, -60)}
              departments={departments}
            />
          </div>
        </section>

        <section className="card log-card log-history" aria-labelledby="log-list-heading">
          <div className="sectionhead">
            <div>
              <h3 id="log-list-heading">Your log, last {LOG_WINDOW_DAYS} days</h3>
              <p>Your manager sees these entries on My Team.</p>
            </div>
          </div>

          {entries.length > 0 ? (
            <>
              <dl className="log-summary">
                <div>
                  <dt>Jobs</dt>
                  <dd>{entries.length}</dd>
                </div>
                <div>
                  <dt>Time</dt>
                  <dd>{formatEffort(totalMinutes)}</dd>
                </div>
              </dl>
              <div className="log-days">
                {days.map((group) => (
                  <section
                    key={group.day}
                    className="log-day-group"
                    aria-label={dayHeading(group.day, today)}
                  >
                    <h4 className="log-day-heading">
                      <span>{dayHeading(group.day, today)}</span>
                      <span className="log-day-total">{formatEffort(group.minutes)}</span>
                    </h4>
                    <ul className="log-list">
                      {group.items.map((entry) => {
                        const forWhom = requesterLabel(
                          entry.requesterDepartmentName,
                          entry.requesterName,
                        );
                        return (
                          <li key={entry.id} className="log-row">
                            <div className="log-row-copy">
                              <strong>{entry.title}</strong>
                              {forWhom ? <span>For {forWhom}</span> : null}
                              {entry.note ? (
                                <span className="log-row-note">{entry.note}</span>
                              ) : null}
                            </div>
                            <span className="log-row-effort">
                              {formatEffort(entry.effortMinutes)}
                            </span>
                            <RemoveLoggedWork entryId={entry.id} title={entry.title} />
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ))}
              </div>
            </>
          ) : (
            <div className="log-empty">
              <p>
                <strong>Nothing logged in the last {LOG_WINDOW_DAYS} days.</strong>
              </p>
              <p>
                Helped someone today? Log it with the form. Each entry shows here, and your manager
                sees it too.
              </p>
            </div>
          )}
        </section>
      </div>
    </>
  );
}
