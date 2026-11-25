import { SET_CREDIT_DAYS, SET_PAYMENT_TYPE, type PermissionSet } from './permissions';

/**
 * Selling on terms, decided at the counter the way the push will decide it.
 *
 * `payment_type` is *when* the customer pays; the payment method is *what they
 * pay with*. The server's method list carries no `credit`, so the two cannot be
 * read off one another — a sale agreed on 30 days is a `credit` document whose
 * tender is nothing at all, and a card sale is a `cash` document.
 *
 * Every refusal here mirrors one the push already makes
 * (`AppSyncService::assertPushedCreditIsAllowed`, pinned by
 * `APushedSaleFollowsTheWebsRulesTest`). It answers `rejected`, which is not
 * retryable: by the time the sync hears it the receipt is printed and the goods
 * have left, so the same seven checks have to run before the sale is rung.
 *
 * What this module cannot do is settle the limit. `Client::availableCredit()`
 * is `credit_limit − getOutstandingBalance()`, recomputed from unpaid credit
 * invoices at the moment of the push; the client feed sends the stored
 * `balance` column instead. The figure here is therefore an estimate and the
 * screen has to say so.
 */

export const CASH = 'cash';
export const CREDIT = 'credit';

export type PaymentType = typeof CASH | typeof CREDIT;

/** The only client type whose rules come from its parent (`Client::isContact`). */
export const CONTACT = 'contact';

/** The margin the server allows between the total and the available credit (`ASS:1616`). */
export const LIMIT_TOLERANCE = 0.01;

export interface CreditTerms {
  /** The terms the company offers, de-duplicated, positive and ascending. */
  terms: number[];
  /** The term a new sale starts on, or null when no term is known. */
  defaultTerm: number | null;
  maxTerm: number | null;
  /** Whether any day up to `maxTerm` is acceptable, not only a listed term. */
  exactDueDate: boolean;
  requiresAuthorization: boolean;
  /**
   * Whether `GET /api/v1/config` has been read and offered a usable term.
   *
   * A terminal paints before its config live query resolves, and the terms are
   * the company's to decide — an unread set offers no credit rather than a
   * guessed ladder of days, because a term the tenant does not offer is refused
   * `credit_days_invalid` at the push.
   */
  known: boolean;
}

const NO_TERMS: CreditTerms = {
  terms: [],
  defaultTerm: null,
  maxTerm: null,
  exactDueDate: false,
  requiresAuthorization: false,
  known: false,
};

export interface CreditClient {
  id?: string;
  name?: string | null;
  type?: string | null;
  parent_id?: string | null;
  phone?: string | null;
  address?: unknown;
  balance?: number | null;
  credit_limit?: number | null;
  credit_allowed?: boolean | number | null;
}

export type CreditRefusal =
  | { reason: 'payment_type_not_permitted' }
  | { reason: 'typed_client' }
  | { reason: 'days_invalid' }
  | { reason: 'days_not_default'; days: number }
  | { reason: 'client_not_authorized'; client: string }
  | { reason: 'contact_details_missing'; fields: Array<'phone' | 'address'> }
  | { reason: 'limit_exceeded'; available: number; total: number };

export interface CreditSale {
  terms: CreditTerms;
  held: PermissionSet;
  /** The client being billed, whose own phone and address are checked. */
  client: CreditClient | null;
  /** The client whose credit is spent: {@link billingClientFor}. */
  billingClient: CreditClient | null;
  /** A name typed in place of a client record, which cannot buy on credit. */
  clientName?: string | null;
  days: number | null;
  total: number;
  /** Credit this terminal has already committed and not yet pushed: {@link reservedCredit}. */
  reserved?: number;
  /** Whether the document posts to the client's account now: {@link postsToAccountNow}. */
  postsNow: boolean;
}

/** A credit sale this terminal has rung and not yet pushed. */
export interface QueuedCreditSale {
  id: string;
  /** The client whose credit it spends, resolved through {@link billingClientFor}. */
  billing_client_id: string | null;
  payment_type?: string | null;
  total?: number | null;
}

const wholeNumber = (value: unknown): number | null => {
  const days = Math.trunc(Number(value));

  return Number.isFinite(days) ? days : null;
};

const creditBlock = (appConfig: unknown): Record<string, unknown> | null => {
  const config = appConfig as { invoices?: { credit?: unknown }; module_settings?: { invoices?: { credit?: unknown } } } | null;
  const credit = config?.invoices?.credit ?? config?.module_settings?.invoices?.credit;

  return credit && typeof credit === 'object' ? credit as Record<string, unknown> : null;
};

/**
 * What the company decided about selling on credit, as `CreditSettings::forFrontend` sent it.
 *
 * `defaultTerm` mirrors `CreditSettings::defaultTerm()`, which falls back to the
 * first configured term when the tenant's default is not one of them. A
 * terminal that preselected the sent value instead would offer a term the
 * server treats as non-default and then demand `invoices:set_credit_days` for
 * the sale it had just proposed itself.
 */
export function readCreditTerms(appConfig: unknown): CreditTerms {
  const credit = creditBlock(appConfig);
  if (!credit) return NO_TERMS;

  const sent = Array.isArray(credit.terms) ? credit.terms : [];
  const terms = [...new Set(sent.map(wholeNumber).filter((days): days is number => days !== null && days > 0))]
    .sort((a, b) => a - b);

  if (terms.length === 0) return NO_TERMS;

  const preferred = wholeNumber(credit.default);

  return {
    terms,
    defaultTerm: preferred !== null && terms.includes(preferred) ? preferred : terms[0],
    maxTerm: terms[terms.length - 1],
    exactDueDate: credit.exactDueDate === true,
    requiresAuthorization: credit.requiresAuthorization === true,
    known: true,
  };
}

/**
 * Whether an invoice may carry this many days, as `CreditSettings::accepts` reads it.
 *
 * Zero is accepted here, exactly as on the server, because zero days is a cash
 * invoice rather than a bad term. What refuses a zero-day *credit* sale is the
 * `$days < 1` guard that runs before this in the push, and which
 * {@link creditSaleRefusal} applies in the same order.
 */
export function acceptsCreditTerm(terms: CreditTerms, days: number): boolean {
  if (days === 0) return true;

  if (terms.exactDueDate) {
    return terms.maxTerm !== null && days >= 1 && days <= terms.maxTerm;
  }

  return terms.terms.includes(days);
}

/** Whether credit may be offered at all: the company has terms and the user may choose the type. */
export function mayOfferCredit(terms: CreditTerms, held: PermissionSet): boolean {
  return terms.known && held.holds(SET_PAYMENT_TYPE);
}

/**
 * The terms to put in front of the seller.
 *
 * Without `invoices:set_credit_days` that is the default term and nothing else:
 * the server refuses every other number of days outright, so offering them
 * would be offering a rejected sale.
 */
export function offeredCreditDays(terms: CreditTerms, held: PermissionSet): number[] {
  if (!terms.known || terms.defaultTerm === null) return [];

  return held.holds(SET_CREDIT_DAYS) ? terms.terms : [terms.defaultTerm];
}

/**
 * The term a sale starts on when a document type asks for one of its own.
 *
 * `TypeDefaults::forForm` sends `due_in_days` for a type that defaults to
 * credit, and `/sync/invoices` applies no type defaults at all — so the device
 * applies it, and only where the seller may actually sell it. A term this
 * seller may not choose falls back to the company's default rather than being
 * preselected and then refused `credit_days_invalid` at the push, which is not
 * retryable.
 */
export function creditTermFor(terms: CreditTerms, held: PermissionSet, wanted: number | null): number | null {
  const days = wholeNumber(wanted);

  if (days === null || days < 1) return terms.defaultTerm;

  const allowed = mayTypeAnyCreditDay(terms, held)
    ? acceptsCreditTerm(terms, days)
    : offeredCreditDays(terms, held).includes(days);

  return allowed ? days : terms.defaultTerm;
}

/** Whether the seller may name a due date of their own, within `1…maxTerm`. */
export function mayTypeAnyCreditDay(terms: CreditTerms, held: PermissionSet): boolean {
  return terms.known && terms.exactDueDate && held.holds(SET_CREDIT_DAYS);
}

const asUtcDate = (date: string): Date | null => {
  const parts = /^(\d{4})-(\d{2})-(\d{2})/.exec(date);
  if (!parts) return null;

  const parsed = new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3])));

  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const asIsoDate = (date: Date): string => date.toISOString().slice(0, 10);

/**
 * A calendar day moved on by `days`, in the terminal's own dates.
 *
 * Arithmetic in UTC rather than local time: a `Date` built from local parts
 * crosses a daylight boundary mid-term and lands a 30-day sale on day 29 or 31.
 */
export function addDays(date: string, days: number): string {
  const parsed = asUtcDate(date);
  if (!parsed) return date;

  parsed.setUTCDate(parsed.getUTCDate() + days);

  return asIsoDate(parsed);
}

/**
 * The due date a sale carries, derived from its term and never stored apart from it.
 *
 * The push counts the days back out of the two dates
 * (`AppSyncService::pushedCreditDays`), so a credit sale whose due date equals
 * its issue date is read as zero days and refused `credit_days_invalid`. The
 * two cannot be allowed to disagree, which is why the dates are computed from
 * the term rather than chosen beside it.
 */
export function dueDateFor(issueDate: string, paymentType: PaymentType, days: number | null): string {
  if (paymentType !== CREDIT) return issueDate;

  const term = wholeNumber(days);

  return term !== null && term > 0 ? addDays(issueDate, term) : issueDate;
}

/** The days between two calendar dates, as `AppSyncService::pushedCreditDays` counts them. */
export function creditDaysBetween(issueDate: string, dueDate: string): number | null {
  const issue = asUtcDate(issueDate);
  const due = asUtcDate(dueDate);
  if (!issue || !due) return null;

  return Math.round((due.getTime() - issue.getTime()) / 86_400_000);
}

/**
 * The client whose credit a sale spends: `Client::getBillingClient()`, which is
 * `parent ?? self` for a contact and the client itself for anyone else.
 *
 * A contact buys on its parent's credit — the authorisation, the limit and the
 * outstanding balance are all read from the parent. Its own phone and address
 * are not: `CreditSettings::missingContactFields` takes the client that was
 * billed, so the details checked belong to the person at the counter.
 */
export function billingClientFor<T extends CreditClient>(
  client: T | null | undefined,
  parent: T | null | undefined,
): T | null {
  if (!client) return null;

  return client.type === CONTACT ? (parent ?? client) : client;
}

const addressParts = (address: unknown): Record<string, unknown> | null => {
  if (typeof address === 'string') {
    try {
      const parsed = JSON.parse(address);
      return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }

  return address && typeof address === 'object' ? address as Record<string, unknown> : null;
};

const filled = (value: unknown): boolean => typeof value === 'string' ? value.trim() !== '' : value != null && value !== '';

/**
 * The contact details a client lacks to be sold to on credit: a phone, and an
 * address carrying a street or a city (`CreditSettings::missingContactFields`).
 *
 * The client feed reads the `address` column raw, so it arrives as the stored
 * JSON string rather than as the object the server's cast hands its own code.
 */
export function missingCreditContactFields(client: CreditClient | null): Array<'phone' | 'address'> {
  const missing: Array<'phone' | 'address'> = [];

  if (!filled(client?.phone)) missing.push('phone');

  const address = addressParts(client?.address);

  if (!address || (!filled(address.street) && !filled(address.city))) missing.push('address');

  return missing;
}

/**
 * What the billing client may still buy on credit, or null when it has no limit.
 *
 * A limit that is null, zero or negative is no limit at all
 * (`Client::hasCreditLimit`), which the contract states outright and
 * `test_a_zero_credit_limit_is_no_limit_on_a_push` pins.
 *
 * The subtraction is from the synced `balance`, which is the only figure a
 * terminal has. The server subtracts `getOutstandingBalance()` instead, so this
 * is an estimate and a sale inside it can still be refused.
 */
export function availableCreditEstimate(billingClient: CreditClient | null): number | null {
  const limit = Number(billingClient?.credit_limit ?? 0);
  if (!Number.isFinite(limit) || limit <= 0) return null;

  const balance = Number(billingClient?.balance ?? 0);

  return Math.max(0, limit - (Number.isFinite(balance) ? balance : 0));
}

/**
 * Credit this terminal has already committed against a billing client and not yet pushed.
 *
 * The synced `balance` is as old as the last client pull, so a second credit
 * sale measured against it alone is measured as though the first had never been
 * rung. The server settles each push against `getOutstandingBalance()` as it
 * stands at that moment, and answers `rejected` — not retryable, with the
 * receipt printed — so the sales have to be counted against each other here,
 * the way the checkout already reserves unsynced stock.
 */
export function reservedCredit(
  billingClientId: string | null | undefined,
  queued: QueuedCreditSale[],
  excludeInvoiceId?: string | null,
): number {
  if (!billingClientId) return 0;

  return queued
    .filter(sale => sale.id !== excludeInvoiceId
      && sale.payment_type === CREDIT
      && sale.billing_client_id === billingClientId)
    .reduce((spent, sale) => spent + (Number(sale.total) || 0), 0);
}

/**
 * What a sale may still draw on: the limit estimate less what this terminal has
 * already committed and not yet pushed.
 */
export function spendableCredit(billingClient: CreditClient | null, reserved = 0): number | null {
  const available = availableCreditEstimate(billingClient);

  return available === null ? null : Math.max(0, available - Math.max(0, reserved));
}

/**
 * The first reason the push would refuse this credit sale, or null if it would take it.
 *
 * The order is the server's own, so the cashier reads the message a sync would
 * have given rather than the first thing this terminal happened to notice.
 *
 * Two of the checks are conditional on `postsNow`. A document type that posts
 * to the client's account at a later step leaves the authorisation and the
 * limit to that step, as the web does; a terminal that applied them anyway
 * would refuse at the counter sales the server takes.
 */
export function creditSaleRefusal(sale: CreditSale): CreditRefusal | null {
  if (!sale.held.holds(SET_PAYMENT_TYPE)) return { reason: 'payment_type_not_permitted' };

  if (filled(sale.clientName)) return { reason: 'typed_client' };

  const days = wholeNumber(sale.days);

  if (days === null || days < 1 || !acceptsCreditTerm(sale.terms, days)) return { reason: 'days_invalid' };

  if (days !== sale.terms.defaultTerm && !sale.held.holds(SET_CREDIT_DAYS)) {
    return { reason: 'days_not_default', days: sale.terms.defaultTerm ?? days };
  }

  if (sale.postsNow && sale.terms.requiresAuthorization && !sale.billingClient?.credit_allowed) {
    return { reason: 'client_not_authorized', client: sale.billingClient?.name ?? '' };
  }

  const missing = missingCreditContactFields(sale.client);

  if (missing.length > 0) return { reason: 'contact_details_missing', fields: missing };

  const available = sale.postsNow ? spendableCredit(sale.billingClient, sale.reserved ?? 0) : null;

  if (available !== null && sale.total - available > LIMIT_TOLERANCE) {
    return { reason: 'limit_exceeded', available, total: sale.total };
  }

  return null;
}

/**
 * Whether a sale of this type posts to the client's account as it is created.
 *
 * `$postsNow` in the server's signature, which is `account_at_creation` on the
 * invoice type — already in `config.invoices.types`. This terminal does not yet
 * choose a type (gap D1), so every sale it pushes is filed under the system
 * default and that type's flag is the answer. One place for Phase 7 to pass a
 * chosen type to when it models them.
 */
export function postsToAccountNow(appConfig: unknown, invoiceTypeId?: string | null): boolean {
  const types = (appConfig as { invoices?: { types?: unknown } } | null)?.invoices?.types;
  if (!Array.isArray(types) || types.length === 0) return true;

  const rows = types as Array<{ id?: string; is_system?: boolean; account_at_creation?: boolean }>;
  const type = (invoiceTypeId ? rows.find(row => row.id === invoiceTypeId) : undefined)
    ?? rows.find(row => row.is_system === true)
    ?? rows[0];

  return type?.account_at_creation !== false;
}

/**
 * The refusal in the cashier's language.
 *
 * Takes the translator rather than reaching for it, so the keys and their
 * replacements are pinned by a test instead of by reading the screen.
 */
export function creditRefusalMessage(
  refusal: CreditRefusal,
  translate: (key: string, replacements?: Record<string, string | number>) => string,
): string {
  switch (refusal.reason) {
    case 'payment_type_not_permitted':
      return translate('creditNotPermitted');
    case 'typed_client':
      return translate('creditTypedClientBlocked');
    case 'days_invalid':
      return translate('creditDaysInvalid');
    case 'days_not_default':
      return translate('creditDaysNotPermitted', { days: refusal.days });
    case 'client_not_authorized':
      return translate('creditClientNotAuthorized', { client: refusal.client });
    case 'contact_details_missing':
      return translate('creditContactRequired', {
        fields: refusal.fields.map(field => translate(field === 'phone' ? 'creditFieldPhone' : 'creditFieldAddress')).join(', '),
      });
    case 'limit_exceeded':
      return translate('creditLimitExceeded', {
        available: refusal.available.toFixed(2),
        total: refusal.total.toFixed(2),
      });
  }
}
