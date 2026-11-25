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
export const EDIT_PRICE = 'invoices:edit_price';
export const QUOTE_EDIT_PRICE = 'quotes:edit_price';
export const APPROVE_CLIENT = 'clients:approve';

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
 * Which store a set of rights was resolved for, and which store the terminal is selling in.
 *
 * Every right is held per store — Spatie's team id is the store id, and `/api/v1/config`
 * resolves the permission array within the store the request names
 * (`ActsWithinAStore::actWithinDefaultStore`). A request that names none resolves within the
 * user's first active store instead, which is also the store the login snapshot was computed
 * for, so neither source speaks for the store a cashier has since switched to.
 */
export interface StoreScope {
  /** The store `/api/v1/config` was asked for when the stored copy was pulled. */
  permissionsStoreId: string | null | undefined;
  /** The store this terminal is selling in. */
  activeStoreId: string | null | undefined;
}

/**
 * Whether the rights on hand were resolved for the store the terminal is selling in.
 *
 * Unknown is not the same as granted: a terminal whose configuration predates store-scoped
 * pulls, or that has switched store and not yet re-synced, cannot say which store its rights
 * came from, and a right carried in from another store is exactly what this refuses.
 */
export const rightsBelongToStore = ({ permissionsStoreId, activeStoreId }: StoreScope): boolean =>
  typeof permissionsStoreId === 'string'
  && permissionsStoreId !== ''
  && permissionsStoreId === activeStoreId;

/**
 * Whether the user may type a line's own sale price, here, in this store.
 *
 * The push stores `unit_price` exactly as it is sent and has no `price_overridden` field
 * (`TypedPrices::validate` runs on the web's own save path and nowhere near `/sync/invoices`),
 * so this is the only place the rule exists: a gate that is wrong lets anyone sell at any
 * price, and the figure is kept. It is therefore held to the store the rights were read for
 * rather than to the rights alone.
 */
export const mayTypePrice = (held: PermissionSet, scope: StoreScope): boolean =>
  rightsBelongToStore(scope) && held.holds(EDIT_PRICE);

/**
 * Whether the user may type a line's price on a **quote**, which is a different right.
 *
 * `TypedPrices::INVOICES` is `invoices:edit_price` and `TypedPrices::QUOTES` is
 * `quotes:edit_price`; the web asks each of its own document. This terminal's cart becomes
 * either one, so holding the sale right says nothing about the quote — and `/sync/quotes`
 * stores `unit_price` as sent and asks for neither, so the counter is the only place the
 * quote right can hold. Store-scoped for the same reason the sale right is.
 */
export const mayTypeQuotePrice = (held: PermissionSet, scope: StoreScope): boolean =>
  rightsBelongToStore(scope) && held.holds(QUOTE_EDIT_PRICE);

/**
 * Whether a client this user registers is billable straight away.
 *
 * `ClientApprovalService::initialize` creates a client **pending** and inactive when
 * `clients.client_approval_enabled` is on and the creator lacks this right — the same
 * `'app'` path the terminal's own client push takes (`ASS:980-991`). A pending client
 * cannot be invoiced, so the sale waits on a supervisor rather than on the cashier.
 *
 * It gates nothing the terminal asks for: the right belongs to the server, which applies it
 * to whatever the push sends. What the terminal does with the answer is explain the wait.
 */
export const mayApproveClient = (held: PermissionSet): boolean => held.holds(APPROVE_CLIENT);

/**
 * Whether the user may depart from the company's default credit term.
 *
 * The right gates the *term*, not credit itself: without it the server holds
 * the sale to `CreditSettings::defaultTerm()` and refuses any other number of
 * days, so the terminal offers that one term and nothing else.
 */
export const mayChooseCreditDays = (held: PermissionSet): boolean => held.holds(SET_CREDIT_DAYS);
