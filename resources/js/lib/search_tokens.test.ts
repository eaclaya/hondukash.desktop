import { describe, expect, it } from 'vitest';
import { searchTokens } from './search_tokens';

describe('searchTokens', () => {
  it('indexes each word of the name separately', () => {
    expect(searchTokens({ name: 'Coca Cola 600ml' })).toEqual(['coca', 'cola', '600ml']);
  });

  /** A plain index on `name` could only match from the first word. */
  it('lets a product be found by a word that is not its first', () => {
    expect(searchTokens({ name: 'Coca Cola' })).toContain('cola');
  });

  it('keeps the sku and barcode whole', () => {
    expect(searchTokens({ name: 'Widget', sku: 'ABC-123', barcode: '7501234567890' }))
      .toEqual(['widget', 'abc-123', '7501234567890']);
  });

  it('splits on punctuation inside the name', () => {
    expect(searchTokens({ name: 'Té/Café (500g)' })).toEqual(['té', 'café', '500g']);
  });

  it('keeps accented and non-ascii letters intact', () => {
    expect(searchTokens({ name: 'Piñata Ñandú' })).toEqual(['piñata', 'ñandú']);
  });

  it('does not repeat a token that appears twice', () => {
    expect(searchTokens({ name: 'Agua Agua', sku: 'agua' })).toEqual(['agua']);
  });

  it('survives a product with nothing to index', () => {
    expect(searchTokens({ name: '', sku: null, barcode: null })).toEqual([]);
    expect(searchTokens({})).toEqual([]);
  });

  it('lowercases codes so a prefix query need not match case', () => {
    expect(searchTokens({ name: 'X', sku: 'SKU-9' })).toContain('sku-9');
  });
});
