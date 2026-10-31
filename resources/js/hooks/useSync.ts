import { prepareDocumentClients, isLocalClient, pushClientEdits } from '../lib/client_sync';
import { settledLineTotal, settledSubtotal } from '../lib/money';
import { catalogBelongsToAnotherStore, STORE_SCOPED_SYNC_KEYS, storeQuantity } from '../lib/store_catalog';
import { canonicalPaymentMethod } from '../lib/payments';
import { useState } from 'react';
import api from '../lib/axios';
import { db, priceListProductStoreKey, searchTokens } from '../lib/db';
import { isDueForClientRetry, isDueForRetry, statusAfterRejection, statusAfterRequestFailure } from '../lib/sync_retry';
import { now, nowIso } from '../lib/clock';
import { normalizeSyncedClient, partitionWithdrawn, staleIds, withoutUnsentEdits } from '../lib/synced_rows';
import { localIssueDate } from '../lib/issue_date';

// Module-level, not component state: POS.tsx's auto-sync interval never
// checked the hook's `syncing` state before firing again, and a full sync
// for a large catalog can easily take longer than that interval — two
// overlapping pullAllData() runs would both restart from page 1 and race to
// write the same Dexie tables, non-deterministically starving whichever
// entity lost the race. This guard is shared across every useSync() caller
// in the app, so no caller can accidentally start a second run.
let syncInFlight = false;

// Same class of bug as syncInFlight above, for the opposite direction.
// pushLocalInvoices() is called from three places (a 15s-after-mount timer,
// a 3-minute interval, and directly after a completed checkout) with no
// guard between them, and it only marks a local invoice is_synced:1 *after*
// its POST completes — so two overlapping calls (e.g. two page reloads in
// quick succession each starting their own fresh 15s timer) can both read
// the same still-unsynced invoice and both POST it, creating two real
// server-side invoices — and, if the invoice type deducts stock, real
// double stock deduction — for what was a single local sale. Confirmed
// live during a regression test.
let pushInFlight: Promise<any> | null = null;
let quotePushInFlight = false;


/**
 * Fold a line the server sent into the lines a document already holds.
 *
 * A document rung at the till stores its lines with no id — the server has not
 * seen them yet — so matching only on id never matched, and the first pull
 * after a sale appended the server's copy of every line alongside the local
 * one. A five-product sale came back holding ten lines, and a reprint of it
 * printed every product twice.
 *
 * The server is authoritative for money and identity. It does not send the
 * snapshots the receipt needs — the product name as it was sold, the list
 * price before the discount, which price list applied, what the cashier typed
 * — so those are kept from the local line rather than replaced with nothing.
 */
export function mergeSyncedItem<T extends { id?: string; product_id: string }>(
  existing: T[],
  incoming: T,
): T[] {
  const items = [...existing];

  let at = items.findIndex(item => item.id && item.id === incoming.id);
  if (at < 0) at = items.findIndex(item => !item.id && item.product_id === incoming.product_id);

  if (at < 0) return [...items, incoming];

  items[at] = { ...items[at], ...incoming };
  return items;
}

function formatInvoiceSyncError(rawError: any): string {
  const itemErrors = rawError?.errors?.item_errors ?? rawError?.item_errors;
  if (itemErrors && typeof itemErrors === 'object') {
    const messages = Object.values(itemErrors).flatMap((itemError: any) => {
      if (typeof itemError === 'string') return [itemError];
      if (itemError && typeof itemError === 'object') {
        return Object.values(itemError).filter((message): message is string => typeof message === 'string');
      }
      return [];
    });
    if (messages.length > 0) return messages.join(' • ');
  }

  const message = rawError?.message ?? rawError?.errors;
  if (typeof message === 'string' && message.trim()) return message;

  if (message && typeof message === 'object') {
    const collectMessages = (value: unknown): string[] => {
      if (typeof value === 'string' && value.trim()) return [value];
      if (Array.isArray(value)) return value.flatMap(collectMessages);
      if (value && typeof value === 'object') {
        return Object.values(value).flatMap(collectMessages);
      }
      return [];
    };
    const messages = collectMessages(message);
    if (messages.length > 0) return messages.join(' • ');
  }

  return 'El servidor rechazó la factura. Revise sus datos e inténtelo nuevamente.';
}

function formatRequestError(error: any): string {
  if (!error?.response) {
    return navigator.onLine
      ? 'No se pudo conectar con el servidor. Verifique la conexión e inténtelo nuevamente.'
      : 'No hay conexión a internet. La factura permanece guardada para sincronizarla después.';
  }

  const status = error.response.status;
  const responseData = error.response.data;
  const responseMessage = typeof responseData === 'string'
    ? responseData.trim()
    : responseData
      ? formatInvoiceSyncError(responseData)
      : '';

  if (status === 401) {
    return 'La sesión de la terminal venció o ya no es válida. Inicie sesión nuevamente antes de sincronizar.';
  }
  if (status === 403) {
    return `La terminal no tiene permiso para sincronizar facturas.${responseMessage ? ` ${responseMessage}` : ''}`;
  }
  if (status >= 500) {
    return `El servidor encontró un error interno (HTTP ${status}).${responseMessage ? ` ${responseMessage}` : ' Inténtelo nuevamente más tarde.'}`;
  }
  return responseMessage
    ? `La API rechazó la factura (HTTP ${status}): ${responseMessage}`
    : `La API rechazó la factura (HTTP ${status}) sin indicar el motivo.`;
}

function formatQuoteSyncError(rawError: any): string {
  const errors = rawError?.errors;
  if (errors && typeof errors === 'object') {
    const messages = Object.values(errors).flatMap((value: any) =>
      Array.isArray(value) ? value : typeof value === 'string' ? [value] : []
    );
    if (messages.length > 0) return messages.join(' • ');
  }
  return 'El servidor rechazó la cotización. Revise sus datos e inténtelo nuevamente.';
}

/**
 * Rows per sync page. The backend's MAX_PAGE_SIZE is 2000; asking for 500 was
 * leaving a 4x reduction in round-trips unclaimed. A full catalogue sync is
 * dominated by per-request latency, not by server work: a 500-row page costs
 * roughly 3ms to produce and ~180ms to travel.
 */
const SYNC_PAGE_SIZE = 2000;

export function useSync() {
  const [syncing, setSyncing] = useState(false);

  const syncEntity = async (
    entityName: 'catalog' | 'products' | 'clients' | 'tax-rates' | 'categories' | 'invoices' | 'invoice-items' | 'quotes' | 'quote-items' | 'product-stores' | 'price-lists' | 'price-list-products' | 'pricing-rules',
    storeId: string,
    sinceTimestamp?: number
  ) => {
    let hasMore = true;
    let cursor: string | null = null;
    let latestTimestamp = sinceTimestamp || 0;

    /**
     * Every row this full pull served, so the ones it did not can be dropped
     * afterwards.
     *
     * An incremental pull only names what changed since the terminal last
     * asked, so a row deleted before that watermark is never mentioned
     * again — and bulkPut only ever adds. A till that had already synced past
     * the deletion therefore keeps selling it forever, and the server refuses
     * every sale that contains it, after the receipt has printed. A full pull
     * is the one moment the terminal holds the authoritative set, so it is the
     * one moment it can tell.
     */
    const reconciles = !sinceTimestamp
      && (entityName === 'catalog' || entityName === 'products' || entityName === 'clients');
    const servedIds = reconciles ? new Set<string>() : null;

    while (hasMore) {
      const params: Record<string, any> = {
        store_id: storeId,
        // The backend controller reads `page_size`, not `limit` — this was
        // previously silently ignored (backend fell back to its own default,
        // which happens to also be 500, which is why this went unnoticed).
        page_size: SYNC_PAGE_SIZE,
      };

      if (sinceTimestamp) params.last_pulled_at = sinceTimestamp;
      if (cursor) params.cursor = cursor;

      const response = await api.get(`/api/v1/sync/${entityName}`, {
        params,
        // Computing current stock for a large catalog is substantially more
        // expensive than the other sync resources and can exceed the shared
        // 15-second Axios timeout.
        timeout: entityName === 'product-stores' ? 60000 : undefined,
      });
      const { changes, pagination, timestamp } = response.data;

      latestTimestamp = Math.max(latestTimestamp, timestamp);
      const apiKey = entityName === 'tax-rates' ? 'tax_rates' : 
                     entityName === 'product-stores' ? 'product_stores' : 
                     entityName === 'price-lists' ? 'price_lists' : 
                     entityName === 'price-list-products' ? 'price_list_products' : 
                     entityName === 'pricing-rules' ? 'pricing_rules' :
                     entityName === 'invoice-items' ? 'invoice_items' :
                     entityName === 'quote-items' ? 'quote_items' :
                     entityName;
      const entityChanges = changes[apiKey] || { created: [], updated: [], deleted: [] };
      if (servedIds) {
        for (const row of [...(entityChanges.created ?? []), ...(entityChanges.updated ?? [])]) {
          if (row?.id) servedIds.add(row.id);
        }
      }
      console.log(`[Sync Debug] Pulled entity: ${entityName}. API key: ${apiKey}. Created count: ${entityChanges.created?.length || 0}. Updated: ${entityChanges.updated?.length || 0}`);

      // Dexie table reference
      const table = entityName === 'catalog' ? db.products :
                    entityName === 'invoices' || entityName === 'invoice-items' ? db.pendingInvoices :
                    entityName === 'quotes' || entityName === 'quote-items' ? db.quotes :
                    entityName === 'product-stores' ? db.products : 
                    entityName === 'price-lists' ? db.priceLists : 
                    entityName === 'price-list-products' ? db.priceListProducts : 
                    entityName === 'pricing-rules' ? db.pricingRules :
                    entityName === 'tax-rates' ? (db as any)['tax-rates'] : 
                    (db as any)[entityName];

      // Catalog writes two tables; Dexie throws outside the declared scope.
      const scope = entityName === 'catalog' ? [db.products, db.priceListProducts] : [table];

      await db.transaction('rw', scope, async () => {
        if (entityName === 'quote-items') {
          const upserts = [...entityChanges.created, ...entityChanges.updated];
          for (const quoteItem of upserts) {
            const quote = await db.quotes.get(quoteItem.quote_id);
            if (!quote) continue;
            const items = [...(quote.items || [])];
            const normalizedItem = {
              id: quoteItem.id,
              product_id: quoteItem.product_id,
              quantity: Number(quoteItem.quantity),
              price: Number(quoteItem.unit_price),
              tax_amount: Number(quoteItem.tax_amount || 0),
              discount_amount: Number(quoteItem.discount_amount || 0),
              total: Number(quoteItem.total || 0),
              sku: quoteItem.sku || null,
            };
            await db.quotes.update(quote.id, { items: mergeSyncedItem(items as any, normalizedItem as any) as any });
          }
          if (entityChanges.deleted.length > 0) {
            const quotes = await db.quotes.toArray();
            for (const quote of quotes) {
              const items = quote.items.filter((item: any) => !entityChanges.deleted.includes(item.id));
              if (items.length !== quote.items.length) await db.quotes.update(quote.id, { items });
            }
          }
        } else if (entityName === 'invoice-items') {
          const upserts = [...entityChanges.created, ...entityChanges.updated];
          for (const invoiceItem of upserts) {
            const invoice = await db.pendingInvoices.get(invoiceItem.invoice_id);
            if (!invoice) continue;

            const items = [...(invoice.items || [])];
            const normalizedItem = {
              id: invoiceItem.id,
              product_id: invoiceItem.product_id,
              quantity: Number(invoiceItem.quantity),
              price: Number(invoiceItem.unit_price),
              tax_amount: Number(invoiceItem.tax_amount || 0),
              discount_amount: Number(invoiceItem.discount_amount || 0),
              total: Number(invoiceItem.total || 0),
              sku: invoiceItem.sku || null,
            };
            await db.pendingInvoices.update(invoice.id, { items: mergeSyncedItem(items as any, normalizedItem as any) as any });
          }

          if (entityChanges.deleted.length > 0) {
            const invoices = await db.pendingInvoices.toArray();
            for (const invoice of invoices) {
              const items = invoice.items.filter((item: any) => !entityChanges.deleted.includes(item.id));
              if (items.length !== invoice.items.length) await db.pendingInvoices.update(invoice.id, { items });
            }
          }
        } else if (entityName === 'catalog') {
          const { alive: upserts, withdrawn } = partitionWithdrawn(
            [...entityChanges.created, ...entityChanges.updated] as Array<{ id: string; deleted_at?: string | null }>,
          );

          if (withdrawn.length > 0) {
            console.log(`[Sync] Withdrawing ${withdrawn.length} deleted product(s) from the catalogue.`);
            await db.products.bulkDelete(withdrawn);
            await db.priceListProducts.where('product_id').anyOf(withdrawn).delete();
          }

          if (upserts.length > 0) {
            const ids = upserts.map((row: any) => row.id);
            const existing = await db.products.bulkGet(ids);

            const products = upserts.map((row: any, i: number) => {
              const prev = existing[i];
              const stores = [...(prev?.stores || [])];
              if (row.stock && storeId) {
                const price = row.stock.price !== undefined && row.stock.price !== null
                  ? Number(row.stock.price)
                  : null;
                const cost = row.stock.cost !== undefined && row.stock.cost !== null
                  ? Number(row.stock.cost)
                  : null;
                const at = stores.findIndex((st: any) => st.id === storeId);
                if (at > -1) stores[at] = { id: storeId, price, cost };
                else stores.push({ id: storeId, price, cost });
              }
              const { stock: _stock, price_overrides: _priceOverrides, ...productFields } = row;
              const merged = {
                ...prev,
                ...productFields,
                stores,
                quantity: storeQuantity(row),
              };
              return { ...merged, search_tokens: searchTokens(merged) };
            });
            await db.products.bulkPut(products);

            await db.priceListProducts.where('product_id').anyOf(ids).delete();
            const overrides = upserts.flatMap((row: any) =>
              (row.price_overrides || []).map((o: any) => ({
                id: o.id,
                price_list_id: o.price_list_id,
                product_id: row.id,
                store_id: o.store_id || null,
                store_key: priceListProductStoreKey(o.store_id || null),
                price: Number(o.price),
              }))
            );
            if (overrides.length > 0) await db.priceListProducts.bulkPut(overrides);
          }
        } else if (entityName === 'product-stores') {
          const upserts = [...entityChanges.created, ...entityChanges.updated];
          for (const ps of upserts) {
            const exists = await db.products.get(ps.product_id);
            if (exists) {
              const currentStores = exists.stores || [];
              const targetStoreId = ps.store_id;
              if (targetStoreId) {
                const index = currentStores.findIndex(s => s.id === targetStoreId);
                const storePrice = (ps.price !== undefined && ps.price !== null) ? Number(ps.price) : null;
                const storeCost = (ps.cost !== undefined && ps.cost !== null) ? Number(ps.cost) : null;

                if (index > -1) {
                  currentStores[index] = { id: targetStoreId, price: storePrice, cost: storeCost };
                } else {
                  currentStores.push({ id: targetStoreId, price: storePrice, cost: storeCost });
                }
              }
              const rawStockQuantity = ps.current_stock_quantity ?? ps.quantity;
              const stockQuantity = Number(rawStockQuantity);
              const updates: Partial<typeof exists> = { stores: currentStores };
              if (rawStockQuantity !== undefined && rawStockQuantity !== null && Number.isFinite(stockQuantity)) {
                updates.quantity = stockQuantity;
              }
              await db.products.update(ps.product_id, updates);
            }
          }
        } else {
          if (entityChanges.deleted.length > 0) {
            await table.bulkDelete(entityChanges.deleted);
          }
          let upserts = [...entityChanges.created, ...entityChanges.updated];
          if (entityName === 'invoices') {
            const normalizedInvoices = [];
            for (const inv of upserts) {
              const existing = await db.pendingInvoices.get(inv.id);
              normalizedInvoices.push({
                id: inv.id,
                client_id: inv.client_id,
                store_id: inv.store_id,
                total: inv.total,
                tax_amount: inv.tax_amount,
                discount_amount: inv.discount_amount,
                price_list_id: (inv as any).price_list_id ?? null,
                sequence: (inv as any).sequence ?? null,
                payment_method: canonicalPaymentMethod(inv.payment_method ?? existing?.payment_method ?? ''),
                payment_account_id: inv.payment_account_id ?? existing?.payment_account_id ?? null,
                cash_session_id: inv.cash_session_id ?? existing?.cash_session_id ?? null,
                cash_tendered: existing?.cash_tendered ?? null,
                salesman_id: existing?.salesman_id ?? null,
                salesman_type: existing?.salesman_type ?? null,
                salesman_name: existing?.salesman_name ?? null,
                sync_warning: existing?.sync_warning ?? null,
                invoice_number: inv.invoice_number,
                payment_type: inv.payment_type,
                items: Array.isArray(inv.items) ? inv.items : (existing?.items || []),
                created_at: inv.created_at,
                is_synced: 1,
                sync_status: 'synced',
                sync_error: null
              });
            }
            upserts = normalizedInvoices;
          } else if (entityName === 'quotes') {
            const normalizedQuotes = [];
            for (const quote of upserts) {
              const existing = await db.quotes.get(quote.id);
              normalizedQuotes.push({
                id: quote.id,
                quote_number: quote.quote_number,
                client_id: quote.client_id,
                store_id: quote.store_id,
                total: Number(quote.total || 0),
                tax_amount: Number(quote.tax_amount || 0),
                discount_amount: Number((quote as any).discount_amount || 0),
                price_list_id: (quote as any).price_list_id ?? null,
                items: existing?.items || [],
                created_at: quote.created_at,
                updated_at: quote.updated_at,
                valid_until: quote.expiry_date,
                notes: quote.notes || undefined,
                status: quote.status,
                is_synced: 1,
                sync_status: 'synced',
                sync_error: null,
              });
            }
            upserts = normalizedQuotes;
          }
          // Products and clients are the only pages that carry deleted_at, and
          // only an incremental pull includes the deleted rows. Everything else
          // the terminal caches can only be withdrawn by a full pull.
          const tombstoned = entityName === 'clients' || entityName === 'products';
          const { alive, withdrawn } = tombstoned
            ? partitionWithdrawn(upserts as Array<{ id: string; deleted_at?: string | null }>)
            : { alive: upserts, withdrawn: [] as string[] };

          if (withdrawn.length > 0) {
            console.log(`[Sync] Withdrawing ${withdrawn.length} deleted ${entityName} row(s).`);
            await table.bulkDelete(withdrawn);
          }

          let storable = alive;
          if (entityName === 'clients' && alive.length > 0) {
            const held = await db.clients.bulkGet(alive.map((row: any) => row.id));
            const byId = new Map(alive.map((row: any, at: number) => [row.id, held[at]]));
            storable = withoutUnsentEdits(alive as Array<{ id: string }>, byId) as typeof alive;
          }

          if (storable.length > 0) {
            await table.bulkPut(
              entityName === 'products'
                ? storable.map((row: any) => ({ ...row, search_tokens: searchTokens(row) }))
                : entityName === 'clients'
                  ? storable.map((row: any) => normalizeSyncedClient(row))
                  : entityName === 'price-list-products'
                    ? storable.map((row: any) => ({
                        ...row,
                        store_key: priceListProductStoreKey(row.store_id ?? null),
                      }))
                    : storable
            );
          }
        }
      });

      hasMore = pagination?.has_more || false;
      cursor = pagination?.next_cursor || null;
      if (hasMore) {
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    }

    // Only when the pull actually produced rows: an empty or failed response
    // must never be read as "the shop sells nothing" or "there are no customers".
    if (servedIds && servedIds.size > 0) {
      const stale: string[] = [];

      if (entityName === 'clients') {
        const held = await db.clients.toArray();
        const keep = (id: string) =>
          isLocalClient(id) || held.find(c => c.id === id)?.sync_status === 'pending';
        stale.push(...staleIds(held, servedIds, keep));
        if (stale.length > 0) {
          console.log(`[Sync] Withdrawing ${stale.length} client(s) the server no longer has.`);
          await db.clients.bulkDelete(stale);
        }
      } else {
        stale.push(...staleIds(await db.products.toArray(), servedIds));
        if (stale.length > 0) {
          console.log(`[Sync] Withdrawing ${stale.length} product(s) the server no longer serves.`);
          await db.products.bulkDelete(stale);
          await db.priceListProducts.where('product_id').anyOf(stale).delete();
        }
      }
    }

    return latestTimestamp;
  };

  const pullAllData = async (storeId: string) => {
    if (syncInFlight) {
      console.warn('[Sync] pullAllData already running, skipping overlapping call.');
      return { success: false, error: 'Sync already in progress' };
    }
    syncInFlight = true;
    setSyncing(true);
    await db.syncState.put({ key: 'last_sync_status', value: 'syncing' });
    await db.syncState.delete('last_sync_error');
    try {
      // Self-repair migration for stuck offline invoices
      const localInvoices = await db.pendingInvoices.toArray();
      await db.transaction('rw', db.pendingInvoices, async () => {
        for (const inv of localInvoices) {
          if (inv.id.startsWith('inv-') && inv.is_synced === 1) {
            await db.pendingInvoices.update(inv.id, { is_synced: 0 });
          }
        }
      });

      const configResponse = await api.get('/api/v1/config');
      await db.syncState.put({ key: 'config', value: configResponse.data });

      try {
        const edits = await pushClientEdits(storeId);
        if (edits.sent > 0 || edits.refused > 0) {
          console.log(`[Sync] Client edits sent: ${edits.sent}, refused: ${edits.refused}.`);
        }
      } catch (error) {
        console.warn('[Sync] Client edits could not be sent; they stay queued.', error);
      }

      const pulledForStore = (await db.syncState.get('last_sync_store_id'))?.value;
      if (catalogBelongsToAnotherStore(pulledForStore, storeId)) {
        await db.syncState.bulkDelete([...STORE_SCOPED_SYNC_KEYS]);
      }

      const lastSyncRecord = await db.syncState.get('last_sync_timestamp');
      const lastSyncTimestamp = lastSyncRecord?.value;

      let useCatalog = true;
      try {
        await api.get('/api/v1/sync/catalog', { params: { store_id: storeId, page_size: 1 } });
      } catch (probe: any) {
        if (probe?.response?.status === 404) {
          useCatalog = false;
          console.warn('[Sync] /sync/catalog unavailable; using legacy per-entity pulls.');
        }
      }

      const catalogEntities: Array<'catalog' | 'products' | 'product-stores' | 'price-list-products'> =
        useCatalog ? ['catalog'] : ['products', 'product-stores', 'price-list-products'];

      const entities: Array<'catalog' | 'products' | 'clients' | 'tax-rates' | 'categories' | 'invoices' | 'invoice-items' | 'quotes' | 'quote-items' | 'product-stores' | 'price-lists' | 'price-list-products' | 'pricing-rules'> = [
        ...catalogEntities.filter(e => e !== 'product-stores' && e !== 'price-list-products'),
        'clients',
        'tax-rates',
        'categories',
        'invoices',
        'invoice-items',
        'quotes',
        'quote-items',
        ...catalogEntities.filter(e => e === 'product-stores'),
        'price-lists',
        ...catalogEntities.filter(e => e === 'price-list-products'),
        'pricing-rules',
      ];

      let newestTimestamp = lastSyncTimestamp || 0;
      const failedEntities: string[] = [];
      for (const entity of entities) {
        let entitySince = lastSyncTimestamp;
        if (entity === 'quotes') {
          const hasSyncedQuotes = await db.syncState.get('last_sync_quotes');
          if (!hasSyncedQuotes) entitySince = undefined;
        } else if (entity === 'quote-items') {
          const hasSyncedQuoteItems = await db.syncState.get('last_sync_quote_items');
          if (!hasSyncedQuoteItems) entitySince = undefined;
        } else if (entity === 'invoice-items') {
          const hasSyncedInvoiceItems = await db.syncState.get('last_sync_invoice_items');
          if (!hasSyncedInvoiceItems) entitySince = undefined;
        } else if (entity === 'product-stores') {
          // Legacy path only. product_store.updated_at is not reliably moved by
          // every writer, so this pull cannot trust it and re-fetches the whole
          // store. The catalog path has no such problem: products.sync_touched_at
          // is trigger-maintained from product_store and price_list_products, so
          // a stock change is picked up by an indexed incremental scan.
          entitySince = undefined;
        } else if (entity === 'price-lists' || entity === 'price-list-products') {
          const hasSyncedPriceLists = await db.syncState.get('last_sync_price_lists');
          if (!hasSyncedPriceLists) {
            entitySince = undefined;
          }
        } else if (entity === 'pricing-rules') {
          const hasSyncedPricingRules = await db.syncState.get('last_sync_pricing_rules');
          if (!hasSyncedPricingRules) {
            entitySince = undefined;
          }
        }

        // A failure on one entity (rate limit, network blip, a huge catalog
        // timing out mid-page) must not prevent the remaining entities from
        // being attempted — previously any error here re-threw and aborted
        // the whole run, so e.g. a failure during `products` (entity #1)
        // silently starved `tax-rates` (#3) and `price-lists` (#7-8) even
        // though nothing was actually wrong with those entities.
        let entityTimestamp = 0;
        let entitySucceeded = false;
        try {
          entityTimestamp = await syncEntity(entity, storeId, entitySince);
          entitySucceeded = true;
        } catch (err) {
          console.warn(`Failed to sync entity: ${entity}. Continuing with remaining entities...`, err);
          failedEntities.push(entity);
        }

        // We only want to advance the global sync timestamp for our core entities,
        // so that product-stores and price-lists sync work independently and reliably.
        if (entitySucceeded) {
          if (entity !== 'quotes' && entity !== 'quote-items' && entity !== 'invoice-items' && entity !== 'product-stores' && entity !== 'price-lists' && entity !== 'price-list-products' && entity !== 'pricing-rules') {
            newestTimestamp = Math.max(newestTimestamp, entityTimestamp);
          } else if (entity === 'quotes') {
            await db.syncState.put({ key: 'last_sync_quotes', value: 'true' });
          } else if (entity === 'quote-items') {
            await db.syncState.put({ key: 'last_sync_quote_items', value: 'true' });
          } else if (entity === 'invoice-items') {
            await db.syncState.put({ key: 'last_sync_invoice_items', value: 'true' });
          } else if (entity === 'product-stores') {
            await db.syncState.put({ key: 'last_sync_product_stores', value: 'true' });
          } else if (entity === 'price-lists' || entity === 'price-list-products') {
            await db.syncState.put({ key: 'last_sync_price_lists', value: 'true' });
          } else if (entity === 'pricing-rules') {
            await db.syncState.put({ key: 'last_sync_pricing_rules', value: 'true' });
          }
        }

        // Delay between entities to prevent hitting rate limiters
        await new Promise(resolve => setTimeout(resolve, 200));
      }

      await db.syncState.put({ key: 'last_sync_timestamp', value: newestTimestamp });
      if (!failedEntities.some(entity => entity === 'catalog' || entity === 'products' || entity === 'product-stores')) {
        await db.syncState.put({ key: 'last_sync_store_id', value: storeId });
      }
      if (failedEntities.length > 0) {
        await db.syncState.put({ key: 'last_sync_status', value: 'partial' });
        await db.syncState.put({ key: 'last_sync_error', value: `Failed to sync: ${failedEntities.join(', ')}` });
        return { success: false, error: `Failed to sync: ${failedEntities.join(', ')}`, partial: true };
      }
      await db.syncState.put({ key: 'last_sync_status', value: 'success' });
      return { success: true };
    } catch (e: any) {
      console.error('Failed to pull online sync data', e);
      const errMsg = e.response?.data?.message || e.message || 'Sync connection failed';
      await db.syncState.put({ key: 'last_sync_status', value: 'failed' });
      await db.syncState.put({ key: 'last_sync_error', value: errMsg });
      return { success: false, error: errMsg };
    } finally {
      syncInFlight = false;
      setSyncing(false);
    }
  };

  const pushLocalInvoices = async (invoiceId?: string) => {
    if (pushInFlight) {
      const inFlightResult = await pushInFlight;

      // A checkout can be saved while a background batch is already in flight.
      // After that batch finishes, continue so the newly saved invoice is not
      // left waiting for the next scheduled sync. If that batch already
      // included it, return its official server mapping directly.
      if (!invoiceId) return { success: true, count: 0, mappings: {} };
      if (inFlightResult.mappings?.[invoiceId]) return inFlightResult;
    }

    const operation = pushLocalInvoicesInternal(invoiceId);
    pushInFlight = operation;
    try {
      return await operation;
    } finally {
      if (pushInFlight === operation) pushInFlight = null;
    }
  };

  /**
   * Push queued sales to the server.
   *
   * Naming an invoiceId is the manual path — straight after a checkout, or a
   * cashier retrying a rejected sale — and deliberately bypasses both the
   * backoff and the 'blocked' gate, since a person asking for it now is a
   * better signal than the schedule. A sweep with no id honours both.
   */
  const pushLocalInvoicesInternal = async (invoiceId?: string) => {
    const retryNow = now();
    let unsynced = invoiceId
      ? [await db.pendingInvoices.get(invoiceId)].filter((invoice): invoice is NonNullable<typeof invoice> => Boolean(invoice && invoice.is_synced === 0))
      : (await db.pendingInvoices.where('is_synced').equals(0).toArray())
          .filter(invoice => isDueForRetry(invoice, retryNow)
            || (isLocalClient(invoice.client_id) && invoice.sync_error?.includes(invoice.client_id)
                && isDueForClientRetry(invoice, retryNow)));
    if (unsynced.length === 0) return { success: true, count: 0, mappings: {} };
    const clients = await prepareDocumentClients(unsynced, 'invoices');
    unsynced = clients.ready;
    if (!unsynced.length) return { success: false, count: 0, mappings: {}, error: clients.failures[0] };

    const attemptTime = nowIso();
    await db.transaction('rw', db.pendingInvoices, async () => {
      for (const invoice of unsynced) {
        await db.pendingInvoices.update(invoice.id, {
          sync_status: 'syncing',
          sync_error: null,
          sync_attempts: (invoice.sync_attempts || 0) + 1,
          last_sync_attempt_at: attemptTime,
        });
      }
    });

    const storeId = unsynced[0].store_id;

    // Map each unsynced invoice to the format expected by the Laravel backend
    const createdInvoices = unsynced.map(invoice => {
      const issueDate = localIssueDate(invoice.created_at);
      const invoiceSubtotal = settledSubtotal(invoice.total, invoice.tax_amount);

      return {
        id: invoice.id,
        client_uuid: invoice.id,
        client_id: invoice.client_id,
        payment_type: invoice.payment_method.toLowerCase() === 'credit' ? 'credit' : 'cash',
        issue_date: issueDate,
        due_date: issueDate,
        subtotal: invoiceSubtotal,
        tax_amount: invoice.tax_amount,
        discount_amount: invoice.discount_amount,
        price_list_id: invoice.price_list_id ?? null,
        total: invoice.total,
        // Without this the server records the sale and no payment against it,
        // so every till sale sat in receivables as unpaid. Omitted rather than
        // sent half-filled when the terminal has no account for the method —
        // the server only creates a payment when both are present.
        occurred_at: invoice.created_at,
        ...(invoice.cash_session_id ? { cash_session_id: invoice.cash_session_id } : {}),
        ...(invoice.salesman_id ? { salesman_id: invoice.salesman_id, salesman_type: invoice.salesman_type ?? undefined } : {}),
        payment: invoice.payment_account_id
          ? {
              method: canonicalPaymentMethod(invoice.payment_method),
              account_id: invoice.payment_account_id,
              amount: invoice.total,
              ...(invoice.cash_tendered ? { cash_tendered: invoice.cash_tendered } : {}),
            }
          : undefined,
        items: invoice.items.map(item => {
          const taxRate = (item as any).tax_rate ?? 0;
          const itemDiscount = (item as any).discount_amount ?? 0;
          return {
            product_id: item.product_id,
            product_server_id: item.product_id,
            quantity: item.quantity,
            unit_price: item.price,
            discount_amount: itemDiscount,
            tax_amount: item.tax_amount,
            tax_rate: taxRate,
            // The rate's id, not just its number: a fixed-amount or compound
            // rate is a shape the bare percentage cannot carry, and the server
            // was left inferring it from the product — which loses a line that
            // overrode its own rate.
            tax_rate_id: (item as any).tax_rate_id ?? null,
            price_list_id: (item as any).price_list_id ?? null,
            // Why the discount happened. The server has always stored these;
            // the till simply never sent them, so a pushed line showed an
            // amount with no explanation on the invoice, the PDF or any
            // discount report.
            applied_rules: (item as any).applied_rules ?? [],
            manual_discount_type: (item as any).manual_discount_type ?? 'none',
            manual_discount_value: Number((item as any).manual_discount_value ?? 0),
            total: item.total ?? settledLineTotal(item.price, item.quantity, itemDiscount, item.tax_amount),
          };
        })
      };
    });

    try {
      const payload = {
        store_id: storeId,
        changes: {
          created: createdInvoices
        }
      };

      const response = await api.post('/api/v1/sync/invoices', payload);
      
      const idMappings = response.data.id_mappings || {};
      const errors = response.data.errors || [];
      const warnings: any[] = Array.isArray(response.data.warnings) ? response.data.warnings : [];
      const warningForInvoice = (invoiceId: string): string | null =>
        warnings.find((warning: any) => warning?.local_id === invoiceId)?.message ?? null;
      const errorForInvoice = (invoiceId: string) => {
        if (Array.isArray(errors)) {
          return errors.find((error: any) => error?.local_id === invoiceId) ?? errors[0];
        }
        return errors;
      };

      if (response.status === 200 || response.status === 207) {
        await db.transaction('rw', db.pendingInvoices, async () => {
          for (const invoice of unsynced) {
            const mapping = idMappings[invoice.id];
            if (mapping && mapping.server_id) {
              // Delete the old record with the local 'inv-' ID
              await db.pendingInvoices.delete(invoice.id);
              // Insert the new record with the server UUID as ID, and is_synced: 1
              await db.pendingInvoices.put({
                ...invoice,
                id: mapping.server_id,
                invoice_number: mapping.invoice_number,
                sequence: mapping.sequence ?? null,
                is_synced: 1,
                sync_status: 'synced',
                sync_error: null,
                sync_warning: warningForInvoice(invoice.id),
              });
            } else {
              const invoiceError = errorForInvoice(invoice.id);
              await db.pendingInvoices.update(invoice.id, {
                sync_status: statusAfterRejection(invoiceError),
                sync_error: formatInvoiceSyncError(invoiceError)
              });
            }
          }
        });

        const successCount = unsynced.filter(invoice => idMappings[invoice.id]?.server_id).length;
        if (successCount === unsynced.length) {
          return { success: clients.failures.length === 0, count: unsynced.length, mappings: idMappings, warnings, error: clients.failures[0] };
        } else {
          const failureCount = unsynced.length - successCount;
          const firstFailedInvoice = unsynced.find(invoice => !idMappings[invoice.id]?.server_id);
          const firstError = firstFailedInvoice ? errorForInvoice(firstFailedInvoice.id) : undefined;
          console.error('[Sync] Invoice push rejected:', JSON.stringify({
            status: response.status,
            id_mappings: idMappings,
            errors,
          }));
          return { 
            success: successCount > 0, 
            count: successCount, 
            mappings: idMappings,
            error: firstError
              ? formatInvoiceSyncError(firstError)
              : `${failureCount} ${failureCount === 1 ? 'factura no pudo' : 'facturas no pudieron'} sincronizarse. El servidor no devolvió un número de factura.`
          };
        }
      }
      
      const message = `El servidor respondió con el código HTTP ${response.status}.`;
      await db.pendingInvoices.bulkUpdate(unsynced.map(invoice => ({
        key: invoice.id,
        changes: { sync_status: 'failed', sync_error: message }
      })));
      return { success: false, error: message };
    } catch (e: any) {
      console.error('Failed to sync offline invoices', e);
      const errMsg = formatRequestError(e);
      const connectionError = !e?.response;
      const status = statusAfterRequestFailure(e?.response?.status);
      await db.pendingInvoices.bulkUpdate(unsynced.map(invoice => ({
        key: invoice.id,
        changes: connectionError
          ? { sync_status: 'pending', sync_error: null }
          : { sync_status: status, sync_error: errMsg }
      })));
      return { success: false, error: errMsg, connectionError };
    }
  };

  const pushLocalQuotes = async () => {
    if (quotePushInFlight) {
      return { success: false, error: 'La sincronización de cotizaciones ya está en curso.', count: 0 };
    }
    quotePushInFlight = true;
    try {
      const quoteRetryNow = now();
      let unsynced = (await db.quotes.where('is_synced').equals(0).toArray())
        .filter(quote => isDueForRetry(quote, quoteRetryNow));
      if (unsynced.length === 0) return { success: true, count: 0 };
      const clients = await prepareDocumentClients(unsynced, 'quotes');
      unsynced = clients.ready;
      if (!unsynced.length) return { success: false, count: 0, error: clients.failures[0] };

      const attemptTime = nowIso();
      await db.transaction('rw', db.quotes, async () => {
        for (const quote of unsynced) {
          await db.quotes.update(quote.id, {
            sync_status: 'syncing',
            sync_error: null,
            sync_attempts: (quote.sync_attempts || 0) + 1,
            last_sync_attempt_at: attemptTime,
          });
        }
      });

      const created = unsynced.map(quote => {
        return {
          id: quote.id,
          client_uuid: quote.id,
          client_id: quote.client_id,
          client_server_id: quote.client_id,
          status: quote.status || 'draft',
          issue_date: quote.created_at.split('T')[0],
          expiry_date: quote.valid_until.split('T')[0],
          subtotal: settledSubtotal(quote.total, quote.tax_amount),
          tax_amount: quote.tax_amount,
          discount_amount: quote.discount_amount,
          price_list_id: quote.price_list_id ?? null,
          total: quote.total,
          notes: quote.notes || null,
          items: quote.items.map(item => ({
            product_id: item.product_id,
            product_server_id: item.product_id,
            quantity: item.quantity,
            unit_price: item.price,
            discount_amount: item.discount_amount || 0,
            tax_amount: item.tax_amount,
            tax_rate: item.tax_rate,
            price_list_id: item.price_list_id ?? null,
            total: item.total ?? settledLineTotal(item.price, item.quantity, item.discount_amount || 0, item.tax_amount),
          })),
        };
      });

      try {
        const response = await api.post('/api/v1/sync/quotes', {
          store_id: unsynced[0].store_id,
          changes: { created },
        });
        const idMappings = response.data.id_mappings || {};
        const errors = response.data.errors || [];

        await db.transaction('rw', db.quotes, async () => {
          for (const quote of unsynced) {
            const mapping = idMappings[quote.id];
            if (mapping?.server_id) {
              await db.quotes.delete(quote.id);
              await db.quotes.put({
                ...quote,
                id: mapping.server_id,
                quote_number: mapping.quote_number,
                items: [],
                is_synced: 1,
                sync_status: 'synced',
                sync_error: null,
              });
            } else {
              const quoteError = errors.find((error: any) => error.local_id === quote.id);
              await db.quotes.update(quote.id, {
                sync_status: statusAfterRejection(quoteError),
                sync_error: formatQuoteSyncError(quoteError),
              });
            }
          }
        });

        const successCount = Object.keys(idMappings).length;
        const failureCount = unsynced.length - successCount;
        return {
          success: failureCount === 0 && clients.failures.length === 0,
          count: successCount,
          error: failureCount > 0
            ? `${failureCount} ${failureCount === 1 ? 'cotización no pudo' : 'cotizaciones no pudieron'} sincronizarse.`
            : clients.failures[0],
        };
      } catch (error: any) {
        const message = formatRequestError(error).replace(/factura/g, 'cotización');
        const connectionError = !error?.response;
        const status = statusAfterRequestFailure(error?.response?.status);
        await db.quotes.bulkUpdate(unsynced.map(quote => ({
          key: quote.id,
          changes: connectionError
            ? { sync_status: 'pending' as const, sync_error: null }
            : { sync_status: status, sync_error: message },
        })));
        return { success: false, count: 0, error: message, connectionError };
      }
    } finally {
      quotePushInFlight = false;
    }
  };

  return { pullAllData, pushLocalInvoices, pushLocalQuotes, syncing };
}
