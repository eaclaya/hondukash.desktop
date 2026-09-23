import axios from 'axios';
import api from './axios';
import { db } from './db';
import { statusAfterRequestFailure } from './sync_retry';
import { t } from './i18n';

const inFlight = new Map<string, Promise<string>>();
const mappingKey = (id: string) => `clientMapping:${id}`;
export const isLocalClient = (id: string): boolean => id.startsWith('c-local-');

export function resolveClientId(id: string, storeId: string): Promise<string> {
  if (!isLocalClient(id)) return Promise.resolve(id);
  const running = inFlight.get(id);
  if (running) return running;
  const operation = syncClient(id, storeId).finally(() => inFlight.delete(id));
  inFlight.set(id, operation);
  return operation;
}

async function syncClient(id: string, storeId: string): Promise<string> {
  const mapped = (await db.syncState.get(mappingKey(id)))?.value;
  if (typeof mapped === 'string' && mapped && !isLocalClient(mapped)) return mapped;
  const client = await db.clients.get(id);
  if (!client) throw new Error(t('clientSyncMissing', { id }));
  const response = await api.post('/api/v1/sync/clients', {
    store_id: storeId,
    changes: { created: [{ id, client_uuid: id, name: client.name, email: client.email,
      phone: client.phone, tax_id: client.identification_number }] },
  });
  const serverId = response.data?.id_mappings?.[id];
  if (typeof serverId !== 'string' || !serverId || isLocalClient(serverId)) {
    const failure = response.data?.errors?.find((entry: any) => entry.local_id === id);
    const message = Object.values(failure?.errors ?? {}).flat().find(value => typeof value === 'string');
    throw new Error(typeof message === 'string' ? message : t('clientSyncMissing', { id }));
  }
  await db.transaction('rw', [db.clients, db.pendingInvoices, db.quotes, db.syncState], async () => {
    await db.syncState.put({ key: mappingKey(id), value: serverId });
    const existing = await db.clients.get(serverId);
    await db.clients.put({ ...client, ...existing, id: serverId });
    await db.clients.delete(id);
    const remap = (document: { client_id: string; sync_status?: string; sync_error?: string | null; last_sync_attempt_at?: string | null }) => {
      document.client_id = serverId;
      if (document.sync_status === 'blocked' && document.sync_error?.includes(id)) {
        document.sync_status = 'pending';
        document.sync_error = null;
        document.last_sync_attempt_at = null;
      }
    };
    await db.pendingInvoices.where('client_id').equals(id).modify(remap);
    await db.quotes.where('client_id').equals(id).modify(remap);
    const held = await db.syncState.get('heldCarts');
    if (Array.isArray(held?.value)) {
      await db.syncState.put({ key: 'heldCarts', value: held.value.map(cart => cart.clientId === id ? { ...cart, clientId: serverId } : cart) });
    }
  });
  return serverId;
}

export async function prepareDocumentClients<T extends { id: string; client_id: string; store_id: string }>(documents: T[], kind: 'invoices' | 'quotes') {
  const ready: T[] = [];
  const failures: string[] = [];
  for (const document of documents) {
    try {
      ready.push({ ...document, client_id: await resolveClientId(document.client_id, document.store_id) });
    } catch (error) {
      const message = axios.isAxiosError(error)
        ? error.response?.data?.message || t('clientSyncConnection')
        : error instanceof Error ? error.message : t('clientSyncConnection');
      const table = kind === 'invoices' ? db.pendingInvoices : db.quotes;
      await table.update(document.id, {
        sync_status: axios.isAxiosError(error) ? statusAfterRequestFailure(error.response?.status) : 'blocked',
        sync_error: message,
        last_sync_attempt_at: new Date().toISOString(),
      });
      failures.push(message);
    }
  }
  return { ready, failures };
}
