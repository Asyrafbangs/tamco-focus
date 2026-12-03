'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import { removeLoggedWork } from '@/server/actions/work-log-actions';

/**
 * Takes one of your own entries back out of the log. Audited.
 *
 * v331 — asks once before it removes. The button sits at the end of each row,
 * where a thumb scrolling the list on a phone lands, and one stray tap used to
 * take an entry out with nothing to say it had gone.
 */
export function RemoveLoggedWork({ entryId, title }: { entryId: string; title: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function remove() {
    setError(null);
    startTransition(async () => {
      try {
        const result = await removeLoggedWork({ entryId, idempotencyKey: crypto.randomUUID() });
        if (!result.ok) {
          setError(result.message);
          setConfirming(false);
          return;
        }
        router.refresh();
      } catch {
        setError('Not removed: TAMCO Focus could not be reached. Try again.');
        setConfirming(false);
      }
    });
  }

  return (
    <div className="log-remove">
      {confirming ? (
        <div className="log-remove-confirm" role="group" aria-label={`Remove ${title}?`}>
          <span>Remove?</span>
          <button
            type="button"
            className="btn small danger"
            disabled={pending}
            aria-busy={pending}
            onClick={remove}
          >
            {pending ? 'Removing…' : 'Yes, remove'}
          </button>
          <button
            type="button"
            className="btn small"
            disabled={pending}
            onClick={() => setConfirming(false)}
          >
            Keep
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="btn small ghost log-remove-button"
          aria-label={`Remove from your log: ${title}`}
          onClick={() => {
            setError(null);
            setConfirming(true);
          }}
        >
          Remove
        </button>
      )}
      {error ? (
        <span className="form-error" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}
