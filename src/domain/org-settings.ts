import { z } from 'zod';

/**
 * v330 — the organisation settings Settings shows, defined once.
 *
 * A setting used to be described in four places: its row in the seed
 * migration, a key list on the Settings page, a validation map in the server
 * action, and a one-size number box that allowed nothing below 1 — which is
 * how v329 shipped three reminders whose "0 switches it off" could not be
 * typed. Each new setting meant editing all four, and any one of them could
 * disagree with the others.
 *
 * Now the page, the form control and the server action all read this list.
 * The database still owns the value and the description; this owns how it is
 * shown and what is accepted. A test holds the list and the database together.
 */

export type OrgSettingSection = 'focus' | 'review' | 'routine' | 'reminders' | 'retention';

export type OrgSettingControl =
  | { kind: 'number'; min: number; max: number; unit?: string }
  | { kind: 'boolean' }
  | { kind: 'choice'; options: ReadonlyArray<{ value: string; label: string }> };

export interface OrgSettingDefinition {
  key: string;
  section: OrgSettingSection;
  /** The row heading. The database description says what it does. */
  label: string;
  control: OrgSettingControl;
}

export const ORG_SETTINGS: readonly OrgSettingDefinition[] = [
  {
    key: 'focus.self_selection_allowed',
    section: 'focus',
    label: 'People may start their own Available Work',
    control: { kind: 'boolean' },
  },
  {
    key: 'focus.urgency_requires_review_by',
    section: 'focus',
    label: 'High and Critical urgency need a review-by date',
    control: { kind: 'boolean' },
  },
  {
    key: 'focus.stale_update_threshold_days',
    section: 'focus',
    label: 'Days without an update before work is quiet',
    control: { kind: 'number', min: 1, max: 90, unit: 'days' },
  },
  {
    key: 'review.request_changes_outcome',
    section: 'review',
    label: 'Where work goes when changes are requested',
    control: {
      kind: 'choice',
      options: [
        { value: 'return_to_available', label: 'Return to Available Work' },
        { value: 'reopen_active', label: 'Reopen as Active' },
      ],
    },
  },
  {
    key: 'review.target_days',
    section: 'review',
    label: 'Days before a completion review is overdue',
    control: { kind: 'number', min: 1, max: 90, unit: 'days' },
  },
  {
    key: 'routine.occurrence_lead_days',
    section: 'routine',
    label: 'Days ahead routine occurrences appear',
    control: { kind: 'number', min: 1, max: 365, unit: 'days' },
  },
  {
    key: 'routine.ordinary_auto_archive',
    section: 'routine',
    label: 'Archive ordinary routine occurrences without review',
    control: { kind: 'boolean' },
  },
  {
    key: 'alerts.barrier_escalation_hours',
    section: 'reminders',
    label: 'Hours before an unanswered barrier escalates',
    control: { kind: 'number', min: 1, max: 720, unit: 'hours' },
  },
  {
    key: 'alerts.due_reminder_working_days',
    section: 'reminders',
    label: 'Remind owners this many working days before a due date',
    control: { kind: 'number', min: 0, max: 10, unit: 'working days, 0 = on the day only' },
  },
  {
    key: 'alerts.overdue_repeat_days',
    section: 'reminders',
    label: 'Remind owners again every this many days while late',
    control: { kind: 'number', min: 0, max: 30, unit: 'days, 0 = once only' },
  },
  {
    key: 'alerts.overdue_manager_after_days',
    section: 'reminders',
    label: 'Tell the manager once work is this many days late',
    control: { kind: 'number', min: 0, max: 30, unit: 'days, 0 = never' },
  },
  {
    key: 'alerts.stale_reminders',
    section: 'reminders',
    label: 'Remind owners about work with no recent update',
    control: { kind: 'boolean' },
  },
  {
    key: 'day.upcoming_window_days',
    section: 'reminders',
    label: 'Days ahead My Day counts as due soon',
    control: { kind: 'number', min: 1, max: 90, unit: 'days' },
  },
  {
    key: 'retention.completed_task_years',
    section: 'retention',
    label: 'Years completed work is kept',
    control: { kind: 'number', min: 1, max: 50, unit: 'years' },
  },
];

const byKey = new Map(ORG_SETTINGS.map((definition) => [definition.key, definition]));

export function orgSettingDefinition(key: string): OrgSettingDefinition | undefined {
  return byKey.get(key);
}

function schemaFor(control: OrgSettingControl): z.ZodType {
  switch (control.kind) {
    case 'number':
      return z.number().int().min(control.min).max(control.max);
    case 'boolean':
      return z.boolean();
    case 'choice':
      return z.enum(control.options.map((option) => option.value) as [string, ...string[]]);
  }
}

/**
 * Reads a submitted form value for `key`. Null for a key Settings does not
 * offer or a value outside what it accepts, so the caller has one thing to
 * branch on.
 */
export function parseOrgSettingValue(
  key: string,
  raw: string,
): { ok: true; value: unknown } | { ok: false } {
  const definition = byKey.get(key);
  if (!definition) return { ok: false };

  let decoded: unknown = raw;
  if (definition.control.kind === 'boolean') {
    if (raw !== 'true' && raw !== 'false') return { ok: false };
    decoded = raw === 'true';
  } else if (definition.control.kind === 'number') {
    if (!/^-?\d+$/.test(raw.trim())) return { ok: false };
    decoded = Number(raw.trim());
  }

  const parsed = schemaFor(definition.control).safeParse(decoded);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false };
}
