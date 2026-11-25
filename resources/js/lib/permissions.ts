/**
 * The rights the sale path reads, and where the terminal reads them from.
 *
 * Every permission name here gates something the push refuses outright, so the
 * strings live in one place rather than beside each screen that asks.
 */

export const INVOICE_CREATE = 'invoices:create';
export const QUOTE_CREATE = 'quotes:create';
export const ADD_PAYMENT = 'invoices:add_payment';
export const APPLY_DISCOUNT = 'invoices:apply_discount';
export const APPLY_DEEP_DISCOUNT = 'invoices:apply_deep_discount';
export const SELL_BELOW_COST = 'invoices:sell_below_cost';
export const SET_PAYMENT_TYPE = 'invoices:set_payment_type';
export const SET_CREDIT_DAYS = 'invoices:set_credit_days';

/** The role the server opens every gate for, whatever its permission array says. */
const SUPERADMIN = 'Superadmin';

export interface PermissionSet {
  holds(permission: string): boolean;
  /**
   * Whether either source has been read yet.
   *
   * A terminal renders before its config live query resolves and before the
   * login snapshot is loaded, and an unread set holds nothing — which is the
   * safe answer for an action and the wrong one for a message. Telling the
   * cashier they may not sell has to wait for an answer; refusing the sale
   * itself does not.
   */
  known: boolean;
}

const namesIn = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

/**
 * The rights this terminal credits the signed-in user with.
 *
 * `GET /api/v1/config` recomputes `user.permissions` for the acting store on
 * every sync; the login snapshot in `db.syncState['user']` is written once and
 * never again. Reading the snapshot let a right revoked mid-shift keep working
 * until the cashier signed out and in — and for the cost floor and the discount
 * threshold the push applies no check of its own, so whatever the stale right
 * waived was stored. The config copy therefore wins, and the snapshot is the
 * fallback for a terminal that has not synced since this build was installed.
 *
 * A Superadmin holds everything regardless of the array: `Gate::before` opens
 * every gate for them on the server (`AuthorizationServiceProvider:99-105`)
 * while `User::getPermissionsArray()` lists only what their role was granted,
 * so reading the array alone would refuse at the counter a sale the push takes.
 */
export function readPermissions(appConfig: unknown, loginUser: unknown): PermissionSet {
  const configUser = (appConfig as { user?: unknown } | null)?.user as
    { role?: unknown; permissions?: unknown } | undefined;
  const source = Array.isArray(configUser?.permissions)
    ? configUser
    : (loginUser as { role?: unknown; permissions?: unknown } | null) ?? undefined;
  const granted = new Set(namesIn(source?.permissions));
  const unrestricted = source?.role === SUPERADMIN;

  return {
    holds: (permission: string) => unrestricted || granted.has(permission),
    known: Array.isArray(source?.permissions),
  };
}

export const mayCreateInvoice = (held: PermissionSet): boolean => held.holds(INVOICE_CREATE);

export const mayCreateQuote = (held: PermissionSet): boolean => held.holds(QUOTE_CREATE);

/**
 * Whether this user may take the money.
 *
 * The same right gates the collect panel and the payment embedded in a pushed
 * sale: without it the push refuses the whole document `rejected`, not the
 * payment alone (`ASS:1109-1115`), so the terminal must either take no payment
 * or not sell at all.
 */
export const mayTakePayment = (held: PermissionSet): boolean => held.holds(ADD_PAYMENT);

/**
 * Whether the user may discount a line at all.
 *
 * Deep discount implies the base right — the server's own check lets a deep
 * discounter past the typed-discount permission (`ASS:2318-2320`) — so a role
 * granted only the stronger permission keeps working.
 */
export const mayDiscount = (held: PermissionSet): boolean =>
  held.holds(APPLY_DISCOUNT) || mayDeepDiscount(held);

/** Whether the tenant's approval threshold applies to this user at all. */
export const mayDeepDiscount = (held: PermissionSet): boolean => held.holds(APPLY_DEEP_DISCOUNT);

/**
 * Whether the user may sell a line for less than it cost.
 *
 * Its own right, apart from discounting deeply: deep discount lifts the
 * tenant's approval threshold and this one lifts the cost floor, and holding
 * either never grants the other (`LineCostFloor::mayWaive`, pinned there by
 * `SellingBelowCostIsItsOwnPermissionTest`). The push applies no cost floor of
 * its own, so whatever the floor lets through here is stored.
 */
export const maySellBelowCost = (held: PermissionSet): boolean => held.holds(SELL_BELOW_COST);

/**
 * Whether the user may decide *when* the customer pays.
 *
 * The first of the seven checks the push runs on a credit sale
 * (`ASS::assertPushedCreditIsAllowed`): without this right the whole document
 * is refused `rejected` — not retryable, with the receipt already printed — so
 * a terminal that cannot establish the right offers cash terms only.
 */
export const mayChoosePaymentType = (held: PermissionSet): boolean => held.holds(SET_PAYMENT_TYPE);

/**
 * Whether the user may depart from the company's default credit term.
 *
 * The right gates the *term*, not credit itself: without it the server holds
 * the sale to `CreditSettings::defaultTerm()` and refuses any other number of
 * days, so the terminal offers that one term and nothing else.
 */
export const mayChooseCreditDays = (held: PermissionSet): boolean => held.holds(SET_CREDIT_DAYS);
