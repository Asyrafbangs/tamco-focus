import { describe, expect, it } from 'vitest';

import {
  duePushLabel,
  formatEffort,
  isLaterDay,
  onTimeRate,
  requesterLabel,
} from '@/domain/follow-through';

/**
 * v329 — the shared follow-through rules the screens describe ahead of the
 * database. `isLaterDay` must agree with `change_task_due_date`: a later
 * calendar day in the organisation's zone needs a reason, nothing else does.
 */

const ZONE = 'Asia/Kuala_Lumpur';
// 15:59:59.999Z is 23:59:59.999 in Kuala Lumpur: the end of 10 December there.
const DUE_10_DEC = '2026-12-10T15:59:59.999Z';

describe('isLaterDay', () => {
  it('is true for a later calendar day', () => {
    expect(isLaterDay(DUE_10_DEC, '2026-12-11', ZONE)).toBe(true);
    expect(isLaterDay(DUE_10_DEC, '2027-01-02', ZONE)).toBe(true);
  });

  it('is false for the same day, an earlier day, or a time on the same day', () => {
    expect(isLaterDay(DUE_10_DEC, '2026-12-10', ZONE)).toBe(false);
    expect(isLaterDay(DUE_10_DEC, '2026-12-09', ZONE)).toBe(false);
    expect(isLaterDay(DUE_10_DEC, '2026-12-10T18:30', ZONE)).toBe(false);
  });

  it('reads the current date in the organisation zone, not UTC', () => {
    // 20:00Z on 9 Dec is 04:00 on 10 Dec in Kuala Lumpur.
    expect(isLaterDay('2026-12-09T20:00:00.000Z', '2026-12-10', ZONE)).toBe(false);
    expect(isLaterDay('2026-12-09T20:00:00.000Z', '2026-12-11', ZONE)).toBe(true);
  });

  it('is false when there is no current date or no new value', () => {
    expect(isLaterDay(null, '2026-12-11', ZONE)).toBe(false);
    expect(isLaterDay(DUE_10_DEC, '', ZONE)).toBe(false);
  });
});

describe('duePushLabel', () => {
  it('says nothing for a date that has held', () => {
    expect(duePushLabel(0)).toBeNull();
    expect(duePushLabel(-1)).toBeNull();
    expect(duePushLabel(Number.NaN)).toBeNull();
  });

  it('counts the moves', () => {
    expect(duePushLabel(1)).toBe('Moved later once');
    expect(duePushLabel(3)).toBe('Moved later 3 times');
  });
});

describe('formatEffort', () => {
  it('reads as minutes and hours', () => {
    expect(formatEffort(15)).toBe('15 min');
    expect(formatEffort(60)).toBe('1 h');
    expect(formatEffort(90)).toBe('1 h 30 min');
    expect(formatEffort(480)).toBe('8 h');
    expect(formatEffort(0)).toBe('0 min');
  });
});

describe('onTimeRate', () => {
  it('is null when nothing dated was finished, never 0%', () => {
    expect(onTimeRate(0, 0)).toBeNull();
  });

  it('is a whole percentage, clamped to what is possible', () => {
    expect(onTimeRate(4, 3)).toBe(75);
    expect(onTimeRate(3, 1)).toBe(33);
    expect(onTimeRate(2, 5)).toBe(100);
    expect(onTimeRate(2, -1)).toBe(0);
  });
});

describe('requesterLabel', () => {
  it('joins what is known and skips what is not', () => {
    expect(requesterLabel('Production', 'Ahmad')).toBe('Production — Ahmad');
    expect(requesterLabel('Production', null)).toBe('Production');
    expect(requesterLabel(null, 'Ahmad')).toBe('Ahmad');
    expect(requesterLabel(null, '  ')).toBeNull();
  });
});
