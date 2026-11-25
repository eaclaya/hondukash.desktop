/**
 * The counter sale: who a walk-in is billed to, and the name that gets printed.
 *
 * A shop sells to people who are not on its books. The web does not invent a
 * client record for them — it bills an *anchor* client (the tenant's walk-in or
 * default account) and carries the name the cashier typed on the document
 * itself, in `meta`. This module is the port of the two pieces of server code
 * that decide all of it: `DocumentClient` (`app/Support/Documents`) and the
 * `is_walk_in` / `is_preselected` flags `/api/v1/sync/clients` already sends.
 *
 * Two things the server does that are deliberately *not* reproduced:
 *
 * - `DocumentClient::anchorClient()` reads `meta->>'source'` and prefers
 *   `walk_in`, then `lael_default`, then `shopify_default`. The feed collapses
 *   all three into one boolean, so a terminal holding two of them cannot know
 *   the server's order. It takes the lowest id instead — the order the feed
 *   pages in — which is at least stable between sales rather than whichever row
 *   Dexie happened to hand back first.
 * - That lookup does not check `is_active` for a `meta.source` client. The
 *   push does: `validateDocumentData` refuses any document whose client is not
 *   `is_active`, as `client_not_found` / `invalid`. An inactive anchor is
 *   therefore a sale the server would throw away, so it is not offered here.
 */

export interface CounterSaleClient {
  id: string;
  name?: string | null;
  is_active?: number | boolean | null;
  is_walk_in?: number | boolean | null;
  is_preselected?: number | boolean | null;
}

/** `client_name` max 255, `client_tax_id` max 20 (`InvoiceStoreRequest.php:122-123`). */
export const TYPED_NAME_MAX = 255;
export const TYPED_TAX_ID_MAX = 20;

/** The typed-client keys, as `DocumentClient::NAME_KEY` / `TAX_ID_KEY` name them. */
export const TYPED_NAME_KEY = 'client_name';
export const TYPED_TAX_ID_KEY = 'client_tax_id';

export interface TypedClient {
  client_name?: string | null;
  client_tax_id?: string | null;
}

const flagged = (value: unknown): boolean =>
  value === true || value === 1 || value === '1' || value === 'true';

const notInactive = (client: CounterSaleClient): boolean =>
  client.is_active === undefined || client.is_active === null || flagged(client.is_active);

const lowestId = <T extends CounterSaleClient>(clients: T[]): T | null =>
  clients.length === 0 ? null : clients.reduce((lowest, client) => client.id < lowest.id ? client : lowest);

const typedText = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.trim().slice(0, max) : '';

/**
 * The client a fresh sale starts on: `TenantClientService::getPreselectedClient()`,
 * which the web create page receives as `selectedClient`.
 *
 * Only one is expected and the server takes `->first()`; a terminal holding
 * more than one picks the same row every time rather than a different one per
 * sale.
 */
export function preselectedClientOf<T extends CounterSaleClient>(clients: T[]): T | null {
  return lowestId(clients.filter(client => flagged(client.is_preselected) && notInactive(client)));
}

/**
 * The client a typed name is billed to: `DocumentClient::anchorClient()`, which
 * prefers a walk-in account and falls back to the preselected one.
 *
 * Null means the tenant has no such client, and then the typed-name option is
 * not offered at all — the web does the same
 * (`allowTypedName={Boolean(defaultClient)}`), because there would be nothing
 * to put in `client_id`.
 */
export function anchorClientOf<T extends CounterSaleClient>(clients: T[]): T | null {
  const walkIn = lowestId(clients.filter(client => flagged(client.is_walk_in) && notInactive(client)));

  return walkIn ?? preselectedClientOf(clients);
}

/**
 * The typed-client fields a document carries, or none when no name was typed:
 * `DocumentClient::apply()`.
 *
 * A blank name drops the tax id with it, which is how choosing a real client
 * clears a name typed earlier. A tax id without a name is not a counter sale.
 */
export function typedClientFields(name: unknown, taxId: unknown): TypedClient {
  const typedName = typedText(name, TYPED_NAME_MAX);
  if (typedName === '') return {};

  const typedTaxId = typedText(taxId, TYPED_TAX_ID_MAX);

  return typedTaxId === ''
    ? { [TYPED_NAME_KEY]: typedName }
    : { [TYPED_NAME_KEY]: typedName, [TYPED_TAX_ID_KEY]: typedTaxId };
}

/** Whether a document is a counter sale: `DocumentClient::isTyped()`. */
export function isTypedClient(typed: TypedClient | null | undefined): boolean {
  return typedText(typed?.client_name, TYPED_NAME_MAX) !== '';
}

/** The name a document shows: `DocumentClient::displayName()`. */
export function documentClientName(
  typed: TypedClient | null | undefined,
  clientName: string | null | undefined,
): string | null {
  const typedName = typedText(typed?.client_name, TYPED_NAME_MAX);

  return typedName !== '' ? typedName : (clientName ?? null);
}

/**
 * The tax id a document shows: `DocumentClient::taxId()`.
 *
 * A typed name owns the tax id. Printing the anchor account's RTN on someone
 * else's factura is a compliance problem rather than a cosmetic one, so a
 * counter sale with no RTN typed prints none — it does not fall back.
 *
 * Numbering is the other way round: the sequence is chosen from the *anchor*
 * client's `tax_id` (`AppSyncService.php:1391` passes `! empty($client->tax_id)`
 * to `generateInvoiceNumber`), and the server does that numbering, so a
 * terminal must never infer a number from the typed RTN.
 */
export function documentClientTaxId(
  typed: TypedClient | null | undefined,
  clientTaxId: string | null | undefined,
): string | null {
  if (!isTypedClient(typed)) return clientTaxId ?? null;

  const typedTaxId = typedText(typed?.client_tax_id, TYPED_TAX_ID_MAX);

  return typedTaxId !== '' ? typedTaxId : null;
}
