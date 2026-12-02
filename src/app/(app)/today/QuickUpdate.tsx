'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import { postTaskUpdate } from '@/server/actions/task-actions';

/**
 * v329 — a one-line update without opening the work.
 *
 * Work goes quiet because updating it costs three screens: open the task, find
 * Updates, open the composer. From My Day it now costs one line and Enter. It
 * posts through the same `postTaskUpdate` the drawer uses, so it is the same
 * update, with the same history and the same notices; it only skips the trip.
 */
export function QuickUpdate({ taskId, title }: { taskId: string; title: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [body, setBody] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [posted, setPosted] = useState(false);

  if (posted) {
    return (
      <p className="quick-update-done" role="status">
        Update posted.
      </p>
    );
  }

  return (
    <form
      className="quick-update"
      onSubmit={(event) => {
        event.preventDefault();
        const text = body.trim();
        if (!text) return;
        setError(null);
        const data = new FormData();
        data.set('taskId', taskId);
        data.set('body', text);
        data.set('idempotencyKey', crypto.randomUUID());
        startTransition(async () => {
          const result = await postTaskUpdate(data);
          if (!result.ok) {
            setError(result.message);
            return;
          }
          setPosted(true);
          router.refresh();
        });
      }}
    >
      <label className="visually-hidden" htmlFor={`quick-update-${taskId}`}>
        Update on {title}
      </label>
      <input
        id={`quick-update-${taskId}`}
        type="text"
        maxLength={4000}
        placeholder="What changed, and what happens next?"
        value={body}
        onChange={(event) => setBody(event.target.value)}
        disabled={pending}
      />
      <button
        type="submit"
        className="btn small"
        disabled={pending || !body.trim()}
        aria-busy={pending}
      >
        {pending ? 'Posting…' : 'Post'}
      </button>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}
