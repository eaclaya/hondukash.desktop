/**
 * Strip diacritics so "lamina" finds "Lámina".
 *
 * A till keypad in Honduras is typed without accents, but the tokens were
 * indexed with them, so accented products answered only to a query that
 * spelled the accent out. Both sides of a search go through this, and the
 * stored tokens are folded too — a query is compared against the index, so
 * folding one without the other would simply move the miss.
 */
export function foldAccents(value: string): string {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '');
}

/**
 * The words a product can be found by, folded and lowercased, for the
 * `*search_tokens` multi-entry index on the products table.
 *
 * Searching used to read the whole products table and filter it in JavaScript,
 * which deserialises every row — including the image and store arrays the
 * search never looks at — on every keystroke. Indexing each word separately
 * lets Dexie answer a prefix query without touching the rest of the table, and
 * still matches "cola" against "Coca Cola 600ml", which a plain index on `name`
 * would not.
 *
 * The SKU and barcode are tokenised whole: they are looked up entire, and
 * splitting them on punctuation would only add noise.
 */
export function searchTokens(product: {
  name?: string | null;
  sku?: string | null;
  barcode?: string | null;
}): string[] {
  const words = foldAccents(product.name || '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const codes = [product.sku, product.barcode]
    .filter((code): code is string => Boolean(code))
    .map(code => foldAccents(code).toLowerCase());
  return [...new Set([...words, ...codes])];
}

/**
 * The words a typed term is broken into, folded and lowercased.
 *
 * The first of these is what the `search_tokens` index is queried with; the
 * rest narrow the candidates it returns.
 */
export function searchTermWords(term: string): string[] {
  return foldAccents(term).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/**
 * Whether a product holding `tokens` answers to `term`.
 *
 * Two ways match, and either will do. Word by word, so "clavo 2" finds the
 * two-inch nail. Or whole, so a punctuated code finds itself: the index keeps a
 * SKU as one token while the term splits on punctuation, so "VAR-12" asked for
 * a token beginning "12" and the product offered only "1", "2" and "var-12".
 * Six of fifteen SKUs in one demo catalogue could not be found by typing them.
 */
export function tokensMatchTerm(tokens: string[], term: string): boolean {
  const words = searchTermWords(term);
  if (words.length === 0) return true;

  const whole = foldAccents(term).toLowerCase().trim();
  if (tokens.some(token => token.startsWith(whole))) return true;

  return words.every(word => tokens.some(token => token.startsWith(word)));
}
