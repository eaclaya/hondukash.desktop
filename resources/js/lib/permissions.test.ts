import { describe, expect, it } from 'vitest';
import {
  mayApproveClient, mayCreateInvoice, mayCreateQuote, mayDeepDiscount, mayDiscount, maySellBelowCost,
  mayTakePayment, mayTypePrice, mayTypeQuotePrice, readPermissions, rightsBelongToStore,
} from './permissions';

const config = (permissions: string[], role = 'Vendedor') => ({ user: { role, permissions } });

describe('the rights this terminal credits the user with', () => {
  /**
   * The login snapshot is written once; `GET /config` recomputes the array on
   * every sync. Reading the snapshot let a right revoked mid-shift keep waiving
   * the cost floor and the discount threshold until the cashier signed out and
   * in — and the push applies neither check, so what it waived was stored.
   */
  it('prefers what the last sync computed over the snapshot taken at login', () => {
    const held = readPermissions(config([]), { role: 'Vendedor', permissions: ['invoices:sell_below_cost'] });

    expect(maySellBelowCost(held)).toBe(false);
  });

  it('grants a right the last sync added that the login snapshot never carried', () => {
    const held = readPermissions(config(['invoices:create']), { role: 'Vendedor', permissions: [] });

    expect(mayCreateInvoice(held)).toBe(true);
  });

  it('falls back to the login snapshot on a terminal that has not synced since upgrading', () => {
    const held = readPermissions({ accounting: {} }, { role: 'Vendedor', permissions: ['invoices:create'] });

    expect(mayCreateInvoice(held)).toBe(true);
  });

  it('refuses nothing and grants nothing when neither source has been read yet', () => {
    const held = readPermissions(null, null);

    expect(mayCreateInvoice(held)).toBe(false);
    expect(mayTakePayment(held)).toBe(false);
  });

  /**
   * A terminal paints before its config live query resolves and before the
   * login snapshot is loaded. An unread set holds nothing, which is the answer
   * an action wants and the opposite of what a message wants: the screen must
   * not tell a cashier with every right that they may not sell, nor offer the
   * unpaid-sale path meant for someone who may not take payment.
   */
  it('says whether it has read anything, so a screen can tell silence from a refusal', () => {
    expect(readPermissions(null, null).known).toBe(false);
    expect(readPermissions(undefined, null).known).toBe(false);
    expect(readPermissions({ accounting: {} }, null).known).toBe(false);
    expect(readPermissions(config([]), null).known).toBe(true);
    expect(readPermissions(null, { role: 'Vendedor', permissions: [] }).known).toBe(true);
  });

  /**
   * `Gate::before` opens every gate for a Superadmin on the server, while
   * `User::getPermissionsArray()` lists only what their role was granted. Going
   * by the array alone would refuse at the counter a sale the push takes.
   */
  it('credits a Superadmin with the rights their own permission array does not list', () => {
    const held = readPermissions(config([], 'Superadmin'), null);

    expect(mayCreateInvoice(held)).toBe(true);
    expect(mayCreateQuote(held)).toBe(true);
    expect(mayTakePayment(held)).toBe(true);
    expect(maySellBelowCost(held)).toBe(true);
  });

  it('treats the right to discount deeply as the right to discount at all', () => {
    const held = readPermissions(config(['invoices:apply_deep_discount']), null);

    expect(mayDiscount(held)).toBe(true);
    expect(mayDeepDiscount(held)).toBe(true);
  });

  /**
   * The two rights are deliberately independent on the server
   * (`SellingBelowCostIsItsOwnPermissionTest`); holding either must never grant
   * the other here.
   */
  it('does not let a deep discounter sell below cost', () => {
    const held = readPermissions(config(['invoices:apply_deep_discount']), null);

    expect(maySellBelowCost(held)).toBe(false);
  });

  it('does not let the right to sell below cost grant any discount', () => {
    const held = readPermissions(config(['invoices:sell_below_cost']), null);

    expect(mayDiscount(held)).toBe(false);
    expect(mayDeepDiscount(held)).toBe(false);
  });

  it('reads the quote right apart from the invoice right', () => {
    const held = readPermissions(config(['quotes:create']), null);

    expect(mayCreateQuote(held)).toBe(true);
    expect(mayCreateInvoice(held)).toBe(false);
  });

  /**
   * `TypedPrices::INVOICES` is `invoices:edit_price` and `TypedPrices::QUOTES` is
   * `quotes:edit_price`; the web asks each of its own document and `/sync/quotes` asks for
   * neither, so holding the sale right must not let a quote carry a typed price.
   */
  it('reads the price right for a quote apart from the one for a sale', () => {
    const scope = { permissionsStoreId: 'store-1', activeStoreId: 'store-1' };
    const seller = readPermissions(config(['invoices:edit_price']), null);
    const quoter = readPermissions(config(['quotes:edit_price']), null);

    expect(mayTypePrice(seller, scope)).toBe(true);
    expect(mayTypeQuotePrice(seller, scope)).toBe(false);
    expect(mayTypePrice(quoter, scope)).toBe(false);
    expect(mayTypeQuotePrice(quoter, scope)).toBe(true);
  });

  /** Both are store-scoped: rights read for another store settle neither. */
  it('withholds both price rights when the rights came from another store', () => {
    const scope = { permissionsStoreId: 'store-1', activeStoreId: 'store-2' };
    const held = readPermissions(config(['invoices:edit_price', 'quotes:edit_price']), null);

    expect(mayTypePrice(held, scope)).toBe(false);
    expect(mayTypeQuotePrice(held, scope)).toBe(false);
  });

  it('ignores a permissions field that is not a list of names', () => {
    const held = readPermissions({ user: { role: 'Vendedor', permissions: 'invoices:create' } }, null);

    expect(mayCreateInvoice(held)).toBe(false);
  });
});

describe('who may type a line price', () => {
  const here = { permissionsStoreId: 'store-a', activeStoreId: 'store-a' };

  it('offers it to the holder of the right in the store the rights were read for', () => {
    const held = readPermissions(config(['invoices:edit_price']), null);

    expect(mayTypePrice(held, here)).toBe(true);
  });

  it('offers it to nobody else, whatever else they hold', () => {
    const held = readPermissions(config(['invoices:create', 'invoices:apply_deep_discount', 'invoices:sell_below_cost']), null);

    expect(mayTypePrice(held, here)).toBe(false);
  });

  /**
   * Rights are held per store — Spatie's team id is the store id — so a cashier who switched
   * store is holding an array computed somewhere else. The push stores `unit_price` as sent and
   * has no `price_overridden` field, so a right carried in from another store is the whole gate.
   */
  it('withholds it when the rights were read for a different store', () => {
    const held = readPermissions(config(['invoices:edit_price']), null);

    expect(mayTypePrice(held, { permissionsStoreId: 'store-a', activeStoreId: 'store-b' })).toBe(false);
  });

  /**
   * A terminal whose configuration predates store-scoped pulls, or that has not synced since
   * the cashier chose a store, cannot say which store its rights came from. Unknown is not
   * granted: the field stays away until a sync for this store says otherwise.
   */
  it('withholds it when nothing says which store the rights came from', () => {
    const held = readPermissions(config(['invoices:edit_price']), null);

    expect(mayTypePrice(held, { permissionsStoreId: null, activeStoreId: 'store-a' })).toBe(false);
    expect(mayTypePrice(held, { permissionsStoreId: undefined, activeStoreId: 'store-a' })).toBe(false);
    expect(mayTypePrice(held, { permissionsStoreId: 'store-a', activeStoreId: null })).toBe(false);
    expect(mayTypePrice(held, { permissionsStoreId: '', activeStoreId: '' })).toBe(false);
  });

  it('offers it to a Superadmin, whose role opens every gate the array never lists', () => {
    const held = readPermissions(config([], 'Superadmin'), null);

    expect(mayTypePrice(held, here)).toBe(true);
  });

  it('says plainly whether the rights on hand belong to the store being sold in', () => {
    expect(rightsBelongToStore(here)).toBe(true);
    expect(rightsBelongToStore({ permissionsStoreId: 'store-a', activeStoreId: 'store-b' })).toBe(false);
  });
});

describe('who approves a client registered at the counter', () => {
  it('reads clients:approve, which the server applies to the terminal push as well', () => {
    expect(mayApproveClient(readPermissions(config(['clients:approve']), null))).toBe(true);
    expect(mayApproveClient(readPermissions(config([]), null))).toBe(false);
    expect(mayApproveClient(readPermissions(config([], 'Superadmin'), null))).toBe(true);
  });
});
