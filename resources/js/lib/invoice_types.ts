import { INVOICE_CREATE, rightsBelongToStore, type PermissionSet, type StoreScope } from './permissions';

/**
 * The kind of document a sale is, which the till could not choose at all.
 *
 * A tenant invents its own sale types — a remission, a donation, a service
 * order — each with its own numbering, its own permission, and its own answer
 * to two questions the sale path cares about: whether it moves stock as it is
 * created and whether it posts to the client's account then. Every sale this
 * terminal pushed was the system invoice type, because it sent no
 * `invoice_type_id` and `AppSyncService::pushedInvoiceType` reads an absent one
 * as `InvoiceType::systemDefault()`.
 *
 * `config.invoices.types` has carried the whole list all along, already
 * filtered to the types this user may create in the store the configuration was
 * pulled for (`AppSyncController::sellableInvoiceTypes`, which applies
 * `DocumentTypeGate::allows($type, 'create')`). Three things follow from
 * choosing one, and the push does none of them:
 *
 * - **the id goes on the payload.** A named type must exist and must be a sale
 *   (`affects_account`), or the document is refused `invalid`; the system type
 *   is named by sending nothing, which is what a sale filed under it does.
 * - **the type's defaults are applied here.** `TypeDefaults::fill` runs on the
 *   web's own routes only (`InvoiceStoreRequest`, `QuoteController`), never on
 *   `/sync/invoices`, so a type whose default is a price list or a credit term
 *   gets neither unless the device applies it.
 * - **the permission is checked here.** The push refuses a custom type the
 *   actor lacks `documents.<code>:create` for as `rejected` — not retryable,
 *   with the receipt already printed (gap A4).
 *
 * What the till must *not* do is number the document. A non-fiscal type is
 * numbered by its prefix and spends no CAI; either way the server numbers it
 * and the terminal renders the `sequence` that comes back (`A §5`).
 */

export interface InvoiceTypeDefaults {
  /** Already checked by the server for active, visible and layer-enabled (`TypeDefaults::priceListId`). */
  price_list_id: string | null;
  /** 'cash' or 'credit' for a financial type, null for one that posts nothing. */
  payment_type: string | null;
  /** The term, sent only when the default payment type is credit. */
  due_in_days: number | null;
}

export interface InvoiceTypeOption {
  id: string;
  code: string;
  name: string;
  prefix: string | null;
  is_system: boolean;
  /** Whether the type draws a fiscal sequence. Rendered, never acted on: the server numbers. */
  uses_sequences: boolean;
  /** Whether the push takes the stock itself (`AppSyncService::takesStockAtCreation`). */
  stock_at_creation: boolean;
  /** `$postsNow` in the server's credit signature (`InvoiceAccountPosting::defersToStep`). */
  account_at_creation: boolean;
  defaults: InvoiceTypeDefaults;
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;

const flag = (value: unknown, fallback: boolean): boolean =>
  typeof value === 'boolean' ? value : fallback;

const days = (value: unknown): number | null => {
  const term = Math.trunc(Number(value));

  return Number.isFinite(term) && term > 0 ? term : null;
};

function readDefaults(value: unknown): InvoiceTypeDefaults {
  const sent = (value ?? {}) as { price_list_id?: unknown; payment_type?: unknown; due_in_days?: unknown };

  return {
    price_list_id: text(sent.price_list_id),
    payment_type: text(sent.payment_type),
    due_in_days: days(sent.due_in_days),
  };
}

/**
 * The sale types the configuration carries, in the order the server sent them
 * (the system type first, then the tenant's own by `sort_order`).
 *
 * A row with no id or code is dropped rather than guessed at: the id is what
 * the push files the document under and the code is what its permission is
 * named after.
 */
export function readInvoiceTypes(appConfig: unknown): InvoiceTypeOption[] {
  const types = (appConfig as { invoices?: { types?: unknown } } | null)?.invoices?.types;
  if (!Array.isArray(types)) return [];

  return types.flatMap((row: unknown) => {
    const sent = (row ?? {}) as Record<string, unknown>;
    const id = text(sent.id);
    const code = text(sent.code);
    if (!id || !code) return [];

    return [{
      id,
      code,
      name: text(sent.name) ?? code,
      prefix: text(sent.prefix),
      is_system: flag(sent.is_system, false),
      uses_sequences: flag(sent.uses_sequences, false),
      stock_at_creation: flag(sent.stock_at_creation, true),
      account_at_creation: flag(sent.account_at_creation, true),
      defaults: readDefaults(sent.defaults),
    }];
  });
}

export const systemInvoiceType = (types: InvoiceTypeOption[]): InvoiceTypeOption | null =>
  types.find(type => type.is_system) ?? null;

export const invoiceTypeById = (types: InvoiceTypeOption[], id: string | null | undefined): InvoiceTypeOption | null =>
  (id ? types.find(type => type.id === id) : undefined) ?? null;

/** The permission a custom type's CRUD lives under (`DocumentTypePermissions::crudModule`). */
export const documentTypePermission = (code: string, verb: string): string => `documents.${code}:${verb}`;

/**
 * Whether this user may raise a document of this type.
 *
 * `invoices:create` is asked of every pushed sale whatever its type — the push
 * checks it first and refuses `rejected` (`ASS:1075`, `:1092`) — and a custom
 * type then wants `documents.<code>:create` as well, which the push checks
 * straight after. A system type keeps the module it has always had, so a plain
 * sale is the one right and nothing new.
 *
 * A custom type is also held to the store the rights were read for. Rights are
 * per store (Spatie's team id is the store id) and the type list itself was
 * resolved in the store the configuration was pulled for, so a terminal that
 * cannot say which store that was cannot say either that this type is one to
 * offer — and the system type, which needs no custom right, still is.
 */
export function mayCreateInvoiceType(type: InvoiceTypeOption, held: PermissionSet, scope: StoreScope): boolean {
  if (!held.holds(INVOICE_CREATE)) return false;
  if (type.is_system) return true;

  return rightsBelongToStore(scope) && held.holds(documentTypePermission(type.code, 'create'));
}

/** The types to put in front of the cashier: those they may raise, here, in this store. */
export const sellableInvoiceTypes = (
  types: InvoiceTypeOption[],
  held: PermissionSet,
  scope: StoreScope,
): InvoiceTypeOption[] => types.filter(type => mayCreateInvoiceType(type, held, scope));

/**
 * The type a sale is actually filed under.
 *
 * A chosen type that is no longer sellable — a right withdrawn mid-shift, a
 * type the tenant retired, a store switched under a terminal — falls back to
 * the system type rather than being pushed and refused. Null when the
 * configuration lists no type at all, where the push resolves the system
 * default itself.
 */
export function chosenInvoiceType(
  types: InvoiceTypeOption[],
  id: string | null | undefined,
  held: PermissionSet,
  scope: StoreScope,
): InvoiceTypeOption | null {
  const chosen = invoiceTypeById(types, id);

  if (chosen && mayCreateInvoiceType(chosen, held, scope)) return chosen;

  return systemInvoiceType(types);
}

/**
 * The id a sale of this type is pushed with: the type's own, or none for the
 * system type.
 *
 * Sending nothing is how a document names the system type
 * (`AppSyncService::pushedInvoiceType`), and it is the safer of the two: an id
 * the server cannot find is refused `invalid`, so a terminal holding a stale
 * configuration should not name a type it did not have to name.
 */
export const pushedInvoiceTypeId = (type: InvoiceTypeOption | null): string | null =>
  type && !type.is_system ? type.id : null;

/**
 * Whether a sale of this type moves stock as it is created.
 *
 * `validateInvoiceData` validates stock only when it does, and the web's own
 * save leaves it to a later step otherwise — so a terminal that refused on
 * stock anyway would refuse at the counter sales both sides take. An unknown
 * type takes stock, which is what every sale this till has ever rung did.
 */
export const takesStockAtCreation = (type: InvoiceTypeOption | null): boolean =>
  type === null || type.stock_at_creation;
