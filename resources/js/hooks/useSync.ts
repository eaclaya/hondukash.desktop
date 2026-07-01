import { useState } from 'react';
import api from '../lib/axios';
import { db } from '../lib/db';

export function useSync() {
  const [syncing, setSyncing] = useState(false);

  const syncEntity = async (
    entityName: 'products' | 'clients' | 'tax-rates' | 'categories' | 'invoices' | 'product-stores' | 'price-lists' | 'price-list-products',
    storeId: string,
    sinceTimestamp?: number
  ) => {
    let hasMore = true;
    let cursor: string | null = null;
    let latestTimestamp = sinceTimestamp || 0;

    while (hasMore) {
      const params: Record<string, any> = {
        store_id: storeId,
        limit: 500,
      };

      if (sinceTimestamp) params.last_pulled_at = sinceTimestamp;
      if (cursor) params.cursor = cursor;

      const response = await api.get(`/api/v1/sync/${entityName}`, { params });
      const { changes, pagination, timestamp } = response.data;

      latestTimestamp = Math.max(latestTimestamp, timestamp);
      const apiKey = entityName === 'tax-rates' ? 'tax_rates' : 
                     entityName === 'product-stores' ? 'product_stores' : 
                     entityName === 'price-lists' ? 'price_lists' : 
                     entityName === 'price-list-products' ? 'price_list_products' : 
                     entityName;
      const entityChanges = changes[apiKey] || { created: [], updated: [], deleted: [] };
      console.log(`[Sync Debug] Pulled entity: ${entityName}. API key: ${apiKey}. Created count: ${entityChanges.created?.length || 0}. Updated: ${entityChanges.updated?.length || 0}`);

      // Dexie table reference
      const table = entityName === 'invoices' ? db.pendingInvoices : 
                    entityName === 'product-stores' ? db.products : 
                    entityName === 'price-lists' ? db.priceLists : 
                    entityName === 'price-list-products' ? db.priceListProducts : 
                    entityName === 'tax-rates' ? (db as any)['tax-rates'] : 
                    (db as any)[entityName];

      await db.transaction('rw', [table], async () => {
        if (entityName === 'product-stores') {
          const upserts = [...entityChanges.created, ...entityChanges.updated];
          for (const ps of upserts) {
            const exists = await db.products.get(ps.product_id);
            if (exists) {
              await db.products.update(ps.product_id, { quantity: ps.quantity });
            }
          }
        } else {
          if (entityChanges.deleted.length > 0) {
            await table.bulkDelete(entityChanges.deleted);
          }
          let upserts = [...entityChanges.created, ...entityChanges.updated];
          if (entityName === 'invoices') {
            upserts = upserts.map(inv => ({
              id: inv.id,
              client_id: inv.client_id,
              store_id: inv.store_id,
              total: inv.total,
              tax_amount: inv.tax_amount,
              discount_amount: inv.discount_amount,
              payment_method: (inv.payment_type || 'CASH').toUpperCase(),
              invoice_number: inv.invoice_number,
              payment_type: inv.payment_type,
              items: inv.items || [],
              created_at: inv.created_at,
              is_synced: 1
            }));
          }
          if (upserts.length > 0) {
            await table.bulkPut(upserts);
          }
        }
      });

      hasMore = pagination?.has_more || false;
      cursor = pagination?.next_cursor || null;
      if (hasMore) {
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    }

    return latestTimestamp;
  };

  const pullAllData = async (storeId: string) => {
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

      const lastSyncRecord = await db.syncState.get('last_sync_timestamp');
      const lastSyncTimestamp = lastSyncRecord?.value;

      const entities: Array<'products' | 'clients' | 'tax-rates' | 'categories' | 'invoices' | 'product-stores' | 'price-lists' | 'price-list-products'> = [
        'products',
        'clients',
        'tax-rates',
        'categories',
        'invoices',
        'product-stores',
        'price-lists',
        'price-list-products',
      ];

      let newestTimestamp = lastSyncTimestamp || 0;
      for (const entity of entities) {
        let entitySince = lastSyncTimestamp;
        if (entity === 'product-stores') {
          const hasSyncedStores = await db.syncState.get('last_sync_product_stores');
          if (!hasSyncedStores) {
            entitySince = undefined;
          }
        } else if (entity === 'price-lists' || entity === 'price-list-products') {
          const hasSyncedPriceLists = await db.syncState.get('last_sync_price_lists');
          if (!hasSyncedPriceLists) {
            entitySince = undefined;
          }
        }

        const entityTimestamp = await syncEntity(entity, storeId, entitySince);
        
        // We only want to advance the global sync timestamp for our core entities,
        // so that product-stores and price-lists sync work independently and reliably.
        if (entity !== 'product-stores' && entity !== 'price-lists' && entity !== 'price-list-products') {
          newestTimestamp = Math.max(newestTimestamp, entityTimestamp);
        } else if (entity === 'product-stores') {
          await db.syncState.put({ key: 'last_sync_product_stores', value: 'true' });
        } else if (entity === 'price-lists' || entity === 'price-list-products') {
          await db.syncState.put({ key: 'last_sync_price_lists', value: 'true' });
        }

        // Delay between entities to prevent hitting rate limiters
        await new Promise(resolve => setTimeout(resolve, 200));
      }

      await db.syncState.put({ key: 'last_sync_timestamp', value: newestTimestamp });
      await db.syncState.put({ key: 'last_sync_status', value: 'success' });
      return { success: true };
    } catch (e: any) {
      console.error('Failed to pull online sync data', e);
      const errMsg = e.response?.data?.message || e.message || 'Sync connection failed';
      await db.syncState.put({ key: 'last_sync_status', value: 'failed' });
      await db.syncState.put({ key: 'last_sync_error', value: errMsg });
      return { success: false, error: errMsg };
    } finally {
      setSyncing(false);
    }
  };

  const pushLocalInvoices = async () => {
    const unsynced = await db.pendingInvoices.where('is_synced').equals(0).toArray();
    if (unsynced.length === 0) return { success: true, count: 0 };

    const storeId = unsynced[0].store_id;

    const localClients = await db.clients.toArray();
    const defaultClientId = localClients.length > 0 ? localClients[0].id : null;

    // Map each unsynced invoice to the format expected by the Laravel backend
    const createdInvoices = unsynced.map(invoice => {
      const issueDate = new Date(invoice.created_at).toISOString().split('T')[0];
      const invoiceSubtotal = (invoice as any).subtotal ?? (invoice.total - invoice.tax_amount + invoice.discount_amount);

      let finalClientId = invoice.client_id;
      if ((finalClientId === 'c-1' || finalClientId.length < 10) && defaultClientId) {
        finalClientId = defaultClientId;
      }

      return {
        id: invoice.id,
        client_id: finalClientId,
        payment_type: invoice.payment_method.toLowerCase() === 'credit' ? 'credit' : 'cash',
        issue_date: issueDate,
        due_date: issueDate,
        subtotal: invoiceSubtotal,
        tax_amount: invoice.tax_amount,
        discount_amount: invoice.discount_amount,
        total: invoice.total,
        items: invoice.items.map(item => {
          const itemSubtotal = item.price * item.quantity;
          const taxRate = (item as any).tax_rate ?? 15.0; 
          return {
            product_id: item.product_id,
            product_server_id: item.product_id,
            quantity: item.quantity,
            unit_price: item.price,
            tax_amount: item.tax_amount,
            tax_rate: taxRate,
            total: itemSubtotal + item.tax_amount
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
                is_synced: 1
              });
            } else if (response.status === 200) {
              // Fallback
              await db.pendingInvoices.update(invoice.id, { is_synced: 1 });
            }
          }
        });

        const successCount = Object.keys(idMappings).length;
        if (response.status === 200 || successCount === unsynced.length) {
          return { success: true, count: unsynced.length };
        } else {
          const formattedErrors = errors.map((err: any) => {
            const detail = typeof err.errors === 'object' ? JSON.stringify(err.errors) : err.errors;
            return `Invoice ${err.local_id}: ${detail}`;
          }).join('; ');
          return { 
            success: successCount > 0, 
            count: successCount, 
            error: `Push failed for some records: ${formattedErrors}` 
          };
        }
      }
      
      return { success: false, error: `Server returned status code ${response.status}` };
    } catch (e: any) {
      console.error('Failed to sync offline invoices', e);
      const errMsg = e.response?.data?.message || e.message || 'Failed pushing invoices';
      return { success: false, error: errMsg };
    }
  };

  return { pullAllData, pushLocalInvoices, syncing };
}
