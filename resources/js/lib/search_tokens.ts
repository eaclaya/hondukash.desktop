/**
 * The words a product can be found by, lowercased, for the `*search_tokens`
 * multi-entry index on the products table.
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
  const words = (product.name || '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const codes = [product.sku, product.barcode]
    .filter((code): code is string => Boolean(code))
    .map(code => code.toLowerCase());
  return [...new Set([...words, ...codes])];
}
