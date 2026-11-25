import { AlertCircle, Info } from 'lucide-react';
import { t } from '../../lib/i18n';
import { readinessMessage, type ReadinessFinding } from '../../lib/readiness';

/**
 * What this terminal cannot do, in the cashier's language, before they reach for it.
 *
 * One component for the login screen and the till so the two cannot word the same limit
 * differently. It renders and nothing else: no finding here refuses anything, because the
 * gate each one was read from is still the thing that refuses.
 */
export function ReadinessPanel({ blocking, narrowing, known, compact }: {
  blocking: ReadinessFinding[];
  narrowing: ReadinessFinding[];
  known: boolean;
  /** Drops the heading, for a panel that already sits under one. */
  compact?: boolean;
}) {
  if (!known) {
    return (
      <p className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-normal">{t('readinessUnknown')}</p>
    );
  }

  if (blocking.length === 0 && narrowing.length === 0) {
    return (
      <p className="text-[11px] text-emerald-600 dark:text-emerald-400 font-semibold leading-normal">{t('readinessNone')}</p>
    );
  }

  const group = (findings: ReadinessFinding[], label: string, blockingGroup: boolean) => {
    if (findings.length === 0) return null;

    const tone = blockingGroup
      ? 'border-red-200 dark:border-red-900/40 bg-red-50 dark:bg-red-950/20 text-red-700 dark:text-red-300'
      : 'border-amber-200 dark:border-amber-900/40 bg-amber-50 dark:bg-amber-950/20 text-amber-800 dark:text-amber-300';

    return (
      <div className={`flex flex-col gap-2 rounded-xl border px-3 py-2.5 ${tone}`}>
        <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider">
          {blockingGroup ? <AlertCircle className="w-3.5 h-3.5" /> : <Info className="w-3.5 h-3.5" />}
          <span>{label}</span>
        </div>
        <ul className="flex flex-col gap-2">
          {findings.map(entry => {
            const message = readinessMessage(entry, t);

            return (
              <li key={entry.code} className="flex flex-col gap-0.5">
                <span className="text-[11px] font-bold leading-snug">
                  {t('readinessMissingLabel')}: {message.missing}
                  {entry.missing && <span className="font-mono font-normal opacity-70"> ({entry.missing})</span>}
                </span>
                <span className="text-[11px] font-medium leading-normal opacity-90">{message.cost}</span>
              </li>
            );
          })}
        </ul>
      </div>
    );
  };

  return (
    <div role="status" className="flex flex-col gap-2">
      {!compact && (
        <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
          {t('readinessTitle')}
        </span>
      )}
      {group(blocking, t('readinessBlockingTitle'), true)}
      {group(narrowing, t('readinessNarrowingTitle'), false)}
    </div>
  );
}
