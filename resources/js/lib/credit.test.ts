import { describe, expect, it } from 'vitest';
import {
  acceptsCreditTerm, addDays, availableCreditEstimate, billingClientFor, creditDaysBetween,
  creditRefusalMessage, creditSaleRefusal, creditTermFor, dueDateFor, mayOfferCredit, mayTypeAnyCreditDay,
  missingCreditContactFields, offeredCreditDays, postsToAccountNow, readCreditTerms, reservedCredit,
  spendableCredit,
  type CreditClient, type CreditRefusal, type CreditTerms, type QueuedCreditSale,
} from './credit';
import { readPermissions, type PermissionSet } from './permissions';

const ALL_RIGHTS = ['invoices:set_payment_type', 'invoices:set_credit_days'];

const held = (permissions: string[] = ALL_RIGHTS): PermissionSet =>
  readPermissions({ user: { role: 'Vendedor', permissions } }, null);

const config = (credit: Record<string, unknown> = {}) => ({
  invoices: {
    credit: {
      terms: [15, 30, 45, 60, 90],
      default: 30,
      maxTerm: 90,
      exactDueDate: false,
      requiresAuthorization: false,
      ...credit,
    },
  },
});

const terms = (credit: Record<string, unknown> = {}): CreditTerms => readCreditTerms(config(credit));

const client = (overrides: Partial<CreditClient> = {}): CreditClient => ({
  id: 'client-uuid',
  name: 'Ferretería El Progreso',
  type: 'company',
  phone: '9988-7766',
  address: { street: 'Av. Los Próceres', city: 'Tegucigalpa' },
  balance: 0,
  credit_limit: null,
  credit_allowed: false,
  ...overrides,
});

const sale = (overrides: Partial<Parameters<typeof creditSaleRefusal>[0]> = {}) => ({
  terms: terms(),
  held: held(),
  client: client(),
  billingClient: client(),
  days: 30,
  total: 115,
  postsNow: true,
  ...overrides,
});

describe('the terms the company offers', () => {
  it('reads the list the server sent, positive, de-duplicated and in order', () => {
    expect(terms({ terms: [60, 15, 30, 15, 0, -5, '45'] }).terms).toEqual([15, 30, 45, 60]);
  });

  /**
   * `CreditSettings::defaultTerm()` falls back to the first configured term when
   * the tenant's default is not one of them. A terminal that preselected the
   * sent value would propose a term the server treats as non-default and then
   * refuse it for want of `invoices:set_credit_days`.
   */
  it('falls back to the first configured term when the tenant default is not one of them', () => {
    expect(terms({ terms: [15, 45], default: 30 }).defaultTerm).toBe(15);
    expect(terms({ terms: [15, 45], default: 45 }).defaultTerm).toBe(45);
  });

  it('takes the longest offered term as the ceiling, whatever maxTerm was sent', () => {
    expect(terms({ terms: [15, 30], maxTerm: 999 }).maxTerm).toBe(30);
  });

  /**
   * The terms are the company's to decide and a term it does not offer is
   * refused `credit_days_invalid`, so an unread config offers no credit at all
   * rather than a guessed ladder of days.
   */
  it('offers nothing until the config has been read', () => {
    for (const unread of [null, undefined, {}, { invoices: {} }, config({ terms: [] })]) {
      const read = readCreditTerms(unread);

      expect(read.known).toBe(false);
      expect(read.terms).toEqual([]);
      expect(mayOfferCredit(read, held())).toBe(false);
      expect(offeredCreditDays(read, held())).toEqual([]);
    }
  });

  it('reads the credit block from the settings shape an older config nested it under', () => {
    expect(readCreditTerms({ module_settings: { invoices: { credit: { terms: [21], default: 21 } } } }).terms).toEqual([21]);
  });
});

describe('the days an invoice may carry', () => {
  /**
   * `CreditSettings::accepts(0)` returns true — zero days is a cash invoice,
   * not a bad term. It is the `$days < 1` guard ahead of it in the push that
   * refuses a zero-day credit sale, which is why the two are kept apart.
   */
  it('accepts zero days, leaving the day guard to refuse a credit sale due today', () => {
    expect(acceptsCreditTerm(terms(), 0)).toBe(true);
    expect(creditSaleRefusal(sale({ days: 0 }))).toEqual({ reason: 'days_invalid' });
  });

  it('refuses a term the company does not offer', () => {
    expect(acceptsCreditTerm(terms(), 17)).toBe(false);
    expect(creditSaleRefusal(sale({ days: 17 }))).toEqual({ reason: 'days_invalid' });
  });

  it('accepts any day up to the ceiling when the company allows an exact due date', () => {
    const exact = terms({ exactDueDate: true });

    expect(acceptsCreditTerm(exact, 17)).toBe(true);
    expect(acceptsCreditTerm(exact, 90)).toBe(true);
    expect(acceptsCreditTerm(exact, 91)).toBe(false);
    expect(mayTypeAnyCreditDay(exact, held())).toBe(true);
    expect(mayTypeAnyCreditDay(exact, held(['invoices:set_payment_type']))).toBe(false);
  });

  it('offers only the default term to a seller who may not choose the days', () => {
    expect(offeredCreditDays(terms(), held(['invoices:set_payment_type']))).toEqual([30]);
    expect(offeredCreditDays(terms(), held())).toEqual([15, 30, 45, 60, 90]);
  });
});

describe('the due date a term implies', () => {
  it('leaves a cash sale due on the day it was issued', () => {
    expect(dueDateFor('2026-11-25', 'cash', 30)).toBe('2026-11-25');
  });

  it('counts the credit days from the issue date, across a month and a year', () => {
    expect(dueDateFor('2026-11-25', 'credit', 30)).toBe('2026-12-25');
    expect(dueDateFor('2026-12-20', 'credit', 15)).toBe('2027-01-04');
    expect(addDays('2027-02-28', 1)).toBe('2027-03-01');
  });

  /**
   * The push counts the term back out of the two dates, so a due date equal to
   * the issue date is read as zero days and refused `credit_days_invalid`. The
   * dates are derived from the term for exactly that reason, and the round trip
   * is what proves they cannot disagree.
   */
  it('survives the round trip the push makes back out of the dates', () => {
    for (const days of [15, 30, 45, 60, 90]) {
      expect(creditDaysBetween('2026-11-25', dueDateFor('2026-11-25', 'credit', days))).toBe(days);
    }

    expect(creditDaysBetween('2026-11-25', dueDateFor('2026-11-25', 'cash', 0))).toBe(0);
  });
});

describe('the client whose credit is spent', () => {
  /**
   * `Client::getBillingClient()` is `parent ?? self` for a contact and the
   * client itself for anyone else, and the authorisation, the limit and the
   * balance are all read from it.
   */
  it('bills a contact to its parent and everyone else to themselves', () => {
    const parent = client({ id: 'parent-uuid', name: 'Grupo El Progreso', credit_limit: 5000 });
    const contact = client({ id: 'contact-uuid', type: 'contact', parent_id: 'parent-uuid' });

    expect(billingClientFor(contact, parent)?.id).toBe('parent-uuid');
    expect(billingClientFor(contact, null)?.id).toBe('contact-uuid');
    expect(billingClientFor(client({ parent_id: 'parent-uuid' }), parent)?.id).toBe('client-uuid');
    expect(billingClientFor(null, parent)).toBeNull();
  });

  /**
   * `missingContactFields` takes the billed client, not the billing one, so the
   * phone and the address checked are the contact's own even though its credit
   * comes from the parent.
   */
  it('checks the contact details of the client at the counter, not the parent that pays', () => {
    const parent = client({ id: 'parent-uuid', name: 'Grupo El Progreso' });
    const contact = client({ id: 'contact-uuid', type: 'contact', phone: null, address: null });

    expect(creditSaleRefusal(sale({ client: contact, billingClient: parent })))
      .toEqual({ reason: 'contact_details_missing', fields: ['phone', 'address'] });
  });

  it('wants a phone and an address with a street or a city', () => {
    expect(missingCreditContactFields(client())).toEqual([]);
    expect(missingCreditContactFields(client({ phone: '  ' }))).toEqual(['phone']);
    expect(missingCreditContactFields(client({ address: { city: 'Comayagua' } }))).toEqual([]);
    expect(missingCreditContactFields(client({ address: { state: 'Cortés' } }))).toEqual(['address']);
    expect(missingCreditContactFields(null)).toEqual(['phone', 'address']);
  });

  /** The client feed reads the `address` column raw, so it arrives as stored JSON. */
  it('reads an address the feed sent as a JSON string', () => {
    expect(missingCreditContactFields(client({ address: '{"street":"Av. Los Próceres"}' }))).toEqual([]);
    expect(missingCreditContactFields(client({ address: '{"state":"Cortés"}' }))).toEqual(['address']);
    expect(missingCreditContactFields(client({ address: 'not json' }))).toEqual(['address']);
  });
});

describe('the credit limit estimate', () => {
  /** The contract is explicit, and `test_a_zero_credit_limit_is_no_limit_on_a_push` pins it. */
  it('treats a null, zero or negative limit as no limit', () => {
    for (const credit_limit of [null, undefined, 0, -100]) {
      expect(availableCreditEstimate(client({ credit_limit }))).toBeNull();
      expect(creditSaleRefusal(sale({ billingClient: client({ credit_limit }), total: 999_999 }))).toBeNull();
    }
  });

  it('subtracts the balance the feed sent from the billing client limit', () => {
    expect(availableCreditEstimate(client({ credit_limit: 1000, balance: 250 }))).toBe(750);
    expect(availableCreditEstimate(client({ credit_limit: 1000, balance: 1500 }))).toBe(0);
  });

  /**
   * `test_a_sale_past_the_credit_limit_is_refused_and_moves_nothing`. The cent
   * of tolerance is spent by the subtraction itself on both sides: PHP and
   * JavaScript doubles both make `100.01 − 100` a hair over `0.01`, so a sale
   * exactly a cent over is refused here and at the push alike. The comparison
   * is left as the server writes it rather than rounded, so the two keep
   * agreeing on the sales that sit on the line.
   */
  it('refuses a sale past the limit, down to the cent the server also refuses', () => {
    const billingClient = client({ credit_limit: 100, balance: 0 });

    expect(creditSaleRefusal(sale({ billingClient, total: 115 })))
      .toEqual({ reason: 'limit_exceeded', available: 100, total: 115 });
    expect(creditSaleRefusal(sale({ billingClient, total: 100 }))).toBeNull();
    expect(creditSaleRefusal(sale({ billingClient, total: 100.005 }))).toBeNull();
    expect(creditSaleRefusal(sale({ billingClient, total: 100.01 })))
      .toEqual({ reason: 'limit_exceeded', available: 100, total: 100.01 });
  });

  /**
   * A contact spends its parent's credit: the limit and the balance are both
   * read from the billing client.
   */
  it('measures a contact sale against the parent credit', () => {
    const parent = client({ id: 'parent-uuid', name: 'Grupo El Progreso', credit_limit: 100, balance: 50 });
    const contact = client({ id: 'contact-uuid', type: 'contact', credit_limit: 100_000 });

    expect(creditSaleRefusal(sale({ client: contact, billingClient: parent, total: 60 })))
      .toEqual({ reason: 'limit_exceeded', available: 50, total: 60 });
  });
});

describe('the credit this terminal has already committed', () => {
  const queued = (rows: Array<Partial<QueuedCreditSale>>): QueuedCreditSale[] =>
    rows.map((row, index) => ({
      id: `queued-${index}`,
      billing_client_id: 'client-uuid',
      payment_type: 'credit',
      total: 100,
      ...row,
    }));

  it('counts only the unpushed credit sales that spend this billing client', () => {
    const rows = queued([
      { total: 400 },
      { total: 50, payment_type: 'cash' },
      { total: 300, billing_client_id: 'someone-else' },
      { total: 100 },
    ]);

    expect(reservedCredit('client-uuid', rows)).toBe(500);
    expect(reservedCredit('someone-else', rows)).toBe(300);
    expect(reservedCredit(null, rows)).toBe(0);
  });

  /** A sale being edited is the one on screen, not a second claim on the limit. */
  it('leaves out the sale being edited', () => {
    const rows = queued([{ id: 'editing', total: 400 }, { total: 100 }]);

    expect(reservedCredit('client-uuid', rows, 'editing')).toBe(100);
  });

  it('spends the limit estimate down as sales are rung', () => {
    const billingClient = client({ credit_limit: 1000, balance: 250 });

    expect(spendableCredit(billingClient)).toBe(750);
    expect(spendableCredit(billingClient, 500)).toBe(250);
    expect(spendableCredit(billingClient, 9000)).toBe(0);
    expect(spendableCredit(client({ credit_limit: 0 }), 500)).toBeNull();
  });

  /**
   * The till's `balance` is as old as the last client pull, so two sales
   * measured against it alone are each measured as though the other had never
   * been rung. The server settles each push against the balance as it stands
   * then and answers `rejected`, which the sweep does not retry — with the
   * receipt printed. The second sale has to be refused here instead.
   */
  it('refuses the second sale that only fits because the first has not synced', () => {
    const billingClient = client({ credit_limit: 10_000, balance: 0 });
    const first = reservedCredit('client-uuid', []);
    const second = reservedCredit('client-uuid', queued([{ total: 6000 }]));

    expect(creditSaleRefusal(sale({ billingClient, total: 6000, reserved: first }))).toBeNull();
    expect(creditSaleRefusal(sale({ billingClient, total: 6000, reserved: second })))
      .toEqual({ reason: 'limit_exceeded', available: 4000, total: 6000 });
  });

  /** A type that posts to the account later leaves the limit, and so this, to that step. */
  it('reserves nothing against a sale that does not post to the account yet', () => {
    const billingClient = client({ credit_limit: 10_000, balance: 0 });

    expect(creditSaleRefusal(sale({ billingClient, total: 90_000, reserved: 9999, postsNow: false })))
      .toBeNull();
  });
});

describe('the seven refusals, in the order the server makes them', () => {
  it('takes a credit sale that breaks none of them', () => {
    expect(creditSaleRefusal(sale())).toBeNull();
  });

  /** `test_a_seller_who_may_not_choose_credit_is_refused`. */
  it('refuses a seller who may not choose the payment type, before anything else is read', () => {
    expect(creditSaleRefusal(sale({
      held: held([]),
      clientName: 'Juan de la calle',
      days: 17,
      client: client({ phone: null }),
    }))).toEqual({ reason: 'payment_type_not_permitted' });
    expect(mayOfferCredit(terms(), held([]))).toBe(false);
  });

  /** `test_a_typed_client_name_cannot_buy_on_credit`. */
  it('refuses a typed client name ahead of the term it carries', () => {
    expect(creditSaleRefusal(sale({ clientName: 'Juan de la calle', days: 17 })))
      .toEqual({ reason: 'typed_client' });
    expect(creditSaleRefusal(sale({ clientName: '   ' }))).toBeNull();
  });

  /** `test_a_seller_who_may_not_choose_the_days_is_held_to_the_default_term`. */
  it('holds a seller without the days right to the default term, naming it', () => {
    const seller = held(['invoices:set_payment_type']);

    expect(creditSaleRefusal(sale({ held: seller, days: 60 })))
      .toEqual({ reason: 'days_not_default', days: 30 });
    expect(creditSaleRefusal(sale({ held: seller, days: 30 }))).toBeNull();
  });

  /** A term outside the list is refused before the default-term right is consulted. */
  it('refuses an unoffered term ahead of the default-term right', () => {
    expect(creditSaleRefusal(sale({ held: held(['invoices:set_payment_type']), days: 17 })))
      .toEqual({ reason: 'days_invalid' });
    expect(creditSaleRefusal(sale({ days: null }))).toEqual({ reason: 'days_invalid' });
  });

  /** `test_a_client_not_authorised_for_credit_is_refused_when_the_company_requires_it`. */
  it('refuses an unauthorised client only where the company requires authorisation', () => {
    const unauthorised = { terms: terms({ requiresAuthorization: true }), billingClient: client({ credit_allowed: false }) };

    expect(creditSaleRefusal(sale(unauthorised)))
      .toEqual({ reason: 'client_not_authorized', client: 'Ferretería El Progreso' });
    expect(creditSaleRefusal(sale({ ...unauthorised, billingClient: client({ credit_allowed: true }) }))).toBeNull();
    expect(creditSaleRefusal(sale({ billingClient: client({ credit_allowed: false }) }))).toBeNull();
  });

  /** The authorisation names the billing client, which is whose credit was refused. */
  it('names the parent when a contact is refused on its parent authorisation', () => {
    expect(creditSaleRefusal(sale({
      terms: terms({ requiresAuthorization: true }),
      client: client({ id: 'contact-uuid', type: 'contact', name: 'Ana López' }),
      billingClient: client({ id: 'parent-uuid', name: 'Grupo El Progreso' }),
    }))).toEqual({ reason: 'client_not_authorized', client: 'Grupo El Progreso' });
  });

  /** `test_a_client_without_contact_details_is_refused_credit`. */
  it('refuses a client with no phone, after the authorisation and before the limit', () => {
    expect(creditSaleRefusal(sale({
      client: client({ phone: null }),
      billingClient: client({ credit_limit: 1, balance: 0 }),
      total: 115,
    }))).toEqual({ reason: 'contact_details_missing', fields: ['phone'] });
  });

  /**
   * `$postsNow` in the server's signature: a type that posts to the account at
   * a later step leaves the authorisation and the limit to that step, as the
   * web does. A terminal that applied them anyway would refuse at the counter
   * sales the server takes.
   */
  it('leaves the authorisation and the limit to a type that posts to the account later', () => {
    const deferred = {
      postsNow: false,
      terms: terms({ requiresAuthorization: true }),
      billingClient: client({ credit_allowed: false, credit_limit: 1, balance: 0 }),
      total: 115,
    };

    expect(creditSaleRefusal(sale(deferred))).toBeNull();
    expect(creditSaleRefusal(sale({ ...deferred, postsNow: true })))
      .toEqual({ reason: 'client_not_authorized', client: 'Ferretería El Progreso' });
  });

  /** The term and the contact details are checked whether the account posts now or later. */
  it('still checks the term and the contact details for a deferred type', () => {
    expect(creditSaleRefusal(sale({ postsNow: false, days: 17 }))).toEqual({ reason: 'days_invalid' });
    expect(creditSaleRefusal(sale({ postsNow: false, client: client({ phone: null, address: null }) })))
      .toEqual({ reason: 'contact_details_missing', fields: ['phone', 'address'] });
  });
});

describe('whether a sale posts to the account at once', () => {
  it('reads account_at_creation off the type the config sent', () => {
    const types = (rows: unknown[]) => ({ invoices: { types: rows } });

    expect(postsToAccountNow(types([{ id: 'sys', is_system: true, account_at_creation: true }]))).toBe(true);
    expect(postsToAccountNow(types([{ id: 'sys', is_system: true, account_at_creation: false }]))).toBe(false);
    expect(postsToAccountNow(types([
      { id: 'sys', is_system: true, account_at_creation: true },
      { id: 'later', account_at_creation: false },
    ]), 'later')).toBe(false);
  });

  /** Until the till chooses a type (gap D1) its sales are filed under the system default. */
  it('posts now when no type is known, which is what the system default does', () => {
    expect(postsToAccountNow(null)).toBe(true);
    expect(postsToAccountNow({ invoices: { types: [] } })).toBe(true);
    expect(postsToAccountNow({ invoices: { types: [{ id: 'sys', is_system: true }] } }, 'absent')).toBe(true);
  });
});

describe('the refusal the cashier reads', () => {
  const spell = (key: string, replacements?: Record<string, string | number>) =>
    `${key}${replacements ? `:${JSON.stringify(replacements)}` : ''}`;

  const message = (refusal: CreditRefusal) => creditRefusalMessage(refusal, spell);

  it('names the reason, and the figures the server would have quoted', () => {
    expect(message({ reason: 'payment_type_not_permitted' })).toBe('creditNotPermitted');
    expect(message({ reason: 'typed_client' })).toBe('creditTypedClientBlocked');
    expect(message({ reason: 'days_invalid' })).toBe('creditDaysInvalid');
    expect(message({ reason: 'days_not_default', days: 30 })).toBe('creditDaysNotPermitted:{"days":30}');
    expect(message({ reason: 'client_not_authorized', client: 'Grupo El Progreso' }))
      .toBe('creditClientNotAuthorized:{"client":"Grupo El Progreso"}');
    expect(message({ reason: 'limit_exceeded', available: 100, total: 115 }))
      .toBe('creditLimitExceeded:{"available":"100.00","total":"115.00"}');
  });

  it('spells out the missing contact fields in the cashier language', () => {
    expect(message({ reason: 'contact_details_missing', fields: ['phone', 'address'] }))
      .toBe('creditContactRequired:{"fields":"creditFieldPhone, creditFieldAddress"}');
  });
});

describe('the term a document type asks for', () => {
  const terms = readCreditTerms({ invoices: { credit: { terms: [15, 30, 45], default: 30 } } });

  it('starts a sale on the type own term when the seller may choose days', () => {
    expect(creditTermFor(terms, held(), 45)).toBe(45);
  });

  /**
   * The server holds a seller without `invoices:set_credit_days` to
   * `CreditSettings::defaultTerm()` and refuses any other number of days, so
   * preselecting the type's own term would propose a refused sale.
   */
  it('falls back to the company default for a seller who may not choose days', () => {
    expect(creditTermFor(terms, held(['invoices:set_payment_type']), 45)).toBe(30);
  });

  it('falls back to the company default for a term the company does not offer', () => {
    expect(creditTermFor(terms, held(), 60)).toBe(30);
  });

  it('falls back to the company default when the type asks for no term at all', () => {
    expect(creditTermFor(terms, held(), null)).toBe(30);
    expect(creditTermFor(terms, held(), 0)).toBe(30);
  });

  it('takes any day within the ceiling where the company lets a date be named', () => {
    const exact = readCreditTerms({ invoices: { credit: { terms: [15, 30], default: 30, exactDueDate: true } } });

    expect(creditTermFor(exact, held(), 22)).toBe(22);
    expect(creditTermFor(exact, held(), 40)).toBe(30);
  });
});
