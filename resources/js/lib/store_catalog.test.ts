import { describe, expect, it } from 'vitest';
import { catalogBelongsToAnotherStore, storeQuantity, storeReserved } from './store_catalog';

describe('stock in the store the catalogue was pulled for', () => {
  it('reads the store row', () => {
    expect(storeQuantity({ stock: { quantity: '10.00' } })).toBe(10);
  });

  it('is zero when the product has no stock row in this store, never the previous stores figure', () => {
    expect(storeQuantity({ stock: null })).toBe(0);
    expect(storeQuantity({})).toBe(0);
  });
});

describe('store change', () => {
  it('forces a full pull when the catalogue belongs to another store or to an unknown one', () => {
    expect(catalogBelongsToAnotherStore('aeropuerto', 'ruth-webb')).toBe(true);
    expect(catalogBelongsToAnotherStore(undefined, 'ruth-webb')).toBe(true);
    expect(catalogBelongsToAnotherStore('ruth-webb', 'ruth-webb')).toBe(false);
  });
});

describe('units another document is holding', () => {
  it('reads the reservation the store row carries', () => {
    expect(storeReserved({ stock: { reserved_quantity: '4.00' } })).toBe(4);
  });

  it('holds nothing when the product has no stock row here, or the server sent no reservation', () => {
    expect(storeReserved({ stock: null })).toBe(0);
    expect(storeReserved({ stock: {} })).toBe(0);
    expect(storeReserved({})).toBe(0);
  });
});
