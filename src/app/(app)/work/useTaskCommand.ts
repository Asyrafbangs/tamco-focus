'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useState, useTransition } from 'react';

import type { OperationResult } from '@/domain/types';

/**
 * v330 — one way for the task drawer to run a command.
 *
 * The drawer ran about thirty commands, each spelled out the same way: clear
 * the message, start a transition, await the action, turn the result into a
 * success or an error line, refresh, and then do whatever that command does
 * next. The spelling drifted — some cleared the message first and some did
 * not — and every new action copied the shape again.
 *
 * The interface is `run(command, success, onSuccess?)`. Everything else — the
 * pending flag, the one message line, the refresh, how a refusal is worded —
 * is behind it. `describeOutcome` is the pure part, tested on its own.
 */

export type CommandMessage = { tone: 'success' | 'error'; text: string };

/**
 * What the person reads after a command. A refusal names what is blocking
 * when the procedure says (`incomplete_items`, `missing_evidence`), because
 * "this cannot be completed yet" with nothing named is not something anybody
 * can act on.
 */
export function describeOutcome(result: OperationResult, success: string): CommandMessage {
  if (result.ok) return { tone: 'success', text: success };

  const detail = result.detail ?? {};
  const asNames = (value: unknown): string[] =>
    Array.isArray(value) ? value.map(String).filter(Boolean) : [];
  const incomplete = asNames(detail.incomplete_items);
  const missingEvidence = asNames(detail.missing_evidence);
  if (incomplete.length === 0 && missingEvidence.length === 0) {
    return { tone: 'error', text: result.message };
  }

  const parts: string[] = [];
  if (incomplete.length) parts.push(`still to do: ${incomplete.join(', ')}`);
  if (missingEvidence.length) parts.push(`needs evidence: ${missingEvidence.join(', ')}`);
  return { tone: 'error', text: `${result.message} ${parts.join('; ')}.` };
}

export function useTaskCommand() {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<CommandMessage | null>(null);

  /** Shows the outcome and refreshes on success. True when it succeeded. */
  const finish = useCallback(
    (result: OperationResult, success: string) => {
      setMessage(describeOutcome(result, success));
      if (result.ok) router.refresh();
      return result.ok;
    },
    [router],
  );

  /**
   * Runs `command` in a transition. `success` may depend on the result, for a
   * command whose success has more than one meaning. `onSuccess` is what this
   * command does next; it runs only when the command succeeded.
   */
  const run = useCallback(
    <R extends OperationResult>(
      command: () => Promise<R>,
      success: string | ((result: R) => string),
      onSuccess?: (result: R) => void,
    ) => {
      setMessage(null);
      startTransition(async () => {
        const result = await command();
        const text = typeof success === 'function' ? success(result) : success;
        if (finish(result, text)) onSuccess?.(result);
      });
    },
    [finish],
  );

  return { pending, startTransition, message, setMessage, finish, run };
}
