import Dexie, { type Table } from 'dexie';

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
  updated_at: string;
  attributes?: {
    tags?: string | string[];
    [key: string]: any;
  } | null;
  category?: { id: string; name: string } | null;
  stores?: Array<{ id: string; price: number | null }>;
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
  type?: string | null;
  tags?: string[];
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
}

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
  }>;
  created_at: string;
  is_synced: number; // 0 = False, 1 = True
  sync_status?: 'pending' | 'syncing' | 'synced' | 'failed';
  sync_error?: string | null;
  sync_attempts?: number;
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
  }>;
  created_at: string;
  updated_at: string;
  valid_until: string;
  notes?: string;
  is_synced?: number;
  sync_status?: 'pending' | 'syncing' | 'synced' | 'failed';
  sync_error?: string | null;
  sync_attempts?: number;
  last_sync_attempt_at?: string | null;
  quote_number?: string;
  status?: string;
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
  }
}

export const db = new HondukashLocalDB();
