/**
 * The calendar day a sale belongs to, as the shop experienced it.
 *
 * The push used `new Date(created_at).toISOString().split('T')[0]`, which is
 * the date in UTC. Honduras is UTC−6, so every sale after 18:00 was filed on
 * the following day: it left the day's sales report, landed in a period that
 * may already be closed, and disagreed with the cash session it was taken in.
 * The receipt in the customer's hand said otherwise.
 *
 * Reading the terminal's own clock fixed that for a terminal standing in the
 * shop, and nothing else. The business day belongs to the tenant, not to the
 * machine: `AppSyncService::createInvoice` defaults the issue date to
 * `TenantTime::today()`, which is now in `AccountingConfiguration::timezone`.
 * A laptop carried to another zone, or one whose zone was never set, files
 * sales on a day the shop is not having — and the push stores the date it is
 * sent. So the zone the configuration names decides the day, and the terminal's
 * own date parts are the fallback for a terminal that has not read one yet.
 */

/** The tenant's own calendar, as `GET /api/v1/config` sends it under `accounting`. */
export interface TenantCalendar {
  /** `AccountingConfiguration::timezone`, or null when no configuration has been read. */
  timezone: string | null;
  /** The tenant's date when that configuration was pulled (`TenantTime::today()`). */
  today: string | null;
}

export const UNKNOWN_CALENDAR: TenantCalendar = { timezone: null, today: null };

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function readTenantCalendar(appConfig: unknown): TenantCalendar {
  const accounting = (appConfig as { accounting?: { timezone?: unknown; today?: unknown } } | null)?.accounting;
  const timezone = typeof accounting?.timezone === 'string' && accounting.timezone.trim() !== ''
    ? accounting.timezone.trim()
    : null;
  const today = typeof accounting?.today === 'string' && ISO_DATE.test(accounting.today)
    ? accounting.today
    : null;

  return { timezone, today };
}

const formatters = new Map<string, Intl.DateTimeFormat | null>();

function formatterFor(timezone: string): Intl.DateTimeFormat | null {
  if (formatters.has(timezone)) return formatters.get(timezone) ?? null;

  let formatter: Intl.DateTimeFormat | null = null;

  try {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  } catch {
    formatter = null;
  }

  formatters.set(timezone, formatter);

  return formatter;
}

/**
 * The calendar day of an instant on the terminal's own clock.
 *
 * The fallback when the tenant's zone is unknown or unusable — a configuration
 * that has not been pulled, or a zone this runtime does not carry — because the
 * terminal standing in the shop is right far more often than UTC is.
 */
export function localIssueDate(value: string | number | Date): string {
  const date = value instanceof Date ? value : new Date(value);

  if (Number.isNaN(date.getTime())) {
    return localIssueDate(new Date());
  }

  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');

  return `${year}-${month}-${day}`;
}

/**
 * The business day an instant falls on, in the tenant's own zone.
 *
 * `TenantTime::today()` is `CarbonImmutable::now($zone)->toDateString()`, which
 * is this applied to the current instant; a document's date is the same
 * arithmetic on the instant it was rung, so a sale pushed the next morning is
 * still filed on the day it happened.
 */
export function businessDate(value: string | number | Date, calendar: TenantCalendar): string {
  const date = value instanceof Date ? value : new Date(value);

  if (Number.isNaN(date.getTime())) {
    return businessDate(new Date(), calendar);
  }

  const formatter = calendar.timezone ? formatterFor(calendar.timezone) : null;
  if (!formatter) return localIssueDate(date);

  const parts = formatter.formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find(entry => entry.type === type)?.value ?? '';
  const year = part('year');
  const month = part('month');
  const day = part('day');

  const formatted = `${year}-${month}-${day}`;

  return ISO_DATE.test(formatted) ? formatted : localIssueDate(date);
}

/**
 * Whether this terminal's clock is behind the business day the tenant was
 * having when the configuration was pulled.
 *
 * `accounting.today` can only be older than the terminal's own business day, or
 * equal to it: the configuration was pulled in the past. A terminal that
 * computes an *earlier* day than the one the server already reported has a
 * clock set back, and every sale it rings is filed into a period the shop has
 * moved on from — which the push stores, because it takes `issue_date` as sent.
 */
export function clockIsBehindBusinessDay(calendar: TenantCalendar, now: Date = new Date()): boolean {
  if (!calendar.today) return false;

  return businessDate(now, calendar) < calendar.today;
}
