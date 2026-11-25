import { awaitsApprovalByDefault } from './client_approval';
import { mayOfferCredit, offeredCreditDays, readCreditTerms } from './credit';
import { clockIsBehindBusinessDay, readTenantCalendar, type TenantCalendar } from './issue_date';
import { documentTypePermission, readInvoiceTypes, sellableInvoiceTypes } from './invoice_types';
import {
  ADD_PAYMENT, APPLY_DISCOUNT, APPROVE_CLIENT, EDIT_PRICE, INVOICE_CREATE, QUOTE_CREATE,
  SET_CREDIT_DAYS, SET_PAYMENT_TYPE, mayCreateInvoice, mayCreateQuote, mayDiscount,
  mayTakePayment, mayTypePrice, rightsBelongToStore, type PermissionSet, type StoreScope,
} from './permissions';
import { terminalReady, type TerminalBindingFinding, type TerminalReadyInput } from './register';

/**
 * What this terminal cannot do today, said once rather than discovered one refusal at a time.
 *
 * Every gate on the sale path refuses where it is used, which is correct and is the wrong
 * moment to find out: a cashier learns the limits of their own till by reaching for them with
 * a customer waiting. This module asks the same gates the same questions up front, so the
 * answer can be put on the login screen and kept in front of the cashier afterwards.
 *
 * Two rules hold it together.
 *
 * **It reports; it never refuses.** The checkout already refuses what the push would refuse,
 * and several of those refusals travel as their own lists (`underCostLines`, `pinnedLines`,
 * `creditRefusal`, `registerRequiredForSale`). A readiness finding is none of those and must
 * not become another blocker on the charge button: a terminal that both reports and refuses
 * the same thing twice can disagree with itself, which is how the charge button came to be
 * enabled while the submit refused with an unrelated message.
 *
 * **Every finding comes from the gate that enforces it.** `mayCreateInvoice`, `mayTakePayment`,
 * `mayDiscount`, `mayTypePrice`, `mayOfferCredit`, `sellableInvoiceTypes`, `terminalReady` and
 * `clockIsBehindBusinessDay` are imported rather than reproduced, so a finding cannot drift
 * from the refusal it predicts. Nothing here re-derives a permission name or a rule of its own.
 *
 * What is deliberately **not** reported is `clients:create`, although the plan lists it. The web
 * requires it to register a client (`routes/tenant.php:457-461`) and `POST /api/v1/sync/clients`
 * checks no permission at all (`AppSyncController::pushClients`, which verifies store access and
 * nothing else) — the contract says so in its `/sync/clients` section and again in its permission
 * table. So a cashier without it registers clients at this counter and the server keeps every
 * one. Reporting a limit this terminal does not have would be worse than reporting nothing: the
 * cashier would stop using a button that works. The approval setting below is the real narrowing
 * around quick-create, and it is reported.
 */

export type ReadinessSeverity = 'blocking' | 'narrowing';

export type ReadinessCode =
  | 'storeUnset'
  | 'operatorUnknown'
  | 'cashAccountUnbound'
  | 'registerSetupUnfinished'
  | 'registerHeldByAnotherCashier'
  | 'registerForAnotherStore'
  | 'registerAccountUnusable'
  | 'cannotSell'
  | 'cannotQuote'
  | 'cannotCollect'
  | 'cannotSellOnCredit'
  | 'creditTermFixed'
  | 'cannotDiscount'
  | 'cannotTypePrice'
  | 'rightsFromAnotherStore'
  | 'documentTypesWithheld'
  | 'clientsNeedApproval'
  | 'clockBehindBusinessDay';

export interface ReadinessFinding {
  code: ReadinessCode;
  severity: ReadinessSeverity;
  /**
   * The permission the server names, where one is missing, and null where nothing is.
   *
   * A terminal that is simply not set up yet, and rights resolved for another store, are
   * findings without a missing permission: naming one would send the cashier to a supervisor
   * for a right they already hold.
   */
  missing: string | null;
  /** Replacements the message needs — a cashier's name, a term, a count, a date. */
  detail?: Record<string, string | number>;
}

export interface TerminalReadiness {
  /** What stops this terminal selling at all. */
  blocking: ReadinessFinding[];
  /** What it may still sell, with less than the whole counter behind it. */
  narrowing: ReadinessFinding[];
  /** Whether a shift can start here: {@link terminalReady} with nothing else owing. */
  ready: boolean;
  /**
   * Whether the rights behind these findings have been read at all.
   *
   * An unread permission set holds nothing, which is the safe answer for an action and the
   * wrong one for a message — telling a cashier they may not sell has to wait for an answer.
   * Nothing derived from a right is reported until this is true.
   */
  known: boolean;
}

export interface ReadinessInput {
  /** Exactly what {@link terminalReady} is asked: the store, the user, the register, the binding. */
  binding: TerminalReadyInput;
  /** The rights on hand: the {@link PermissionSet} `readPermissions` returns. */
  permissions: PermissionSet;
  /** The store those rights were resolved for, against the store being sold in. */
  scope: StoreScope;
  /** The tenant's calendar, when it has been read. Taken rather than derived, for the test. */
  calendar?: TenantCalendar;
  /** The instant the clock is judged against. */
  now?: Date;
}

const finding = (
  code: ReadinessCode,
  severity: ReadinessSeverity,
  missing: string | null = null,
  detail?: Record<string, string | number>,
): ReadinessFinding => (detail ? { code, severity, missing, detail } : { code, severity, missing });

/**
 * The blocking finding behind a terminal that cannot be bound.
 *
 * `terminalReady` answers with the branch that failed; a register held by somebody else and a
 * drawer whose deposit account the cash method does not serve are not the cashier's to fix and
 * say so by name.
 */
export function bindingFinding(entry: TerminalBindingFinding): ReadinessFinding {
  switch (entry.code) {
    case 'registerHeldByAnotherCashier':
      return finding(entry.code, 'blocking', null, { cashier: entry.cashier ?? '—' });
    case 'registerAccountUnusable':
      return finding(entry.code, 'blocking', null, { register: entry.register ?? '—' });
    default:
      return finding(entry.code, 'blocking');
  }
}

/**
 * Everything this terminal cannot do, in one pass over the configuration it last pulled.
 *
 * Pure on purpose: `GET /api/v1/config` recomputes `user.permissions`, the credit terms, the
 * sellable document types and the tenant's own date on every sync, so re-running this against
 * the stored configuration is the whole of "re-checked on every config pull". A right revoked
 * at noon narrows the till at noon.
 */
export function terminalReadiness(input: ReadinessInput): TerminalReadiness {
  const { binding: bindingInput, permissions: held, scope } = input;
  const binding = terminalReady(bindingInput);
  const blocking: ReadinessFinding[] = binding.findings.map(bindingFinding);
  const narrowing: ReadinessFinding[] = [];

  const known = held.known;
  const config = bindingInput.config;
  const calendar = input.calendar ?? readTenantCalendar(config);

  if (known && !mayCreateInvoice(held)) {
    blocking.push(finding('cannotSell', 'blocking', INVOICE_CREATE));
  }

  if (known && !mayCreateQuote(held)) {
    narrowing.push(finding('cannotQuote', 'narrowing', QUOTE_CREATE));
  }

  if (known && !mayTakePayment(held)) {
    narrowing.push(finding('cannotCollect', 'narrowing', ADD_PAYMENT));
  }

  const terms = readCreditTerms(config);
  if (known && terms.known && !mayOfferCredit(terms, held)) {
    narrowing.push(finding('cannotSellOnCredit', 'narrowing', SET_PAYMENT_TYPE));
  }

  if (known && mayOfferCredit(terms, held) && terms.terms.length > 1 && offeredCreditDays(terms, held).length === 1) {
    narrowing.push(finding('creditTermFixed', 'narrowing', SET_CREDIT_DAYS, { days: terms.defaultTerm ?? 0 }));
  }

  if (known && !mayDiscount(held)) {
    narrowing.push(finding('cannotDiscount', 'narrowing', APPLY_DISCOUNT));
  }

  if (known && !rightsBelongToStore(scope)) {
    narrowing.push(finding('rightsFromAnotherStore', 'narrowing'));
  } else if (known && !mayTypePrice(held, scope)) {
    narrowing.push(finding('cannotTypePrice', 'narrowing', EDIT_PRICE));
  }

  const types = readInvoiceTypes(config);
  const sellable = new Set(sellableInvoiceTypes(types, held, scope).map(type => type.id));
  const withheld = types.filter(type => !sellable.has(type.id));
  if (known && withheld.length > 0) {
    narrowing.push(finding('documentTypesWithheld', 'narrowing', withheld.map(type => documentTypePermission(type.code, 'create')).join(', '), {
      count: withheld.length,
      types: withheld.map(type => type.name || type.code).join(', '),
    }));
  }

  if (known && awaitsApprovalByDefault(config, held)) {
    narrowing.push(finding('clientsNeedApproval', 'narrowing', APPROVE_CLIENT));
  }

  if (clockIsBehindBusinessDay(calendar, input.now ?? new Date())) {
    narrowing.push(finding('clockBehindBusinessDay', 'narrowing', null, { date: calendar.today ?? '—' }));
  }

  return { blocking, narrowing, ready: blocking.length === 0, known };
}

/**
 * The finding in the cashier's language: what is missing, and what it costs them.
 *
 * Takes the translator rather than reaching for it, the way `creditRefusalMessage` does, so the
 * keys and their replacements are pinned by a test instead of by reading the screen.
 */
export function readinessMessage(
  entry: ReadinessFinding,
  translate: (key: string, replacements?: Record<string, string | number>) => string,
): { missing: string; cost: string } {
  const key = entry.code.charAt(0).toUpperCase() + entry.code.slice(1);

  return {
    missing: translate(`readiness${key}Missing`, entry.detail),
    cost: translate(`readiness${key}Cost`, entry.detail),
  };
}

/**
 * The codes the terminal setup screen's own controls answer.
 *
 * A store that is not chosen, an unbound cash account and a register nobody has opened are
 * told to the cashier by the fields that fix them, so repeating them beside those fields says
 * nothing new. What that screen cannot say is what the *rights* withhold once the terminal is
 * bound, which is the half worth putting in front of someone before their shift starts.
 */
export const BINDING_CODES: readonly ReadinessCode[] = [
  'storeUnset', 'operatorUnknown', 'cashAccountUnbound', 'registerSetupUnfinished',
  'registerHeldByAnotherCashier', 'registerForAnotherStore', 'registerAccountUnusable',
];

export const isBindingFinding = (entry: ReadinessFinding): boolean => BINDING_CODES.includes(entry.code);

/** Whether there is anything at all to tell the cashier. */
export const hasReadinessFindings = (verdict: TerminalReadiness): boolean =>
  verdict.blocking.length > 0 || verdict.narrowing.length > 0;
