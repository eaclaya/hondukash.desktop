import React, { useCallback, useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { ArrowRight, Loader2, Lock } from 'lucide-react';
import { db } from '../../lib/db';
import { t } from '../../lib/i18n';
import type { PaymentConfiguration } from '../../lib/payments';
import {
  canClearAnotherCashiersRegister, fetchRegisterStatus, heldByAnotherCashier, holdRegister, newClientUuid,
  openRegister, registerCashAccount, type HeldRegister, type RegisterSession, type RegisterStatus,
} from '../../lib/register';

/**
 * Puts the signed-in user behind a register before the till opens: resume their own, open one
 * with a counted float, or, when they owe none, take cash into an open register of the store.
 */
export function RegisterSetup({ storeId, user, paymentConfig, onReady, onBusyChange }: {
  storeId: string;
  user: { id: string; name?: string | null; permissions?: string[] };
  paymentConfig: PaymentConfiguration;
  onReady: () => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [status, setStatus] = useState<RegisterStatus | null>(null);
  const [held, setHeld] = useState<HeldRegister | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drawerId, setDrawerId] = useState('');
  const [openingAmount, setOpeningAmount] = useState('');
  const [sharedId, setSharedId] = useState('');
  const openAttemptKey = useRef<string>(newClientUuid());

  useEffect(() => {
    onBusyChange?.(loading || submitting);
    return () => onBusyChange?.(false);
  }, [loading, submitting, onBusyChange]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const heldRecord = (await db.syncState.get('cashSession'))?.value ?? null;
      setHeld(heldRecord);
      if (heldByAnotherCashier(heldRecord, user.id)) return;

      const next = await fetchRegisterStatus(storeId);
      setStatus(next);
      setDrawerId(next.openable_drawers[0]?.id ?? '');
      setSharedId(next.store_sessions[0]?.id ?? '');
    } catch (err) {
      setError(axios.isAxiosError(err) && !err.response ? t('registerNeedsConnection') : t('registerStatusFailed'));
    } finally {
      setLoading(false);
    }
  }, [storeId, user.id]);

  useEffect(() => { load(); }, [load]);

  const keep = async (session: RegisterSession) => {
    if (!registerCashAccount(paymentConfig, session)) {
      setError(t('registerAccountUnavailable'));
      return;
    }
    await db.syncState.put({ key: 'cashSession', value: holdRegister(session, user) });
    await db.syncState.delete('registerWaiver');
    onReady();
  };

  const handleOpen = async (event: React.FormEvent) => {
    event.preventDefault();
    const amount = Number(openingAmount);
    if (!drawerId || !status?.openable_drawers.find(drawer => drawer.id === drawerId)?.deposit_account_id || openingAmount.trim() === '' || !Number.isFinite(amount) || amount < 0) return;

    setSubmitting(true);
    setError(null);
    try {
      const session = await openRegister({ storeId, drawerId, openingAmount: amount, clientUuid: openAttemptKey.current });
      await keep(session);
    } catch (err) {
      const message = axios.isAxiosError(err) ? Object.values(err.response?.data?.errors ?? {}).flat()[0] : null;
      if (axios.isAxiosError(err) && err.response) openAttemptKey.current = newClientUuid();
      const serverMessage = axios.isAxiosError(err) ? err.response?.data?.message : null;
      const httpStatus = axios.isAxiosError(err) ? err.response?.status : undefined;
      setError(httpStatus === 403 ? t('registerOpenForbidden')
        : httpStatus === 401 ? t('registerLoginExpired')
        : typeof message === 'string' && message.trim() ? message
        : typeof serverMessage === 'string' && serverMessage.trim() ? serverMessage
        : axios.isAxiosError(err) && !err.response ? t('registerNeedsConnection') : t('cashSessionUnavailable'));
    } finally {
      setSubmitting(false);
    }
  };

  const sellWithoutRegister = async (session: RegisterSession | null) => {
    if (session && !registerCashAccount(paymentConfig, session)) {
      setError(t('registerAccountUnavailable'));
      return;
    }
    await db.syncState.put({ key: 'registerWaiver', value: { user_id: user.id, store_id: storeId, session } });
    onReady();
  };

  const selectedDrawer = status?.openable_drawers.find(drawer => drawer.id === drawerId);
  const missingDepositAccount = Boolean(selectedDrawer && !selectedDrawer.deposit_account_id);

  /**
   * Whether this user may open a drawer themselves.
   *
   * `openable_drawers` lists what the store has, not what the caller is allowed
   * to do with it, so a seller without the permission was shown the float form
   * and a live Open button whose only outcome was a 403. A server that sends no
   * permissions at all keeps the old behaviour rather than locking every
   * cashier out of their own register.
   */
  const canOpenRegister = Array.isArray(user.permissions)
    ? user.permissions.includes('cash_management:open_session')
    : true;

  const sharedSession = status?.store_sessions.find(open => open.id === sharedId) ?? null;
  const sharedSessionUnusable = Boolean(sharedSession && !registerCashAccount(paymentConfig, sharedSession));
  const sharedLabel = (session: RegisterSession) => t('registerSharedOption', {
    register: session.drawer?.name || session.session_number || '—',
    cashier: session.cashier_name || '—',
  });

  const clearLock = async () => {
    if (!window.confirm(t('registerClearLockConfirm', { name: held?.user_name || '—' }))) return;
    await db.syncState.delete('cashSession');
    await load();
  };

  if (loading) {
    return <div className="flex items-center gap-2 text-xs text-zinc-500"><Loader2 className="w-4 h-4 animate-spin" /> {t('registerChecking')}</div>;
  }

  if (held && heldByAnotherCashier(held, user.id)) {
    return (
      <div role="alert" className="flex flex-col gap-3 rounded-xl border border-amber-300 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/30 p-4 text-xs text-amber-800 dark:text-amber-300">
        <div className="flex items-center gap-2 font-bold"><Lock className="w-4 h-4" /> {t('registerHeldTitle')}</div>
        <p>{t('registerHeldDescription', { name: held.user_name || '—', register: held.drawer?.name || held.session_number || '—' })}</p>
        {canClearAnotherCashiersRegister(user) && (
          <button type="button" onClick={clearLock} className="self-start font-bold text-amber-900 dark:text-amber-200 underline">
            {t('registerClearLock')}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {error && <p role="alert" className="text-xs text-red-600 dark:text-red-400">{error}</p>}

      {(!status || error) && (
        <button type="button" onClick={load} className="self-start text-sm font-semibold text-indigo-600">{t('paymentConfigurationRetry')}</button>
      )}

      {status && !status.enabled && (
        <p role="alert" className="text-xs text-amber-600">{t('registerConfigChanged')}</p>
      )}

      {status?.enabled && status.own_session && (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-zinc-600 dark:text-zinc-300">
            {t('registerResumeDescription', {
              register: status.own_session.drawer?.name || status.own_session.session_number || '—',
              openedAt: status.own_session.opened_at ? new Date(status.own_session.opened_at).toLocaleString() : '—',
            })}
          </p>
          <button
            type="button"
            onClick={() => status.own_session && keep(status.own_session)}
            className="w-full bg-zinc-950 hover:bg-zinc-900 text-white dark:bg-white dark:text-zinc-950 font-semibold py-3 px-4 rounded-xl text-sm flex items-center justify-center gap-2 transition cursor-pointer"
          >
            {t('registerResume')} <ArrowRight className="w-4 h-4" />
          </button>
        </div>
      )}

      {status?.enabled && !status.own_session && status.openable_drawers.length > 0 && !canOpenRegister && (
        <p role="alert" className="text-xs text-amber-600">{t('registerOpenNotAllowed')}</p>
      )}

      {status?.enabled && !status.own_session && status.openable_drawers.length > 0 && canOpenRegister && (
        <form onSubmit={handleOpen} className="flex flex-col gap-3">
          <label className="flex flex-col gap-2 text-[10px] text-zinc-500 font-semibold uppercase tracking-wider">
            {t('registerDrawerLabel')}
            <select
              required
              value={drawerId}
              onChange={event => setDrawerId(event.target.value)}
              className="w-full px-3 py-2 bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg text-zinc-800 dark:text-zinc-300 text-xs normal-case"
            >
              {status.openable_drawers.map(drawer => (
                <option key={drawer.id} value={drawer.id}>{drawer.name || drawer.identifier || drawer.id}</option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-2 text-[10px] text-zinc-500 font-semibold uppercase tracking-wider">
            {t('registerOpeningAmountLabel')}
            <input
              required
              type="number"
              min="0"
              step="0.01"
              inputMode="decimal"
              value={openingAmount}
              onChange={event => setOpeningAmount(event.target.value)}
              className="w-full px-3 py-2 bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg text-zinc-800 dark:text-zinc-300 text-sm"
              placeholder="0.00"
            />
            <span className="normal-case tracking-normal font-normal text-zinc-500">{t('registerOpeningAmountHint')}</span>
          </label>
          {missingDepositAccount && <p role="alert" className="text-xs text-amber-700 dark:text-amber-400">{t('registerDrawerNeedsAccount')}</p>}
          <button
            type="submit"
            disabled={submitting || !drawerId || missingDepositAccount || openingAmount.trim() === ''}
            className="w-full bg-zinc-950 hover:bg-zinc-900 text-white dark:bg-white dark:text-zinc-950 disabled:opacity-50 font-semibold py-3 px-4 rounded-xl text-sm flex items-center justify-center gap-2 transition cursor-pointer"
          >
            {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <>{t('registerOpen')} <ArrowRight className="w-4 h-4" /></>}
          </button>
        </form>
      )}

      {status?.enabled && !status.own_session && status.openable_drawers.length === 0 && status.on_duty && (
        <p role="alert" className="text-xs text-amber-600">{t('registerNoneAvailable')}</p>
      )}

      {status?.enabled && !status.own_session && !status.on_duty && (
        <div className="flex flex-col gap-3">
          {status.store_sessions.length > 0 ? (
            <>
              <p className="text-xs text-zinc-600 dark:text-zinc-300">{t('registerSharedDescription')}</p>
              <label className="flex flex-col gap-2 text-[10px] text-zinc-500 font-semibold uppercase tracking-wider">
                {t('registerSharedLabel')}
                <select
                  required
                  value={sharedId}
                  onChange={event => setSharedId(event.target.value)}
                  className="w-full px-3 py-2 bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg text-zinc-800 dark:text-zinc-300 text-xs normal-case"
                >
                  {status.store_sessions.map(open => <option key={open.id} value={open.id}>{sharedLabel(open)}</option>)}
                </select>
              </label>
              {sharedSessionUnusable && (
                <p role="alert" className="text-xs text-amber-700 dark:text-amber-400">{t('registerAccountUnavailable')}</p>
              )}
              <button
                type="button"
                disabled={!sharedSession || sharedSessionUnusable}
                onClick={() => sellWithoutRegister(sharedSession)}
                className="w-full bg-zinc-950 hover:bg-zinc-900 text-white dark:bg-white dark:text-zinc-950 disabled:opacity-50 font-semibold py-3 px-4 rounded-xl text-sm flex items-center justify-center gap-2 transition cursor-pointer"
              >
                {t('registerSharedContinue')} <ArrowRight className="w-4 h-4" />
              </button>
            </>
          ) : (
            <p className="text-xs text-amber-600">{t('registerSharedNone')}</p>
          )}

          <div className="flex flex-col gap-1">
            <button type="button" onClick={() => sellWithoutRegister(null)} className="self-start text-xs font-semibold text-zinc-600 dark:text-zinc-400 hover:underline">
              {t('registerSellWithout')}
            </button>
            <span className="text-[11px] text-zinc-500 dark:text-zinc-400">{t('registerSellWithoutHint')}</span>
          </div>
        </div>
      )}
    </div>
  );
}
