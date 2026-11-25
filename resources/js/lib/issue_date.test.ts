import { describe, expect, it } from 'vitest';
import { UNKNOWN_CALENDAR, businessDate, clockIsBehindBusinessDay, localIssueDate, readTenantCalendar } from './issue_date';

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

describe('the calendar the tenant keeps', () => {
  it('reads the zone and the day the configuration carries', () => {
    expect(readTenantCalendar({ accounting: { timezone: 'America/Tegucigalpa', today: '2026-11-25' } }))
      .toEqual({ timezone: 'America/Tegucigalpa', today: '2026-11-25' });
  });

  it('knows nothing from a configuration that has not been pulled, or one too old to send it', () => {
    expect(readTenantCalendar(null)).toEqual(UNKNOWN_CALENDAR);
    expect(readTenantCalendar({ accounting: {} })).toEqual(UNKNOWN_CALENDAR);
    expect(readTenantCalendar({ accounting: { timezone: '  ', today: 'yesterday' } })).toEqual(UNKNOWN_CALENDAR);
  });
});

describe('the business day a sale is filed on', () => {
  const tegucigalpa = { timezone: 'America/Tegucigalpa', today: null };

  /**
   * 02:30 UTC is 20:30 the previous day in Tegucigalpa. A terminal set to
   * another zone — a laptop carried abroad, or one whose zone was never set —
   * would file this on the 26th, into a day the shop has not had yet.
   */
  it('files an evening sale on the tenant day, whatever zone the terminal is set to', () => {
    expect(businessDate('2026-11-26T02:30:00.000Z', tegucigalpa)).toBe('2026-11-25');
  });

  it('files a sale just past tenant midnight on the new tenant day', () => {
    expect(businessDate('2026-11-26T06:30:00.000Z', tegucigalpa)).toBe('2026-11-26');
  });

  it('reads the same instant as a different day in a different tenant zone', () => {
    const instant = '2026-11-26T02:30:00.000Z';

    expect(businessDate(instant, { timezone: 'Europe/Madrid', today: null })).toBe('2026-11-26');
    expect(businessDate(instant, tegucigalpa)).toBe('2026-11-25');
  });

  it('falls back to the terminal clock when no zone is known, never to UTC', () => {
    const evening = new Date(2026, 10, 25, 19, 30, 0);

    expect(businessDate(evening, UNKNOWN_CALENDAR)).toBe(localIssueDate(evening));
  });

  it('falls back to the terminal clock on a zone this runtime does not carry', () => {
    const evening = new Date(2026, 10, 25, 19, 30, 0);

    expect(businessDate(evening, { timezone: 'Mars/Olympus_Mons', today: null })).toBe(localIssueDate(evening));
  });

  it('falls back to today rather than emitting an unparseable date', () => {
    expect(businessDate('not a date', tegucigalpa)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('a terminal clock set behind the business day', () => {
  const calendar = { timezone: 'America/Tegucigalpa', today: '2026-11-25' };

  it('is behind when it computes a day the server has already moved on from', () => {
    expect(clockIsBehindBusinessDay(calendar, new Date('2026-11-25T01:00:00.000Z'))).toBe(true);
  });

  it('is not behind on the tenant day itself, nor on a later one', () => {
    expect(clockIsBehindBusinessDay(calendar, new Date('2026-11-25T18:00:00.000Z'))).toBe(false);
    expect(clockIsBehindBusinessDay(calendar, new Date('2026-11-29T18:00:00.000Z'))).toBe(false);
  });

  it('says nothing when the configuration never sent a day', () => {
    expect(clockIsBehindBusinessDay(UNKNOWN_CALENDAR, new Date('2020-01-01T00:00:00.000Z'))).toBe(false);
  });
});
