import api from './axios';
import { accountsForMethod, type PaymentConfiguration } from './payments';

/**
 * The register a terminal takes cash into, as the server describes it.
 *
 * The server decides whether a register is owed, which drawers may be opened and
 * which account a drawer deposits to; this module only reads those answers and
 * refuses to proceed on anything malformed.
 */

export interface RegisterDrawer {
  id: string;
  identifier: string | null;
  name: string | null;
  deposit_account_id: string | null;
}

export interface RegisterSession {
  id: string;
  session_number: string | null;
  store_id: string;
  status: string;
  drawer: RegisterDrawer | null;
  opened_at: string | null;
  opening_amount: number;
  closed_at: string | null;
  closing_amount: number | null;
  expected_amount: number | null;
  variance: number | null;
  cashier_id: string | null;
  cashier_name: string | null;
}

/** A register as this terminal holds it: the server session plus the cashier it belongs to. */
export interface HeldRegister extends RegisterSession {
  user_id: string;
  user_name: string | null;
}

export interface RegisterStatus {
  enabled: boolean;
  on_duty: boolean;
  require_open_register: boolean;
  own_session: RegisterSession | null;
  openable_drawers: RegisterDrawer[];
  store_sessions: RegisterSession[];
}

/**
 * A user who owes no register sells here without their own. Their cash lands in the store's
 * open register they chose, as on the web; with none chosen, cash stays unavailable.
 */
export interface RegisterWaiver {
  user_id: string;
  store_id: string;
  session?: RegisterSession | null;
}

export const cashManagementEnabled = (config: any): boolean => config?.features?.cash_management === true;

const isString = (value: unknown): value is string => typeof value === 'string' && value !== '';
const numberOrNull = (value: unknown): number | null => (value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Number(value));

function readDrawer(value: any): RegisterDrawer | null {
  if (!isString(value?.id)) return null;
  return {
    id: value.id,
    identifier: typeof value.identifier === 'string' ? value.identifier : null,
    name: typeof value.name === 'string' ? value.name : null,
    deposit_account_id: isString(value.deposit_account_id) ? value.deposit_account_id : null,
  };
}

export function readRegisterSession(value: any): RegisterSession | null {
  if (!isString(value?.id) || !isString(value?.store_id) || !isString(value?.status)) return null;
  return {
    id: value.id,
    session_number: typeof value.session_number === 'string' ? value.session_number : null,
    store_id: value.store_id,
    status: value.status,
    drawer: readDrawer(value.drawer),
    opened_at: typeof value.opened_at === 'string' ? value.opened_at : null,
    opening_amount: Number(value.opening_amount ?? 0),
    closed_at: typeof value.closed_at === 'string' ? value.closed_at : null,
    closing_amount: numberOrNull(value.closing_amount),
    expected_amount: numberOrNull(value.expected_amount),
    variance: numberOrNull(value.variance),
    cashier_id: isString(value.cashier_id) ? value.cashier_id : null,
    cashier_name: typeof value.cashier_name === 'string' ? value.cashier_name : null,
  };
}

export function readRegisterStatus(value: any): RegisterStatus {
  const own = readRegisterSession(value?.own_session);
  return {
    enabled: value?.enabled === true,
    on_duty: value?.on_duty === true,
    require_open_register: value?.require_open_register === true,
    own_session: own && own.status === 'open' ? own : null,
    openable_drawers: Array.isArray(value?.openable_drawers)
      ? value.openable_drawers.map(readDrawer).filter((drawer: RegisterDrawer | null): drawer is RegisterDrawer => drawer !== null)
      : [],
    store_sessions: Array.isArray(value?.store_sessions)
      ? value.store_sessions.map(readRegisterSession).filter((open: RegisterSession | null): open is RegisterSession => open !== null && open.status === 'open')
      : [],
  };
}

/**
 * The shared register cash keeps landing in after the store's registers were re-read.
 *
 * The chosen one while it is still open; otherwise the only open register, which is where the
 * web would post; otherwise none, so the cashier picks again rather than cash being guessed.
 */
export function sharedRegisterAfter(status: RegisterStatus, current: RegisterSession | null | undefined): RegisterSession | null {
  const stillOpen = current ? status.store_sessions.find(open => open.id === current.id) : undefined;
  if (stillOpen) return stillOpen;
  return status.store_sessions.length === 1 ? status.store_sessions[0] : null;
}

export async function fetchRegisterStatus(storeId: string): Promise<RegisterStatus> {
  const response = await api.get('/api/v1/register', { params: { store_id: storeId } });
  return readRegisterStatus(response.data);
}

export async function openRegister(input: { storeId: string; drawerId: string; openingAmount: number; clientUuid: string }): Promise<RegisterSession> {
  const response = await api.post('/api/v1/register/open', {
    store_id: input.storeId,
    drawer_id: input.drawerId,
    opening_amount: input.openingAmount,
    client_uuid: input.clientUuid,
  });
  const session = readRegisterSession(response.data?.session);
  if (!session || session.status !== 'open' || session.store_id !== input.storeId) {
    throw new Error('Register unavailable');
  }
  return session;
}

export async function closeRegister(sessionId: string, countedAmount: number, notes?: string): Promise<RegisterSession> {
  const response = await api.post(`/api/v1/register/${sessionId}/close`, {
    counted_amount: countedAmount,
    ...(notes ? { notes } : {}),
  });
  const session = readRegisterSession(response.data?.session);
  if (!session || session.id !== sessionId || session.status === 'open') throw new Error('Register close unavailable');
  return session;
}

export const holdRegister = (session: RegisterSession, user: { id: string; name?: string | null }): HeldRegister => ({
  ...session,
  user_id: user.id,
  user_name: user.name ?? null,
});

/**
 * The account cash taken into this register posts to: the drawer's own deposit
 * account, and only when the server also lists it for the cash method.
 */
export function registerCashAccount(config: PaymentConfiguration, register: RegisterSession | null | undefined): string | null {
  const accountId = register?.drawer?.deposit_account_id;
  const cashMethod = config.methods.find(method => method.value === config.cash_method);
  if (!accountId || !cashMethod) return null;
  return accountsForMethod(config, cashMethod).some(account => account.id === accountId) ? accountId : null;
}

/**
 * Whether this terminal is held by somebody else's open register.
 *
 * One terminal holds one open register: a different cashier signs in only after it is
 * closed, or handed over from the web and cleared here by someone allowed to close it.
 */
export function heldByAnotherCashier(held: HeldRegister | null | undefined, userId: string | null | undefined): boolean {
  return Boolean(held?.id && userId && held.user_id !== userId);
}

/** The right to open a drawer, which drawer duty and the user's role can withhold separately. */
export const OPEN_SESSION = 'cash_management:open_session';

/**
 * Whether this user may open a drawer themselves.
 *
 * An empty array is an answer — the server resolved their permissions and they hold none — so
 * it closes the gate. Only a payload with no permissions key at all keeps the old behaviour,
 * for a server too old to send them.
 */
export const mayOpenRegister = (user: { permissions?: string[] } | null | undefined): boolean =>
  Array.isArray(user?.permissions) ? user.permissions.includes(OPEN_SESSION) : true;

/**
 * What the setup screen can offer this user: their own open register, a drawer to open, or
 * neither.
 *
 * `openable_drawers` comes from drawer duty and the permission from their role, so either can
 * be missing on its own and neither is the cashier's to fix from the terminal. A user who
 * cannot open one is therefore always offered the fallbacks — share an open register of the
 * store, or sell without one — which is what a cashier off duty has always been offered.
 * Gating those on being off duty stranded the one person who owed the drawer somebody else
 * had already opened.
 *
 * A drawer with no deposit account cannot be opened either: the terminal must not invent an
 * account for the cash to land in, so it is not offered as openable and the cashier is told
 * which of the three is missing.
 */
export type RegisterSetupChoice =
  | { kind: 'resume'; session: RegisterSession }
  | { kind: 'open'; drawers: RegisterDrawer[] }
  | { kind: 'fallback'; reason: 'notAllowed' | 'noneAvailable' | 'needsAccount'; sessions: RegisterSession[] };

export function registerSetupChoice(status: RegisterStatus, user: { permissions?: string[] } | null | undefined): RegisterSetupChoice {
  if (status.own_session) return { kind: 'resume', session: status.own_session };

  const mayOpen = mayOpenRegister(user);
  const openable = status.openable_drawers.filter(drawer => drawer.deposit_account_id);

  if (mayOpen && openable.length > 0) {
    return { kind: 'open', drawers: openable };
  }

  const reason = !mayOpen ? 'notAllowed'
    : status.openable_drawers.length > 0 ? 'needsAccount'
    : 'noneAvailable';

  return { kind: 'fallback', reason, sessions: status.store_sessions };
}

export const canClearAnotherCashiersRegister = (user: any): boolean =>
  Array.isArray(user?.permissions) && user.permissions.includes('cash_management:close_other_session');

/**
 * Why this terminal cannot start selling, where it cannot.
 *
 * Each entry is one branch of {@link terminalReady}. A register held by somebody else, one
 * opened in another store, and a drawer whose deposit account the cash method does not serve
 * are three different problems with three different answers — and before these travelled they
 * were one `false`, so the login screen could only send the cashier back through a setup that
 * would fail the same way again.
 *
 * The three reasons `registerSetupChoice` produces are the setup screen's own: they need the
 * `/api/v1/register` status, which only that screen fetches, and it renders them there.
 */
export type TerminalBindingFinding =
  | { code: 'storeUnset' }
  | { code: 'operatorUnknown' }
  | { code: 'cashAccountUnbound' }
  | { code: 'registerSetupUnfinished' }
  | { code: 'registerHeldByAnotherCashier'; cashier: string | null }
  | { code: 'registerForAnotherStore' }
  | { code: 'registerAccountUnusable'; register: string | null };

export interface TerminalBinding {
  /** Whether a shift can start here. */
  ready: boolean;
  /** Empty exactly when it can. */
  findings: TerminalBindingFinding[];
}

export interface TerminalReadyInput {
  config: any;
  storeId: string | null | undefined;
  userId: string | null | undefined;
  held: HeldRegister | null | undefined;
  waiver: RegisterWaiver | null | undefined;
  paymentConfig: PaymentConfiguration;
  hasCashBinding: boolean;
}

/**
 * Whether the terminal may start selling for this user at this store, and what is owing.
 *
 * Without cash management the terminal needs a cash account bound. With it, the user holds
 * their own open register here, or owes none and chose to sell without one.
 *
 * The verdict carries the findings rather than a bare boolean: refusing a terminal without
 * saying which precondition failed is how a cashier ends up reading the same setup screen
 * twice. `ready` is the old answer and the one both guards still read.
 */
export function terminalReady(input: TerminalReadyInput): TerminalBinding {
  const verdict = (findings: TerminalBindingFinding[]): TerminalBinding => ({ ready: findings.length === 0, findings });

  if (!input.storeId || !input.userId) {
    return verdict([
      ...(!input.storeId ? [{ code: 'storeUnset' } as const] : []),
      ...(!input.userId ? [{ code: 'operatorUnknown' } as const] : []),
    ]);
  }

  if (!cashManagementEnabled(input.config)) {
    return verdict(input.hasCashBinding ? [] : [{ code: 'cashAccountUnbound' }]);
  }

  if (input.held?.id) {
    if (heldByAnotherCashier(input.held, input.userId)) {
      return verdict([{ code: 'registerHeldByAnotherCashier', cashier: input.held.user_name }]);
    }
    if (input.held.store_id !== input.storeId) {
      return verdict([{ code: 'registerForAnotherStore' }]);
    }
    if (registerCashAccount(input.paymentConfig, input.held) === null) {
      return verdict([{ code: 'registerAccountUnusable', register: input.held.drawer?.name ?? input.held.session_number ?? null }]);
    }

    return verdict([]);
  }

  const waived = input.waiver?.user_id === input.userId && input.waiver.store_id === input.storeId;

  return verdict(waived ? [] : [{ code: 'registerSetupUnfinished' }]);
}

/**
 * Whether the company will not have a cash sale written without an open register.
 *
 * `invoices.require_open_register`, read from the configuration rather than from
 * the `/api/v1/register` payload that carries the same flag: the configuration
 * is pulled for the store being sold in and kept, so the answer survives a
 * terminal that is offline when the sale is rung.
 */
export const requiresOpenRegister = (config: any): boolean =>
  config?.invoices?.require_open_register === true;

/**
 * Whether this sale is one the tenant refuses without an open register in the store.
 *
 * `TenantInvoiceService::ensureCashSessionIfRequired` asks it of a document
 * whose **payment type** is cash — not of its tender — and satisfies it with
 * `RegisterDuty::assertCashHasARegister`, which accepts any open register in
 * the store rather than only the operator's own. A sale on credit is exempt:
 * nothing is collected, so there is nothing for a register to answer for.
 *
 * The push never asks. It runs inside `RegisterDuty::replaying`, where both
 * rules stand down because refusing a sale that has already happened does not
 * put the notes back — so this is the only place the setting can hold, and a
 * terminal that ignores it writes documents the web would have refused.
 */
export function saleNeedsAnOpenRegister(input: {
  config: any;
  paymentType: string | null | undefined;
  openRegister: RegisterSession | null | undefined;
}): boolean {
  if (!cashManagementEnabled(input.config) || !requiresOpenRegister(input.config)) return false;
  if (input.paymentType !== 'cash') return false;

  return !input.openRegister?.id;
}

/** ESC p 0: pulse the cash drawer connected to the receipt printer. */
export const DRAWER_KICK: number[] = [0x1b, 0x70, 0x00, 0x19, 0xfa];

export const newClientUuid = (): string => crypto.randomUUID();
