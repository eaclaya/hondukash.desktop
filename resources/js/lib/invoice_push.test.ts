import { describe, expect, it } from 'vitest';
import { pushedInvoicePayload } from './invoice_push';
import { UNKNOWN_CALENDAR, localIssueDate, type TenantCalendar } from './issue_date';
import type { PendingInvoice } from './db';

const sale = (overrides: Partial<PendingInvoice> = {}): PendingInvoice => ({
  id: 'inv-local-1',
  client_id: 'client-uuid',
  store_id: 'store-uuid',
  total: 1250,
  tax_amount: 163.04,
  discount_amount: 0,
  payment_method: 'cash',
  payment_account_id: 'account-uuid',
  items: [{ product_id: 'product-uuid', quantity: 1, price: 1086.96, tax_amount: 163.04, total: 1250 }],
  created_at: '2026-11-24T15:04:05.000Z',
  is_synced: 0,
  ...overrides,
});

const TEGUCIGALPA: TenantCalendar = { timezone: 'America/Tegucigalpa', today: '2026-11-24' };

const pushed = (invoice: PendingInvoice, calendar: TenantCalendar = TEGUCIGALPA): Record<string, unknown> =>
  pushedInvoicePayload(invoice, calendar);

describe('the sale this terminal pushes', () => {
  /**
   * The server settles its own total and pays that; a figure from here is
   * measured against it and refused as an over-payment beyond 0.01, rolling
   * back the whole sale as `rejected` — not retryable — over a cent of drift.
   */
  it('names no payment amount, leaving the server to pay the total it settled', () => {
    const payment = pushed(sale()).payment as Record<string, unknown>;

    expect(payment).toEqual({ method: 'cash', account_id: 'account-uuid' });
    expect('amount' in payment).toBe(false);
  });

  it('carries the cash handed over, so the server knows the change given', () => {
    expect(pushed(sale({ cash_tendered: 1300 })).payment)
      .toEqual({ method: 'cash', account_id: 'account-uuid', cash_tendered: 1300 });
  });

  /**
   * `APushedSaleFollowsTheWebsRulesTest::test_an_embedded_payment_needs_the_permission_to_take_payments`:
   * a payment the pusher may not take refuses the whole document, so a seller
   * without `invoices:add_payment` has to send the sale with no payment at all.
   * `ASS:1966-1970` refuses a half-filled one, which is why this is an omission
   * and not a zero.
   */
  it('omits the payment entirely when the till took no money', () => {
    const payload = pushed(sale({ payment_account_id: null, payment_method: '', cash_tendered: null }));

    expect('payment' in payload).toBe(false);
  });

  /**
   * `ATillCollectsASaleStillOwedTest` lists cash sales still owed and nothing on
   * credit, so an unpaid sale has to be filed as a cash term to be collectable.
   */
  it('files an unpaid sale on cash terms, which is what pending collections lists', () => {
    expect(pushed(sale({ payment_account_id: null, payment_method: '' })))
      .toMatchObject({ payment_type: 'cash', total: 1250 });
  });

  /**
   * `payment_type` is when the customer pays and the method is what they pay
   * with; the server's method list has no `credit` in it. Inferring the term
   * from the tender made every sale a cash sale however it was agreed.
   */
  it('sends the term the sale was agreed on, not the tender it was paid with', () => {
    expect(pushed(sale({ payment_type: 'credit', credit_days: 30, payment_account_id: null, payment_method: '' })))
      .toMatchObject({ payment_type: 'credit', issue_date: '2026-11-24', due_date: '2026-12-24' });
    expect(pushed(sale({ payment_type: 'cash', payment_method: 'credit_card' })))
      .toMatchObject({ payment_type: 'cash', issue_date: '2026-11-24', due_date: '2026-11-24' });
  });

  /**
   * The push reads the days back out of the dates, so a credit sale due on its
   * issue date is refused `credit_days_invalid` — not retryable, with the sale
   * already rung. A sale queued by a build that had no term goes as the cash
   * sale it was rung as, which a cashier can still collect.
   */
  it('files a credit sale with no usable term as cash, rather than spending it on a refusal', () => {
    for (const queued of [{}, { credit_days: 0 }, { credit_days: null }]) {
      expect(pushed(sale({ payment_type: 'credit', ...queued })))
        .toMatchObject({ payment_type: 'cash', due_date: '2026-11-24' });
    }

    expect(pushed(sale({ payment_method: 'credit' })))
      .toMatchObject({ payment_type: 'cash', due_date: '2026-11-24' });
  });

  it('translates the payment method identifiers an older build stored', () => {
    expect(pushed(sale({ payment_method: 'CARD' })).payment)
      .toMatchObject({ method: 'credit_card' });
  });

  it('settles the subtotal from the total and the tax, as the server does', () => {
    expect(pushed(sale())).toMatchObject({ subtotal: 1086.96, tax_amount: 163.04 });
  });

  it('claims the register the sale was rung on, and omits the claim when there was none', () => {
    expect(pushed(sale({ cash_session_id: 'session-uuid' })))
      .toMatchObject({ cash_session_id: 'session-uuid' });
    expect('cash_session_id' in pushed(sale())).toBe(false);
  });

  it('names the seller only when the sale carries one', () => {
    expect(pushed(sale({ salesman_id: 'seller-uuid', salesman_type: 'user' })))
      .toMatchObject({ salesman_id: 'seller-uuid', salesman_type: 'user' });
    expect('salesman_id' in pushed(sale())).toBe(false);
  });

  /**
   * The typed part of a discount is the only part `invoices:apply_discount`
   * gates, and a line that declares no `manual_discount_type` has its whole
   * discount read as typed (`ASS:2365-2381`) — so the fields go on every line.
   */
  it('declares on every line which part of the discount the cashier typed', () => {
    const bare = pushed(sale()).items as Array<Record<string, unknown>>;
    expect(bare[0]).toMatchObject({ manual_discount_type: 'none', manual_discount_value: 0, applied_rules: [] });

    const typedLine = pushed(sale({
      items: [{
        product_id: 'product-uuid', quantity: 2, price: 100, tax_amount: 0, discount_amount: 20,
        manual_discount_value: 10, manual_discount_type: 'percentage',
        applied_rules: [{ rule_type: 'manual_percentage', discount_amount: 20 }],
      } as any],
    })).items as Array<Record<string, unknown>>;

    expect(typedLine[0]).toMatchObject({
      unit_price: 100,
      discount_amount: 20,
      manual_discount_type: 'percentage',
      manual_discount_value: 10,
    });
  });

  it('sends the rate identity and not only its percentage', () => {
    const items = pushed(sale({
      items: [{ product_id: 'product-uuid', quantity: 1, price: 100, tax_amount: 15, tax_rate: 15, tax_rate_id: 'rate-uuid' } as any],
    })).items as Array<Record<string, unknown>>;

    expect(items[0]).toMatchObject({ tax_rate: 15, tax_rate_id: 'rate-uuid' });
  });

  it('settles a line total the terminal never stored', () => {
    const items = pushed(sale({
      items: [{ product_id: 'product-uuid', quantity: 2, price: 50, tax_amount: 15, discount_amount: 10 } as any],
    })).items as Array<Record<string, unknown>>;

    expect(items[0].total).toBe(105);
  });
  /**
   * The top level is the only field the credit rule reads (`ASS:1584`) and is
   * never stored; `meta` is merged as it arrives and is the only place the name
   * survives, which is what the document prints. One without the other either
   * loses the name or lets a typed-name credit sale past the rule.
   */
  it('sends a typed counter-sale name at the top level and in meta', () => {
    const payload = pushed(sale({ client_name: 'Maria Lopez', client_tax_id: '0801-1990-1' }));

    expect(payload.client_name).toBe('Maria Lopez');
    expect(payload.meta).toEqual({ client_name: 'Maria Lopez', client_tax_id: '0801-1990-1' });
  });

  it('sends the name without a tax id when none was typed', () => {
    const payload = pushed(sale({ client_name: 'Maria Lopez' }));

    expect(payload.client_name).toBe('Maria Lopez');
    expect(payload.meta).toEqual({ client_name: 'Maria Lopez' });
  });

  /**
   * An ordinary sale must not carry an empty `meta` or a blank `client_name`:
   * `filled($data['client_name'])` is what forbids credit, and a blank string
   * is not filled, but there is no reason to make the server decide that.
   */
  it('names no typed client on a sale billed to a real record', () => {
    const payload = pushed(sale());

    expect('client_name' in payload).toBe(false);
    expect('meta' in payload).toBe(false);
  });

  it('keeps a tax id typed with no name off the document entirely', () => {
    const payload = pushed(sale({ client_tax_id: '0801-1990-1' }));

    expect('client_name' in payload).toBe(false);
    expect('client_tax_id' in payload).toBe(false);
    expect('meta' in payload).toBe(false);
  });

  /**
   * `validation.typed_client_cannot_use_credit` is answered `rejected`, which is
   * not retryable and arrives after the receipt has printed. The counter refuses
   * the same sale, so a row carrying both is pushed as the cash sale it has to
   * be rather than as a sale the server spends.
   */
  it('pushes a typed-name sale as cash even when the row says credit', () => {
    const payload = pushed(sale({
      client_name: 'Maria Lopez',
      payment_type: 'credit',
      credit_days: 30,
    }));

    expect(payload.payment_type).toBe('cash');
    expect(payload.due_date).toBe(payload.issue_date);
  });
});

describe('the day a pushed sale is filed on', () => {
  const evening = sale({ created_at: '2026-11-26T02:30:00.000Z', payment_type: 'credit', credit_days: 30 });

  /**
   * 02:30 UTC is 20:30 the previous day in Tegucigalpa. The server would have
   * defaulted the date to `TenantTime::today()`; it stores what it is sent, so
   * a sale rung in the evening is filed on the tenant's day and the term is
   * counted from that day.
   */
  it('files an evening sale on the tenant business day, and dates the term from it', () => {
    expect(pushed(evening, { timezone: 'America/Tegucigalpa', today: '2026-11-25' }))
      .toMatchObject({ issue_date: '2026-11-25', due_date: '2026-12-25' });
  });

  it('falls back to the terminal clock when the tenant calendar is unknown', () => {
    expect(pushed(evening, UNKNOWN_CALENDAR).issue_date)
      .toBe(localIssueDate('2026-11-26T02:30:00.000Z'));
  });
});

describe('the tags a pushed document carries', () => {
  /**
   * A pricing rule can be conditioned on `invoice.tags`, so the tags are part
   * of why the figures are what they are; the push stores them
   * (`ASS:1416`) and the document has to arrive carrying them.
   */
  it('sends the tags the sale was priced with', () => {
    expect(pushed(sale({ tags: [' promo ', 'promo', 'mayoreo'] })).tags).toEqual(['promo', 'mayoreo']);
  });

  it('sends an empty list for an untagged sale, which is what the server defaults to', () => {
    expect(pushed(sale()).tags).toEqual([]);
  });
});

describe('the sale type a pushed document is filed under', () => {
  it('names a custom type, which the server files and numbers the document under', () => {
    expect(pushed(sale({ invoice_type_id: 'type-remission' })).invoice_type_id).toBe('type-remission');
  });

  /**
   * An absent id is how a document names the system invoice type
   * (`AppSyncService::pushedInvoiceType`), and an id the server cannot find
   * refuses the whole document `invalid` — so a plain sale names nothing.
   */
  it('sends no id for a plain sale rather than naming the system type', () => {
    expect('invoice_type_id' in pushed(sale())).toBe(false);
    expect('invoice_type_id' in pushed(sale({ invoice_type_id: null }))).toBe(false);
  });
});
