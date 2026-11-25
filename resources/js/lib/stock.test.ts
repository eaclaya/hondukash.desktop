import { describe, expect, it } from 'vitest';
import { lineStock, productReserved, refusingShortfalls, reservedShortfalls, stockShortfalls, type StockLevel } from './stock';

const level = (overrides: Partial<StockLevel> = {}): StockLevel => ({
  onHand: 10,
  reserved: 0,
  committed: 0,
  ...overrides,
});

describe('what a terminal may still sell', () => {
  it('sells the stock less the units another document is holding, as the web does', () => {
    expect(lineStock(level({ reserved: 4 }))).toEqual({ sellable: 6, unclaimed: 10 });
  });

  it('counts its own unpushed sales against both figures', () => {
    expect(lineStock(level({ reserved: 4, committed: 3 }))).toEqual({ sellable: 3, unclaimed: 7 });
  });

  it('never reports a negative figure, however far past zero the store has gone', () => {
    expect(lineStock(level({ onHand: -5, reserved: 2, committed: 1 }))).toEqual({ sellable: 0, unclaimed: 0 });
  });

  it('reads a reservation the server has not sent as none, never as unknown', () => {
    expect(productReserved({})).toBe(0);
    expect(productReserved(null)).toBe(0);
    expect(productReserved({ reserved_quantity: 2.5 })).toBe(2.5);
  });
});

describe('the lines a cart cannot cover', () => {
  const lines = [{ product_id: 'p1', name: 'Cemento', quantity: 8 }];

  it('is short of the units a proforma is holding, and says a reservation is why', () => {
    const shortfalls = stockShortfalls(lines, new Map([['p1', level({ reserved: 4 })]]));

    expect(shortfalls).toEqual([{ product_id: 'p1', name: 'Cemento', requested: 8, available: 6, heldInReserve: true }]);
    expect(reservedShortfalls(shortfalls)).toHaveLength(1);
    expect(refusingShortfalls(shortfalls)).toHaveLength(0);
  });

  it('refuses a line past what the store holds at all, which is the figure the push checks', () => {
    const shortfalls = stockShortfalls(lines, new Map([['p1', level({ onHand: 5, reserved: 4 })]]));

    expect(shortfalls[0]).toMatchObject({ requested: 8, available: 1, heldInReserve: false });
    expect(refusingShortfalls(shortfalls)).toHaveLength(1);
  });

  it('sums the same product across lines, so one pool is not sold twice', () => {
    const twice = [
      { product_id: 'p1', name: 'Cemento', quantity: 4 },
      { product_id: 'p1', name: 'Cemento', quantity: 4 },
    ];

    expect(stockShortfalls(twice, new Map([['p1', level({ reserved: 3 })]])))
      .toEqual([{ product_id: 'p1', name: 'Cemento', requested: 8, available: 7, heldInReserve: true }]);
  });

  it('is content when the reservation still leaves the line covered', () => {
    expect(stockShortfalls(lines, new Map([['p1', level({ reserved: 2 })]]))).toEqual([]);
  });

  it('tracks no stock for a service, on either figure', () => {
    const service = [{ product_id: 'p1', name: 'Instalación', quantity: 99, is_service: true }];

    expect(stockShortfalls(service, new Map([['p1', level({ onHand: 0 })]]))).toEqual([]);
  });

  it('says nothing about a product this terminal holds no stock row for', () => {
    expect(stockShortfalls(lines, new Map())).toEqual([]);
  });
});
