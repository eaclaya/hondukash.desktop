import { describe, expect, it } from 'vitest';
import {
  anchorClientOf,
  documentClientName,
  documentClientTaxId,
  isTypedClient,
  preselectedClientOf,
  typedClientFields,
  TYPED_NAME_MAX,
  TYPED_TAX_ID_MAX,
} from './counter_sale';

const client = (id: string, flags: Record<string, unknown> = {}) => ({ id, name: `Client ${id}`, ...flags });

describe('the client a fresh sale starts on', () => {
  it('is the one the feed flags as preselected', () => {
    const clients = [client('a'), client('b', { is_preselected: true }), client('c')];

    expect(preselectedClientOf(clients)?.id).toBe('b');
  });

  it('is nobody when the feed flagged nobody', () => {
    expect(preselectedClientOf([client('a'), client('b')])).toBeNull();
  });

  /** The flags cross Dexie, which stores a boolean as a boolean but an indexed one as 0/1. */
  it('reads the flag in every shape the pull can store it as', () => {
    expect(preselectedClientOf([client('a', { is_preselected: 1 })])?.id).toBe('a');
    expect(preselectedClientOf([client('a', { is_preselected: 'true' })])?.id).toBe('a');
    expect(preselectedClientOf([client('a', { is_preselected: 0 })])).toBeNull();
    expect(preselectedClientOf([client('a', { is_preselected: false })])).toBeNull();
  });

  /** `getPreselectedClient()` requires `is_active`; so does the push, for any client. */
  it('is not a client the server has deactivated', () => {
    expect(preselectedClientOf([client('a', { is_preselected: true, is_active: false })])).toBeNull();
    expect(preselectedClientOf([client('a', { is_preselected: true, is_active: 1 })])?.id).toBe('a');
  });

  /** The server takes `->first()`; two rows must not mean a different client per sale. */
  it('is the same row every time when the tenant has more than one', () => {
    const clients = [client('z', { is_preselected: true }), client('m', { is_preselected: true })];

    expect(preselectedClientOf(clients)?.id).toBe('m');
    expect(preselectedClientOf([...clients].reverse())?.id).toBe('m');
  });
});

describe('the client a counter sale is billed to', () => {
  it('is the walk-in account when the tenant has one', () => {
    const clients = [client('a', { is_preselected: true }), client('b', { is_walk_in: true })];

    expect(anchorClientOf(clients)?.id).toBe('b');
  });

  /** `DocumentClient::anchorClient()` falls back to the active preselected client. */
  it('falls back to the preselected client when no walk-in exists', () => {
    expect(anchorClientOf([client('a', { is_preselected: true })])?.id).toBe('a');
  });

  /**
   * Null is what withholds the typed-name option altogether, as the web does
   * with `allowTypedName={Boolean(defaultClient)}` — there would be nothing to
   * put in `client_id`.
   */
  it('is nobody when the tenant has neither', () => {
    expect(anchorClientOf([client('a'), client('b')])).toBeNull();
  });

  /**
   * The server's own lookup does not check `is_active` for a `meta.source`
   * client, but `validateDocumentData` refuses any document whose client is
   * inactive, so offering it would offer a sale the push throws away.
   */
  it('is not an inactive walk-in, which the push would refuse', () => {
    const clients = [client('a', { is_walk_in: true, is_active: false }), client('b', { is_preselected: true })];

    expect(anchorClientOf(clients)?.id).toBe('b');
  });
});

describe('the fields a typed name puts on the document', () => {
  it('sends the name and the tax id as typed, trimmed', () => {
    expect(typedClientFields('  Maria Lopez ', ' 0801-1990-12345 ')).toEqual({
      client_name: 'Maria Lopez',
      client_tax_id: '0801-1990-12345',
    });
  });

  /** `DocumentClient::apply()` drops both keys when the name is blank. */
  it('sends nothing at all without a name, tax id typed or not', () => {
    expect(typedClientFields('', '0801')).toEqual({});
    expect(typedClientFields('   ', '0801')).toEqual({});
    expect(typedClientFields(null, null)).toEqual({});
    expect(typedClientFields(undefined, undefined)).toEqual({});
  });

  it('omits the tax id rather than sending it empty', () => {
    expect(typedClientFields('Maria Lopez', '   ')).toEqual({ client_name: 'Maria Lopez' });
  });

  /** The request rules are `max:255` and `max:20`; over them the whole sale is refused. */
  it('keeps the name and the tax id inside the lengths the server accepts', () => {
    const fields = typedClientFields('n'.repeat(400), 't'.repeat(40));

    expect(fields.client_name).toHaveLength(TYPED_NAME_MAX);
    expect(fields.client_tax_id).toHaveLength(TYPED_TAX_ID_MAX);
  });

  it('answers whether a document is a counter sale', () => {
    expect(isTypedClient({ client_name: 'Maria' })).toBe(true);
    expect(isTypedClient({ client_name: '  ' })).toBe(false);
    expect(isTypedClient({})).toBe(false);
    expect(isTypedClient(null)).toBe(false);
  });
});

describe('what the paper says', () => {
  it('prints the typed name over the account it is billed to', () => {
    expect(documentClientName({ client_name: 'Maria Lopez' }, 'Consumidor Final')).toBe('Maria Lopez');
  });

  it('prints the client it is billed to when nothing was typed', () => {
    expect(documentClientName({}, 'Ferretería Discua')).toBe('Ferretería Discua');
    expect(documentClientName(null, 'Ferretería Discua')).toBe('Ferretería Discua');
  });

  it('prints the typed tax id, never the anchor account\'s', () => {
    expect(documentClientTaxId({ client_name: 'Maria Lopez', client_tax_id: '0801' }, '08019999999999')).toBe('0801');
  });

  /**
   * `DocumentClient::taxId()` returns null for a typed name with no tax id.
   * Printing the counter account's RTN on someone else's factura is a
   * compliance problem, not a cosmetic one.
   */
  it('prints no tax id at all for a typed name that gave none', () => {
    expect(documentClientTaxId({ client_name: 'Maria Lopez' }, '08019999999999')).toBeNull();
  });

  it('prints the client\'s own tax id when nothing was typed', () => {
    expect(documentClientTaxId({}, '08019999999999')).toBe('08019999999999');
  });
});
