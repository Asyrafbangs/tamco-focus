'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import { removeLoggedWork } from '@/server/actions/work-log-actions';

/** Takes one of your own entries back out of the log. Audited. */
export function RemoveLoggedWork({ entryId, title }: { entryId: string; title: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  return (
    <>
      <button
        type="button"
        className="btn small ghost"
        disabled={pending}
        aria-busy={pending}
        aria-label={`Remove from your log: ${title}`}
        onClick={() => {
          setError(null);
          startTransition(async () => {
            const result = await removeLoggedWork({
              entryId,
              idempotencyKey: crypto.randomUUID(),
            });
            if (!result.ok) {
              setError(result.message);
              return;
            }
            router.refresh();
          });
        }}
      >
        Remove
      </button>
      {error ? (
        <span className="form-error" role="alert">
          {error}
        </span>
      ) : null}
    </>
  );
}
