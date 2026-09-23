import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ clients: new Map<string, any>(), sync: new Map<string, any>(), invoices: new Map<string, any>(), quotes: new Map<string, any>() }));
vi.mock('./i18n', () => ({ t: (key: string) => key }));
vi.mock('./axios', () => ({ default: { post: vi.fn() } }));
vi.mock('./db', () => {
  const table = (data: Map<string, any>, key = 'id') => ({
    get: async (id: string) => data.get(id),
    put: async (row: any) => data.set(row[key], row),
    delete: async (id: string) => data.delete(id),
    update: async (id: string, changes: any) => data.set(id, { ...data.get(id), ...changes }),
    where: (field: string) => ({ equals: (value: any) => ({ modify: async (changes: any) => {
      for (const [id, row] of data) if (row[field] === value) {
        if (typeof changes === 'function') changes(row);
        else data.set(id, { ...row, ...changes });
      }
    } }) }),
  });
  return { db: { clients: table(state.clients), syncState: table(state.sync, 'key'), pendingInvoices: table(state.invoices), quotes: table(state.quotes), transaction: async (_mode: string, _tables: any, work: () => any) => work() } };
});
import api from './axios';
import { prepareDocumentClients, resolveClientId } from './client_sync';

beforeEach(() => {
  vi.clearAllMocks();
  for (const map of Object.values(state)) map.clear();
  state.clients.set('c-local-one', { id: 'c-local-one', name: 'Offline customer', identification_number: 'tax-id' });
});

describe('offline client dependencies', () => {
  it('uploads once for concurrent invoice and quote pushes and remaps all saved references', async () => {
    state.invoices.set('sale', { id: 'sale', client_id: 'c-local-one', sync_status: 'blocked', sync_error: 'Missing c-local-one' });
    state.quotes.set('quote', { id: 'quote', client_id: 'c-local-one' });
    state.sync.set('heldCarts', { key: 'heldCarts', value: [{ clientId: 'c-local-one' }] });
    vi.mocked(api.post).mockResolvedValue({ data: { id_mappings: { 'c-local-one': 'server-client' } } });
    expect(await Promise.all([resolveClientId('c-local-one', 'store'), resolveClientId('c-local-one', 'store')])).toEqual(['server-client', 'server-client']);
    expect(api.post).toHaveBeenCalledTimes(1);
    expect((vi.mocked(api.post).mock.calls[0][1] as any).changes.created[0]).toMatchObject({ client_uuid: 'c-local-one', tax_id: 'tax-id' });
    expect(state.invoices.get('sale')).toMatchObject({ client_id: 'server-client', sync_status: 'pending', sync_error: null });
    expect(state.quotes.get('quote').client_id).toBe('server-client');
    expect(state.sync.get('heldCarts').value[0].clientId).toBe('server-client');
    expect(state.clients.has('c-local-one')).toBe(false);
    expect(await resolveClientId('c-local-one', 'store')).toBe('server-client');
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('keeps an offline invoice pending without sending its unresolved client to the invoice API', async () => {
    vi.mocked(api.post).mockRejectedValue({ isAxiosError: true });
    const invoice = { id: 'sale', store_id: 'store', client_id: 'c-local-one' };
    state.invoices.set(invoice.id, invoice);
    const result = await prepareDocumentClients([invoice], 'invoices');
    expect(result.ready).toEqual([]);
    expect(state.invoices.get('sale')).toMatchObject({ client_id: 'c-local-one', sync_status: 'pending' });
    expect(state.clients.has('c-local-one')).toBe(true);
  });

  it('allows unrelated invoices through while preserving a rejected client and its invoice', async () => {
    vi.mocked(api.post).mockResolvedValue({ data: { id_mappings: {}, errors: [{ local_id: 'c-local-one', errors: { email: 'Invalid email' } }] } });
    const bad = { id: 'bad', store_id: 'store', client_id: 'c-local-one' };
    const good = { id: 'good', store_id: 'store', client_id: 'existing-client' };
    state.invoices.set(bad.id, bad);
    const result = await prepareDocumentClients([bad, good], 'invoices');
    expect(result.ready).toEqual([good]);
    expect(result.failures).toEqual(['Invalid email']);
    expect(state.invoices.get('bad').sync_status).toBe('blocked');
    expect(state.clients.has('c-local-one')).toBe(true);
  });

  it('never replaces a missing client with another customer', async () => {
    await expect(resolveClientId('c-local-missing', 'store')).rejects.toThrow();
    expect(api.post).not.toHaveBeenCalled();
    expect(await resolveClientId('c-1', 'store')).toBe('c-1');
  });
});
