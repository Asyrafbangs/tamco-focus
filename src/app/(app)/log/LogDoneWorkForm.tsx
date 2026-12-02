'use client';

import { useRouter } from 'next/navigation';
import { useRef, useState, useTransition } from 'react';

import { EFFORT_OPTIONS } from '@/domain/follow-through';
import { logDoneWork } from '@/server/actions/work-log-actions';

/**
 * v329 — "Log done work".
 *
 * Small work already finished: help given to another department, a quick fix,
 * an ad-hoc request. Five fields, two of them already filled in, and it is on
 * the record. Nothing to start, activate or complete, because the work is done.
 */
export function LogDoneWorkForm({
  today,
  earliest,
  departments,
}: {
  /** YYYY-MM-DD in the organisation's zone. */
  today: string;
  /** The oldest day the database accepts. */
  earliest: string;
  departments: Array<{ id: string; name: string }>;
}) {
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);

  return (
    <form
      ref={form}
      className="log-form"
      onSubmit={(event) => {
        event.preventDefault();
        setMessage(null);
        const data = new FormData(event.currentTarget);
        data.set('idempotencyKey', crypto.randomUUID());
        startTransition(async () => {
          const result = await logDoneWork(data);
          if (!result.ok) {
            setMessage({ tone: 'error', text: result.message });
            return;
          }
          form.current?.reset();
          setMessage({ tone: 'success', text: 'Logged. It is on your record.' });
          router.refresh();
        });
      }}
    >
      <div className="field">
        <label htmlFor="log-title">What did you do?</label>
        <input
          id="log-title"
          name="title"
          maxLength={200}
          required
          autoFocus
          placeholder="Helped Production check the lockout tags on line 3"
        />
      </div>

      <div className="log-form-row">
        <div className="field">
          <label htmlFor="log-day">When</label>
          <input
            id="log-day"
            name="doneOn"
            type="date"
            required
            defaultValue={today}
            min={earliest}
            max={today}
          />
        </div>
        <div className="field">
          <label htmlFor="log-effort">How long did it take?</label>
          <select id="log-effort" name="effortMinutes" required defaultValue="30">
            {EFFORT_OPTIONS.map((option) => (
              <option key={option.minutes} value={option.minutes}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <fieldset className="log-form-requester">
        <legend>
          Who was it for? <span className="field-optional">Optional</span>
        </legend>
        <div className="log-form-row">
          {departments.length > 0 && (
            <div className="field">
              <label htmlFor="log-dept">Department</label>
              <select id="log-dept" name="requesterDepartmentId" defaultValue="">
                <option value="">Not recorded</option>
                {departments.map((department) => (
                  <option key={department.id} value={department.id}>
                    {department.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="field">
            <label htmlFor="log-who">Who asked</label>
            <input id="log-who" name="requesterName" maxLength={120} placeholder="A name" />
          </div>
        </div>
      </fieldset>

      <div className="field">
        <label htmlFor="log-note">
          Note <span className="field-optional">Optional</span>
        </label>
        <textarea id="log-note" name="note" rows={2} maxLength={2000} />
      </div>

      {message ? (
        <div className={`notice ${message.tone === 'error' ? 'error' : 'success'}`} role="status">
          <p>{message.text}</p>
        </div>
      ) : null}

      <div className="actions">
        <button className="btn primary" type="submit" disabled={pending} aria-busy={pending}>
          {pending ? 'Logging…' : 'Log it'}
        </button>
      </div>
    </form>
  );
}
