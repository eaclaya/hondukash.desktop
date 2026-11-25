import axios from 'axios';
import api from './axios';
import { db } from './db';
import { statusAfterRequestFailure } from './sync_retry';
import { approvalStatusesFrom, awaitsApproval } from './client_approval';
import { nowIso } from './clock';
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
  const approvalStatus = approvalStatusesFrom(response.data)[id] ?? null;
  await db.transaction('rw', [db.clients, db.pendingInvoices, db.quotes, db.syncState], async () => {
    await db.syncState.put({ key: mappingKey(id), value: serverId });
    const existing = await db.clients.get(serverId);
    await db.clients.put({
      ...client,
      ...existing,
      id: serverId,
      ...(approvalStatus === null ? {} : { approval_status: approvalStatus }),
    });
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

/**
 * Resolve each document's client to a server id, holding back the ones whose client could not
 * be pushed.
 *
 * A held-back document counts the failure against `client_sync_attempts`, so it waits out a
 * backoff: uncounted, `backoffFor(0)` left it due on every sweep, re-posting seconds apart.
 * Not against `sync_attempts` — the document itself never left, so it stays editable.
 *
 * A client the server has not approved is held the same way, but as 'failed'
 * rather than 'blocked'. The distinction is the whole point of the hold: the
 * push would refuse this document `invalid`, which is not retryable, while the
 * approval it waits on changes on the server without anyone touching the
 * terminal — so the sweep has to pick the document up again once a later pull
 * shows the client active.
 */
export async function prepareDocumentClients<T extends { id: string; client_id: string; store_id: string; client_sync_attempts?: number }>(documents: T[], kind: 'invoices' | 'quotes') {
  const ready: T[] = [];
  const failures: string[] = [];
  for (const document of documents) {
    try {
      const clientId = await resolveClientId(document.client_id, document.store_id);
      const client = await db.clients.get(clientId);

      if (awaitsApproval(client)) {
        const message = t('clientAwaitingApproval', { name: client?.name ?? clientId });
        const table = kind === 'invoices' ? db.pendingInvoices : db.quotes;
        await table.update(document.id, {
          sync_status: 'failed',
          sync_error: message,
          client_sync_attempts: (document.client_sync_attempts || 0) + 1,
          last_sync_attempt_at: nowIso(),
        });
        failures.push(message);
        continue;
      }

      ready.push({ ...document, client_id: clientId });
    } catch (error) {
      const message = axios.isAxiosError(error)
        ? error.response?.data?.message || t('clientSyncConnection')
        : error instanceof Error ? error.message : t('clientSyncConnection');
      const table = kind === 'invoices' ? db.pendingInvoices : db.quotes;
      await table.update(document.id, {
        sync_status: axios.isAxiosError(error) ? statusAfterRequestFailure(error.response?.status) : 'blocked',
        sync_error: message,
        client_sync_attempts: (document.client_sync_attempts || 0) + 1,
        last_sync_attempt_at: nowIso(),
      });
      failures.push(message);
    }
  }
  return { ready, failures };
}

/**
 * Send the clients this terminal edited to the server.
 *
 * The edit form wrote the row and said "saved"; nothing pushed it, so a change
 * to a client the server already knows about never left the terminal and the
 * two copies diverged silently — the RTN among them.
 *
 * `changes.updated` has always been accepted: AppSyncService applies name,
 * type, tax_id, email, phone and address, and keeps its own copy when the
 * server's `updated_at` is newer. It drops nulls, so clearing a field here does
 * not clear it there.
 */
export async function pushClientEdits(storeId: string): Promise<{ sent: number; refused: number }> {
  const dirty = (await db.clients.toArray()).filter(
    client => client.sync_status === 'pending' && !isLocalClient(client.id)
  );
  if (dirty.length === 0) return { sent: 0, refused: 0 };

  const response = await api.post('/api/v1/sync/clients', {
    store_id: storeId,
    changes: {
      updated: dirty.map(client => ({
        server_id: client.id,
        name: client.name,
        email: client.email,
        phone: client.phone,
        tax_id: client.identification_number,
        updated_at: client.updated_at,
      })),
    },
  });

  const refused = new Set<string>(
    (response.data?.errors ?? [])
      .filter((entry: any) => entry?.action === 'updated' && typeof entry?.local_id === 'string')
      .map((entry: any) => entry.local_id as string)
  );

  const accepted = dirty.filter(client => !refused.has(client.id));
  if (accepted.length > 0) {
    await db.clients.bulkPut(accepted.map(client => ({ ...client, sync_status: 'synced' as const })));
  }

  return { sent: accepted.length, refused: refused.size };
}
