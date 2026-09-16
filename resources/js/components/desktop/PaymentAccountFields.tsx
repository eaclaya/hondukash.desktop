import { accountsForMethod, availablePaymentMethods, type PaymentBindings, type PaymentConfiguration } from '../../lib/payments';
import { t } from '../../lib/i18n';

export function PaymentAccountFields({ config, bindings, onChange, unavailableMessage }: {
  config: PaymentConfiguration;
  unavailableMessage?: string;
  bindings: PaymentBindings;
  onChange: (bindings: PaymentBindings) => void;
}) {
  const methods = availablePaymentMethods(config);
  if (methods.length === 0) {
    return <p role="alert" className="text-sm text-amber-600">{unavailableMessage || t('paymentConfigurationUnavailable')}</p>;
  }
  return <>
    <p className="text-xs text-zinc-500">{t('paymentAccountSetupHint')}</p>
    {methods.map(method => (
      <div key={method.value} className="flex flex-col gap-2">
        <label htmlFor={`payment-account-${method.value}`} className="text-xs font-semibold text-zinc-500">{method.label}</label>
        <select
          id={`payment-account-${method.value}`}
          value={bindings[method.value] || ''}
          onChange={event => onChange({ ...bindings, [method.value]: event.target.value || null })}
          className="w-full px-3 py-2 bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg text-zinc-800 dark:text-zinc-300 text-xs"
        >
          <option value="">{t('paymentMethodDisabled')}</option>
          {accountsForMethod(config, method).map(account => (
            <option key={account.id} value={account.id}>{account.label}</option>
          ))}
        </select>
      </div>
    ))}
  </>;
}
