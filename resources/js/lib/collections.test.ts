import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('./axios', () => ({ default: { get: vi.fn(), post: vi.fn() } }));
import api from './axios';
import { changeFor, collectPayment, readPendingCollections } from './collections';

beforeEach(() => vi.clearAllMocks());

describe('pending collections', () => {
  it('keeps only rows the till can still collect', () => {
    const rows = readPendingCollections({
      invoices: [
        { id: 'a', invoice_number: '001', client_name: 'Ana', total: 100, balance: 100 },
        { id: 'b', invoice_number: '002', total: 100, balance: 0 },
        { invoice_number: '003', balance: 10 },
      ],
    });
    expect(rows.map(row => row.id)).toEqual(['a']);
    expect(readPendingCollections(null)).toEqual([]);
  });
});

describe('change for a cash tender', () => {
  it('treats an empty tender as the exact amount', () => {
    expect(changeFor(118, '')).toBe(0);
  });

  it('returns the change, or null when the tender does not cover the amount', () => {
    expect(changeFor(118, '200')).toBe(82);
    expect(changeFor(118, '100')).toBeNull();
    expect(changeFor(118, 'abc')).toBeNull();
  });
});

describe('collecting', () => {
  it('names the register and a retry key, and reads back the server answer', async () => {
    vi.mocked(api.post).mockResolvedValue({ data: { payment: { id: 'p1', change_given: 50 }, invoice: { balance: 0, invoice_number: '001' }, replayed: false } });

    const result = await collectPayment({
      storeId: 's', invoiceId: 'i', clientUuid: 'k', amount: 100, method: 'cash', accountId: 'till', cashTendered: 150, cashSessionId: 'reg',
    });

    expect(result).toEqual({ paymentId: 'p1', changeGiven: 50, balance: 0, invoiceNumber: '001', replayed: false });
    expect(vi.mocked(api.post).mock.calls[0][1]).toMatchObject({
      store_id: 's', invoice_id: 'i', client_uuid: 'k', amount: 100, method: 'cash', account_id: 'till', cash_tendered: 150, cash_session_id: 'reg',
    });
  });

  it('refuses an answer without a payment', async () => {
    vi.mocked(api.post).mockResolvedValue({ data: {} });
    await expect(collectPayment({ storeId: 's', invoiceId: 'i', clientUuid: 'k', amount: 1, method: 'cash', accountId: 'till' })).rejects.toThrow();
  });
});
