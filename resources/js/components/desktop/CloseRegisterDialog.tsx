import React, { useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { Loader2, Lock, Printer, X } from 'lucide-react';
import { db } from '../../lib/db';
import { getLanguage, t } from '../../lib/i18n';
import { buildRegisterCloseText } from '../../lib/receipt';
import { closeRegister, type HeldRegister, type RegisterSession } from '../../lib/register';

/**
 * Counts the cashier's register blind and closes it.
 *
 * Every sale has to reach the server first, or the count is judged against an expected
 * figure missing the sales still queued here; the expected cash appears only after the count.
 */
export function CloseRegisterDialog({ held, storeName, cartHasItems, isOnline, pushQueue, print, onClose, onClosed }: {
  held: HeldRegister;
  storeName: string | null;
  cartHasItems: boolean;
  isOnline: boolean;
  pushQueue: () => Promise<unknown>;
  print: (text: string) => Promise<void>;
  onClose: () => void;
  onClosed: () => void;
}) {
  const [unsynced, setUnsynced] = useState<number | null>(null);
  const [counted, setCounted] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RegisterSession | null>(null);

  const pushQueueOnce = useRef(pushQueue);

  useEffect(() => {
    (async () => {
      if (isOnline) await pushQueueOnce.current().catch(() => undefined);
      setUnsynced(await db.pendingInvoices.where('is_synced').equals(0).count());
    })();
  }, [isOnline]);

  const statusLabel = (session: RegisterSession) =>
    session.status === 'closed' ? t('registerStatusClosed') : t('registerStatusPendingReconciliation');

  const report = (session: RegisterSession) => buildRegisterCloseText({
    storeName,
    registerName: held.drawer?.name || held.drawer?.identifier,
    sessionNumber: session.session_number,
    cashierName: held.user_name,
    openedAt: session.opened_at,
    closedAt: session.closed_at,
    openingAmount: session.opening_amount,
    countedAmount: session.closing_amount,
    expectedAmount: session.expected_amount,
    variance: session.variance,
    statusLabel: statusLabel(session),
    locale: getLanguage() === 'es' ? 'es-HN' : 'en-US',
  }, {
    title: t('registerCloseReportTitle'),
    store: t('receiptStore'),
    register: t('registerDrawerLabel'),
    session: t('registerSessionLabel'),
    cashier: t('receiptCashier'),
    openedAt: t('registerOpenedAt'),
    closedAt: t('registerClosedAt'),
    openingAmount: t('registerOpeningAmountLabel'),
    countedAmount: t('registerCountedLabel'),
    expectedAmount: t('registerExpectedLabel'),
    variance: t('registerVarianceLabel'),
    status: t('registerStatusLabel'),
    signature: t('registerSignature'),
  });

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const amount = Number(counted);
    if (counted.trim() === '' || !Number.isFinite(amount) || amount < 0) return;
    if (!window.confirm(t('registerCloseConfirm', { amount: amount.toFixed(2) }))) return;

    setSubmitting(true);
    setError(null);
    try {
      const session = await closeRegister(held.id, amount, notes.trim() || undefined);
      setResult(session);
      await db.syncState.delete('cashSession');
      await print(report(session)).catch(() => undefined);
    } catch (err) {
      const message = axios.isAxiosError(err) ? Object.values(err.response?.data?.errors ?? {}).flat()[0] : null;
      setError(typeof message === 'string' ? message : t('registerCloseFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  const blocked = cartHasItems ? t('registerCloseBlockedByCart')
    : !isOnline ? t('registerNeedsConnection')
      : unsynced && unsynced > 0 ? t('registerCloseBlockedByQueue', { count: unsynced })
        : null;

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-6 bg-black/75 backdrop-blur-sm">
      <div role="dialog" aria-modal="true" aria-labelledby="close-register-title" className="w-full max-w-md glass-panel rounded-3xl p-6 shadow-2xl border border-zinc-200 dark:border-zinc-800 flex flex-col gap-4 text-left">
        <div className="flex items-center justify-between">
          <h3 id="close-register-title" className="text-base font-bold text-zinc-900 dark:text-white flex items-center gap-2">
            <Lock className="w-4 h-4" /> {t('registerCloseTitle', { register: held.drawer?.name || held.session_number || '—' })}
          </h3>
          {!result && (
            <button type="button" onClick={onClose} aria-label={t('closeDialog')} className="p-1.5 rounded-lg text-zinc-500 hover:text-zinc-900 dark:hover:text-white">
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {result ? (
          <div className="flex flex-col gap-3 text-xs">
            <dl className="grid grid-cols-2 gap-y-1.5">
              <dt className="text-zinc-500">{t('registerOpeningAmountLabel')}</dt><dd className="text-right font-mono">{result.opening_amount.toFixed(2)}</dd>
              <dt className="text-zinc-500">{t('registerCountedLabel')}</dt><dd className="text-right font-mono">{(result.closing_amount ?? 0).toFixed(2)}</dd>
              <dt className="text-zinc-500">{t('registerExpectedLabel')}</dt><dd className="text-right font-mono">{(result.expected_amount ?? 0).toFixed(2)}</dd>
              <dt className="font-bold">{t('registerVarianceLabel')}</dt>
              <dd className={`text-right font-mono font-bold ${(result.variance ?? 0) < 0 ? 'text-red-600' : (result.variance ?? 0) > 0 ? 'text-amber-600' : 'text-emerald-600'}`}>{(result.variance ?? 0).toFixed(2)}</dd>
            </dl>
            <p className="text-zinc-600 dark:text-zinc-300">{statusLabel(result)}</p>
            <div className="flex gap-2">
              <button type="button" onClick={() => print(report(result)).catch(() => undefined)} className="flex-1 py-2.5 border border-zinc-300 dark:border-zinc-700 rounded-xl font-semibold flex items-center justify-center gap-1.5">
                <Printer className="w-3.5 h-3.5" /> {t('registerReprintReport')}
              </button>
              <button type="button" onClick={onClosed} className="flex-1 py-2.5 bg-zinc-950 text-white dark:bg-white dark:text-zinc-950 rounded-xl font-bold">
                {t('registerCloseDone')}
              </button>
            </div>
          </div>
        ) : unsynced === null ? (
          <div className="flex items-center gap-2 text-xs text-zinc-500"><Loader2 className="w-4 h-4 animate-spin" /> {t('registerCheckingQueue')}</div>
        ) : blocked ? (
          <p role="alert" className="text-xs text-amber-700 dark:text-amber-400">{blocked}</p>
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col gap-3">
            <p className="text-xs text-zinc-500">{t('registerBlindCountHint')}</p>
            <label className="flex flex-col gap-1.5 text-[10px] font-bold uppercase tracking-wider text-zinc-500">
              {t('registerCountedLabel')}
              <input
                autoFocus
                required
                type="number"
                min="0"
                step="0.01"
                inputMode="decimal"
                value={counted}
                onChange={event => setCounted(event.target.value)}
                className="w-full px-3 py-2 bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg text-sm normal-case"
                placeholder="0.00"
              />
            </label>
            <label className="flex flex-col gap-1.5 text-[10px] font-bold uppercase tracking-wider text-zinc-500">
              {t('registerNotesLabel')}
              <textarea
                value={notes}
                maxLength={500}
                onChange={event => setNotes(event.target.value)}
                className="w-full px-3 py-2 bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg text-xs normal-case"
              />
            </label>
            {error && <p role="alert" className="text-xs text-red-600 dark:text-red-400">{error}</p>}
            <div className="flex gap-2">
              <button type="button" onClick={onClose} className="flex-1 py-2.5 border border-zinc-300 dark:border-zinc-700 rounded-xl text-xs font-semibold">{t('cancelButtonText')}</button>
              <button type="submit" disabled={submitting || counted.trim() === ''} className="flex-1 py-2.5 bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-1.5">
                {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : t('registerCloseSubmit')}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
