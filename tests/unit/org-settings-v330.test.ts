import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ORG_SETTINGS, orgSettingDefinition, parseOrgSettingValue } from '@/domain/org-settings';

/**
 * v330 — Settings reads one registry. These hold it to the database (every
 * key it offers is seeded by a migration) and to the rule v329 needed and could
 * not get: a reminder setting accepts 0, and nothing accepts what is outside
 * its range.
 */

const migrations = readdirSync(join(process.cwd(), 'supabase', 'migrations'))
  .map((file) => readFileSync(join(process.cwd(), 'supabase', 'migrations', file), 'utf8'))
  .join('\n');

describe('ORG_SETTINGS', () => {
  it('offers only keys a migration seeds', () => {
    for (const definition of ORG_SETTINGS) {
      expect(migrations, `${definition.key} is not seeded`).toContain(`'${definition.key}'`);
    }
  });

  it('names each key once and labels every row', () => {
    const keys = ORG_SETTINGS.map((definition) => definition.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const definition of ORG_SETTINGS) expect(definition.label.trim()).not.toBe('');
  });
});

describe('parseOrgSettingValue', () => {
  it('accepts 0 where 0 switches a reminder off', () => {
    for (const key of [
      'alerts.due_reminder_working_days',
      'alerts.overdue_repeat_days',
      'alerts.overdue_manager_after_days',
    ]) {
      expect(parseOrgSettingValue(key, '0')).toEqual({ ok: true, value: 0 });
    }
  });

  it('refuses 0 where a period cannot be empty, and anything out of range', () => {
    expect(parseOrgSettingValue('focus.stale_update_threshold_days', '0')).toEqual({ ok: false });
    expect(parseOrgSettingValue('focus.stale_update_threshold_days', '91')).toEqual({ ok: false });
    expect(parseOrgSettingValue('alerts.overdue_repeat_days', '-1')).toEqual({ ok: false });
    expect(parseOrgSettingValue('alerts.overdue_repeat_days', '2.5')).toEqual({ ok: false });
  });

  it('reads switches and choices, and refuses unknown keys', () => {
    expect(parseOrgSettingValue('alerts.stale_reminders', 'false')).toEqual({
      ok: true,
      value: false,
    });
    expect(parseOrgSettingValue('alerts.stale_reminders', 'yes')).toEqual({ ok: false });
    expect(parseOrgSettingValue('review.request_changes_outcome', 'reopen_active')).toEqual({
      ok: true,
      value: 'reopen_active',
    });
    expect(parseOrgSettingValue('review.request_changes_outcome', 'delete')).toEqual({ ok: false });
    expect(parseOrgSettingValue('attachments.max_bytes', '1')).toEqual({ ok: false });
    expect(orgSettingDefinition('attachments.max_bytes')).toBeUndefined();
  });
});
