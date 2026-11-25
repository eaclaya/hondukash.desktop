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
import { canModifyLocally, isDueForRetry } from './sync_retry';
import { clientAddress, prepareDocumentClients, resolveClientId } from './client_sync';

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

  /**
   * The failure was not counted at all, so `backoffFor(0)` left the sale due on every sweep and
   * it re-posted its client seconds apart — the re-posting RETRY_BACKOFF_MS exists to stop.
   */
  it('counts a failed client push, so the sale waits out a backoff before trying again', async () => {
    vi.mocked(api.post).mockRejectedValue({ isAxiosError: true });
    const invoice = { id: 'sale', store_id: 'store', client_id: 'c-local-one' };
    state.invoices.set(invoice.id, invoice);
    await prepareDocumentClients([invoice], 'invoices');
    const after = state.invoices.get('sale');
    expect(after.client_sync_attempts).toBe(1);
    expect(isDueForRetry(after, Date.parse(after.last_sync_attempt_at) + 1_000)).toBe(false);
    expect(isDueForRetry(after, Date.parse(after.last_sync_attempt_at) + 30_000)).toBe(true);
  });

  it('keeps counting across sweeps rather than resetting to one', async () => {
    vi.mocked(api.post).mockRejectedValue({ isAxiosError: true });
    const invoice = { id: 'sale', store_id: 'store', client_id: 'c-local-one', client_sync_attempts: 3 };
    state.invoices.set(invoice.id, invoice);
    await prepareDocumentClients([invoice], 'invoices');
    expect(state.invoices.get('sale').client_sync_attempts).toBe(4);
  });

  /**
   * Only the client was sent, so the server cannot be holding the sale and the cashier may
   * still correct it. Counting the failure against sync_attempts would have taken that away.
   */
  it('leaves the sale editable, because the sale itself never left the terminal', async () => {
    vi.mocked(api.post).mockRejectedValue({ isAxiosError: true });
    const invoice = { id: 'sale', store_id: 'store', client_id: 'c-local-one' };
    state.invoices.set(invoice.id, invoice);
    await prepareDocumentClients([invoice], 'invoices');
    const after = state.invoices.get('sale');
    expect(after.sync_attempts).toBeUndefined();
    expect(canModifyLocally(after)).toBe(true);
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

  /**
   * The invoice push refuses a pending client's sale `invalid`, which is not
   * retryable, so sending it spends the sale. Approving the client makes the
   * identical push succeed, which is why the hold has to be one the sweep comes
   * back to rather than a verdict.
   */
  it('holds a sale whose client came back pending, and keeps the client to be sold to later', async () => {
    vi.mocked(api.post).mockResolvedValue({
      data: { id_mappings: { 'c-local-one': 'server-client' }, approval_statuses: { 'c-local-one': 'pending' } },
    });
    const invoice = { id: 'sale', store_id: 'store', client_id: 'c-local-one' };
    state.invoices.set(invoice.id, invoice);

    const result = await prepareDocumentClients([invoice], 'invoices');

    expect(result.ready).toEqual([]);
    expect(result.failures).toEqual(['clientAwaitingApproval']);
    expect(state.clients.get('server-client')).toMatchObject({ approval_status: 'pending' });
    const after = state.invoices.get('sale');
    expect(after).toMatchObject({ client_id: 'server-client', sync_status: 'failed' });
    expect(after.sync_attempts).toBeUndefined();
    expect(isDueForRetry(after, Date.parse(after.last_sync_attempt_at) + 30_000)).toBe(true);
  });

  it('sends the held sale once a later pull shows the client active', async () => {
    const invoice = { id: 'sale', store_id: 'store', client_id: 'server-client', sync_status: 'failed', client_sync_attempts: 1 };
    state.invoices.set(invoice.id, invoice);
    state.clients.set('server-client', { id: 'server-client', name: 'Cliente', approval_status: 'pending' });

    expect((await prepareDocumentClients([invoice], 'invoices')).ready).toEqual([]);

    state.clients.set('server-client', { id: 'server-client', name: 'Cliente', is_active: true });

    expect((await prepareDocumentClients([invoice], 'invoices')).ready).toEqual([invoice]);
  });

  it('holds a quote for a pending client on the quotes table', async () => {
    const quote = { id: 'quote', store_id: 'store', client_id: 'server-client' };
    state.quotes.set(quote.id, quote);
    state.clients.set('server-client', { id: 'server-client', name: 'Cliente', approval_status: 'pending' });

    expect((await prepareDocumentClients([quote], 'quotes')).ready).toEqual([]);
    expect(state.quotes.get('quote')).toMatchObject({ sync_status: 'failed', sync_error: 'clientAwaitingApproval' });
  });

  it('sends a sale whose client came back approved', async () => {
    vi.mocked(api.post).mockResolvedValue({
      data: { id_mappings: { 'c-local-one': 'server-client' }, approval_statuses: { 'c-local-one': 'approved' } },
    });
    const invoice = { id: 'sale', store_id: 'store', client_id: 'c-local-one' };
    state.invoices.set(invoice.id, invoice);

    const result = await prepareDocumentClients([invoice], 'invoices');

    expect(result.ready).toEqual([{ ...invoice, client_id: 'server-client' }]);
    expect(state.clients.get('server-client')).toMatchObject({ approval_status: 'approved' });
  });

  it('never replaces a missing client with another customer', async () => {
    await expect(resolveClientId('c-local-missing', 'store')).rejects.toThrow();
    expect(api.post).not.toHaveBeenCalled();
    expect(await resolveClientId('c-1', 'store')).toBe('c-1');
  });
});

describe('the address a counter-created client carries', () => {
  /**
   * `CreditSettings::missingContactFields` wants a phone and either
   * `address.street` or `address.city`, so a client created at the counter
   * without one can never buy on terms.
   */
  it('keeps only the keys that are filled, and is nothing when both are blank', () => {
    expect(clientAddress(' Col. Palmira ', ' Tegucigalpa ')).toEqual({ street: 'Col. Palmira', city: 'Tegucigalpa' });
    expect(clientAddress('Col. Palmira', '')).toEqual({ street: 'Col. Palmira' });
    expect(clientAddress('', 'Tegucigalpa')).toEqual({ city: 'Tegucigalpa' });
    expect(clientAddress('  ', null)).toBeNull();
  });

  it('sends the address with the client, so the server can sell to it on credit', async () => {
    state.clients.set('c-local-two', {
      id: 'c-local-two',
      name: 'Maria Lopez',
      phone: '9999-9999',
      address: { street: 'Col. Palmira', city: 'Tegucigalpa' },
    });
    vi.mocked(api.post).mockResolvedValue({ data: { id_mappings: { 'c-local-two': 'server-two' } } });

    await resolveClientId('c-local-two', 'store');

    expect((vi.mocked(api.post).mock.calls[0][1] as any).changes.created[0]).toMatchObject({
      phone: '9999-9999',
      address: { street: 'Col. Palmira', city: 'Tegucigalpa' },
    });
  });

  /**
   * The feed selects `address` straight off the column with no cast, so a
   * pulled address is the stored JSON *string*. The column is `array`-cast on
   * the server, so sending the string back would store a JSON-encoded string
   * where an object belongs — and the client would then satisfy no credit check.
   */
  it('parses an address pulled from the feed before sending it back', async () => {
    state.clients.set('c-local-three', {
      id: 'c-local-three',
      name: 'Maria Lopez',
      address: '{"street":"Col. Palmira","city":"Tegucigalpa"}',
    });
    vi.mocked(api.post).mockResolvedValue({ data: { id_mappings: { 'c-local-three': 'server-three' } } });

    await resolveClientId('c-local-three', 'store');

    expect((vi.mocked(api.post).mock.calls[0][1] as any).changes.created[0].address)
      .toEqual({ street: 'Col. Palmira', city: 'Tegucigalpa' });
  });

  it('sends no address rather than a broken one', async () => {
    state.clients.set('c-local-four', { id: 'c-local-four', name: 'Maria Lopez', address: 'not json' });
    vi.mocked(api.post).mockResolvedValue({ data: { id_mappings: { 'c-local-four': 'server-four' } } });

    await resolveClientId('c-local-four', 'store');

    expect((vi.mocked(api.post).mock.calls[0][1] as any).changes.created[0].address).toBeNull();
  });
});
