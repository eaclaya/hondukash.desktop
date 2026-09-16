export interface PaymentAccount {
  id: string;
  label: string;
}

export interface PaymentMethod {
  value: string;
  label: string;
  account_ids: string[];
}

export interface PaymentConfiguration {
  methods: PaymentMethod[];
  accounts: PaymentAccount[];
  cash_method?: string;
}

export type PaymentBindings = Record<string, string | null>;

export function paymentConfigurationNeedsUpdate(value: unknown): boolean {
  const config = value as Partial<PaymentConfiguration> | null;
  return Array.isArray(config?.methods) && config.methods.some(method =>
    typeof method?.value === 'string' && !Array.isArray(method.account_ids));
}

export function readPaymentConfiguration(value: unknown): PaymentConfiguration {
  const config = value as Partial<PaymentConfiguration> | null;
  const accounts = Array.isArray(config?.accounts)
    ? config.accounts.filter(a => typeof a?.id === 'string' && typeof a.label === 'string')
    : [];
  const methods = Array.isArray(config?.methods)
    ? config.methods.filter(m => typeof m?.value === 'string' && typeof m.label === 'string'
      && Array.isArray(m.account_ids) && m.account_ids.every(id => typeof id === 'string'))
    : [];
  return { methods, accounts, ...(typeof config?.cash_method === 'string' ? { cash_method: config.cash_method } : {}) };
}

export function accountsForMethod(config: PaymentConfiguration, method: PaymentMethod): PaymentAccount[] {
  return config.accounts.filter(account => method.account_ids.includes(account.id));
}

export function availablePaymentMethods(config: PaymentConfiguration, bindings?: PaymentBindings): PaymentMethod[] {
  return config.methods.filter(method => accountsForMethod(config, method).some(account =>
    bindings === undefined || account.id === bindings[method.value]));
}

export function validPaymentBindings(config: PaymentConfiguration, bindings: PaymentBindings): PaymentBindings {
  return Object.fromEntries(config.methods.map(method => [
    method.value,
    accountsForMethod(config, method).some(account => account.id === bindings[method.value])
      ? bindings[method.value] : null,
  ]));
}

export function hasPaymentBinding(config: PaymentConfiguration, bindings: PaymentBindings): boolean {
  return Object.values(validPaymentBindings(config, bindings)).some(Boolean);
}

/** Converts only the identifiers stored by older desktop versions. New methods pass through unchanged. */
export function canonicalPaymentMethod(method: string): string {
  const legacy: Record<string, string> = { CASH: 'cash', CARD: 'credit_card', TRANSFER: 'bank_transfer' };
  return legacy[method] ?? method;
}

export function cashPaymentConfiguration(config: PaymentConfiguration): PaymentConfiguration {
  return { ...config, methods: config.methods.filter(method => method.value === config.cash_method) };
}

export function hasCashBinding(config: PaymentConfiguration, bindings: PaymentBindings): boolean {
  return hasPaymentBinding(cashPaymentConfiguration(config), bindings);
}
