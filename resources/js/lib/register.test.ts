import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('./axios', () => ({ default: { get: vi.fn(), post: vi.fn() } }));
import api from './axios';
import {
  closeRegister, fetchRegisterStatus, heldByAnotherCashier, holdRegister, openRegister,
  mayOpenRegister, readRegisterStatus, registerCashAccount, registerSetupChoice,
  requiresOpenRegister, saleNeedsAnOpenRegister, sharedRegisterAfter, terminalReady,
} from './register';
import { readPaymentConfiguration } from './payments';

const paymentConfig = readPaymentConfiguration({
  cash_method: 'cash',
  methods: [
    { value: 'cash', label: 'Efectivo', account_ids: ['till'] },
    { value: 'credit_card', label: 'Tarjeta', account_ids: ['bank'] },
  ],
  accounts: [{ id: 'till', label: '1110 Caja' }, { id: 'bank', label: '1121 Banco' }],
});

const session = {
  id: 'session', session_number: 'S-1', store_id: 'store', status: 'open',
  cashier_id: null, cashier_name: null,
  drawer: { id: 'drawer', identifier: 'CAJ-1', name: 'Caja 1', deposit_account_id: 'till' },
  opened_at: '2026-09-16T08:00:00-06:00', opening_amount: 500, closed_at: null,
  closing_amount: null, expected_amount: null, variance: null,
};

const enabled = { features: { cash_management: true } };

beforeEach(() => vi.clearAllMocks());

describe('register status', () => {
  it('resumes only an open own register and keeps only well-formed drawers', () => {
    const status = readRegisterStatus({
      enabled: true, on_duty: true, own_session: session,
      openable_drawers: [{ id: 'd1', name: 'Caja', deposit_account_id: 'till' }, { name: 'no id' }],
    });
    expect(status.own_session?.id).toBe('session');
    expect(status.openable_drawers.map(d => d.id)).toEqual(['d1']);
    expect(readRegisterStatus({ own_session: { ...session, status: 'closed' } }).own_session).toBeNull();
  });

  it('asks the server for the store it is about to sell in', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: { enabled: false } });
    expect((await fetchRegisterStatus('store')).enabled).toBe(false);
    expect(api.get).toHaveBeenCalledWith('/api/v1/register', { params: { store_id: 'store' } });
  });
});

describe('a shared register for somebody on no register list', () => {
  const open = (id: string) => ({ ...session, id, cashier_id: 'cashier', cashier_name: 'Cajero' });
  const status = (ids: string[]) => readRegisterStatus({ enabled: true, on_duty: false, store_sessions: ids.map(open) });

  it('reads the store open registers with their cashier and drops any that is not open', () => {
    const read = readRegisterStatus({ enabled: true, store_sessions: [open('a'), { ...open('b'), status: 'closed' }, { id: 'broken' }] });
    expect(read.store_sessions.map(entry => [entry.id, entry.cashier_name])).toEqual([['a', 'Cajero']]);
  });

  it('keeps the chosen register while it is open', () => {
    expect(sharedRegisterAfter(status(['a', 'b']), open('b'))?.id).toBe('b');
  });

  it('moves to the only open register once the chosen one closes, and to none when several remain', () => {
    expect(sharedRegisterAfter(status(['c']), open('b'))?.id).toBe('c');
    expect(sharedRegisterAfter(status(['a', 'c']), open('b'))).toBeNull();
    expect(sharedRegisterAfter(status([]), open('b'))).toBeNull();
  });
});

describe('opening and closing', () => {
  it('opens with the counted float and a retry key, and accepts only an open register for that store', async () => {
    vi.mocked(api.post).mockResolvedValue({ data: { session } });
    expect((await openRegister({ storeId: 'store', drawerId: 'drawer', openingAmount: 500, clientUuid: 'k' })).id).toBe('session');
    expect(api.post).toHaveBeenCalledWith('/api/v1/register/open', { store_id: 'store', drawer_id: 'drawer', opening_amount: 500, client_uuid: 'k' });

    vi.mocked(api.post).mockResolvedValue({ data: { session: { ...session, store_id: 'other' } } });
    await expect(openRegister({ storeId: 'store', drawerId: 'drawer', openingAmount: 0, clientUuid: 'k' })).rejects.toThrow();
  });

  it('refuses a close answer that still reads open', async () => {
    vi.mocked(api.post).mockResolvedValue({ data: { session: { ...session, status: 'closed', closing_amount: 480, expected_amount: 500, variance: -20 } } });
    expect((await closeRegister('session', 480)).variance).toBe(-20);

    vi.mocked(api.post).mockResolvedValue({ data: { session } });
    await expect(closeRegister('session', 480)).rejects.toThrow();
  });
});

describe('where cash posts', () => {
  it('uses the drawer deposit account only when the server lists it for cash', () => {
    expect(registerCashAccount(paymentConfig, session)).toBe('till');
    expect(registerCashAccount(paymentConfig, { ...session, drawer: { ...session.drawer, deposit_account_id: 'bank' } })).toBeNull();
    expect(registerCashAccount(paymentConfig, { ...session, drawer: null })).toBeNull();
  });
});

describe('who the terminal belongs to', () => {
  const held = holdRegister(session, { id: 'ana', name: 'Ana' });

  it('is held against a different cashier but not against its own', () => {
    expect(heldByAnotherCashier(held, 'luis')).toBe(true);
    expect(heldByAnotherCashier(held, 'ana')).toBe(false);
    expect(heldByAnotherCashier(null, 'luis')).toBe(false);
  });

  it('sells without cash management once a cash account is bound', () => {
    const base = { storeId: 'store', userId: 'ana', held: null, waiver: null, paymentConfig };
    expect(terminalReady({ ...base, config: {}, hasCashBinding: true }).ready).toBe(true);
    expect(terminalReady({ ...base, config: {}, hasCashBinding: false }).findings).toEqual([{ code: 'cashAccountUnbound' }]);
  });

  it('names the store and the cashier it has not been told about', () => {
    const base = { config: {}, held: null, waiver: null, paymentConfig, hasCashBinding: true };
    expect(terminalReady({ ...base, storeId: null, userId: 'ana' }).findings).toEqual([{ code: 'storeUnset' }]);
    expect(terminalReady({ ...base, storeId: 'store', userId: null }).findings).toEqual([{ code: 'operatorUnknown' }]);
    expect(terminalReady({ ...base, storeId: null, userId: null }).findings)
      .toEqual([{ code: 'storeUnset' }, { code: 'operatorUnknown' }]);
  });

  it('with cash management sells only from the users own register at this store, or an explicit waiver', () => {
    const base = { config: enabled, storeId: 'store', userId: 'ana', waiver: null, paymentConfig, hasCashBinding: false };
    expect(terminalReady({ ...base, held }).ready).toBe(true);
    expect(terminalReady({ ...base, held, userId: 'luis' }).ready).toBe(false);
    expect(terminalReady({ ...base, held, storeId: 'other' }).ready).toBe(false);
    expect(terminalReady({ ...base, held: null }).ready).toBe(false);
    expect(terminalReady({ ...base, held: null, waiver: { user_id: 'ana', store_id: 'store' } }).ready).toBe(true);
    expect(terminalReady({ ...base, held: null, waiver: { user_id: 'ana', store_id: 'other' } }).ready).toBe(false);
  });

  it('says which of the register branches refused, so the login screen need not guess', () => {
    const base = { config: enabled, storeId: 'store', userId: 'ana', waiver: null, paymentConfig, hasCashBinding: false };
    expect(terminalReady({ ...base, held, userId: 'luis' }).findings)
      .toEqual([{ code: 'registerHeldByAnotherCashier', cashier: 'Ana' }]);
    expect(terminalReady({ ...base, held, storeId: 'other' }).findings)
      .toEqual([{ code: 'registerForAnotherStore' }]);
    expect(terminalReady({ ...base, held: null }).findings).toEqual([{ code: 'registerSetupUnfinished' }]);
  });

  it('refuses a drawer whose deposit account the cash method does not serve, and says which drawer', () => {
    const elsewhere = holdRegister({ ...session, drawer: { ...session.drawer, deposit_account_id: 'bank' } }, { id: 'ana', name: 'Ana' });
    expect(terminalReady({
      config: enabled, storeId: 'store', userId: 'ana', held: elsewhere, waiver: null, paymentConfig, hasCashBinding: false,
    }).findings).toEqual([{ code: 'registerAccountUnusable', register: session.drawer.name }]);
  });
});

describe('what the setup screen can offer', () => {
  const statusWith = (over: Record<string, unknown>) => readRegisterStatus({
    enabled: true, require_open_register: true, own_session: null,
    openable_drawers: [], store_sessions: [], ...over,
  });

  const mayOpen = { permissions: ['cash_management:open_session'] };
  const mayNotOpen = { permissions: [] };

  it('resumes an own open register before anything else', () => {
    const choice = registerSetupChoice(statusWith({ own_session: session, on_duty: true }), mayOpen);
    expect(choice.kind).toBe('resume');
  });

  it('offers the float form when a drawer is owed and the permission is held', () => {
    const choice = registerSetupChoice(
      statusWith({ on_duty: true, openable_drawers: [session.drawer] }),
      mayOpen,
    );
    expect(choice.kind).toBe('open');
  });

  /**
   * The case that stranded a cashier: on duty for the one drawer, which another cashier had
   * already opened. Duty gated the fallbacks, so being owed the drawer you wanted to share
   * was exactly what refused you.
   */
  it('offers the fallbacks to a cashier on duty whose only drawer is already open', () => {
    const choice = registerSetupChoice(
      statusWith({ on_duty: true, openable_drawers: [], store_sessions: [session] }),
      mayOpen,
    );
    expect(choice.kind).toBe('fallback');
    expect(choice.kind === 'fallback' && choice.reason).toBe('noneAvailable');
    expect(choice.kind === 'fallback' && choice.sessions.map(open => open.id)).toEqual(['session']);
  });

  /**
   * Duty and the permission are resolved from different places, so a drawer can be owed by
   * someone who may not open it. That is an administrator's to fix, not the cashier's, so the
   * screen says which of the two is missing and still offers a way to sell.
   */
  it('says the permission is missing, and still offers the fallbacks', () => {
    const choice = registerSetupChoice(
      statusWith({ on_duty: true, openable_drawers: [session.drawer], store_sessions: [session] }),
      mayNotOpen,
    );
    expect(choice.kind).toBe('fallback');
    expect(choice.kind === 'fallback' && choice.reason).toBe('notAllowed');
  });

  it('offers the fallbacks with no shared register to pick, so selling without one is left', () => {
    const choice = registerSetupChoice(statusWith({ on_duty: true }), mayOpen);
    expect(choice.kind === 'fallback' && choice.sessions).toEqual([]);
  });

  /**
   * The terminal must not invent the account the cash lands in, so a drawer without one cannot
   * be opened. Offering the float form for it put the cashier back at a dead end: a live Open
   * button that stays disabled, and no fallback in sight.
   */
  it('does not offer a drawer that has no deposit account, and says which is missing', () => {
    const choice = registerSetupChoice(
      statusWith({
        on_duty: true,
        openable_drawers: [{ id: 'd1', name: 'Caja principal', deposit_account_id: null }],
        store_sessions: [session],
      }),
      mayOpen,
    );
    expect(choice.kind).toBe('fallback');
    expect(choice.kind === 'fallback' && choice.reason).toBe('needsAccount');
    expect(choice.kind === 'fallback' && choice.sessions.map(open => open.id)).toEqual(['session']);
  });

  it('offers only the drawers that can actually take cash', () => {
    const choice = registerSetupChoice(
      statusWith({
        on_duty: true,
        openable_drawers: [
          { id: 'd1', name: 'Sin cuenta', deposit_account_id: null },
          { id: 'd2', name: 'Caja 2', deposit_account_id: 'till' },
        ],
      }),
      mayOpen,
    );
    expect(choice.kind).toBe('open');
    expect(choice.kind === 'open' && choice.drawers.map(drawer => drawer.id)).toEqual(['d2']);
  });

  it('reads an empty permission array as holding none, and a missing one as an older server', () => {
    expect(mayOpenRegister({ permissions: [] })).toBe(false);
    expect(mayOpenRegister({})).toBe(true);
    expect(mayOpenRegister({ permissions: ['cash_management:open_session'] })).toBe(true);
  });
});

describe('a cash sale the company will not have without an open register', () => {
  const demanding = { features: { cash_management: true }, invoices: { require_open_register: true } };

  it('needs one when the setting is on and this terminal holds none', () => {
    expect(saleNeedsAnOpenRegister({ config: demanding, paymentType: 'cash', openRegister: null })).toBe(true);
  });

  it('is satisfied by any open register the terminal is selling into, own or shared', () => {
    expect(saleNeedsAnOpenRegister({ config: demanding, paymentType: 'cash', openRegister: session })).toBe(false);
  });

  /**
   * `ensureCashSessionIfRequired` asks it of a document whose payment type is
   * cash; a sale on terms collects nothing now, so no register answers for it.
   */
  it('never asks it of a sale on credit', () => {
    expect(saleNeedsAnOpenRegister({ config: demanding, paymentType: 'credit', openRegister: null })).toBe(false);
  });

  it('asks nothing where the tenant has not turned the setting on, or runs no cash management', () => {
    expect(saleNeedsAnOpenRegister({ config: enabled, paymentType: 'cash', openRegister: null })).toBe(false);
    expect(saleNeedsAnOpenRegister({
      config: { features: { cash_management: false }, invoices: { require_open_register: true } },
      paymentType: 'cash',
      openRegister: null,
    })).toBe(false);
  });

  it('reads the setting from the configuration, and a configuration that has not been pulled as off', () => {
    expect(requiresOpenRegister(demanding)).toBe(true);
    expect(requiresOpenRegister(enabled)).toBe(false);
    expect(requiresOpenRegister(null)).toBe(false);
  });
});
