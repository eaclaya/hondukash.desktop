import api from './axios';
import { cents } from './money';

/** A cash sale written without payment that a cashier can collect at this till. */
export interface PendingCollection {
  id: string;
  invoice_number: string;
  client_name: string | null;
  total: number;
  balance: number;
  issue_date: string | null;
}

export interface CollectionResult {
  paymentId: string;
  changeGiven: number;
  balance: number;
  invoiceNumber: string | null;
  replayed: boolean;
}

export function readPendingCollections(value: any): PendingCollection[] {
  if (!Array.isArray(value?.invoices)) return [];
  return value.invoices
    .filter((row: any) => typeof row?.id === 'string' && typeof row.invoice_number === 'string' && Number(row.balance) > 0)
    .map((row: any) => ({
      id: row.id,
      invoice_number: row.invoice_number,
      client_name: typeof row.client_name === 'string' ? row.client_name : null,
      total: Number(row.total ?? 0),
      balance: Number(row.balance),
      issue_date: typeof row.issue_date === 'string' ? row.issue_date : null,
    }));
}

export async function fetchPendingCollections(storeId: string, search: string): Promise<PendingCollection[]> {
  const response = await api.get('/api/v1/sync/pending-collections', {
    params: { store_id: storeId, ...(search.trim() ? { search: search.trim() } : {}) },
  });
  return readPendingCollections(response.data);
}

/**
 * Change owed for a cash tender. Null when what was handed over does not cover the
 * amount; an empty tender means the exact amount was handed over.
 */
export function changeFor(amount: number, tendered: string): number | null {
  if (tendered.trim() === '') return 0;
  const value = Number(tendered);
  if (!Number.isFinite(value) || value + 0.001 < amount) return null;
  return cents(value - amount);
}

export async function collectPayment(input: {
  storeId: string;
  invoiceId: string;
  clientUuid: string;
  amount: number;
  method: string;
  accountId: string;
  cashTendered?: number | null;
  cashSessionId?: string | null;
}): Promise<CollectionResult> {
  const response = await api.post('/api/v1/sync/invoice-payments', {
    store_id: input.storeId,
    invoice_id: input.invoiceId,
    client_uuid: input.clientUuid,
    amount: input.amount,
    method: input.method,
    account_id: input.accountId,
    occurred_at: new Date().toISOString(),
    ...(input.cashTendered ? { cash_tendered: input.cashTendered } : {}),
    ...(input.cashSessionId ? { cash_session_id: input.cashSessionId } : {}),
  });

  const data = response.data;
  if (typeof data?.payment?.id !== 'string') throw new Error('Collection unavailable');

  return {
    paymentId: data.payment.id,
    changeGiven: Number(data.payment.change_given ?? 0),
    balance: Number(data.invoice?.balance ?? 0),
    invoiceNumber: typeof data.invoice?.invoice_number === 'string' ? data.invoice.invoice_number : null,
    replayed: data.replayed === true,
  };
}
