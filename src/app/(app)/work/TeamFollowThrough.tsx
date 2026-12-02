import { formatEffort, onTimeRate, requesterLabel } from '@/domain/follow-through';
import { getFollowThroughSummary, getWorkLog } from '@/server/queries';

/**
 * v329 — My Team › Follow-through.
 *
 * The numbers behind the four habits the 2 December 2026 audit was about:
 * finishing on time, moving a date honestly, keeping work updated, and putting
 * small support work on the record. One row per person, counts only.
 *
 * Deliberately not a ranking and not a score. The numbers start a
 * conversation ("what got in the way?"); they do not end one. The table is
 * ordered by name for that reason, not by who looks worst.
 *
 * It reads its own data, so the rest of My Team pays nothing for it.
 */

const WINDOW_DAYS = 90;
const LOG_DAYS = 30;

function dayLabel(isoDate: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  }).format(new Date(`${isoDate}T00:00:00Z`));
}

export async function TeamFollowThrough({ viewerId }: { viewerId: string }) {
  const [rows, log] = await Promise.all([
    getFollowThroughSummary(WINDOW_DAYS),
    getWorkLog({ sinceDays: LOG_DAYS, limit: 100 }),
  ]);

  // The team, not the manager: their own numbers are on their own pages.
  const team = rows.filter((row) => row.personId !== viewerId);
  const names = new Map(rows.map((row) => [row.personId, row.fullName]));
  const teamLog = log.filter((entry) => entry.loggedBy !== viewerId);

  if (team.length === 0) {
    return (
      <div className="focus-panel">
        <div className="empty-state">
          <h3>Nobody to show yet</h3>
          <p>Follow-through lists the people whose work you can see.</p>
        </div>
      </div>
    );
  }

  return (
    <>
      <section className="card log-card" aria-labelledby="follow-through-heading">
        <div className="sectionhead">
          <div>
            <h3 id="follow-through-heading">Follow-through, last {WINDOW_DAYS} days</h3>
            <p>
              Counts, not a score. Use them to ask what got in the way, and to notice the support
              work that would otherwise go unseen.
            </p>
          </div>
        </div>
        <div className="follow-through-table-wrap">
          <table className="follow-through-table">
            <thead>
              <tr>
                <th scope="col">Person</th>
                <th scope="col" className="num">
                  Finished on time
                </th>
                <th scope="col" className="num">
                  Overdue now
                </th>
                <th scope="col" className="num">
                  No recent update
                </th>
                <th scope="col" className="num">
                  Started without a date
                </th>
                <th scope="col" className="num">
                  Dates moved later
                </th>
                <th scope="col" className="num">
                  Small work logged
                </th>
              </tr>
            </thead>
            <tbody>
              {team.map((row) => {
                const rate = onTimeRate(row.completedWithDue, row.completedOnTime);
                return (
                  <tr key={row.personId}>
                    <th scope="row">{row.fullName}</th>
                    <td className="num">
                      {rate === null
                        ? '—'
                        : `${rate}% (${row.completedOnTime} of ${row.completedWithDue})`}
                    </td>
                    <td className={`num${row.openOverdue > 0 ? ' ft-flag' : ''}`}>
                      {row.openOverdue}
                    </td>
                    <td className={`num${row.activeStale > 0 ? ' ft-warn' : ''}`}>
                      {row.activeStale}
                    </td>
                    <td className={`num${row.activeNoDue > 0 ? ' ft-warn' : ''}`}>
                      {row.activeNoDue}
                    </td>
                    <td className="num">{row.datesPushed}</td>
                    <td className="num">
                      {row.loggedJobs === 0
                        ? '0'
                        : `${row.loggedJobs} · ${formatEffort(row.loggedMinutes)}`}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card log-card" aria-labelledby="team-log-heading">
        <div className="sectionhead">
          <div>
            <h3 id="team-log-heading">
              Small work logged, last {LOG_DAYS} days{' '}
              <span className="day-section-count">{teamLog.length}</span>
            </h3>
            <p>Support and ad-hoc jobs your team finished and put on the record.</p>
          </div>
        </div>
        {teamLog.length > 0 ? (
          <ul className="log-list">
            {teamLog.map((entry) => {
              const forWhom = requesterLabel(entry.requesterDepartmentName, entry.requesterName);
              return (
                <li key={entry.id} className="log-row">
                  <div className="log-row-copy">
                    <strong>{entry.title}</strong>
                    <span>
                      {names.get(entry.loggedBy) ?? 'A colleague'} · {dayLabel(entry.doneOn)} ·{' '}
                      {formatEffort(entry.effortMinutes)}
                      {forWhom ? ` · For ${forWhom}` : ''}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="muted">
            Nothing logged yet. Ask the team to use Log done work on My Day for help they give.
          </p>
        )}
      </section>
    </>
  );
}
