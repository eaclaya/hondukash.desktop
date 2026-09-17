import { describe, expect, it } from 'vitest';
import { paymentConfigurationNeedsUpdate, availablePaymentMethods, accountsForMethod, canonicalPaymentMethod, hasPaymentBinding, readPaymentConfiguration, validPaymentBindings } from './payments';

const config = readPaymentConfiguration({
  methods: [
    { value: 'new_api_method', label: 'New API method', account_ids: ['bank'] },
    { value: 'cash', label: 'Efectivo', account_ids: ['drawer'] },
  ],
  accounts: [{ id: 'bank', label: '1121 BAC ERICK' }, { id: 'drawer', label: '1110 Caja' }],
});

describe('API payment configuration', () => {
  it('offers new server methods and labels without a client allowlist', () => {
    expect(config.methods[0].value).toBe('new_api_method');
    expect(accountsForMethod(config, config.methods[0])).toEqual([{ id: 'bank', label: '1121 BAC ERICK' }]);
    expect(canonicalPaymentMethod('new_api_method')).toBe('new_api_method');
    expect(hasPaymentBinding(config, { new_api_method: 'bank' })).toBe(true);
  });

  it('rejects removed methods, missing accounts, and accounts ineligible for the method', () => {
    expect(validPaymentBindings(config, { new_api_method: 'drawer', cash: 'deleted', credit_card: 'bank' }))
      .toEqual({ new_api_method: null, cash: null });
    expect(hasPaymentBinding(config, { cash: 'bank' })).toBe(false);
  });

  it('does not invent methods or eligibility when configuration is absent or outdated', () => {
    expect(readPaymentConfiguration(undefined)).toEqual({ methods: [], accounts: [] });
    const old = readPaymentConfiguration({ methods: [{ value: 'cash', label: 'Cash' }], accounts: config.accounts });
    expect(old.methods).toEqual([]);
    expect(hasPaymentBinding(old, { cash: 'drawer' })).toBe(false);
  });

  it('preserves configured bindings while leaving additional methods disabled', () => {
    expect(validPaymentBindings(config, { cash: 'drawer' })).toEqual({ cash: 'drawer', new_api_method: null });
  });

  it('migrates pending legacy method identifiers without defaulting unknown methods to cash', () => {
    expect(canonicalPaymentMethod('CASH')).toBe('cash');
    expect(canonicalPaymentMethod('CARD')).toBe('credit_card');
    expect(canonicalPaymentMethod('TRANSFER')).toBe('bank_transfer');
    expect(canonicalPaymentMethod('check')).toBe('check');
    expect(canonicalPaymentMethod('')).toBe('');
  });
});


describe('payment method visibility', () => {
  const bankMethods = [
    { value: 'credit_card', label: 'Card', account_ids: ['bank'] },
    { value: 'bank_transfer', label: 'Transfer', account_ids: ['bank'] },
  ];

  it('hides card and transfer when their deposit account does not exist', () => {
    const cashOnly = {
      methods: [...config.methods.slice(1), ...bankMethods],
      accounts: config.accounts.filter(account => account.id === 'drawer'),
    };
    expect(availablePaymentMethods(cashOnly).map(method => method.value)).toEqual(['cash']);
    expect(availablePaymentMethods(cashOnly, {
      cash: 'drawer', credit_card: 'bank', bank_transfer: 'bank',
    }).map(method => method.value)).toEqual(['cash']);
  });

  it('hides methods with empty eligibility lists even when other accounts exist', () => {
    expect(availablePaymentMethods({
      ...config, methods: bankMethods.map(method => ({ ...method, account_ids: [] })),
    })).toEqual([]);
  });

  it('shows only methods whose terminal bindings match an eligible account at checkout', () => {
    const bankConfig = { ...config, methods: bankMethods };
    expect(availablePaymentMethods(bankConfig).map(method => method.value)).toEqual(['credit_card', 'bank_transfer']);
    expect(availablePaymentMethods(bankConfig, {
      credit_card: 'bank', bank_transfer: null,
    }).map(method => method.value)).toEqual(['credit_card']);
    expect(availablePaymentMethods(bankConfig, { credit_card: 'drawer' })).toEqual([]);
  });

  it('hides every method if all deposit accounts are removed', () => {
    expect(availablePaymentMethods({ ...config, accounts: [] })).toEqual([]);
    expect(availablePaymentMethods({ ...config, accounts: [] }, { cash: 'drawer' })).toEqual([]);
  });
});


describe('payment configuration compatibility', () => {
  it('identifies the deployed legacy response separately from empty account lists', () => {
    expect(paymentConfigurationNeedsUpdate({
      methods: [{ value: 'cash', label: 'Efectivo' }], accounts: config.accounts,
    })).toBe(true);
    expect(paymentConfigurationNeedsUpdate({
      methods: [{ value: 'cash', label: 'Efectivo', account_ids: [] }], accounts: [],
    })).toBe(false);
    expect(paymentConfigurationNeedsUpdate(undefined)).toBe(false);
    expect(paymentConfigurationNeedsUpdate(config)).toBe(false);
  });
});

describe('cash-only terminal setup', () => {
  it('requires the API-designated cash method and leaves other tenders available for checkout', async () => {
    const { hasCashBinding, cashPaymentConfiguration } = await import('./payments');
    const terminal = { ...config, cash_method: 'cash' };
    expect(hasCashBinding(terminal, { new_api_method: 'bank' })).toBe(false);
    expect(hasCashBinding(terminal, { cash: 'drawer' })).toBe(true);
    expect(cashPaymentConfiguration(terminal).methods.map(method => method.value)).toEqual(['cash']);
    expect(availablePaymentMethods(terminal).map(method => method.value)).toEqual(['new_api_method', 'cash']);
  });

  it('does not infer cash from a method name when server metadata is missing', async () => {
    const { hasCashBinding } = await import('./payments');
    expect(hasCashBinding(config, { cash: 'drawer' })).toBe(false);
    expect(hasCashBinding({ ...config, cash_method: 'new_api_method' }, { new_api_method: 'bank' })).toBe(true);
  });
});
