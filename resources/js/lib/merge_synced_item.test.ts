import { vi } from 'vitest';
vi.mock('./i18n', () => ({ t: (key: string) => key }));
import { describe, expect, it } from 'vitest';
import { mergeSyncedItem } from '../hooks/useSync';

/**
 * A line rung at the till has no id until the server has seen it, so the pull
 * that follows a sale has to recognise its own copy of that line rather than
 * appending it. Observed on a real terminal: ten invoices of five products
 * each came back holding ten lines apiece.
 */
describe('mergeSyncedItem', () => {
  const local = (product_id: string, extra = {}) => ({ product_id, name: 'Sold as', list_price: 200, ...extra });
  const fromServer = (id: string, product_id: string, extra = {}) => ({ id, product_id, total: 100, ...extra });

  it('adopts the server line onto the local one instead of appending it', () => {
    const merged = mergeSyncedItem([local('p1')] as any, fromServer('srv-1', 'p1') as any);
    expect(merged).toHaveLength(1);
    expect(merged[0].id).toBe('srv-1');
  });

  it('keeps the snapshots the server does not send', () => {
    const merged = mergeSyncedItem([local('p1')] as any, fromServer('srv-1', 'p1') as any);
    expect(merged[0]).toMatchObject({ name: 'Sold as', list_price: 200, total: 100 });
  });

  it('updates a line it has already adopted rather than adding a second one', () => {
    const once = mergeSyncedItem([local('p1')] as any, fromServer('srv-1', 'p1', { total: 100 }) as any);
    const twice = mergeSyncedItem(once as any, fromServer('srv-1', 'p1', { total: 150 }) as any);
    expect(twice).toHaveLength(1);
    expect(twice[0].total).toBe(150);
  });

  it('matches each local line to its own product, not to the first one', () => {
    const merged = mergeSyncedItem([local('p1'), local('p2')] as any, fromServer('srv-2', 'p2') as any);
    expect(merged).toHaveLength(2);
    expect(merged[0].id).toBeUndefined();
    expect(merged[1].id).toBe('srv-2');
  });

  it('adds a line the document does not have', () => {
    const merged = mergeSyncedItem([local('p1')] as any, fromServer('srv-9', 'p9') as any);
    expect(merged).toHaveLength(2);
    expect(merged[1].id).toBe('srv-9');
  });

  it('does not claim a local line twice when the server sends two of the same product', () => {
    const once = mergeSyncedItem([local('p1')] as any, fromServer('srv-1', 'p1') as any);
    const twice = mergeSyncedItem(once as any, fromServer('srv-2', 'p1') as any);
    expect(twice).toHaveLength(2);
    expect(twice.map(i => i.id)).toEqual(['srv-1', 'srv-2']);
  });

  it('prefers an id match over an unclaimed line of the same product', () => {
    const start = [fromServer('srv-1', 'p1', { total: 100 }), local('p1')];
    const merged = mergeSyncedItem(start as any, fromServer('srv-1', 'p1', { total: 175 }) as any);
    expect(merged).toHaveLength(2);
    expect(merged[0].total).toBe(175);
    expect(merged[1].id).toBeUndefined();
  });

  it('leaves an empty document holding exactly what arrived', () => {
    expect(mergeSyncedItem([] as any, fromServer('srv-1', 'p1') as any)).toEqual([
      { id: 'srv-1', product_id: 'p1', total: 100 },
    ]);
  });
});
