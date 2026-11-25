import { describe, expect, it } from 'vitest';
import { documentTags, offeredDocumentTags } from './document_tags';
import type { CachedPricingRule } from './pricing_calculator';

const rule = (conditions: CachedPricingRule['conditions']): CachedPricingRule => ({
  id: 'rule-1',
  name: 'Tag rule',
  rule_type: 'discount_percent',
  value: 10,
  conditions,
  priority: 0,
  is_stackable: false,
  valid_from: null,
  valid_to: null,
  is_active: true,
});

describe('the document tags a rule here can answer to', () => {
  it('offers the values a rule keys on, however deeply the condition is nested', () => {
    const rules = [
      rule({ all: [{ field: 'invoice.tags', operator: 'in', value: ['mayoreo', 'promo'] }] }),
      rule({ any: [{ all: [{ field: 'invoice.tag', operator: 'equals', value: 'feria' }] }] }),
    ];

    expect(offeredDocumentTags(rules)).toEqual(['feria', 'mayoreo', 'promo']);
  });

  it('reads a bare condition that is not wrapped in a group', () => {
    expect(offeredDocumentTags([rule({ field: 'invoice.tags', operator: 'contains', value: 'promo' } as never)]))
      .toEqual(['promo']);
  });

  /**
   * A rule phrased negatively already fires on an untagged document, so
   * offering its value would only give the cashier a way to switch it off.
   */
  it('offers nothing from a rule phrased negatively', () => {
    expect(offeredDocumentTags([rule({ all: [{ field: 'invoice.tags', operator: 'not_in', value: ['promo'] }] })]))
      .toEqual([]);
  });

  it('ignores conditions on anything but the document tags', () => {
    expect(offeredDocumentTags([rule({ all: [
      { field: 'client.tags', operator: 'in', value: ['vip'] },
      { field: 'product.tags', operator: 'in', value: ['bulk'] },
      { field: 'invoice.subtotal', operator: '>', value: 1000 },
    ] })])).toEqual([]);
  });

  it('offers nothing where no rule keys on a tag, so the terminal shows no tag field at all', () => {
    expect(offeredDocumentTags([rule(null)])).toEqual([]);
    expect(offeredDocumentTags([])).toEqual([]);
  });
});

describe('the tags a document carries', () => {
  it('trims, drops the empty ones and keeps each one once', () => {
    expect(documentTags([' promo ', 'promo', '', 'mayoreo', null, 7])).toEqual(['promo', 'mayoreo', '7']);
  });

  it('reads nothing as no tags', () => {
    expect(documentTags(undefined)).toEqual([]);
    expect(documentTags(null)).toEqual([]);
  });
});
