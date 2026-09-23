import { describe, expect, it } from 'vitest';
import { localIssueDate } from './issue_date';

describe('localIssueDate', () => {
  it('files an evening sale on the day the shop had, not the UTC one', () => {
    const evening = new Date(2026, 8, 23, 19, 30, 0);

    expect(localIssueDate(evening)).toBe('2026-09-23');
  });

  it('files a sale just after midnight on the new day', () => {
    expect(localIssueDate(new Date(2026, 8, 24, 0, 5, 0))).toBe('2026-09-24');
  });

  it('pads single-digit months and days', () => {
    expect(localIssueDate(new Date(2026, 0, 5, 12, 0, 0))).toBe('2026-01-05');
  });

  it('falls back to today rather than emitting an unparseable date', () => {
    expect(localIssueDate('not a date')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
