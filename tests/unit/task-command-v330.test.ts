import { describe, expect, it } from 'vitest';

import { describeOutcome } from '@/app/(app)/work/useTaskCommand';

/**
 * v330 — the one wording for a task command's outcome. A refusal that names
 * what is blocking says so; anything else reads the procedure's own message.
 */
describe('describeOutcome', () => {
  it('reads success as given', () => {
    expect(describeOutcome({ ok: true, code: 'done' }, 'Saved.')).toEqual({
      tone: 'success',
      text: 'Saved.',
    });
  });

  it('reads a plain refusal as the procedure said it', () => {
    expect(
      describeOutcome(
        { ok: false, code: 'reason_required', message: 'Say why the date is moving later.' },
        'Saved.',
      ),
    ).toEqual({ tone: 'error', text: 'Say why the date is moving later.' });
  });

  it('names the steps that block completion', () => {
    expect(
      describeOutcome(
        {
          ok: false,
          code: 'evidence_missing',
          message: 'This work cannot be completed yet.',
          detail: { incomplete_items: ['Fit guard'], missing_evidence: ['Photo of tag'] },
        },
        'Done.',
      ),
    ).toEqual({
      tone: 'error',
      text: 'This work cannot be completed yet. still to do: Fit guard; needs evidence: Photo of tag.',
    });
  });
});
