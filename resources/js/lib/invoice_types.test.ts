import { describe, expect, it } from 'vitest';
import { readPermissions } from './permissions';
import {
  chosenInvoiceType, documentTypePermission, invoiceTypeById, mayCreateInvoiceType,
  pushedInvoiceTypeId, readInvoiceTypes, sellableInvoiceTypes, systemInvoiceType,
  takesStockAtCreation,
} from './invoice_types';

const config = (types: unknown[], permissions: string[] = ['invoices:create']) => ({
  invoices: { types },
  user: { role: 'Vendedor', permissions },
});

const systemRow = {
  id: 'type-invoice', code: 'invoice', name: 'Factura', prefix: 'FA', is_system: true,
  uses_sequences: true, affects_stock: true, stock_at_creation: true, account_at_creation: true,
  defaults: { price_list_id: null, payment_type: 'cash', due_in_days: null },
};

const remissionRow = {
  id: 'type-remission', code: 'remision', name: 'Remisión', prefix: 'RM', is_system: false,
  uses_sequences: false, affects_stock: true, stock_at_creation: false, account_at_creation: false,
  defaults: { price_list_id: 'list-mayoreo', payment_type: 'credit', due_in_days: 45 },
};

const here = { permissionsStoreId: 'store-1', activeStoreId: 'store-1' };

describe('the sale types a configuration carries', () => {
  it('reads each type with what it does on creation and the defaults the web form would fill', () => {
    const [system, remission] = readInvoiceTypes(config([systemRow, remissionRow]));

    expect(system).toMatchObject({ id: 'type-invoice', code: 'invoice', is_system: true, uses_sequences: true, stock_at_creation: true, account_at_creation: true });
    expect(remission).toMatchObject({ id: 'type-remission', prefix: 'RM', is_system: false, uses_sequences: false, stock_at_creation: false, account_at_creation: false });
    expect(remission.defaults).toEqual({ price_list_id: 'list-mayoreo', payment_type: 'credit', due_in_days: 45 });
  });

  it('drops a row with no id or no code rather than guessing one', () => {
    expect(readInvoiceTypes(config([{ ...systemRow, id: null }, { ...remissionRow, code: '' }]))).toEqual([]);
  });

  it('reads an unsent flag the way every sale this till has ever rung behaved', () => {
    const [type] = readInvoiceTypes(config([{ id: 't', code: 'c' }]));

    expect(type).toMatchObject({ stock_at_creation: true, account_at_creation: true, is_system: false });
    expect(type.defaults).toEqual({ price_list_id: null, payment_type: null, due_in_days: null });
  });

  it('knows nothing from a configuration that has not been pulled', () => {
    expect(readInvoiceTypes(null)).toEqual([]);
    expect(readInvoiceTypes({ invoices: {} })).toEqual([]);
  });

  it('finds the system type and a type by id', () => {
    const types = readInvoiceTypes(config([systemRow, remissionRow]));

    expect(systemInvoiceType(types)?.id).toBe('type-invoice');
    expect(invoiceTypeById(types, 'type-remission')?.code).toBe('remision');
    expect(invoiceTypeById(types, 'gone')).toBeNull();
  });
});

describe('the types a cashier may raise', () => {
  const types = readInvoiceTypes(config([systemRow, remissionRow]));

  it('names a custom type permission after its own code, as the server does', () => {
    expect(documentTypePermission('remision', 'create')).toBe('documents.remision:create');
  });

  /** The push refuses a custom type the actor lacks the right for as `rejected`, not retryable. */
  it('offers a custom type only to a holder of its own create right', () => {
    const without = readPermissions(config([], ['invoices:create']), null);
    const with_ = readPermissions(config([], ['invoices:create', 'documents.remision:create']), null);

    expect(sellableInvoiceTypes(types, without, here).map(type => type.code)).toEqual(['invoice']);
    expect(sellableInvoiceTypes(types, with_, here).map(type => type.code)).toEqual(['invoice', 'remision']);
  });

  /**
   * Rights are held per store and the list itself was resolved in the store the
   * configuration was pulled for, so a terminal that cannot say which store
   * that was cannot offer a type that needs a right of its own.
   */
  it('withholds a custom type while the store the rights were read for is unknown or stale', () => {
    const held = readPermissions(config([], ['invoices:create', 'documents.remision:create']), null);

    expect(sellableInvoiceTypes(types, held, { permissionsStoreId: null, activeStoreId: 'store-1' }).map(t => t.code)).toEqual(['invoice']);
    expect(sellableInvoiceTypes(types, held, { permissionsStoreId: 'store-2', activeStoreId: 'store-1' }).map(t => t.code)).toEqual(['invoice']);
  });

  /** The push checks `invoices:create` first, for every type, and refuses `rejected`. */
  it('offers nothing at all to a user who may not create a sale, custom type or not', () => {
    expect(sellableInvoiceTypes(types, readPermissions(config([], []), null), here)).toEqual([]);
    expect(sellableInvoiceTypes(types, readPermissions(config([], ['documents.remision:create']), null), here)).toEqual([]);
  });

  it('opens every type for a Superadmin, as Gate::before does on the server', () => {
    const held = readPermissions({ user: { role: 'Superadmin', permissions: [] } }, null);

    expect(mayCreateInvoiceType(types[1], held, here)).toBe(true);
  });
});

describe('the type a sale is filed under', () => {
  const types = readInvoiceTypes(config([systemRow, remissionRow]));
  const held = readPermissions(config([], ['invoices:create', 'documents.remision:create']), null);

  it('is the chosen one while the cashier may still raise it', () => {
    expect(chosenInvoiceType(types, 'type-remission', held, here)?.code).toBe('remision');
  });

  /** A right withdrawn mid-shift, or a type the tenant retired, must not be pushed and refused. */
  it('falls back to the system type when the chosen one is no longer theirs to raise', () => {
    const narrowed = readPermissions(config([], ['invoices:create']), null);

    expect(chosenInvoiceType(types, 'type-remission', narrowed, here)?.code).toBe('invoice');
    expect(chosenInvoiceType(types, 'retired-type', held, here)?.code).toBe('invoice');
  });

  it('names the system type by sending no id, which is how the push reads an absent one', () => {
    expect(pushedInvoiceTypeId(systemInvoiceType(types))).toBeNull();
    expect(pushedInvoiceTypeId(invoiceTypeById(types, 'type-remission'))).toBe('type-remission');
    expect(pushedInvoiceTypeId(null)).toBeNull();
  });

  /**
   * `validateInvoiceData` validates stock only for a type that takes it at
   * creation, and the web leaves it to a later step otherwise, so refusing on
   * stock here would refuse sales both sides take.
   */
  it('takes stock at creation unless the type defers it, and does for an unknown type', () => {
    expect(takesStockAtCreation(systemInvoiceType(types))).toBe(true);
    expect(takesStockAtCreation(invoiceTypeById(types, 'type-remission'))).toBe(false);
    expect(takesStockAtCreation(null)).toBe(true);
  });
});
