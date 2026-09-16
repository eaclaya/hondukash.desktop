import React, { useCallback, useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { CreditCard, Loader2, RefreshCw, Search, Wallet } from 'lucide-react';
import { t } from '../../lib/i18n';
import { accountsForMethod, type PaymentConfiguration, type PaymentMethod } from '../../lib/payments';
import { changeFor, collectPayment, fetchPendingCollections, type PendingCollection } from '../../lib/collections';
import { newClientUuid } from '../../lib/register';

/**
 * Collects cash sales written without payment, such as a floor seller's "pay at the till"
 * sale. Online only: the server applies the register rules as it does on the web.
 */
export function CollectPendingPanel({ storeId, isOnline, paymentConfig, methods, cashAccountId, cashSessionId, onToast }: {
  storeId: string;
  isOnline: boolean;
  paymentConfig: PaymentConfiguration;
  methods: PaymentMethod[];
  cashAccountId: string | null;
  cashSessionId: string | null;
  onToast: (message: string, type: 'success' | 'error') => void;
}) {
  const [search, setSearch] = useState('');
  const [rows, setRows] = useState<PendingCollection[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<PendingCollection | null>(null);
  const [method, setMethod] = useState('');
  const [accountId, setAccountId] = useState('');
  const [amount, setAmount] = useState('');
  const [tendered, setTendered] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const attemptKey = useRef(newClientUuid());

  const load = useCallback(async () => {
    if (!isOnline) return;
    setLoading(true);
    setLoadError(null);
    try {
      setRows(await fetchPendingCollections(storeId, search));
    } catch {
      setLoadError(t('collectLoadFailed'));
    } finally {
      setLoading(false);
    }
  }, [isOnline, storeId, search]);

  useEffect(() => {
    const handle = setTimeout(load, 250);
    return () => clearTimeout(handle);
  }, [load]);

  const choose = (row: PendingCollection) => {
    setSelected(row);
    setAmount(row.balance.toFixed(2));
    setTendered('');
    setMethod(methods[0]?.value ?? '');
    setAccountId('');
    attemptKey.current = newClientUuid();
  };

  const isCash = method === paymentConfig.cash_method;
  const selectedMethod = methods.find(option => option.value === method);
  const resolvedAccount = isCash ? cashAccountId : accountId;
  const amountValue = Number(amount);
  const amountValid = Number.isFinite(amountValue) && amountValue > 0 && selected !== null && amountValue <= selected.balance + 0.001;
  const change = isCash && amountValid ? changeFor(amountValue, tendered) : 0;
  const canSubmit = isOnline && !submitting && amountValid && Boolean(selectedMethod) && Boolean(resolvedAccount) && change !== null;

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit || !selected || !resolvedAccount) return;

    setSubmitting(true);
    try {
      const result = await collectPayment({
        storeId,
        invoiceId: selected.id,
        clientUuid: attemptKey.current,
        amount: amountValue,
        method,
        accountId: resolvedAccount,
        cashTendered: isCash && tendered.trim() !== '' ? Number(tendered) : null,
        cashSessionId: isCash ? cashSessionId : null,
      });
      onToast(t('collectDone', { number: result.invoiceNumber || selected.invoice_number, change: result.changeGiven.toFixed(2) }), 'success');
      setSelected(null);
      await load();
    } catch (err) {
      const message = axios.isAxiosError(err) ? Object.values(err.response?.data?.errors ?? {}).flat()[0] ?? err.response?.data?.message : null;
      if (axios.isAxiosError(err) && err.response) attemptKey.current = newClientUuid();
      onToast(typeof message === 'string' ? message : t('collectFailed'), 'error');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex-1 flex overflow-hidden w-full h-full p-6 gap-6 text-left">
      <div className="flex-1 flex flex-col gap-4 overflow-hidden">
        <div className="flex items-center justify-between border-b border-zinc-200 dark:border-zinc-900 pb-4">
          <div>
            <h2 className="text-xl font-black text-zinc-900 dark:text-white tracking-tight flex items-center gap-2">
              <Wallet className="w-5 h-5" /> {t('collectTitle')}
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">{t('collectDescription')}</p>
          </div>
          <button type="button" onClick={load} disabled={!isOnline || loading} className="p-2 rounded-lg border border-zinc-200 dark:border-zinc-800 disabled:opacity-40" aria-label={t('collectRefresh')}>
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {!isOnline && <p role="alert" className="text-xs text-amber-600">{t('collectNeedsConnection')}</p>}
        {loadError && <p role="alert" className="text-xs text-red-600">{loadError}</p>}

        <label className="relative">
          <Search className="w-4 h-4 absolute left-3 top-2.5 text-zinc-400" />
          <input
            value={search}
            onChange={event => setSearch(event.target.value)}
            placeholder={t('collectSearchPlaceholder')}
            aria-label={t('collectSearchPlaceholder')}
            className="w-full pl-9 pr-3 py-2 bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl text-xs"
          />
        </label>

        <div className="flex-1 overflow-y-auto flex flex-col gap-2">
          {rows.length === 0 && !loading && isOnline && <p className="text-xs text-zinc-500">{t('collectEmpty')}</p>}
          {rows.map(row => (
            <button
              key={row.id}
              type="button"
              onClick={() => choose(row)}
              className={`w-full flex items-center justify-between rounded-xl border px-4 py-3 text-xs transition ${selected?.id === row.id
                ? 'border-zinc-950 dark:border-white bg-zinc-100 dark:bg-zinc-900'
                : 'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 hover:bg-zinc-50 dark:hover:bg-zinc-900'}`}
            >
              <span className="flex flex-col items-start">
                <span className="font-bold text-zinc-900 dark:text-white">{row.invoice_number}</span>
                <span className="text-zinc-500">{row.client_name || '—'}{row.issue_date ? ` · ${row.issue_date}` : ''}</span>
              </span>
              <span className="font-mono font-bold text-zinc-900 dark:text-white">{row.balance.toFixed(2)}</span>
            </button>
          ))}
        </div>
      </div>

      {selected && (
        <form onSubmit={handleSubmit} className="w-[320px] shrink-0 flex flex-col gap-3 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 p-4">
          <h3 className="text-sm font-bold text-zinc-900 dark:text-white">{t('collectInvoice', { number: selected.invoice_number })}</h3>
          <p className="text-xs text-zinc-500">{t('collectBalance', { amount: selected.balance.toFixed(2) })}</p>

          <div className="grid grid-cols-2 gap-2">
            {methods.map(option => (
              <button
                key={option.value}
                type="button"
                onClick={() => { setMethod(option.value); setAccountId(''); }}
                className={`py-2 rounded-xl text-xs font-bold flex flex-col items-center gap-1 border ${method === option.value
                  ? 'bg-zinc-950 text-white border-zinc-950 dark:bg-white dark:text-zinc-950'
                  : 'bg-white border-zinc-200 text-zinc-500 dark:bg-zinc-900 dark:border-zinc-800'}`}
              >
                <CreditCard className="w-3.5 h-3.5" /> {option.label}
              </button>
            ))}
            {methods.length === 0 && <p role="alert" className="col-span-2 text-xs text-amber-600">{t('paymentSelectionRequired')}</p>}
          </div>

          {selectedMethod && !isCash && (
            <label className="flex flex-col gap-1.5 text-xs text-zinc-500">
              {t('checkoutDepositAccount')}
              <select value={accountId} onChange={event => setAccountId(event.target.value)} className="w-full rounded-lg border border-zinc-300 bg-white p-2 dark:bg-zinc-900">
                <option value="">{t('selectDepositAccount')}</option>
                {accountsForMethod(paymentConfig, selectedMethod).map(account => <option key={account.id} value={account.id}>{account.label}</option>)}
              </select>
            </label>
          )}

          <label className="flex flex-col gap-1.5 text-xs text-zinc-500">
            {t('collectAmountLabel')}
            <input type="number" min="0.01" step="0.01" value={amount} onChange={event => setAmount(event.target.value)} className="w-full rounded-lg border border-zinc-300 bg-white p-2 text-sm dark:bg-zinc-900" />
          </label>

          {isCash && (
            <label className="flex flex-col gap-1.5 text-xs text-zinc-500">
              {t('cashTenderedLabel')}
              <input type="number" min="0" step="0.01" value={tendered} onChange={event => setTendered(event.target.value)} placeholder={amountValid ? amountValue.toFixed(2) : ''} className="w-full rounded-lg border border-zinc-300 bg-white p-2 text-sm dark:bg-zinc-900" />
              <span className={change === null ? 'text-red-600' : 'text-zinc-600 dark:text-zinc-300'}>
                {change === null ? t('cashTenderedShort') : t('cashChangeDue', { amount: (change ?? 0).toFixed(2) })}
              </span>
            </label>
          )}

          <button type="submit" disabled={!canSubmit} className="w-full bg-zinc-950 hover:bg-zinc-900 text-white dark:bg-white dark:text-zinc-950 disabled:opacity-40 font-bold py-3 rounded-xl text-sm flex items-center justify-center gap-2">
            {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : t('collectSubmit')}
          </button>
          <button type="button" onClick={() => setSelected(null)} className="text-xs text-zinc-500 hover:underline">{t('cancelButtonText')}</button>
        </form>
      )}
    </div>
  );
}
