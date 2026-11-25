import { CASH, CREDIT, dueDateFor, type PaymentType } from './credit';
import { typedClientFields } from './counter_sale';
import { documentTags } from './document_tags';
import { settledLineTotal, settledSubtotal } from './money';
import { canonicalPaymentMethod } from './payments';
import { businessDate, type TenantCalendar } from './issue_date';
import type { PendingInvoice } from './db';

/**
 * A queued sale in the shape `POST /api/v1/sync/invoices` takes it.
 *
 * Kept apart from useSync so the fields the server is strict about can be
 * tested without a Dexie or an axios instance. Two of them decide whether the
 * sale survives the push at all:
 *
 * - **`payment` is omitted, not zeroed, when the till took no money.** The
 *   server writes a payment only when `method` and `account_id` are both
 *   present, and refuses the whole document `invalid` when one is missing
 *   (`ASS:1966-1970`). An unpaid sale is the contract's intended flow for a
 *   floor seller (`D §7.1`): it reaches `/sync/pending-collections` and the
 *   cashier collects it into their own register.
 * - **`payment.amount` is never sent.** The server settles its own total and
 *   pays that (`ASS:1545`); a figure sent from here is measured against the
 *   settled one and refused as an over-payment beyond 0.01, which rolls the
 *   whole sale back as `rejected` — not retryable — over a cent of drift.
 *
 * A third is the term. `payment_type` says when the customer pays and the
 * payment method says what they pay with; the server's method list has no
 * `credit` in it, so the two are sent as what they are and the due date is
 * derived from the term rather than stored beside it.
 *
 * A fourth is the typed name of a counter sale, which has to be sent **twice**.
 * The top-level `client_name` is the only field the server's credit rule reads
 * (`ASS:1584`) and it is not stored; `meta` is merged as it arrives
 * (`ASS:1417-1423`) and is the only place the name survives, which is what the
 * document then prints. Sending one without the other either loses the name or
 * lets a typed-name credit sale past the rule that forbids it.
 *
 * A fifth is the issue date, which is the tenant's business day and not the
 * terminal's: the server would default it to `TenantTime::today()` and stores
 * whatever is sent instead, so the calendar has to be passed in rather than
 * read from a clock here.
 *
 * A sixth is the sale type, which is sent only when it is not the system one:
 * an absent `invoice_type_id` *is* the system invoice type, while an id the
 * server cannot find refuses the document `invalid`.
 */
export function pushedInvoicePayload(invoice: PendingInvoice, calendar: TenantCalendar): Record<string, unknown> {
  const issueDate = businessDate(invoice.created_at, calendar);
  const paymentType = pushedPaymentType(invoice);
  const typed = typedClientFields(invoice.client_name, invoice.client_tax_id);

  return {
    id: invoice.id,
    client_uuid: invoice.id,
    client_id: invoice.client_id,
    ...typed,
    ...(typed.client_name ? { meta: typed } : {}),
    payment_type: paymentType,
    issue_date: issueDate,
    due_date: dueDateFor(issueDate, paymentType, invoice.credit_days ?? null),
    subtotal: settledSubtotal(invoice.total, invoice.tax_amount),
    tax_amount: invoice.tax_amount,
    discount_amount: invoice.discount_amount,
    price_list_id: invoice.price_list_id ?? null,
    ...(invoice.invoice_type_id ? { invoice_type_id: invoice.invoice_type_id } : {}),
    tags: documentTags(invoice.tags),
    total: invoice.total,
    occurred_at: invoice.created_at,
    ...(invoice.cash_session_id ? { cash_session_id: invoice.cash_session_id } : {}),
    ...(invoice.salesman_id ? { salesman_id: invoice.salesman_id, salesman_type: invoice.salesman_type ?? undefined } : {}),
    ...(invoice.payment_account_id
      ? {
          payment: {
            method: canonicalPaymentMethod(invoice.payment_method),
            account_id: invoice.payment_account_id,
            ...(invoice.cash_tendered ? { cash_tendered: invoice.cash_tendered } : {}),
          },
        }
      : {}),
    items: invoice.items.map(item => pushedLine(item)),
  };
}

/**
 * One line as the server takes it.
 *
 * `tax_rate_id` carries the rate's identity and not just its number: a
 * fixed-amount or compound rate is a shape a bare percentage cannot express,
 * and without the id the server infers the rate from the product, which loses a
 * line that overrode its own. `applied_rules` and the two `manual_discount`
 * fields are what let the server tell a rule's discount from a typed one — the
 * typed part is the only part `invoices:apply_discount` gates, and a line that
 * sends no `manual_discount_type` at all has its whole discount read as typed
 * (`ASS:2365-2381`).
 */
function pushedLine(item: PendingInvoice['items'][number]): Record<string, unknown> {
  const itemDiscount = (item as any).discount_amount ?? 0;

  return {
    product_id: item.product_id,
    product_server_id: item.product_id,
    quantity: item.quantity,
    unit_price: item.price,
    discount_amount: itemDiscount,
    tax_amount: item.tax_amount,
    tax_rate: (item as any).tax_rate ?? 0,
    tax_rate_id: (item as any).tax_rate_id ?? null,
    price_list_id: (item as any).price_list_id ?? null,
    applied_rules: (item as any).applied_rules ?? [],
    manual_discount_type: (item as any).manual_discount_type ?? 'none',
    manual_discount_value: Number((item as any).manual_discount_value ?? 0),
    total: item.total ?? settledLineTotal(item.price, item.quantity, itemDiscount, item.tax_amount),
  };
}

/**
 * The term a queued sale is pushed on.
 *
 * A typed name cannot be sent as credit either: `client_name` filled is refused
 * `validation.typed_client_cannot_use_credit`, and the counter refuses the same
 * sale before it is rung, so a row that still carries both is a sale the push
 * would spend rather than one the push would take.
 *
 * A sale carrying `credit` but no usable term cannot be sent as credit: the
 * push reads the days back out of the dates, so an issue date equal to the due
 * date is refused `credit_days_invalid` and the refusal is not retryable, which
 * spends the sale. It goes as the cash sale it was rung as instead — unpaid,
 * which `/sync/pending-collections` offers to a cashier — and leaves the term
 * for someone to set on the document. That is the case for a sale queued by a
 * build older than terms at the counter, where `payment_type` is absent and the
 * tender was the only thing the old payload had to go on.
 */
function pushedPaymentType(invoice: PendingInvoice): PaymentType {
  if (typedClientFields(invoice.client_name, invoice.client_tax_id).client_name) return CASH;

  return invoice.payment_type === CREDIT && Number(invoice.credit_days ?? 0) > 0 ? CREDIT : CASH;
}
