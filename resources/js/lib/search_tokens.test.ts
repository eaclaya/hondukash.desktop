import { describe, expect, it } from 'vitest';
import { foldAccents, searchTokens, tokensMatchTerm } from './search_tokens';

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
    expect(searchTokens({ name: 'Té/Café (500g)' })).toEqual(['te', 'cafe', '500g']);
  });

  /** A till keypad is typed without accents, so the index cannot demand them. */
  it('folds accents so an unaccented query still matches', () => {
    expect(searchTokens({ name: 'Lámina de zinc' })).toContain('lamina');
    expect(searchTokens({ name: 'Piñata Ñandú' })).toEqual(['pinata', 'nandu']);
  });

  it('folds accents in codes too', () => {
    expect(searchTokens({ name: 'X', sku: 'CAÑO-1' })).toContain('cano-1');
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

describe('foldAccents', () => {
  it('leaves unaccented text alone', () => {
    expect(foldAccents('lamina de zinc')).toBe('lamina de zinc');
  });

  it('strips the accents a cashier will not type', () => {
    expect(foldAccents('Lámina Ñandú Té')).toBe('Lamina Nandu Te');
  });
});

describe('tokensMatchTerm', () => {
  const tokensFor = (name: string, sku: string) => searchTokens({ name, sku });

  const varilla = tokensFor('Varilla de hierro 1/2 x 30 pies', 'VAR-12');
  const canal = tokensFor('Canal para agua lluvia, 3 metros', 'CAN-3M');
  const carretilla = tokensFor('Carretilla de construcción', 'CAR-TRU');
  const cemento = tokensFor('Cemento gris 42.5 kg', 'CEM-42');

  /**
   * The cashier types the code off the shelf label. Splitting the term on
   * punctuation while indexing the sku whole meant "VAR-12" looked for a token
   * beginning "12", and the product offered only "1", "2" and "var-12".
   */
  it.each([
    ['VAR-12', varilla],
    ['CAN-3M', canal],
    ['CAR-TRU', carretilla],
    ['CEM-42', cemento],
  ])('finds a product by typing its exact sku: %s', (sku, tokens) => {
    expect(tokensMatchTerm(tokens, sku)).toBe(true);
  });

  it('matches a sku typed in the wrong case or with padding', () => {
    expect(tokensMatchTerm(varilla, '  var-12 ')).toBe(true);
  });

  it('matches a partly typed sku, so the grid narrows as the cashier types', () => {
    expect(tokensMatchTerm(varilla, 'VAR-')).toBe(true);
    expect(tokensMatchTerm(varilla, 'VAR')).toBe(true);
  });

  it('still matches several words against different parts of the name', () => {
    expect(tokensMatchTerm(cemento, 'cemento 42')).toBe(true);
    expect(tokensMatchTerm(cemento, 'gris cemento')).toBe(true);
  });

  it('folds accents on both sides', () => {
    expect(tokensMatchTerm(carretilla, 'construccion')).toBe(true);
  });

  it('does not match another product sharing only a prefix', () => {
    expect(tokensMatchTerm(varilla, 'CAN-3M')).toBe(false);
    expect(tokensMatchTerm(cemento, 'cemento blanco')).toBe(false);
  });

  it('treats an empty term as matching, so browsing is unfiltered', () => {
    expect(tokensMatchTerm(varilla, '   ')).toBe(true);
  });
});
