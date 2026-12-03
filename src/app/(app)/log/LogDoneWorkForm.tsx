'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, useTransition } from 'react';

import { EFFORT_OPTIONS, formatEffort } from '@/domain/follow-through';
import { logDoneWork, removeLoggedWork } from '@/server/actions/work-log-actions';

/**
 * v329 — "Log done work". v331 — the form, made quick and safe to use.
 *
 * Small work already finished: help given to another department, a quick fix,
 * an ad-hoc request. What, when, how long, and optionally for whom.
 *
 * What v331 changed, and why:
 * - Day and effort are taps, not menus. "Today" and "Yesterday" cover almost
 *   every entry, and six effort chips are faster than a select on a phone.
 * - A mistake is named beside the field that has it, and focus goes there.
 * - A save that never reached the server keeps everything typed and says so.
 *   The idempotency key stays the same until a save succeeds, so pressing
 *   "Log it" again after a dropped connection cannot log the job twice.
 * - Success names what was logged and offers Undo, then clears the form for
 *   the next job and keeps the day, because people log several at once.
 */

type FieldName = 'title' | 'doneOn' | 'effortMinutes' | 'requesterName' | 'note';
type FieldErrors = Partial<Record<FieldName, string>>;

type Feedback =
  | { tone: 'success'; text: string; entryId: string | null }
  | { tone: 'error'; text: string }
  | { tone: 'undone'; text: string };

const DEFAULT_EFFORT = 30;

function shiftDays(isoDate: string, days: number): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function dayPhrase(isoDate: string, today: string): string {
  if (isoDate === today) return 'today';
  if (isoDate === shiftDays(today, -1)) return 'yesterday';
  return `on ${new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  }).format(new Date(`${isoDate}T00:00:00Z`))}`;
}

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
  const titleInput = useRef<HTMLInputElement>(null);
  const feedbackBox = useRef<HTMLDivElement>(null);
  const [pending, startTransition] = useTransition();
  const [undoing, startUndo] = useTransition();
  const [doneOn, setDoneOn] = useState(today);
  const [effort, setEffort] = useState(DEFAULT_EFFORT);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  // One key per entry, not per press: a retry of the same entry is a replay.
  const [attemptKey, setAttemptKey] = useState(() => crypto.randomUUID());

  const yesterday = shiftDays(today, -1);

  // A problem that belongs to no single field is shown at the top of the
  // form; bring it into view, because the person is at the button below.
  useEffect(() => {
    if (feedback?.tone === 'error') feedbackBox.current?.focus();
  }, [feedback]);

  function clearError(field: FieldName) {
    if (errors[field]) setErrors((current) => ({ ...current, [field]: undefined }));
  }

  function focusField(field: FieldName) {
    const target = form.current?.querySelector<HTMLElement>(
      field === 'effortMinutes' ? 'input[name="effortMinutes"]:checked' : `[name="${field}"]`,
    );
    target?.focus();
  }

  /** What can be checked here, before a round trip. The database checks again. */
  function check(data: FormData): FieldErrors {
    const found: FieldErrors = {};
    if (!String(data.get('title') ?? '').trim()) found.title = 'Say what you did.';
    const day = String(data.get('doneOn') ?? '');
    if (!day) found.doneOn = 'Choose the day you did it.';
    else if (day > today) found.doneOn = 'It cannot be in the future.';
    else if (day < earliest) found.doneOn = 'Only work from the last 60 days can be logged.';
    return found;
  }

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const data = new FormData(event.currentTarget);
    const found = check(data);
    setErrors(found);
    const first = (Object.keys(found) as FieldName[])[0];
    if (first) {
      setFeedback(null);
      focusField(first);
      return;
    }

    data.set('idempotencyKey', attemptKey);
    const title = String(data.get('title')).trim();
    setFeedback(null);
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof logDoneWork>>;
      try {
        result = await logDoneWork(data);
      } catch {
        setFeedback({
          tone: 'error',
          text: 'Not saved: TAMCO Focus could not be reached. What you typed is still here. Check your connection and press Log it again.',
        });
        return;
      }

      if (!result.ok) {
        const field = result.detail?.field as FieldName | undefined;
        if (field) {
          setErrors({ [field]: result.message });
          focusField(field);
          setFeedback(null);
        } else {
          setFeedback({ tone: 'error', text: `Not saved: ${result.message}` });
        }
        return;
      }

      const returnedId = (result as { entry_id?: unknown }).entry_id;
      const entryId = typeof returnedId === 'string' ? returnedId : null;
      setFeedback({
        tone: 'success',
        text: `Logged “${title}”, ${formatEffort(effort)} ${dayPhrase(doneOn, today)}.`,
        entryId,
      });
      form.current?.reset();
      setEffort(DEFAULT_EFFORT);
      setErrors({});
      setAttemptKey(crypto.randomUUID());
      titleInput.current?.focus();
      router.refresh();
    });
  }

  function undo(entryId: string) {
    startUndo(async () => {
      try {
        const result = await removeLoggedWork({ entryId, idempotencyKey: crypto.randomUUID() });
        if (!result.ok) {
          setFeedback({ tone: 'error', text: `Not undone: ${result.message}` });
          return;
        }
        setFeedback({ tone: 'undone', text: 'Undone. That entry is out of your log.' });
        router.refresh();
      } catch {
        setFeedback({
          tone: 'error',
          text: 'Not undone: TAMCO Focus could not be reached. Remove it from your log below when you are back online.',
        });
      }
    });
  }

  const describedBy = (field: FieldName, hint?: string) =>
    [hint, errors[field] ? `log-${field}-error` : null].filter(Boolean).join(' ') || undefined;

  return (
    <form ref={form} className="log-form" noValidate onSubmit={submit} aria-busy={pending}>
      {/*
        At the top, not beside the button: after a save, focus returns to the
        first field for the next job, and on a phone the button is a screen
        away by then. Here the outcome sits directly above where the eye is.
      */}
      <div className="log-feedback" aria-live="polite" ref={feedbackBox} tabIndex={-1}>
        {feedback ? (
          <div
            className={`log-feedback-message ${feedback.tone}`}
            role={feedback.tone === 'error' ? 'alert' : 'status'}
          >
            <p>{feedback.text}</p>
            {feedback.tone === 'success' && feedback.entryId ? (
              <button
                type="button"
                className="btn small"
                disabled={undoing}
                onClick={() => undo(feedback.entryId!)}
              >
                {undoing ? 'Undoing…' : 'Undo'}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className={`field${errors.title ? ' has-error' : ''}`}>
        <label htmlFor="log-title">What did you do?</label>
        <input
          ref={titleInput}
          id="log-title"
          name="title"
          maxLength={200}
          required
          autoComplete="off"
          placeholder="Helped Production check the lockout tags on line 3"
          aria-invalid={errors.title ? true : undefined}
          aria-describedby={describedBy('title')}
          onChange={() => clearError('title')}
        />
        {errors.title ? (
          <p id="log-title-error" className="log-field-error">
            {errors.title}
          </p>
        ) : null}
      </div>

      <div className="log-form-pair">
        <div className={`field${errors.doneOn ? ' has-error' : ''}`}>
          <span className="log-label" id="log-day-label">
            When
          </span>
          <div className="log-day" role="group" aria-labelledby="log-day-label">
            {[
              { value: today, label: 'Today' },
              { value: yesterday, label: 'Yesterday' },
            ].map((option) => (
              <button
                key={option.label}
                type="button"
                className="log-chip"
                aria-pressed={doneOn === option.value}
                onClick={() => {
                  setDoneOn(option.value);
                  clearError('doneOn');
                }}
              >
                {option.label}
              </button>
            ))}
            <input
              id="log-day"
              name="doneOn"
              type="date"
              required
              value={doneOn}
              min={earliest}
              max={today}
              aria-label="Day you did it"
              aria-invalid={errors.doneOn ? true : undefined}
              aria-describedby={describedBy('doneOn')}
              onChange={(event) => {
                setDoneOn(event.target.value);
                clearError('doneOn');
              }}
            />
          </div>
          {errors.doneOn ? (
            <p id="log-doneOn-error" className="log-field-error">
              {errors.doneOn}
            </p>
          ) : null}
        </div>

        <fieldset className={`field log-effort${errors.effortMinutes ? ' has-error' : ''}`}>
          <legend className="log-label">How long did it take?</legend>
          <div className="log-effort-options">
            {EFFORT_OPTIONS.map((option) => (
              <label key={option.minutes} className="log-chip">
                <input
                  type="radio"
                  name="effortMinutes"
                  value={option.minutes}
                  checked={effort === option.minutes}
                  onChange={() => {
                    setEffort(option.minutes);
                    clearError('effortMinutes');
                  }}
                />
                <span>{option.label}</span>
              </label>
            ))}
          </div>
          {errors.effortMinutes ? <p className="log-field-error">{errors.effortMinutes}</p> : null}
        </fieldset>
      </div>

      <fieldset className="log-requester">
        <legend className="log-label">
          Who was it for? <span className="field-optional">Optional</span>
        </legend>
        <div className="log-requester-inputs">
          {departments.length > 0 && (
            <select
              id="log-dept"
              name="requesterDepartmentId"
              defaultValue=""
              aria-label="Department that asked"
            >
              <option value="">Department</option>
              {departments.map((department) => (
                <option key={department.id} value={department.id}>
                  {department.name}
                </option>
              ))}
            </select>
          )}
          <input
            id="log-who"
            name="requesterName"
            maxLength={120}
            autoComplete="off"
            placeholder="Who asked"
            aria-label="Who asked"
            aria-invalid={errors.requesterName ? true : undefined}
            aria-describedby={describedBy('requesterName')}
            onChange={() => clearError('requesterName')}
          />
        </div>
        {errors.requesterName ? (
          <p id="log-requesterName-error" className="log-field-error">
            {errors.requesterName}
          </p>
        ) : null}
      </fieldset>

      <div className={`field${errors.note ? ' has-error' : ''}`}>
        <label htmlFor="log-note">
          Note <span className="field-optional">Optional</span>
        </label>
        <textarea
          id="log-note"
          name="note"
          rows={2}
          maxLength={2000}
          placeholder="Anything worth remembering, such as what was found"
          aria-invalid={errors.note ? true : undefined}
          aria-describedby={describedBy('note')}
          onChange={() => clearError('note')}
        />
        {errors.note ? (
          <p id="log-note-error" className="log-field-error">
            {errors.note}
          </p>
        ) : null}
      </div>

      <div className="log-submit">
        <button className="btn primary" type="submit" disabled={pending}>
          {pending ? 'Logging…' : 'Log it'}
        </button>
      </div>
    </form>
  );
}
