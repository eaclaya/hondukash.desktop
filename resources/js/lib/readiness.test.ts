import { describe, expect, it } from 'vitest';
import { readPaymentConfiguration } from './payments';
import { readPermissions } from './permissions';
import i18nSource from './i18n.ts?raw';
import { BINDING_CODES, hasReadinessFindings, isBindingFinding, readinessMessage, terminalReadiness, type ReadinessCode } from './readiness';

const paymentConfig = readPaymentConfiguration({
  cash_method: 'cash',
  methods: [{ value: 'cash', label: 'Efectivo', account_ids: ['till'] }],
  accounts: [{ id: 'till', label: '1110 Caja' }],
});

const EVERY_RIGHT = [
  'invoices:create', 'quotes:create', 'invoices:add_payment', 'invoices:apply_discount',
  'invoices:edit_price', 'invoices:set_payment_type', 'invoices:set_credit_days', 'clients:approve',
];

const config = (overrides: Record<string, unknown> = {}, permissions: string[] = EVERY_RIGHT) => ({
  features: { cash_management: false },
  accounting: { timezone: 'America/Tegucigalpa', today: '2026-11-25' },
  invoices: { credit: { terms: [15, 30, 45], default: 30 } },
  clients: { client_approval_enabled: false },
  user: { id: 'ana', role: 'Cashier', permissions },
  ...overrides,
});

const ask = (overrides: {
  config?: unknown;
  permissions?: string[] | null;
  storeId?: string | null;
  activeStoreId?: string | null;
  configStoreId?: string | null;
  now?: Date;
} = {}) => {
  const appConfig = 'config' in overrides
    ? overrides.config
    : config({}, overrides.permissions ?? EVERY_RIGHT);

  return terminalReadiness({
    binding: {
      config: appConfig,
      storeId: overrides.storeId === undefined ? 'store-1' : overrides.storeId,
      userId: 'ana',
      held: null,
      waiver: null,
      paymentConfig,
      hasCashBinding: true,
    },
    permissions: readPermissions(appConfig, null),
    scope: {
      permissionsStoreId: overrides.configStoreId === undefined ? 'store-1' : overrides.configStoreId,
      activeStoreId: overrides.activeStoreId === undefined ? 'store-1' : overrides.activeStoreId,
    },
    now: overrides.now ?? new Date('2026-11-25T10:00:00-06:00'),
  });
};

const codes = (findings: Array<{ code: ReadinessCode }>): ReadinessCode[] => findings.map(entry => entry.code);

describe('a terminal with every right says so', () => {
  it('reports nothing at all', () => {
    const verdict = ask();

    expect(verdict.ready).toBe(true);
    expect(verdict.known).toBe(true);
    expect(verdict.blocking).toEqual([]);
    expect(verdict.narrowing).toEqual([]);
    expect(hasReadinessFindings(verdict)).toBe(false);
  });
});

describe('an unread permission set is not a refusal', () => {
  it('reports no missing right until the rights have been read', () => {
    const verdict = ask({ config: { features: { cash_management: false } } });

    expect(verdict.known).toBe(false);
    expect(verdict.blocking).toEqual([]);
    expect(verdict.narrowing).toEqual([]);
  });

  it('still reports the terminal binding, which does not wait on a permission', () => {
    const verdict = ask({ config: null, storeId: null });

    expect(verdict.known).toBe(false);
    expect(codes(verdict.blocking)).toEqual(['storeUnset']);
  });
});

describe('what stops a shift', () => {
  it('tells a user without invoices:create at login rather than at the first push', () => {
    const verdict = ask({ permissions: EVERY_RIGHT.filter(right => right !== 'invoices:create') });

    expect(verdict.ready).toBe(false);
    expect(verdict.blocking).toEqual([{ code: 'cannotSell', severity: 'blocking', missing: 'invoices:create' }]);
  });

  it('carries the terminal binding findings through as blocking', () => {
    const verdict = ask({ storeId: null });

    expect(verdict.ready).toBe(false);
    expect(codes(verdict.blocking)).toEqual(['storeUnset']);
  });

  it('is ready when nothing blocks, however much narrows', () => {
    const verdict = ask({ permissions: ['invoices:create'] });

    expect(verdict.ready).toBe(true);
    expect(verdict.blocking).toEqual([]);
    expect(verdict.narrowing.length).toBeGreaterThan(0);
  });
});

describe('what narrows a sale without refusing one', () => {
  it('says a user may sell but never collect, and still lets them sell', () => {
    const verdict = ask({ permissions: EVERY_RIGHT.filter(right => right !== 'invoices:add_payment') });

    expect(verdict.ready).toBe(true);
    expect(verdict.narrowing).toEqual([{ code: 'cannotCollect', severity: 'narrowing', missing: 'invoices:add_payment' }]);
  });

  it('says credit is not on offer without invoices:set_payment_type', () => {
    const verdict = ask({ permissions: EVERY_RIGHT.filter(right => right !== 'invoices:set_payment_type') });

    expect(codes(verdict.narrowing)).toEqual(['cannotSellOnCredit']);
  });

  it('says nothing about credit when the tenant offers no terms at all', () => {
    const verdict = ask({
      config: config({ invoices: { credit: {} } }, EVERY_RIGHT.filter(right => right !== 'invoices:set_payment_type')),
    });

    expect(codes(verdict.narrowing)).toEqual([]);
  });

  it('names the one term a user without invoices:set_credit_days may sell on', () => {
    const verdict = ask({ permissions: EVERY_RIGHT.filter(right => right !== 'invoices:set_credit_days') });

    expect(verdict.narrowing).toEqual([
      { code: 'creditTermFixed', severity: 'narrowing', missing: 'invoices:set_credit_days', detail: { days: 30 } },
    ]);
  });

  it('says nothing about the term when the company offers only one', () => {
    const verdict = ask({
      config: config(
        { invoices: { credit: { terms: [30], default: 30 } } },
        EVERY_RIGHT.filter(right => right !== 'invoices:set_credit_days'),
      ),
    });

    expect(codes(verdict.narrowing)).toEqual([]);
  });

  it('says a discount can only come from a pricing rule', () => {
    const verdict = ask({ permissions: EVERY_RIGHT.filter(right => right !== 'invoices:apply_discount') });

    expect(codes(verdict.narrowing)).toEqual(['cannotDiscount']);
  });

  it('accepts a deep discounter as a discounter, as the server does', () => {
    const verdict = ask({
      permissions: [...EVERY_RIGHT.filter(right => right !== 'invoices:apply_discount'), 'invoices:apply_deep_discount'],
    });

    expect(codes(verdict.narrowing)).toEqual([]);
  });

  it('says every client registered here will wait for approval', () => {
    const verdict = ask({
      config: config({ clients: { client_approval_enabled: true } }, EVERY_RIGHT.filter(right => right !== 'clients:approve')),
    });

    expect(verdict.narrowing).toEqual([{ code: 'clientsNeedApproval', severity: 'narrowing', missing: 'clients:approve' }]);
  });

  it('says nothing about approval when the tenant does not hold new clients', () => {
    const verdict = ask({ permissions: EVERY_RIGHT.filter(right => right !== 'clients:approve') });

    expect(codes(verdict.narrowing)).toEqual([]);
  });

  it('counts the document types this user may not raise', () => {
    const verdict = ask({
      config: config({
        invoices: {
          credit: { terms: [30], default: 30 },
          types: [
            { id: 'sys', code: 'FAC', name: 'Factura', is_system: true, affects_account: true },
            { id: 'rem', code: 'REM', name: 'Remisión', affects_account: true },
          ],
        },
      }),
    });

    expect(verdict.narrowing).toEqual([
      {
        code: 'documentTypesWithheld',
        severity: 'narrowing',
        missing: 'documents.REM:create',
        detail: { count: 1, types: 'Remisión' },
      },
    ]);
  });

  it('warns that the clock is behind the business day the shop was having', () => {
    const verdict = ask({ now: new Date('2026-11-24T10:00:00-06:00') });

    expect(verdict.narrowing).toEqual([
      { code: 'clockBehindBusinessDay', severity: 'narrowing', missing: null, detail: { date: '2026-11-25' } },
    ]);
  });
});

describe('a store-scoped right is its own finding', () => {
  it('reports the scope, not a missing permission, when the config names no store', () => {
    const verdict = ask({ configStoreId: null });

    expect(verdict.narrowing).toEqual([{ code: 'rightsFromAnotherStore', severity: 'narrowing', missing: null }]);
  });

  it('reports the scope when the rights were read for a store the cashier has since left', () => {
    const verdict = ask({ configStoreId: 'store-1', activeStoreId: 'store-2' });

    expect(codes(verdict.narrowing)).toEqual(['rightsFromAnotherStore']);
  });

  it('reports invoices:edit_price only once the rights are known to belong to this store', () => {
    const verdict = ask({ permissions: EVERY_RIGHT.filter(right => right !== 'invoices:edit_price') });

    expect(verdict.narrowing).toEqual([{ code: 'cannotTypePrice', severity: 'narrowing', missing: 'invoices:edit_price' }]);
  });

  it('does not blame the permission for a scope it cannot establish', () => {
    const verdict = ask({
      configStoreId: null,
      permissions: EVERY_RIGHT.filter(right => right !== 'invoices:edit_price'),
    });

    expect(codes(verdict.narrowing)).toEqual(['rightsFromAnotherStore']);
  });
});

describe('a Superadmin is narrowed by nothing', () => {
  it('reports no missing right whatever the permission array says', () => {
    const verdict = ask({ config: config({ user: { id: 'ana', role: 'Superadmin', permissions: [] } }) });

    expect(verdict.blocking).toEqual([]);
    expect(codes(verdict.narrowing)).toEqual([]);
  });
});

describe('which findings the setup screen answers for itself', () => {
  it('counts every terminal binding finding as one that screen already shows', () => {
    const verdict = ask({ storeId: null });

    expect(verdict.blocking.every(isBindingFinding)).toBe(true);
  });

  it('does not count a missing right as one, so the login screen says it', () => {
    const verdict = ask({ permissions: [] });

    expect(verdict.blocking.filter(entry => !isBindingFinding(entry)).map(entry => entry.code)).toEqual(['cannotSell']);
    expect(verdict.narrowing.some(isBindingFinding)).toBe(false);
  });

  it('names only codes the verdict can actually produce', () => {
    const produced: ReadinessCode[] = [
      'storeUnset', 'operatorUnknown', 'cashAccountUnbound', 'registerSetupUnfinished',
      'registerHeldByAnotherCashier', 'registerForAnotherStore', 'registerAccountUnusable',
    ];

    expect([...BINDING_CODES]).toEqual(produced);
  });
});

describe('every finding says what is missing and what it costs, in both locales', () => {
  const ALL: ReadinessCode[] = [
    'storeUnset', 'operatorUnknown', 'cashAccountUnbound', 'registerSetupUnfinished',
    'registerHeldByAnotherCashier', 'registerForAnotherStore', 'registerAccountUnusable',
    'cannotSell', 'cannotQuote', 'cannotCollect', 'cannotSellOnCredit', 'creditTermFixed',
    'cannotDiscount', 'cannotTypePrice', 'rightsFromAnotherStore', 'documentTypesWithheld',
    'clientsNeedApproval', 'clockBehindBusinessDay',
  ];

  const spell = (key: string, replacements?: Record<string, string | number>): string =>
    replacements ? `${key}:${JSON.stringify(replacements)}` : key;

  const es = i18nSource.slice(i18nSource.indexOf('\n  es: {'), i18nSource.indexOf('\n  en: {'));
  const en = i18nSource.slice(i18nSource.indexOf('\n  en: {'));

  it('asks for a missing line and a cost line named after the finding', () => {
    expect(readinessMessage({ code: 'cannotCollect', severity: 'narrowing', missing: 'invoices:add_payment' }, spell))
      .toEqual({ missing: 'readinessCannotCollectMissing', cost: 'readinessCannotCollectCost' });
  });

  it('hands the detail through as the replacements both lines may use', () => {
    expect(readinessMessage({ code: 'creditTermFixed', severity: 'narrowing', missing: null, detail: { days: 30 } }, spell))
      .toEqual({
        missing: 'readinessCreditTermFixedMissing:{"days":30}',
        cost: 'readinessCreditTermFixedCost:{"days":30}',
      });
  });

  /**
   * A key present in one locale only renders as the raw key in the other, which a cashier
   * reads as a crash. The file is checked rather than the module so the assertion does not
   * need a browser, and so a key added to the wrong block — the `es` block comes first, and
   * one phase shipped a pair swapped — is caught here rather than on the screen.
   */
  it('carries both lines of every finding in the es and the en block', () => {
    for (const code of ALL) {
      const base = `readiness${code.charAt(0).toUpperCase()}${code.slice(1)}`;
      for (const key of [`${base}Missing:`, `${base}Cost:`]) {
        expect(es, `${key} in es`).toContain(key);
        expect(en, `${key} in en`).toContain(key);
      }
    }
  });

  it('carries the panel labels in both blocks too', () => {
    for (const key of ['readinessTitle:', 'readinessBlockingTitle:', 'readinessNarrowingTitle:', 'readinessNone:', 'readinessUnknown:', 'readinessMissingLabel:', 'readinessOpenDetails:']) {
      expect(es, `${key} in es`).toContain(key);
      expect(en, `${key} in en`).toContain(key);
    }
  });
});
