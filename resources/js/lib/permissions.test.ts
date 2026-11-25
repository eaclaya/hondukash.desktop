import { describe, expect, it } from 'vitest';
import {
  mayCreateInvoice, mayCreateQuote, mayDeepDiscount, mayDiscount, maySellBelowCost, mayTakePayment,
  readPermissions,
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

  it('ignores a permissions field that is not a list of names', () => {
    const held = readPermissions({ user: { role: 'Vendedor', permissions: 'invoices:create' } }, null);

    expect(mayCreateInvoice(held)).toBe(false);
  });
});
