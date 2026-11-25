import Dexie, { type Table } from 'dexie';
import { foldAccents, searchTermWords, searchTokens, tokensMatchTerm } from './search_tokens';

export { foldAccents, searchTermWords, searchTokens, tokensMatchTerm };

export interface LocalProduct {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  barcode: string | null;
  is_service: number;
  base_price: number;
  base_cost: number;
  category_id: string | null;
  tax_rate_id: string | null;
  is_active: number;
  quantity?: number;
  /**
   * `product_store.reserved_quantity`: units of this product in the pulled
   * store that another document is already holding. The web sells
   * `quantity − reserved_quantity`; read through `stock.ts`, never on its own.
   */
  reserved_quantity?: number;
  updated_at: string;
  /** Maintained by {@link searchTokens}; never sent by the server. */
  search_tokens?: string[];
  /** What a pricing rule conditioned on `product.tags` matches against. */
  tags?: string[];
  attributes?: {
    tags?: string | string[];
    [key: string]: any;
  } | null;
  category?: { id: string; name: string } | null;
  stores?: Array<{ id: string; price: number | null; cost?: number | null }>;
  images?: Array<{
    id: string | number;
    url: string;
    thumb: string;
  }>;
}

export interface LocalClient {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  identification_number: string | null;
  price_list_id: string | null;
  updated_at: string;
  /** 'pending' means this terminal edited the row and the server has not been told yet. */
  sync_status?: 'pending' | 'synced';
  /**
   * Where the client stands with the tenant's approval queue, as the client
   * push reported it: `approved`, `pending`, `rejected` or `inactive`. Absent
   * on a row this terminal has only ever pulled, which carries `is_active`
   * instead; `awaitsApproval` in `client_approval.ts` reads both.
   */
  approval_status?: string | null;
  /** The server's own flag; a document billed to an inactive client is refused `invalid`. */
  is_active?: number | boolean | null;
  type?: string | null;
  tags?: string[];
  salesman_id?: string | null;
  salesman_type?: 'user' | 'employee' | null;
  /**
   * Where this client stands on credit, as `/sync/clients` sends it.
   *
   * The pull has always stored these columns verbatim; nothing declared them,
   * so nothing could read them and the terminal sold on credit blind. They are
   * read through `credit.ts`, which resolves the billing client first: a
   * contact's `credit_allowed`, `credit_limit` and `balance` belong to its
   * parent (`Client::getBillingClient`), while the phone and the address
   * checked are the contact's own.
   *
   * `address` is selected straight off the column by a query builder that
   * applies no cast, so it arrives as the stored JSON string rather than as the
   * object the server's own code sees.
   */
  parent_id?: string | null;
  credit_limit?: number | null;
  credit_allowed?: boolean | number | null;
  /** The stored balance column, which is not what the server settles the limit against. */
  balance?: number | null;
  address?: unknown;
  is_walk_in?: boolean | number | null;
  is_preselected?: boolean | number | null;
}

export interface LocalCategory {
  id: string;
  name: string;
  updated_at: string;
}

export interface LocalTaxRate {
  id: string;
  name: string;
  tax_rate?: number;
  rate?: number;
  updated_at: string;
  calculation_type?: 'percentage' | 'fixed_amount';
  compound?: number | boolean;
  is_default?: number | boolean;
  rules?: {
    exemptions?: Array<{
      type: 'customer_type' | 'product_category' | 'amount_threshold' | 'location';
      value: string;
    }>;
  } | null;
}

export interface LocalPricingRule {
  id: string;
  name: string;
  rule_type: 'discount_percent' | 'discount_fixed' | 'special_price';
  value: number;
  conditions: any;
  priority: number;
  is_stackable: number | boolean;
  valid_from: string | null;
  valid_to: string | null;
  is_active: number | boolean;
  updated_at: string;
}

/**
 * Sync writes the server's JSON into these tables verbatim, so booleans arrive
 * as `true`/`false` or as `1`/`0` depending on how the endpoint serialised
 * them. The flags are typed for both rather than for whichever one was seen
 * first; every read normalises.
 */
export interface LocalPriceList {
  id: string;
  name: string;
  is_default: number | boolean;
  is_active: number | boolean;
  default_discount: number;
  discount_type: 'percentage' | 'fixed';
  updated_at: string;
}

export interface LocalPriceListProduct {
  id: string;
  price_list_id: string;
  product_id: string;
  store_id: string | null;
  price: number;
  updated_at: string;
  /**
   * `store_id`, with the global case spelled as a string.
   *
   * IndexedDB drops records whose indexed property is null, so an override that
   * applies to every store is invisible to a query on `store_id` — which makes
   * it impossible to ask for "this store's overrides and the global ones" and
   * forced the whole table to be read instead. Maintained by
   * {@link priceListProductStoreKey}.
   */
  store_key?: string;
}

export const GLOBAL_STORE_KEY = '*';

export const priceListProductStoreKey = (storeId: string | null | undefined): string =>
  storeId ?? GLOBAL_STORE_KEY;

export interface PendingInvoice {
  id: string; // client UUID or random UUID
  client_id: string;
  store_id: string;
  total: number;
  tax_amount: number;
  discount_amount: number;
  price_list_id?: string | null;
  /**
   * The account this sale's takings post to, chosen when the terminal was
   * bound at login. Recorded on the sale because a register can be rebound
   * between a sale being rung and it reaching the server.
   */
  payment_account_id?: string | null;
  /** The register this terminal held when the sale was rung; the server verifies the claim on push. */
  cash_session_id?: string | null;
  /** Cash handed over for a cash tender, so the receipt and the server both know the change given. */
  cash_tendered?: number | null;
  salesman_id?: string | null;
  salesman_type?: 'user' | 'employee' | null;
  salesman_name?: string | null;
  /**
   * Why the server accepted this sale but held its cash for review, e.g. a register that
   * closed before the sale synced. The sale is recorded; a supervisor settles the cash.
   */
  sync_warning?: string | null;
  /**
   * The authorisation that numbered this invoice, as the server reported it.
   *
   * Null means no sequence issued the number — a decision only the server can
   * make, so the terminal renders the fiscal block on presence and never tries
   * to work out for itself whether one applies. Absent until the invoice syncs.
   */
  sequence?: {
    identifier: string | null;
    start_sequence: string | null;
    end_sequence: string | null;
    limit_date: string | null;
  } | null;
  payment_method: string;
  /**
   * When the customer pays, which is not what they pay with.
   *
   * Absent on a sale queued before the terminal could sell on terms; those are
   * pushed as cash, which is how they were rung. `credit_days` is the term the
   * due date is derived from at push time, so the date and the term cannot come
   * apart — a credit sale whose due date equals its issue date is refused
   * `credit_days_invalid`, and that refusal is not retryable.
   */
  payment_type?: 'cash' | 'credit';
  credit_days?: number | null;
  /**
   * The name and RTN typed onto a counter sale, instead of a client record.
   *
   * The sale is still billed to `client_id` — the anchor client — and these
   * belong to the document: the push sends them both at the top level, where
   * the credit rule reads the name, and inside `meta`, which is the only place
   * either survives and therefore what the paper shows. Read through
   * `counter_sale.ts`, which also decides what a receipt prints: a typed name
   * owns the tax id, so a counter sale with no RTN typed prints none rather
   * than the anchor account's.
   */
  client_name?: string | null;
  client_tax_id?: string | null;
  /**
   * The sale type this document is filed under, when it is not the system one.
   *
   * Absent *is* the system invoice type — `AppSyncService::pushedInvoiceType`
   * resolves an absent id to `InvoiceType::systemDefault()` — so a plain sale
   * carries nothing here and a terminal holding a stale configuration never
   * names a type it did not have to name. Read through `invoice_types.ts`.
   */
  invoice_type_id?: string | null;
  /**
   * The document's own tags, which a pricing rule may key on
   * (`ConditionEvaluator` reads `invoice.tags`), so they belong to the priced
   * figures and have to survive every restore of the cart. Read through
   * `document_tags.ts`.
   */
  tags?: string[] | null;
  items: Array<{
    id?: string;
    product_id: string;
    quantity: number;
    price: number;
    tax_amount: number;
    discount_amount?: number;
    tax_rate?: number | null;
    price_list_id?: string | null;
    total?: number;
    sku?: string | null;
    /** Snapshot, so a reprint names the product the way the receipt did. */
    name?: string | null;
    /** What the price list gave, before any discount. Null when none applied. */
    list_price?: number | null;
    /** The product's own price when the line was rung. */
    base_price?: number | null;
    /**
     * The discount the cashier typed, in whatever unit the tenant configures —
     * not the resulting money off.
     *
     * discount_amount above is the total, which also contains whatever the
     * pricing rules took off. Replaying that as a manual discount when the
     * document is re-rung would double-count it, because the rules apply
     * again; this is the only part that belongs to the person.
     */
    manual_discount_value?: number | null;
    /**
     * The price the cashier typed on this line, as they typed it: gross under
     * tax-inclusive pricing, net otherwise.
     *
     * `price` above is the net the push stores, derived from this. Both are
     * kept because a document re-opened for editing has to be priced the way
     * it was rung: without the typed figure the line falls back to the
     * engine's price, which is how a negotiated price would quietly become a
     * different one — and the push keeps whatever it is sent. A line with no
     * typed price is absent here, which is what `price_overridden` means on
     * the web's own lines.
     */
    typed_price?: number | null;
  }>;
  created_at: string;
  is_synced: number; // 0 = False, 1 = True
  /**
   * 'failed' is a setback — the network or the server was unavailable, and the
   * next sweep tries again. 'blocked' is a verdict: the server read this
   * document and refused it, so re-sending the identical payload will be
   * refused identically. Blocked documents are excluded from automatic retry
   * and wait for someone to act on them.
   */
  sync_status?: 'pending' | 'syncing' | 'synced' | 'failed' | 'blocked';
  sync_error?: string | null;
  sync_attempts?: number;
  client_sync_attempts?: number;
  last_sync_attempt_at?: string | null;
  invoice_number?: string;
}

export interface SyncState {
  key: string; // e.g. "last_sync_timestamp", "config", "token", "apiUrl", "user", "store", "stores"
  value: any;
}

export interface LocalQuote {
  id: string; // e.g. q-random
  client_id: string;
  store_id: string;
  total: number;
  tax_amount: number;
  discount_amount: number;
  price_list_id?: string | null;
  /** The document's own tags, which price it: see {@link PendingInvoice.tags}. */
  tags?: string[] | null;
  items: Array<{
    id?: string;
    product_id: string;
    quantity: number;
    price: number;
    tax_amount: number;
    discount_amount?: number;
    tax_rate?: number | null;
    price_list_id?: string | null;
    total?: number;
    sku?: string | null;
    /** Snapshot, so a reprint names the product the way the receipt did. */
    name?: string | null;
    /** What the price list gave, before any discount. Null when none applied. */
    list_price?: number | null;
    /** The product's own price when the line was rung. */
    base_price?: number | null;
    /**
     * The discount the cashier typed, in whatever unit the tenant configures —
     * not the resulting money off.
     *
     * discount_amount above is the total, which also contains whatever the
     * pricing rules took off. Replaying that as a manual discount when the
     * document is re-rung would double-count it, because the rules apply
     * again; this is the only part that belongs to the person.
     */
    manual_discount_value?: number | null;
    /**
     * The price the cashier typed on this line, as they typed it: gross under
     * tax-inclusive pricing, net otherwise.
     *
     * `price` above is the net the push stores, derived from this. Both are
     * kept because a document re-opened for editing has to be priced the way
     * it was rung: without the typed figure the line falls back to the
     * engine's price, which is how a negotiated price would quietly become a
     * different one — and the push keeps whatever it is sent. A line with no
     * typed price is absent here, which is what `price_overridden` means on
     * the web's own lines.
     */
    typed_price?: number | null;
  }>;
  created_at: string;
  updated_at: string;
  valid_until: string;
  notes?: string;
  is_synced?: number;
  /**
   * 'failed' is a setback — the network or the server was unavailable, and the
   * next sweep tries again. 'blocked' is a verdict: the server read this
   * document and refused it, so re-sending the identical payload will be
   * refused identically. Blocked documents are excluded from automatic retry
   * and wait for someone to act on them.
   */
  sync_status?: 'pending' | 'syncing' | 'synced' | 'failed' | 'blocked';
  sync_error?: string | null;
  sync_attempts?: number;
  client_sync_attempts?: number;
  last_sync_attempt_at?: string | null;
  quote_number?: string;
  status?: string;
}


export interface ProductSearchOptions {
  term?: string;
  categoryId?: string | null;
  activeOnly?: boolean;
  limit?: number;
}

export interface ProductSearchResult {
  products: LocalProduct[];
  /** True when matches were discarded to honour `limit`. */
  truncated: boolean;
}

const inStock = (p: LocalProduct) => Number(p.quantity ?? 0) > 0;

const byStockThenName = (a: LocalProduct, b: LocalProduct) => {
  if (inStock(a) !== inStock(b)) return inStock(a) ? -1 : 1;
  return a.name.localeCompare(b.name);
};

/**
 * Find products for the checkout grid and the catalogue tab.
 *
 * Both screens used to read the entire products table and filter it in
 * JavaScript — 10,896 rows here and roughly 115,000 on the larger tenants,
 * every keystroke, deserialising the image and store arrays neither screen was
 * looking at.
 *
 * Searching now goes through the `search_tokens` multi-entry index, so Dexie
 * only materialises rows whose words actually start with what was typed. Extra
 * words in the term are applied to that much smaller candidate set.
 *
 * Browsing (an empty term) walks the `name` index and stops at `limit` instead
 * of reading everything to sort it. That is a deliberate change of order: the
 * grid used to list in-stock products first, which cannot be done without
 * reading every row. Stock-first ordering is kept where it is affordable and
 * still useful — within a search's results.
 *
 * A term is matched two ways, and either will do. Word by word, so "clavo 2"
 * finds the two-inch nail; and whole, so a punctuated SKU finds itself. The
 * second is what makes an exact SKU work at all: the index holds the SKU as one
 * token, while the term splits on punctuation, so "VAR-12" asked for a token
 * beginning "12" and the product offered only "1", "2" and "var-12". Six of
 * fifteen SKUs in one demo catalogue could not be found by typing them out.
 */
export async function searchProducts(options: ProductSearchOptions = {}): Promise<ProductSearchResult> {
  const { term = '', categoryId = null, activeOnly = false, limit = 100 } = options;

  const passes = (p: LocalProduct) =>
    (!activeOnly || Boolean(p.is_active)) &&
    (!categoryId || p.category_id === categoryId);

  const words = searchTermWords(term);

  if (words.length === 0) {
    const browse = categoryId
      ? db.products.where('category_id').equals(categoryId).filter(passes)
      : db.products.orderBy('name').filter(passes);
    const products = await browse.limit(limit + 1).toArray();
    if (categoryId) products.sort((a, b) => a.name.localeCompare(b.name));
    return { products: products.slice(0, limit), truncated: products.length > limit };
  }

  const [first] = words;
  const candidates = await db.products
    .where('search_tokens')
    .startsWithIgnoreCase(first)
    .distinct()
    .filter(p => passes(p) && tokensMatchTerm(p.search_tokens ?? searchTokens(p), term))
    .toArray();

  candidates.sort(byStockThenName);
  return { products: candidates.slice(0, limit), truncated: candidates.length > limit };
}

/**
 * Find clients for the picker and the registry tab.
 *
 * The three call sites each read the whole clients table and filtered it in
 * JavaScript. The picker additionally took `limit(50)` with no ordering, which
 * on Dexie walks the primary key — a UUID — so its default list was fifty
 * arbitrary clients rather than the fifty a cashier would look for.
 */
export async function searchClients(term: string, limit = 100): Promise<LocalClient[]> {
  if (!term.trim()) return db.clients.orderBy('name').limit(limit).toArray();

  const lower = foldAccents(term).toLowerCase();
  const byName = await db.clients.where('name').startsWithIgnoreCase(term).limit(limit).toArray();
  const byPhone = await db.clients.where('phone').startsWith(term).limit(limit).toArray();

  const seen = new Set(byName.map(c => c.id));
  const results = [...byName];
  for (const client of byPhone) {
    if (!seen.has(client.id)) { seen.add(client.id); results.push(client); }
  }

  if (results.length < limit) {
    await db.clients.orderBy('name').until(() => results.length >= limit).each(client => {
      if (seen.has(client.id)) return;
      const matches = foldAccents(client.name).toLowerCase().includes(lower)
        || (client.email ? foldAccents(client.email).toLowerCase().includes(lower) : false)
        || (client.identification_number?.includes(term) ?? false);
      if (matches) { seen.add(client.id); results.push(client); }
    });
  }

  return results.slice(0, limit).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The most recent documents from a table, newest first.
 *
 * Every list view read its whole table and threw away all but the first page.
 * Invoices are never pruned after syncing, so a till doing 200 sales a day was
 * deserialising thousands of records, each with its full item array, to show a
 * hundred — on every render that touched the table.
 */
async function recentDocuments<T>(table: Table<T>, limit: number): Promise<T[]> {
  return table.orderBy('created_at').reverse().limit(limit).toArray();
}

export const recentInvoices = (limit: number) => recentDocuments(db.pendingInvoices, limit);
export const recentQuotes = (limit: number) => recentDocuments(db.quotes, limit);

/**
 * The price-list overrides a terminal bound to `storeId` can ever apply.
 *
 * The checkout screen held every override in React state — 216,000 rows on the
 * larger tenants — re-materialised whenever any one of them changed, when a
 * register can only ever price against its own store and the global entries.
 */
export async function overridesForStore(storeId: string | null): Promise<LocalPriceListProduct[]> {
  const keys = storeId ? [storeId, GLOBAL_STORE_KEY] : [GLOBAL_STORE_KEY];
  return db.priceListProducts.where('store_key').anyOf(keys).toArray();
}

class HondukashLocalDB extends Dexie {
  products!: Table<LocalProduct>;
  clients!: Table<LocalClient>;
  'tax-rates'!: Table<LocalTaxRate>;
  categories!: Table<LocalCategory>;
  pendingInvoices!: Table<PendingInvoice>;
  syncState!: Table<SyncState>;
  quotes!: Table<LocalQuote>;
  priceLists!: Table<LocalPriceList>;
  priceListProducts!: Table<LocalPriceListProduct>;
  pricingRules!: Table<LocalPricingRule>;

  constructor() {
    super('HondukashLocalDB');
    this.version(1).stores({
      products: 'id, name, sku, barcode',
      clients: 'id, name, phone',
      'tax-rates': 'id, name',
      categories: 'id, name',
      pendingInvoices: 'id, client_id, is_synced',
      syncState: 'key',
    });
    this.version(2).stores({
      products: 'id, name, sku, barcode',
      clients: 'id, name, phone',
      'tax-rates': 'id, name',
      categories: 'id, name',
      pendingInvoices: 'id, client_id, is_synced',
      syncState: 'key',
      quotes: 'id, client_id',
    });
    this.version(3).stores({
      products: 'id, name, sku, barcode',
      clients: 'id, name, phone, price_list_id',
      'tax-rates': 'id, name',
      categories: 'id, name',
      pendingInvoices: 'id, client_id, is_synced',
      syncState: 'key',
      quotes: 'id, client_id',
      priceLists: 'id, is_default, is_active',
      priceListProducts: 'id, price_list_id, product_id, store_id',
    });
    this.version(4).stores({
      products: 'id, name, sku, barcode',
      clients: 'id, name, phone, price_list_id',
      'tax-rates': 'id, name',
      categories: 'id, name',
      pendingInvoices: 'id, client_id, is_synced',
      syncState: 'key',
      quotes: 'id, client_id',
      priceLists: 'id, is_default, is_active',
      priceListProducts: 'id, price_list_id, product_id, store_id',
      pricingRules: 'id, name, rule_type, is_active',
    });
    this.version(5).stores({
      products: 'id, name, sku, barcode',
      clients: 'id, name, phone, price_list_id',
      'tax-rates': 'id, name',
      categories: 'id, name',
      pendingInvoices: 'id, client_id, is_synced',
      syncState: 'key',
      quotes: 'id, client_id, is_synced, sync_status',
      priceLists: 'id, is_default, is_active',
      priceListProducts: 'id, price_list_id, product_id, store_id',
      pricingRules: 'id, name, rule_type, is_active',
    }).upgrade(async transaction => {
      await transaction.table('quotes').toCollection().modify(quote => {
        if (quote.is_synced === undefined) quote.is_synced = quote.id.startsWith('q-') ? 0 : 1;
        if (!quote.sync_status) quote.sync_status = quote.is_synced === 1 ? 'synced' : 'pending';
        quote.sync_error ??= null;
        quote.sync_attempts ??= 0;
        quote.last_sync_attempt_at ??= null;
      });
    });
    this.version(6).stores({
      products: 'id, name, sku, barcode, category_id, *search_tokens',
      clients: 'id, name, phone, price_list_id',
      'tax-rates': 'id, name',
      categories: 'id, name',
      pendingInvoices: 'id, client_id, is_synced, sync_status, created_at',
      syncState: 'key',
      quotes: 'id, client_id, is_synced, sync_status, created_at',
      priceLists: 'id, is_default, is_active',
      priceListProducts: 'id, price_list_id, product_id, store_id, store_key',
      pricingRules: 'id, name, rule_type, is_active',
    }).upgrade(async transaction => {
      await transaction.table('products').toCollection().modify(product => {
        product.search_tokens = searchTokens(product);
      });
      await transaction.table('priceListProducts').toCollection().modify(override => {
        override.store_key = priceListProductStoreKey(override.store_id);
      });
    });
    /**
     * Repairs a store_key that v6 may have left unset.
     *
     * Dexie runs a version's upgrade function once. A terminal that reached
     * v6 while store_key was still being introduced keeps that version number
     * and never revisits it, so the column stays undefined — and IndexedDB
     * omits records whose indexed property is undefined, which would make
     * every global price-list override invisible to the query that prices a
     * sale. Cheap and idempotent, so it runs for everyone rather than trying
     * to detect who needs it.
     */
    this.version(7).stores({
      products: 'id, name, sku, barcode, category_id, *search_tokens',
      clients: 'id, name, phone, price_list_id',
      'tax-rates': 'id, name',
      categories: 'id, name',
      pendingInvoices: 'id, client_id, is_synced, sync_status, created_at',
      syncState: 'key',
      quotes: 'id, client_id, is_synced, sync_status, created_at',
      priceLists: 'id, is_default, is_active',
      priceListProducts: 'id, price_list_id, product_id, store_id, store_key',
      pricingRules: 'id, name, rule_type, is_active',
    }).upgrade(async transaction => {
      await transaction.table('priceListProducts').toCollection().modify(override => {
        if (override.store_key === undefined) {
          override.store_key = priceListProductStoreKey(override.store_id);
        }
      });
      await transaction.table('products').toCollection().modify(product => {
        if (!product.search_tokens?.length) product.search_tokens = searchTokens(product);
      });
    });
    /**
     * Collapses lines that the item feed duplicated.
     *
     * Until the merge was fixed, the pull that followed a sale appended the
     * server's copy of every line next to the local one, because a line rung
     * at the till has no id to match on. Documents already synced still hold
     * both copies, so a reprint of them prints every product twice.
     *
     * A document holds at most one line per product — the till merges a repeat
     * scan into the existing line — so an id-less line whose product already
     * appears with an id is that same line, and its snapshots are folded into
     * the one that stays.
     */
    this.version(8).stores({}).upgrade(async transaction => {
      const dedupe = (items: any[]): any[] | null => {
        if (!Array.isArray(items) || items.length === 0) return null;
        const kept: any[] = [];
        let changed = false;
        for (const item of items) {
          const twin = item.id
            ? kept.findIndex(k => !k.id && k.product_id === item.product_id)
            : kept.findIndex(k => k.id && k.product_id === item.product_id);
          if (twin < 0) { kept.push(item); continue; }
          kept[twin] = item.id ? { ...kept[twin], ...item } : { ...item, ...kept[twin] };
          changed = true;
        }
        return changed ? kept : null;
      };

      for (const name of ['pendingInvoices', 'quotes']) {
        await transaction.table(name).toCollection().modify(doc => {
          const deduped = dedupe(doc.items);
          if (deduped) doc.items = deduped;
        });
      }
    });
    /**
     * Re-indexes products now that search tokens are folded.
     *
     * Tokens written before this kept their accents, so a terminal that has
     * already synced would still answer "lamina" with nothing until its next
     * full catalogue pull rewrote every row.
     */
    this.version(9).stores({}).upgrade(async transaction => {
      await transaction.table('products').toCollection().modify(product => {
        product.search_tokens = searchTokens(product);
      });
    });

    /**
     * Drop the catalogue watermark so the next sync re-pulls every product.
     *
     * Store rows were cached as {id, price} and the cost the server had been
     * sending all along was discarded, so the discount floor fell back to the
     * product's global cost and let a line be sold under what it cost this
     * store. Existing rows cannot be repaired in place — the figure was never
     * written — so the watermark goes and the catalogue comes down again.
     */
    this.version(10).stores({}).upgrade(async transaction => {
      await transaction.table('syncState').delete('last_sync_timestamp');
      await transaction.table('syncState').delete('last_sync_store_id');
    });
    /**
     * Drops the watermark again so the catalogue comes down carrying tags.
     *
     * Sync never sent a product's or a client's tags, so a rule conditioned on
     * `client.tags` or `product.tags` matched nothing here while the server
     * matched it — the till priced the line with no rule applied, and the push
     * stores whatever the till computed. Terminals already holding a catalogue
     * have rows with no tags and a watermark saying they are current, so only a
     * forced re-pull makes the rules evaluable.
     */
    this.version(11).stores({}).upgrade(async transaction => {
      await transaction.table('syncState').delete('last_sync_timestamp');
      await transaction.table('syncState').delete('last_sync_store_id');
    });
    /**
     * Puts each cached client's RTN under the name the terminal reads it by.
     *
     * The sync API's field is `tax_id` and `LocalClient`'s is
     * `identification_number`. The pull stored the server's spelling, so a
     * pulled client had no RTN at all: it never printed on a receipt and never
     * matched a search, though the field was there under the other name all
     * along. The pull now translates, but an incremental one never mentions an
     * unchanged client again, so rows already held have to be repaired in place
     * rather than waiting for a re-pull the terminal may never make.
     */
    this.version(12).stores({}).upgrade(async transaction => {
      await transaction.table('clients').toCollection().modify((client: any) => {
        if (client.identification_number == null && client.tax_id != null) {
          client.identification_number = client.tax_id;
        }
        delete client.tax_id;
      });
    });
  }
}

export const db = new HondukashLocalDB();
