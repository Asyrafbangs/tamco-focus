'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import type { OperationResult } from '@/domain/types';
import { EFFORT_OPTIONS } from '@/domain/follow-through';
import { createSupabaseServerClient, requireProfile } from '@/lib/supabase/server';

/**
 * v329 — the log of small work already done.
 *
 * Thin wrappers, as everywhere else: the shape is checked here, and
 * `log_done_work` / `remove_logged_work` decide everything that matters —
 * who may write, which days are allowed, that only the author may remove.
 */

const allowedEffort = new Set(EFFORT_OPTIONS.map((option) => option.minutes));

const logSchema = z.object({
  title: z.string().trim().min(1).max(200),
  doneOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  effortMinutes: z.coerce
    .number()
    .int()
    .refine((value) => allowedEffort.has(value)),
  requesterDepartmentId: z.string().uuid().optional(),
  requesterName: z.string().trim().max(120).optional(),
  note: z.string().trim().max(2000).optional(),
  idempotencyKey: z.string().min(8).max(128),
});

/**
 * One message per field, so the form can put it beside the field that needs
 * fixing. A single "say what, when and how long" for every mistake left people
 * guessing which of the three was wrong.
 */
const FIELD_MESSAGES: Record<string, string> = {
  title: 'Say what you did, in 200 characters or fewer.',
  doneOn: 'Choose the day you did it.',
  effortMinutes: 'Choose how long it took.',
  requesterDepartmentId: 'Choose a department from the list.',
  requesterName: 'Keep the name to 120 characters or fewer.',
  note: 'Keep the note to 2,000 characters or fewer.',
};

export async function logDoneWork(formData: FormData): Promise<OperationResult> {
  await requireProfile();
  const parsed = logSchema.safeParse({
    title: formData.get('title'),
    doneOn: formData.get('doneOn'),
    effortMinutes: formData.get('effortMinutes'),
    requesterDepartmentId: formData.get('requesterDepartmentId') || undefined,
    requesterName: formData.get('requesterName') || undefined,
    note: formData.get('note') || undefined,
    idempotencyKey: formData.get('idempotencyKey'),
  });
  if (!parsed.success) {
    const field = String(parsed.error.issues[0]?.path[0] ?? '');
    return {
      ok: false,
      code: 'validation_failed',
      message: FIELD_MESSAGES[field] ?? 'Nothing was logged. Reload the page and try again.',
      detail: field in FIELD_MESSAGES ? { field } : undefined,
    };
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.rpc('log_done_work', {
    p_title: parsed.data.title,
    p_done_on: parsed.data.doneOn,
    p_effort_minutes: parsed.data.effortMinutes,
    p_requester_department_id: parsed.data.requesterDepartmentId ?? undefined,
    p_requester_name: parsed.data.requesterName || undefined,
    p_note: parsed.data.note || undefined,
    p_idempotency_key: parsed.data.idempotencyKey,
  });
  if (error) {
    console.error(`[logDoneWork] ${error.code ?? 'unknown'}: ${error.message}`);
    return { ok: false, code: 'unexpected_error', message: 'Nothing was logged. Try again.' };
  }

  const result = data as OperationResult;
  if (result.ok) {
    revalidatePath('/log');
    revalidatePath('/work');
  }
  return result;
}

const removeSchema = z.object({
  entryId: z.string().uuid(),
  idempotencyKey: z.string().min(8).max(128),
});

export async function removeLoggedWork(
  input: z.input<typeof removeSchema>,
): Promise<OperationResult> {
  await requireProfile();
  const parsed = removeSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, code: 'validation_failed', message: 'Invalid request.' };
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.rpc('remove_logged_work', {
    p_entry_id: parsed.data.entryId,
    p_idempotency_key: parsed.data.idempotencyKey,
  });
  if (error) {
    console.error(`[removeLoggedWork] ${error.code ?? 'unknown'}: ${error.message}`);
    return { ok: false, code: 'unexpected_error', message: 'Nothing was removed. Try again.' };
  }

  const result = data as OperationResult;
  if (result.ok) {
    revalidatePath('/log');
    revalidatePath('/work');
  }
  return result;
}
